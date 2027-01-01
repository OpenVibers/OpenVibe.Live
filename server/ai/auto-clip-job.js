/**
 * AI auto-clip job.
 *
 *  LIVE  — every ~90s, for each live stream, look at the last chunk of time and detect a
 *          clear "everyone reacted" chat spike; if AI agrees it's genuinely clip-worthy, cut a
 *          clip from the stream's growing recording around that moment. Selective + capped
 *          (max/hour + min spacing) so it only grabs real standouts.
 *  VOD   — clipVodMoment(): cut a clip around a moment the AI-moments pipeline already picked
 *          for a finished VOD (reuses the same detection brain).
 *
 * Clip cutting now happens in OpenVibe.Media (media-client.createClip on the recording's
 * vod id); the caps/dedup bookkeeping lives in a local site_settings log because the
 * legacy clips table is frozen for migration.
 *
 * Fuses chat velocity + AI scene notes + audio transcript, and degrades gracefully when AI is
 * off (a much stronger chat spike is then required).
 *
 * A kept live clip that actually cut also notifies the AI viewers highlight bridge (behind its
 * source/timestamp/privacy/budget gates), after the protected-recording, already-used registry
 * and cut-success gates, and skips stale buckets and repeated/re-bucketed peaks across polls so a
 * rejected signal never advances source dedupe state or wakes a worker.
 */
const crypto = require('node:crypto');
const db = require('../db/database');
const chatReads = require('../chat/chat-reads');
const aiService = require('./ai-service');
const ai = require('./ai-analysis');
const media = require('../media-client');
const recorder = require('../streaming/recorder');
const registry = require('./moment-registry');
const clipPolicy = require('./clip-policy');
const dedupe = require('./clip-dedupe');
const clipScore = require('./clip-score');
const aiActivity = require('./ai-activity');
const clipTrim = require('./clip-trim');
const highlightLive = require('./viewers/highlights-live');
const chatMoments = require('./chat-moments');

// ── Tunables ────────────────────────────────────────────────
const CHECK_INTERVAL_MS = 90 * 1000;
const MAX_PER_HOUR = 3;
const MIN_SPACING_MIN = 12;
const WINDOW_SEC = 150;      // chunk of time considered each check
const BUCKET_SEC = 15;
const SPIKE_MIN_MSGS = 6;    // a spike bucket must have at least this many messages
const CLIP_PRE = 16, CLIP_POST = 9;   // seconds cut before/after the moment

const CLIP_LOG_SETTING = 'auto_clip_log';   // rolling log of auto-clips (caps + dedup)

let _timer = null;
let _busy = false;

async function _aiOn() { return !!(ai.isEnabled && await ai.isEnabled() && ai.bulkWithinBudget && await ai.bulkWithinBudget()); }
// A streamer can turn AI Moments off for their channel (channels.ai_derivation_enabled, dashboard
// Home → AI Moments from my streams): nothing is cut from their streams, live or from VODs. A
// failed consent read also fails closed instead of defaulting the channel on.
async function _derivationOn(userId) {
    if (userId == null || userId === '') return false;
    try {
        if (typeof db.getChannelByUserId === 'function') {
            const row = await db.getChannelByUserId(userId);
            return !row || row.ai_derivation_enabled == null || Number(row.ai_derivation_enabled) !== 0;
        }
        return await db.isAiDerivationEnabled(userId) === true;
    } catch { return false; }
}
function _clean(t, n) { return String(t || '').replace(/\s+/g, ' ').trim().slice(0, n || 300); }

// ── Auto-clip log (replaces the old clips-table queries) ────
async function _clipLog() {
    try { const l = JSON.parse(await db.getState(CLIP_LOG_SETTING) || '[]'); return Array.isArray(l) ? l : []; }
    catch { return []; }
}
async function _logClip(entry) {
    try {
        const log = await _clipLog();
        log.unshift({ ...entry, ts: Date.now() });
        await db.setState(CLIP_LOG_SETTING, JSON.stringify(log.slice(0, 300)));
        // Shared with the paste job, so a paste never lands on a clipped second (and vice versa).
        await registry.record({
            kind: 'clip', vod_id: entry.vod_id || null, stream_id: entry.stream_id || null,
            offset: (entry.start_time || 0) + CLIP_PRE, sig: entry.sig || null, title: entry.title || null,
            desc: entry.desc || null, speech: entry.speech || null,
        });
    } catch { /* */ }
}
async function _countClipsSince(streamId, minutes) {
    const cutoff = Date.now() - minutes * 60_000;
    return (await _clipLog()).filter(e => e.stream_id === streamId && e.ts >= cutoff).length;
}

// AI confirmation for a live spike: given what was on screen / said / typed, is this a real
// clip-worthy moment? Returns { clip, title, desc } (clip=false → skip).
async function _confirmLiveMoment(stream) {
    const memories = (await db.getStreamMemories(stream.id) || []).filter(m => m.description).slice(-5);
    const transcript = (await db.getStreamTranscriptSegments(stream.id) || []).slice(-14);
    const chat = await chatReads.recentChatText(stream.id, WINDOW_SEC, 40) || [];
    if (!await _aiOn()) return { clip: null, transcript, sounds: [] }; // the score treats the AI as neutral and raises its bars
    // Sound events are a strong clip signal on their own — a burst of gunfire, an explosion or laughter is exactly
    // the kind of thing viewers clip, and it is often the reason chat spiked in the first place.
    let sounds = [];
    let notable = [];
    try {
        const elapsed = Math.max(0, (Date.now() - new Date(stream.started_at + 'Z').getTime()) / 1000);
        const since = Math.max(0, elapsed - WINDOW_SEC);
        sounds = (await db.getTimeline(stream.id, { kind: 'sound', from: since, limit: 40 }) || [])
            // Background music (audio-events.js spans) is the stream's bed, not a moment: never a clip signal.
            .filter(e => Number(e.confidence || 0) >= 0.4 && e.label !== 'Music').slice(-12);
        // The score counts only the sounds that are news in this stream: a shooter's gunfire all hour is its background
        // (clip-score.rareSounds, over the last hour). The AI still hears them all.
        const hour = await db.getTimeline(stream.id, { kind: 'sound', from: Math.max(0, elapsed - 3600), limit: 2000 }) || [];
        const rare = new Set(clipScore.rareSounds(hour, Math.min(3600, elapsed)).map(e => String(e.label || '')));
        notable = sounds.filter(e => rare.has(String(e.label || '')));
    } catch { /* timeline optional */ }
    // The decision rules are OpenVibe.AI's versioned template live.clips.confirm (WS-O task 2); Live sends what it saw,
    // heard and read, with times so the model can line up speech, sounds and the chat spike.
    try {
        const j = await aiService.structured('live.clips.confirm', {
            scene: memories.map(m => _clean(m.description, 160)).filter(Boolean).slice(0, 40),
            transcript: transcript.map(x => ({ t: Math.max(0, Number(x.start) || 0), text: _clean(x.text, 140) })).filter(x => x.text).slice(-60),
            sounds: sounds.map(e => ({ t: Math.max(0, Number(e.start_sec) || 0), label: String(e.label || '').slice(0, 120), confidence: Number(e.confidence || 0) })),
            chat: chat.slice(-30).map(c => _clean(c, 100)).filter(Boolean),
        }, { target: { service: 'live', type: 'stream', id: String(stream.id) }, meter: { kind: 'auto_clip_confirm', role: 'legacy', ownerUserId: stream.user_id } });
        if (!j) return { clip: false, transcript, sounds, notable };
        return { clip: j.clip === true, title: _clean(j.title, 80), desc: _clean(j.desc, 400), transcript, sounds, notable };
    } catch { return { clip: false, transcript, sounds, notable }; }
}

/** Detector spike bucket time (seconds) → strict moment ms; never falls back to the poll clock. */
function _highlightMomentAt(peak) {
    const sec = peak && peak.tsEpoch;
    if (typeof sec !== 'number' || !Number.isFinite(sec) || sec <= 0) return null;
    const ms = sec * 1000;
    return Number.isFinite(ms) && ms > 0 ? ms : null;
}

/** A detector bucket older than the detector's own WINDOW_SEC is stale and never wakes viewers. */
function _highlightBucketFresh(atMs, nowMs = Date.now()) {
    if (typeof atMs !== 'number' || !Number.isFinite(atMs) || atMs <= 0) return false;
    const ageSec = Math.floor(nowMs / 1000) - Math.floor(atMs / 1000);
    return ageSec <= WINDOW_SEC;
}

// Bounded cross-poll memory of the last emitted highlight moment per stream: a re-bucketed peak
// (same spike shifting to the next 15s bucket / overlapping detector window) wakes once; a stale
// older bucket and repeated polls stay quiet; a genuinely newer moment after the window emits.
const HIGHLIGHT_WAKE_MAX_STREAMS = 200;
const _recentHighlightWakes = new Map();   // String(streamId) → { at }
function _highlightWakeSuppressed(streamId, atMs) {
    if (typeof atMs !== 'number' || !Number.isFinite(atMs) || atMs <= 0) return false;
    const last = _recentHighlightWakes.get(String(streamId));
    if (!last) return false;
    if (atMs <= last.at) return true;
    return (atMs - last.at) < highlightLive.HIGHLIGHT_DEDUPE_WINDOW_MS;
}
function _rememberHighlightWake(streamId, atMs) {
    if (typeof atMs !== 'number' || !Number.isFinite(atMs) || atMs <= 0) return;
    const key = String(streamId);
    _recentHighlightWakes.delete(key);
    _recentHighlightWakes.set(key, { at: atMs });
    while (_recentHighlightWakes.size > HIGHLIGHT_WAKE_MAX_STREAMS) _recentHighlightWakes.delete(_recentHighlightWakes.keys().next().value);
}

// A highlight refused after its clip was cut (for example a full viewer queue or a failed bridge
// delivery) stays pending for as long as the live bridge itself would accept its timestamp (the
// bridge's 10-minute max age, not just the 150s detector bucket). The 12-minute clip spacing
// cooldown would otherwise block every later poll before the bridge is retried, letting the moment
// expire; retry it separately on each poll without recording the wake or consuming source state.
const _pendingHighlights = new Map();   // String(streamId) → { at, rated: { verdict, score } }
const PENDING_HIGHLIGHT_MAX_AGE_MS = Number.isFinite(highlightLive.HIGHLIGHT_MAX_AGE_MS)
    ? highlightLive.HIGHLIGHT_MAX_AGE_MS
    : 10 * 60 * 1000;
const PENDING_HIGHLIGHT_MAX_FUTURE_MS = Number.isFinite(highlightLive.HIGHLIGHT_MAX_FUTURE_MS)
    ? highlightLive.HIGHLIGHT_MAX_FUTURE_MS
    : 60 * 1000;
function _highlightPendingFresh(atMs, nowMs = Date.now()) {
    if (typeof atMs !== 'number' || !Number.isFinite(atMs) || atMs <= 0) return false;
    return atMs >= nowMs - PENDING_HIGHLIGHT_MAX_AGE_MS && atMs <= nowMs + PENDING_HIGHLIGHT_MAX_FUTURE_MS;
}
function _rememberPendingHighlight(streamId, atMs, rated) {
    if (typeof atMs !== 'number' || !Number.isFinite(atMs) || atMs <= 0) return;
    if (!_highlightPendingFresh(atMs)) return;
    const key = String(streamId);
    _pendingHighlights.delete(key);
    _pendingHighlights.set(key, { at: atMs, rated: { verdict: rated.verdict, score: rated.score } });
    while (_pendingHighlights.size > HIGHLIGHT_WAKE_MAX_STREAMS) _pendingHighlights.delete(_pendingHighlights.keys().next().value);
}
async function _retryPendingHighlight(stream) {
    const streamId = stream && stream.id;
    if (streamId == null) return;
    const key = String(streamId);
    const pending = _pendingHighlights.get(key);
    if (!pending) return;
    if (!_highlightPendingFresh(pending.at) || _highlightWakeSuppressed(streamId, pending.at)) {
        _pendingHighlights.delete(key);
        return;
    }
    let emitted = null;
    try { emitted = await highlightLive.notifyLiveHighlight(stream, pending.rated, pending.at); } catch { emitted = null; }
    if (emitted) {
        _rememberHighlightWake(streamId, pending.at);
        _pendingHighlights.delete(key);
    }
}

/** What was said around a stream second: the registry uses it so a static camera alone is not a repeat. */
function _speechNear(transcript, sec, windowSec = 45) {
    try {
        return (transcript || [])
            .filter(x => Math.abs(Number(x.start || 0) - Number(sec || 0)) <= windowSec)
            .map(x => String(x.text || '')).join(' ').replace(/\s+/g, ' ').trim().slice(0, 600);
    } catch { return ''; }
}

async function _checkLiveStream(stream) {
    const streamId = stream.id;
    try {
        if (!await _derivationOn(stream.user_id)) return;
        if (db.isStreamClipRecordingEnabled && !await db.isStreamClipRecordingEnabled(stream)) return;
        // Retry a refused, still-fresh highlight from an earlier clip cut before the clip spacing
        // cooldown can return, so the 12-minute cooldown never strands a 150-second highlight.
        await _retryPendingHighlight(stream);
        // Hourly cap + min spacing.
        if (await _countClipsSince(streamId, 60) >= MAX_PER_HOUR) return;
        if (await _countClipsSince(streamId, MIN_SPACING_MIN) > 0) return;

        // The stream's active Media-side recording is the clip source.
        const rec = recorder.getActiveRecording(streamId);
        if (!rec || !rec.vodId) return;

        // Detect a clear chat spike in the recent chunk.
        const buckets = (await chatReads.liveChatBuckets(streamId, WINDOW_SEC, BUCKET_SEC)) || [];
        const counts = buckets.map(b => b.count);
        const avg = counts.length ? counts.reduce((a, b) => a + b, 0) / counts.length : 0;
        let peak = buckets.reduce((mx, b) => (b.count > mx.count ? b : mx), buckets[0] || { count: 0, tsEpoch: 0 });
        // Or several chats (OpenVibe, Twitch, Kick, YouTube …) that jumped within the same 20 seconds, with both
        // switches on (server/ai/chat-moments.js). Its moment starts a little before the jump: people react late.
        const moment = await chatMoments.forStream(stream).catch(() => null);
        if (moment) peak = { count: Math.max(peak.count, moment.lines), tsEpoch: Math.floor(moment.startAt / 1000) };

        // Below the old floor the AI is not even asked (it costs a call). Above it, one score decides (server/ai/clip-score.js).
        if (!moment && (buckets.length < 3 || peak.count < Math.max(SPIKE_MIN_MSGS, 1.5 * avg))) return;
        const verdict = await _confirmLiveMoment(stream);
        if (verdict.clip === false) return; // the AI's no is a veto

        // Locate the spike in recording time: how long ago it happened vs the live edge.
        const nowEpoch = Math.floor(Date.now() / 1000);
        const secondsAgo = Math.max(0, nowEpoch - (peak.tsEpoch || nowEpoch));
        const recEdge = Math.max(0, (Date.now() - rec.startedAt) / 1000);
        const momentOffset = Math.max(1, recEdge - secondsAgo);
        const start = Math.max(0, momentOffset - CLIP_PRE);
        if (Math.min(momentOffset + CLIP_POST, Math.max(0, recEdge - 0.5)) - start < 5) return; // not enough flushed footage around the moment yet

        // A moment the AI describes as sexual content is never clipped (server/ai/explicit.js).
        if (require('./explicit').isExplicit(verdict.desc, verdict.title)) { console.log(`[AutoClip] stream ${streamId}: skipped a moment the AI describes as sexual content`); return; }
        const title = verdict.title ? require('./ai-moments-job').publicTitle(verdict.title, stream, momentOffset, verdict.desc) : (moment ? moment.words : 'Chat-Hyped Moment');
        // The clip says in plain words why it was made ("Three chats jumped at once."), before what the AI saw.
        const desc = moment ? `${moment.words}.${verdict.desc ? ` ${verdict.desc}` : ''}` : (verdict.desc || '');
        // The live path used to skip the shared registry and record only AFTER cutting, so a moment
        // already turned into a paste/clip could be cut again here. Ask before spending a clip.
        let streamSec = momentOffset;   // transcripts are in stream time; momentOffset is in the VOD's time
        try {
            const history = require('../streaming/stream-history');
            const part = await history.partForVod(rec.vodId);
            const at = part?.at ?? (rec.type === 'external' ? history.streamSeconds(stream, rec.startedAt) : null);
            if (at != null && Number.isFinite(Number(at))) streamSec += Number(at);
        } catch { /* one-part recording */ }
        const speech = _speechNear(verdict.transcript, streamSec);
        // The score: no clip beats a bad clip; a fair one is kept unlisted for the streamer; a clear one is public.
        const near = _speechNear(verdict.transcript, streamSec, 20);
        const chatters = await chatReads.recentChatters(streamId, BUCKET_SEC * 2).catch(() => null);
        const rated = clipScore.score({ spike: { peak: peak.count, avg }, chatters, sounds: verdict.notable || verdict.sounds, speechWords: near ? near.split(/\s+/).length : 0, ai: { clip: verdict.clip }, chats: moment });
        if (rated.verdict === 'skip') { console.log(`[AutoClip] stream ${streamId}: skipped a weak moment (score ${rated.score}${rated.reasons.length ? `: ${rated.reasons.join('; ')}` : ''})`); return; }
        // A kept moment wakes the stream's AI viewers with its salience (only the number leaves, never its content).
        try { require('./viewers/engine').noteHighlight(stream, rated); } catch { /* AI viewers not loaded */ }
        const why = await registry.usedReason({ vod_id: rec.vodId, stream_id: streamId, offset: momentOffset, desc: verdict.desc, title, speech });
        if (why) { console.log(`[AutoClip] stream ${streamId}: ${why}`); return; }
        // Start and end on sentences (server/ai/clip-trim.js): rows are in stream time, the cut in recording time.
        const shift = streamSec - momentOffset;
        const cut = clipTrim.trim({ moment: streamSec, segments: verdict.transcript, pre: CLIP_PRE, post: CLIP_POST, limit: Math.max(0, recEdge - 0.5) + shift });
        const clipStart = Math.max(0, cut.start - shift), clipEnd = cut.end - shift;
        // Never more visible than the recording (server/ai/clip-publication.js, C16); a protected one is never cut.
        const publication = require('./clip-publication');
        if (!publication.mayCut(rec.vodId)) { console.log(`[AutoClip] stream ${streamId}: recording ${rec.vodId} is protected, not cut`); return; }
        const visibility = publication.visibilityFor({ vodVisibility: await publication.vodVisibility({ id: rec.vodId }), wanted: rated.verdict === 'public' ? 'public' : 'unlisted' });
        const clip = await media.createClip({
            vod_id: rec.vodId, start_s: clipStart, end_s: clipEnd,
            title, user_id: stream.user_id,
            stream_id: streamId, auto_generated: true, description: desc,
            visibility,
        }).catch((e) => { console.warn(`[AutoClip] Media createClip failed for stream ${streamId}:`, e.message); return null; });
        if (clip) {
            // deduplicated: Media handed back a clip someone already cut of this window. It stays in
            // the log for the caps, but it is theirs, not the AI's (syncAutoClipFlags skips it).
            await _logClip({ stream_id: streamId, vod_id: rec.vodId, start_time: clipStart, title, clip_id: clip.id, dedup: !!clip.deduplicated || undefined, desc: verdict.desc || '', speech, sig: _sceneSig(verdict.desc || title), score: rated.score, visibility: rated.verdict === 'public' ? 'public' : 'unlisted', bucket: rated.bucket, peak: peak.count, chatters: chatters == null ? undefined : chatters, chats: moment ? moment.places : undefined });
            // Counted only once Media confirms a ready, public clip: here for a clip ready at once (or whose clip.ready came
            // before this log entry: Media is read again), else on clip.ready (ai-activity.js).
            await aiActivity.settleAiCut({ clip, requested: visibility });
            console.log(`[AutoClip] LIVE clip for stream ${streamId} @${Math.round(momentOffset)}s ("${title}") — spike ${peak.count} msgs, score ${rated.score}, verdict ${rated.verdict}${cut.snapped ? ', on sentences' : ''}`);
            // A kept score that actually cut a fresh clip is also an ambient highlight moment for the
            // running AI viewers, behind the live-source, timestamp, privacy, budget, stale and
            // cross-poll dedupe gates (server/ai/viewers/highlights-live.js). Missing/malformed
            // timestamps pass null and stay quiet; stale/re-bucketed protected/used/failed signals
            // never touch source state. Never breaks the clip.
            const highlightAt = _highlightMomentAt(peak);
            const staleBucket = highlightAt != null && !_highlightBucketFresh(highlightAt);
            const repeatedWake = highlightAt != null && _highlightWakeSuppressed(streamId, highlightAt);
            if (!clip.deduplicated && !staleBucket && !repeatedWake) {
                try {
                    const emitted = await highlightLive.notifyLiveHighlight(stream, rated, highlightAt);
                    if (emitted && highlightAt != null) {
                        _rememberHighlightWake(streamId, highlightAt);
                        _pendingHighlights.delete(String(streamId));
                    } else if (!emitted && highlightAt != null) {
                        // Refusal: do not remember a wake yet; retry while the bridge would still accept the moment.
                        _rememberPendingHighlight(streamId, highlightAt, rated);
                    }
                } catch {
                    /* highlight moments never break auto-clip; a failed delivery is retried */
                    if (highlightAt != null) _rememberPendingHighlight(streamId, highlightAt, rated);
                }
            }
        }
    } catch (e) {
        console.warn(`[AutoClip] live check failed for stream ${streamId}:`, e.message);
    }
}

async function _tick() {
    if (_busy) return;
    _busy = true;
    try {
        let streams = [];
        try { streams = await db.getListedStreams() || []; } catch { /* */ }
        for (const s of streams) { await _checkLiveStream(s); } // serial → bounded Media load
    } finally { _busy = false; }
}

// ── Recent VOD backfill: a few auto-clips per run (daily-gated, like the moments/paste jobs).
// Only footage from the last 48 hours is eligible; the old back catalogue is mined ONLY after the
// site has been quiet for 72 hours and then at most one archive clip per UTC day (clip-policy.js).
// Newest-first, idempotent (skips VODs that already have an auto-clip). ─────────────────────
const BACKFILL_SETTING = 'auto_clip_backfill';
const BACKFILL_PER_RUN = 3;                       // a few recent clips…
const BACKFILL_INTERVAL_MS = 6 * 60 * 60 * 1000;  // …every 6h

// Each run's refusals, as counts per reason ({ at, made, rejected: { weak: 2, duplicate: 1 } }), so the clip audit
// (scripts/diagnostics/clip-audit-live.sql) can count weak and duplicate refusals over time without reading logs.
// Counts only, no VOD ids. Bounded: 120 runs is 30 days at one run every 6 hours. The list has a key of its own: the
// release before this one writes auto_clip_backfill whole and would drop a list kept inside it, and each run is added
// in one statement (db.appendStateList) so two runs that end together are both kept.
const BACKFILL_RUNS_SETTING = 'auto_clip_backfill_runs';
const BACKFILL_RUNS_KEPT = 120;
const _counts = (rejected) => {
    const out = {};
    for (const [reason, ids] of Object.entries(rejected && typeof rejected === 'object' ? rejected : {})) {
        const n = Array.isArray(ids) ? ids.length : Number(ids);
        if (Number.isInteger(n) && n > 0) out[reason] = n;
    }
    return out;
};
// The runs a stored state owes the run history, oldest first. A state from before the list (no `runs` mark: the
// release before writes it) owes its own run, when it says one (lastRejected), with the id `prev-<its time>`. A state
// this release wrote says so (`runs: 1`): its run was added to the list before that state was written (a run adds
// itself first), so it owes nothing more, unless that add failed. Then it keeps the runs not added (`unrecorded`: the
// run that wrote it and any before it that were not added either), and the next run adds them before itself, so a
// history write that fails loses no run. Every entry has an id and the list takes an id only once, so two runs that
// both add the same owed run (two runs at once from one state) add it once.
const _validRun = (r) => !!r && typeof r === 'object' && Number(r.at) > 0;
const _runKey = (r) => (r && r.id ? `id:${r.id}` : JSON.stringify(r));
function _owedRuns(state) {
    if (!state || typeof state !== 'object') return [];
    if (!state.runs) {
        const at = Number(state.updated_at);
        return state.lastRejected && at > 0 ? [{ at, made: Number(state.lastMade) || 0, rejected: _counts(state.lastRejected), id: `prev-${at}` }] : [];
    }
    return (Array.isArray(state.unrecorded) ? state.unrecorded.filter(_validRun) : []).slice(-BACKFILL_RUNS_KEPT);
}
// The stored state. A read that fails throws (an empty answer would wipe the skip list and the run history at the
// next write); a value that is not JSON is unusable either way and counts as empty.
async function _readBackfill() {
    const raw = await db.getState(BACKFILL_SETTING);
    try { const p = JSON.parse(raw || '{}'); return p && typeof p === 'object' ? p : {}; } catch { return {}; }
}

async function _backfillDue() {
    try { const p = JSON.parse(await db.getState(BACKFILL_SETTING) || '{}'); return !p.updated_at || (Date.now() - p.updated_at) >= BACKFILL_INTERVAL_MS; }
    catch { return true; }
}
/**
 * Backfill candidate pool: newest public VODs from OpenVibe.Media that have stream memories and no
 * auto-clip in the local log yet, filtered by the shared freshness policy. `archival` is set on a
 * row only when the quiet-site archive window is open. Media down → an empty pool (the site is not
 * "quiet", it is unreachable — an outage never opens the archive).
 */
async function _backfillPool(limit) {
    try {
        const now = Date.now();
        const r = await media.listVods({ limit: Math.max(24, limit * 4), order: 'newest' });
        const rows = r?.vods || (Array.isArray(r) ? r : []);
        if (!rows.length) return [];
        const history = require('../streaming/stream-history');
        const site = clipPolicy.siteStatus({ now, ...await clipPolicy.siteActivity(db, { now }), upstreamHealthy: true });
        // The newest listed VOD per channel gives us the row (for `newest`), but the channel's
        // latest ACTIVITY comes from Live's streams: a channel can be live right now without a new
        // VOD, and that live stream must keep it out of the quiet/archive exception.
        const firstByUser = new Map();
        for (const v of rows) if (v.user_id != null && !firstByUser.has(v.user_id)) firstByUser.set(v.user_id, v);
        const channelByUser = new Map();
        for (const [userId, first] of firstByUser) {
            const latest = await clipPolicy.latestStreamForUser(db, userId);
            const lastAt = clipPolicy.streamActivityAt(latest, now);
            channelByUser.set(userId, {
                quiet: clipPolicy.channelStatus({ now, lastStreamAt: lastAt }).quiet,
                stream_id: latest ? latest.id : null, vod_id: first.id,
            });
        }
        const anyQuiet = site.quiet || [...channelByUser.values()].some((c) => c.quiet);
        const archivalAllowed = anyQuiet && clipPolicy.archiveAllowed(await _clipLog(), now);
        const clipped = new Set();
        for (const c of await _clipLog()) { if (c.vod_id) clipped.add(c.vod_id); if (c.stream_id) clipped.add(`s${c.stream_id}`); }
        const candidates = [];
        for (const v of rows) {
            if (candidates.length >= limit) break;
            if (!v.stream_id || clipped.has(v.id) || clipped.has(`s${v.stream_id}`)) continue;
            if (!await _derivationOn(v.user_id)) continue;
            let stream = null, part = null;
            try { stream = await db.get('SELECT started_at, ended_at, is_live FROM streams WHERE id = ?', [v.stream_id]); } catch { /* unknown age */ }
            try { part = await history.partForVod(v.id); } catch { /* no part row */ }
            const ch = channelByUser.get(v.user_id);
            const channel = ch ? { quiet: ch.quiet, newest: ch.stream_id ? v.stream_id === ch.stream_id : v.id === ch.vod_id } : null;
            const verdict = clipPolicy.classifySource({ vod: v, stream, part, now, site, channel });
            if (!verdict.ok || (verdict.archival && !archivalAllowed)) continue;
            try {
                if ((await db.get('SELECT COUNT(*) AS c FROM stream_memories WHERE stream_id = ?', [v.stream_id]))?.c > 0) {
                    candidates.push({ ...v, archival: verdict.archival, captured_at: verdict.capturedAt, age_hours: verdict.ageHours });
                }
            } catch { /* skip an unreadable stream */ }
        }
        return (await Promise.all(candidates.map(async v => ({
                vod_id: v.id, stream_id: v.stream_id, user_id: v.user_id, username: v.username,
                title: v.title || '',
                ai_overview: (db.getVodAiState && (await db.getVodAiState(v.id))?.ai_overview_short) || '',
                ai_overview_short: (db.getVodAiState && (await db.getVodAiState(v.id))?.ai_overview_short) || '',
                duration: Number(v.duration_seconds ?? v.duration) || 0,
                view_count: Number(v.view_count) || 0,
                archival: !!v.archival, captured_at: v.captured_at, age_hours: v.age_hours,
            }))));
    } catch { /* Media down */ }
    return [];
}

// ffmpeg-consumable source for a VOD: the Media playback URL (ffmpeg range-reads it —
// no full download).
async function _resolveVodSource(vodId) {
    try {
        const meta = await media.getVod(vodId);
        if (meta && meta.playback_url) return media.publicUrl(meta.playback_url);
    } catch { /* */ }
    return media.vodPlaybackUrl(vodId);
}

// Cut auto-clips for up to `limit` historical VODs that don't have one yet. Keeps a `skip`
// list of VODs we couldn't clip (media pruned / cut failed) so dead VODs don't block progress
// or waste an AI call on every run.
async function backfillVodClips({ limit = BACKFILL_PER_RUN, force = false } = {}) {
    if (!force && !await _backfillDue()) return 0;
    let prev;
    try { prev = await _readBackfill(); }
    catch (e) { console.warn('[AutoClip] backfill state unreadable, run left for later:', e.message); return 0; }
    const skip = new Set(prev.skip || []);
    const moments = require('./ai-moments-job');
    // Over-fetch so skipped/dead VODs don't starve a batch.
    const pool = (await _backfillPool(Math.max(1, limit) * 6)).filter(v => !skip.has(v.vod_id));
    let made = 0;
    let archiveMade = 0;
    const newSkip = [];
    // Why each VOD gave no clip this run, by reason ({ weak: [vod ids], duplicate: [...] }): a thin moment and a repeat
    // of a used one are different outcomes (the owner, 10-29: repeated clips and weak clips are two problems), so the
    // run says which was which instead of calling both "unclippable".
    const rejected = {};
    const reject = (reason, vodId) => { (rejected[reason] = rejected[reason] || []).push(vodId); };
    for (const v of pool) {
        if (made >= limit) break;
        if (v.archival && archiveMade >= clipPolicy.ARCHIVE_PER_DAY) continue;   // one archive clip per UTC day
        try {
            const source = await _resolveVodSource(v.vod_id);
            if (!source) { newSkip.push(v.vod_id); reject('no_source', v.vod_id); continue; } // media gone / unreadable
            // Clip flavor (a beat, not a frame) and never within 2 min of a moment a paste already used.
            const moment = await moments.findBestMoment(v, { flavor: 'clip', avoid: await registry.usedOffsets(v.vod_id, v.stream_id) });
            if (!moment) { newSkip.push(v.vod_id); reject('no_moment', v.vod_id); continue; }
            // Pixel backstop: don't clip a black/empty frame.
            try {
                const thumbs = require('../media-proxy/live-thumbs');
                const probe = require('node:path').join(require('node:os').tmpdir(), `autoclip-probe-${v.vod_id}-${Math.floor(moment.offset)}.jpg`);
                if (await thumbs.extractFrameToFile(source, moment.offset, probe)) {
                    const dark = moments.frameTooDark ? await moments.frameTooDark(probe) : false;
                    try { require('node:fs').unlinkSync(probe); } catch { /* */ }
                    if (dark) { console.log(`[AutoClip] backfill skip VOD ${v.vod_id} — dark/empty frame`); newSkip.push(v.vod_id); reject('dark', v.vod_id); continue; }
                }
            } catch { /* probe optional */ }
            const outcome = {};
            const clip = await clipVodMoment({ vod: v, offset: moment.offset, title: moment.title, desc: moment.desc, speech: moment.speech, segments: moment.rows, lines: moment.lines, evidence: moment.evidence, archival: v.archival, source, outcome });
            if (clip) { made++; if (v.archival) archiveMade++; console.log(`[AutoClip] Backfilled VOD ${v.vod_id}${v.archival ? ' (archive)' : ''} ("${String(moment.title || '').slice(0, 60)}")`); }
            else if (v.archival && !clipPolicy.archiveAllowed(await _clipLog(), Date.now())) continue; // another cutter took today's archive slot: not this VOD's fault, don't skip it forever
            else { newSkip.push(v.vod_id); reject(outcome.reason || 'cut_failed', v.vod_id); } // weak, a repeat, or the cut failed (e.g. unseekable/short) — don't retry forever
        } catch (e) { newSkip.push(v.vod_id); reject('error', v.vod_id); console.warn(`[AutoClip] backfill VOD ${v.vod_id} failed:`, e.message); }
    }
    // Read again just before the write: a run started beside this one (the CLI beside the timer) may have stored its
    // skips and its run meanwhile, and they are kept. A read that fails now falls back to what this run started from.
    let latest = prev;
    try { latest = await _readBackfill(); } catch { /* the start-of-run state */ }
    const mergedSkip = [...new Set([...(latest.skip || []), ...(prev.skip || []), ...newSkip])].slice(-2000);
    const now = Date.now();
    // The run is added to the list before the state is written: until then the stored state is still the earlier run's
    // (or another run's that has already added itself, and says so), so a run beside this one never counts this one
    // as owed. Runs the state still owes (the release before's run, or runs an earlier failed add left) go in first.
    const owed = _owedRuns(latest);
    const added = [...owed, { at: now, made, rejected: _counts(rejected), id: crypto.randomBytes(8).toString('hex') }].slice(-BACKFILL_RUNS_KEPT);
    let recorded = false;
    try { await db.appendStateList(BACKFILL_RUNS_SETTING, added, BACKFILL_RUNS_KEPT); recorded = true; }
    catch (e) { console.warn('[AutoClip] backfill run not added to the run history, kept for the next run:', e.message); }
    // The state is written on top of what is stored at that moment, under its lock, not over it: a run that ended
    // beside this one may have stored runs it could not add (or the release before its own run) and skips after this
    // run last read, and they stay owed. Only the runs this run has just added leave; its own stay when its add failed.
    try {
        await db.mergeState(BACKFILL_SETTING, (cur) => {
            const done = new Set(added.map(_runKey));
            const stillOwed = _owedRuns(cur).filter((r) => !done.has(_runKey(r)));
            const unrecorded = [...stillOwed, ...(recorded ? [] : added)].slice(-BACKFILL_RUNS_KEPT);
            const skip = [...new Set([...(Array.isArray(cur.skip) ? cur.skip : []), ...mergedSkip])].slice(-2000);
            return { updated_at: now, lastMade: made, lastRejected: rejected, skip, runs: 1, ...(unrecorded.length ? { unrecorded } : {}) };
        });
    } catch (e) { console.warn('[AutoClip] backfill state not written:', e.message); }
    const why = Object.entries(rejected).map(([reason, ids]) => `${ids.length} ${reason.replace(/_/g, ' ')} (VOD ${ids.join(', ')})`).join(', ');
    if (made || newSkip.length) console.log(`[AutoClip] Historical backfill: ${made} clip(s) added, ${newSkip.length} VOD(s) skipped${why ? `: ${why}` : ''}`);
    return made;
}

/**
 * Cut a clip around a moment the AI-moments pipeline already chose for a finished VOD.
 * @param {object} o { vod (row w/ user_id, stream_id, vod_id/id), offset, title, desc, speech, evidence, archival, source, outcome }
 *   `outcome`, when given, is filled with why no clip was cut: { reason: 'weak' | 'duplicate' | 'explicit' | 'protected'
 *   | 'unsupported' | 'archive_taken' | 'opted_out' | 'cut_failed', … } (the backfill run reports each reason on its own).
 *
 * The moment is scored before anything is cut (item 151, C08), by the same clip-score.js as the live cutter: `evidence`
 * (ai-moments-job's evidenceAt) is the chat bucket at the moment against the stream's average, the people in it, the
 * sounds and the words near it, and who picked it. A thin moment is not cut ("no clip beats a bad clip"), one that
 * clears the keep bar is unlisted, and only a reacted moment (12+ messages from 3+ people) can be public. A moment with
 * no evidence at all is not cut. The log keeps the score, bucket, picker and policy, so Bench and the audits can tell
 * this policy from the one before.
 */
const VOD_POLICY = Object.freeze({ selector: 'vod-moment', version: '2026-11-03' });
function rateVodMoment(evidence) {
    if (!evidence || typeof evidence !== 'object') return { verdict: 'skip', score: 0, bucket: 'A', reasons: ['no evidence was gathered for the moment'] };
    const sp = evidence.spike || {};
    return clipScore.score({
        spike: { peak: Number(sp.peak) || 0, avg: Number(sp.avg) || 0 },
        chatters: evidence.chatters == null ? null : Number(evidence.chatters),
        sounds: Array.isArray(evidence.sounds) ? evidence.sounds : [],
        speechWords: Number(evidence.speechWords) || 0,
        // The AI's pick counts as its yes; a pick from the signals alone has no AI opinion (both bars rise).
        ai: { clip: evidence.picked_by === 'ai' ? true : null },
    });
}
function _sceneSig(text) {
    return dedupe.shortSignature(text, 5);
}
// True if a recent auto-clip is basically the same as (vod, offset, scene) we're about to cut —
// same VOD spot, or a near-identical scene signature (same streamer's repeated intro/setup). What
// was said is part of the comparison, so a static camera with a new conversation is not a repeat.
async function _isDuplicateAutoClip(vod, offset, desc, title, speech) {
    try {
        const vId = vod.vod_id || vod.id;
        const why = await registry.usedReason({ vod_id: vId, stream_id: vod.stream_id, offset: Math.floor(offset), desc: desc || title, speech });
        if (why) { console.log(`[AutoClip] VOD ${vId}: ${why}`); return true; }
    } catch { /* */ }
    return false;
}

/**
 * The verifier (item 151, C09; OpenVibe.AI live.moments.verify): before an AI clip is public, its title and
 * description are checked against the minute around the moment. → 'supported' | 'unsupported' | 'unsure' | 'failed'.
 * Only "supported" is a yes: a check that fails or cannot tell keeps the clip unlisted.
 */
async function _verifyMoment({ vod, offset, title, desc, lines, evidence }) {
    try {
        if (!await ai.bulkWithinBudget()) return { verdict: 'failed', why: 'over the bulk AI budget' };
        const l = lines || {};
        const sp = (evidence && evidence.spike) || {};
        const out = await aiService.structured('live.moments.verify', {
            title: String(vod.title || '').slice(0, 200), clip_title: String(title || '').slice(0, 200), clip_desc: String(desc || '').slice(0, 800),
            t: Math.max(0, Number(offset) || 0),
            timeline: (l.timeline || []).slice(0, 60), transcript: (l.transcript || []).slice(0, 120), sounds: (l.sounds || []).slice(0, 60),
            chat: { peak: Math.max(0, Number(sp.peak) || 0), avg: Math.max(0, Number(sp.avg) || 0), people: Math.max(0, Number(evidence && evidence.chatters) || 0) },
        }, { target: { service: 'live', type: 'vod', id: String(vod.vod_id || vod.id) }, meter: { kind: 'moment_verify', role: 'legacy', ownerUserId: vod.user_id } });
        if (!out || !['supported', 'unsupported', 'unsure'].includes(out.verdict)) return { verdict: 'failed', why: 'no answer' };
        return out;
    } catch (e) { return { verdict: 'failed', why: String(e && e.message || e).slice(0, 120) }; }
}

async function clipVodMoment(o) {
    let archiveHeld = false;
    const out = o && o.outcome && typeof o.outcome === 'object' ? o.outcome : {};
    const no = (reason, extra) => { Object.assign(out, { reason }, extra); return null; };
    out.reason = 'cut_failed';
    try {
        const { vod, offset, title, desc, speech, archival, evidence } = o || {};
        if (!vod || !(offset >= 0)) return null;
        if (!await _derivationOn(vod.user_id)) return no('opted_out');   // the channel turned AI Moments off
        const rated = rateVodMoment(evidence);
        if (rated.verdict === 'skip') {
            console.log(`[AutoClip] VOD ${vod.vod_id || vod.id} @${Math.round(offset)}s not cut — score ${rated.score}: ${(rated.reasons || []).slice(-2).join('; ') || 'below the bar'}`);
            return no('weak', { score: rated.score });
        }
        if (require('./explicit').isExplicit(desc, title)) {     // never a clip of sexual content (server/ai/explicit.js)
            console.log(`[AutoClip] skip VOD ${vod.vod_id || vod.id} — the AI describes the moment as sexual content`);
            return no('explicit');
        }
        if (await _isDuplicateAutoClip(vod, offset, desc, title, speech)) {
            console.log(`[AutoClip] skip VOD ${vod.vod_id || vod.id} — duplicate/near-identical auto-clip already exists`);
            return no('duplicate', { score: rated.score });
        }
        const vodId = vod.vod_id || vod.id;
        // Never more visible than the recording (C16); a protected recording is never cut. Media would otherwise make
        // the clip public whatever the recording is.
        const publication = require('./clip-publication');
        if (!publication.mayCut(vodId)) { console.log(`[AutoClip] VOD ${vodId}: protected, not cut`); return no('protected'); }
        // Public only when the verifier backs the title and description (C09); an unbacked claim is not cut at all.
        let wanted = rated.verdict === 'public' ? 'public' : 'unlisted';
        let verified = null;
        if (wanted === 'public') {
            verified = await _verifyMoment({ vod, offset, title, desc, lines: o.lines, evidence });
            if (verified.verdict === 'unsupported') {
                console.log(`[AutoClip] VOD ${vodId} @${Math.round(offset)}s not cut — the title or description is not backed by the moment${verified.unsupported && verified.unsupported.length ? ` (${verified.unsupported.slice(0, 2).join('; ')})` : ''}`);
                return no('unsupported');
            }
            if (verified.verdict !== 'supported') wanted = 'unlisted';
        }
        const visibility = publication.visibilityFor({ vodVisibility: await publication.vodVisibility(vod), wanted });
        // Start and end on sentences (server/ai/clip-trim.js), as a live clip does: the rows near the moment are in the
        // VOD's own time. Without speech near it the fixed window stands (11-03: VOD clips always used it, so they
        // began and ended mid-sentence).
        const duration = Number(vod.duration_seconds ?? vod.duration) || 0;
        const cut = clipTrim.trim({ moment: offset, segments: Array.isArray(o.segments) ? o.segments : [], pre: CLIP_PRE, post: CLIP_POST, limit: duration > 1 ? duration - 0.5 : Infinity });
        const start = Math.max(0, Math.floor(cut.start * 10) / 10);
        const end = Math.max(start + 1, Math.round(cut.end * 10) / 10);
        // One archive clip per UTC day is shared with the AI moments job. Both may pass the pool
        // gate before either writes auto_clip_log, so claim the slot atomically before cutting and
        // give it back if no clip results.
        if (archival) {
            if (!clipPolicy.reserveArchive(await _clipLog(), Date.now())) {
                console.log(`[AutoClip] VOD ${vodId}: today's archival clip is already taken`);
                return no('archive_taken');
            }
            archiveHeld = true;
        }
        const clip = await media.createClip({
            vod_id: vodId, start_s: start, end_s: end,
            title: title || 'Standout Moment', user_id: vod.user_id,
            stream_id: vod.stream_id || undefined, auto_generated: true, description: desc || '',
            visibility,
        });
        if (clip) {
            out.reason = null;
            archiveHeld = false;   // the clip exists: keep the day reserved even if the log write fails
            const sp = (evidence && evidence.spike) || {};
            await _logClip({ stream_id: vod.stream_id || null, vod_id: vodId, start_time: start, title: title || 'Standout Moment', clip_id: clip.id, dedup: !!clip.deduplicated || undefined, desc: desc || '', speech, archival: archival || undefined, sig: _sceneSig(desc || title),
                score: rated.score, visibility: wanted, bucket: rated.bucket, peak: Number(sp.peak) || 0, chatters: evidence.chatters == null ? undefined : evidence.chatters,
                picked_by: evidence.picked_by || undefined, policy: VOD_POLICY, verified: verified ? verified.verdict : undefined });
            // Counted only once Media confirms a ready, public clip: here for a clip ready at once (or whose clip.ready came
            // before this log entry: Media is read again), else on clip.ready (ai-activity.js).
            await aiActivity.settleAiCut({ clip, requested: visibility });
            console.log(`[AutoClip] VOD ${vodId} @${Math.round(offset)}s cut (${evidence.picked_by || 'signals'}) — score ${rated.score}, verdict ${wanted}${verified ? ` (check: ${verified.verdict})` : ''}, bucket ${rated.bucket}${cut.snapped ? ', on sentences' : ''}`);
        }
        return clip || null;
    } catch { return null; }
    finally { if (archiveHeld) clipPolicy.releaseArchive(); }
}

// ── Tell Media which clips the AI cut ────────────────────────────────────────────────────
// Media dropped the auto_generated flag Live sent with every auto-clip until it learned to keep it,
// so those clips were listed as people's clips (the Content feed shows people's work only; the
// AI's goes to Moments). This log names every auto-clip Live made; each one is marked in Media
// once (PUT /clips/:id { auto_generated }, app authority) and remembered, so the next run only
// asks about new ones. A Media that answers without the flag has not been upgraded yet: stop and
// try again on the next run. A clip Media no longer has is done.
const FLAG_SYNC_SETTING = 'auto_clip_flags_synced';
const FLAG_SYNC_INTERVAL_MS = 6 * 60 * 60 * 1000;
async function syncAutoClipFlags({ max = 400 } = {}) {
    let done = new Set();
    try { const d = JSON.parse(await db.getState(FLAG_SYNC_SETTING) || '[]'); if (Array.isArray(d)) done = new Set(d.map(String)); } catch { /* */ }
    const ids = [...new Set((await _clipLog()).filter((e) => e && !e.dedup).map((e) => e.clip_id).filter((id) => id != null && /^\d+$/.test(String(id))).map(String))]
        .filter((id) => !done.has(id)).slice(0, max);
    let marked = 0, gone = 0, pending = 0, skipped = 0;
    for (const id of ids) {
        try {
            // The job cuts in the streamer's name. A clip under anyone else is one Media returned as a
            // duplicate of a person's clip before the log said so: never relabel a person's work.
            const cur = await media.getClip(id, { timeoutMs: 10_000 });
            if (cur && cur.auto_generated === true) { done.add(id); marked++; continue; }
            if (!cur || (cur.channel_user_id != null && String(cur.user_id) !== String(cur.channel_user_id))) { done.add(id); skipped++; continue; }
            const out = await media.updateClip(id, { auto_generated: true }, { timeoutMs: 10_000 });
            const clip = (out && out.clip) || out;
            if (!clip || clip.auto_generated !== true) { pending = ids.length - marked - gone - skipped; break; }   // Media not upgraded yet
            done.add(id); marked++;
        } catch (e) {
            if (e && (e.status === 404 || e.status === 410)) { done.add(id); gone++; continue; }
            pending = ids.length - marked - gone - skipped;
            break;   // Media down or refusing: the rest wait for the next run
        }
    }
    try { await db.setState(FLAG_SYNC_SETTING, JSON.stringify([...done].slice(-2000))); } catch { /* */ }
    if (marked || gone || skipped) console.log(`[AutoClip] Marked ${marked} auto-clip(s) as AI-made in Media${gone ? `, ${gone} no longer there` : ''}${skipped ? `, ${skipped} left as a person's clip` : ''}${pending ? `, ${pending} left for the next run` : ''}`);
    return { marked, gone, skipped, pending };
}

let _backfillTimer = null;
let _flagTimer = null;
function start() {
    if (_timer) return;
    _timer = setInterval(() => { _tick().catch(() => {}); }, CHECK_INTERVAL_MS);
    // Historical VOD backfill: schedule is persistent (due-ness from the DB-stored
    // auto_clip_backfill.updated_at), so deploys/restarts never reset it. Re-check every 5m +
    // shortly after boot so a due run resumes promptly.
    // Single-flight: the due marker is written at the END of a run, so a run longer than the 5 min
    // re-check used to be joined by a second one over the same VODs (double AI + ffmpeg, duplicate
    // clips). Jittered so it does not start in lockstep with every other boot-time job.
    _backfillTimer = require('../utils/jobs').every('auto-clip-vod-backfill', 5 * 60 * 1000, () => backfillVodClips(), { initialDelayMs: 30 * 1000, jitterMs: 30 * 1000 });
    _flagTimer = require('../utils/jobs').every('auto-clip-flag-sync', FLAG_SYNC_INTERVAL_MS, () => syncAutoClipFlags(), { initialDelayMs: 90 * 1000, jitterMs: 60 * 1000 });
    // Once a day, the AI's old clips no person ever opened leave the lists (unlisted, never deleted).
    require('./auto-clip-sweep').start();
    // Once a day (LIVE_CLIP_EVAL=on), recordings with both an AI clip and a person's go to Bench for a blind vote.
    require('./clip-evaluation').start();
    console.log('[AutoClip] Live auto-clip job started (selective chat-spike + AI agreement, cuts via OpenVibe.Media) + persistent VOD backfill');
}
function stop() {
    if (_timer) { clearInterval(_timer); _timer = null; }
    if (_backfillTimer) { _backfillTimer(); _backfillTimer = null; }
    if (_flagTimer) { _flagTimer(); _flagTimer = null; }
    require('./auto-clip-sweep').stop();
    require('./clip-evaluation').stop();
}

module.exports = { start, stop, clipVodMoment, backfillVodClips, syncAutoClipFlags, _tick, _internals: { checkLiveStream: _checkLiveStream, backfillPool: _backfillPool, rateVodMoment, highlightMomentAt: _highlightMomentAt, highlightBucketFresh: _highlightBucketFresh, pendingHighlight: (streamId) => _pendingHighlights.get(String(streamId)) || null, clearPendingHighlight: (streamId) => _pendingHighlights.delete(String(streamId)), VOD_POLICY, BACKFILL_RUNS_KEPT, BACKFILL_RUNS_SETTING } };

// CLI: force a historical backfill batch, e.g. `node server/ai/auto-clip-job.js --backfill --limit=4`
if (require.main === module) {
    const argv = process.argv.slice(2);
    const num = (name, def) => { const a = argv.find(x => x.startsWith(`--${name}=`)); return a ? parseInt(a.split('=')[1], 10) : def; };
    if (argv.includes('--backfill')) {
        const limit = num('limit', 4);
        console.log(`[AutoClip] Manual backfill (limit ${limit})…`);
        db.initDb({ script: true }).then(() => backfillVodClips({ limit, force: true }))
            .then((n) => { console.log(`[AutoClip] Manual backfill done — ${n} clip(s) created.`); process.exit(0); })
            .catch((e) => { console.error('[AutoClip] Manual backfill failed:', e); process.exit(1); });
    } else {
        console.log('Usage: node server/ai/auto-clip-job.js --backfill [--limit=N]');
        process.exit(0);
    }
}
