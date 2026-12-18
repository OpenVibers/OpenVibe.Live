'use strict';

// Finished Media recordings are analysed as one OpenVibe.AI workflow run. This
// module never decodes media on Live; the signed URL also works for private items.
const db = require('../db/database');
const media = require('../media-client');
const aiService = require('./ai-service');
const { inVodTime, clockMapping } = require('../media-proxy/vod-time');

const inFlight = new Set();
let failures = 0;
let failureCounter = null;

function enabled() { return String(process.env.LIVE_MEDIA_ANALYSIS || 'local').toLowerCase() === 'ai'; }
function registerMetrics(registry) {
    if (registry && typeof registry.counter === 'function') {
        failureCounter = registry.counter({ name: 'live_media_analysis_retry_total', help: 'Finished media analyses deferred after an OpenVibe.AI failure', labelNames: ['kind'] });
    }
}
function retryMinutes(attempt) { return Math.min(360, 2 ** Math.min(8, Math.max(0, attempt - 1))); }

async function source(kind, item) {
    const signed = await media.signedMediaUrl(kind, item.id, 6 * 3600).catch(() => null);
    if (signed && signed.url) return signed.url;
    const meta = kind === 'vod' ? await media.getVod(item.id).catch(() => null) : await media.getClip(item.id).catch(() => null);
    if (meta && meta.playback_url) return media.publicUrl(meta.playback_url);
    return kind === 'vod' ? media.vodPlaybackUrl(item.id) : media.clipUrl(item.id);
}

const MAX_SOURCE_TRACK_CHARS = 200000;   // AI's /v1/audio/translate total cap
const MAX_CAPTION_PUBLISH_ATTEMPTS = 5;

/**
 * The authoritative Media object id for a vod/clip (M33 Review 7): Media's vod/clip views
 * deliberately carry no object_id, so resolve it through the objects API by legacy ref
 * (legacy:<app>:<kind>:<id> — the same refs Live builds elsewhere). An item that already
 * carries object_id (local rows) needs no lookup.
 */
async function resolveObjectId(kind, item) {
    if (item && typeof item.object_id === 'string' && item.object_id) return item.object_id;
    if (!item || item.id == null) return null;
    try {
        const obj = await media.getObjectV2(`legacy:${media.MEDIA_APP_ID}:${kind}:${item.id}`);
        const id = obj && (obj.id || obj.object_id);
        return typeof id === 'string' && id.startsWith('med_') ? id : null;
    } catch { return null; }
}

/**
 * Publish the just-stored transcript as the object's source captions track in OpenVibe.AI
 * (M33): Media serves it (and, later, translations of it) from AI's track store, so the
 * watch page can advertise real caption languages. Returns 'done' | 'retry' | 'skip':
 * transient failures (unreachable, 429, 5xx, an unresolvable id) are worth the persisted
 * bounded retry in recordCaptionPublish; permanent ones (bad language, over-cap, 4xx
 * refusal) are not. The transcript already landed in Live's own state either way, so no
 * outcome may fail the analysis. The owning-app service authority for this write is
 * AI #917's pipelineTrack rule.
 */
async function publishSourceCaptions(kind, item, segments, language, proof = null, verifyItem = undefined) {
    if (!aiService.enabled()) return 'skip';
    const lang = String(language || '').trim();
    if (lang.toLowerCase() === 'auto' || !/^[a-z]{2,3}(-[A-Za-z0-9]{2,8})?$/.test(lang)) return 'skip';
    const segs = (segments || [])
        .filter((x) => x && Number.isFinite(Number(x.start)) && Number.isFinite(Number(x.end)) && Number(x.end) > Number(x.start) && String(x.text || '').trim())
        .map((x) => ({ from: Number(x.start), to: Number(x.end), text: String(x.text) }));
    if (!segs.length) return 'skip';
    const total = segs.reduce((n, x) => n + x.text.length, 0);
    if (total > MAX_SOURCE_TRACK_CHARS) {
        console.warn(`[AI media] ${kind} ${item && item.id}: source captions track skipped (${total} chars over AI's registration cap)`);
        return 'skip';
    }
    const objectId = await resolveObjectId(kind, item);
    if (!objectId) return item && item.id != null ? 'retry' : 'skip';
    const r = await aiService.postAudioRoute('/v1/audio/translate', { object_id: objectId, lang, source_lang: lang, segments: segs, ...stampFor(proof, kind, verifyItem !== undefined ? verifyItem : item, objectId) }).catch(() => ({ status: 0 }));
    const status = (r && r.status) || 0;
    if (status === 200 || status === 201 || status === 202) return 'done';
    if (status === 0 || status === 429 || status >= 500) return 'retry';
    console.warn(`[AI media] ${kind} ${item.id}: source captions registration refused (${status}); not retrying`);
    return 'skip';
}

/** Persist the registration outcome (Review 7): transient failures schedule a bounded,
 *  backed-off retry the backfill sweep re-attempts WITHOUT rerunning transcription;
 *  success/permanent outcomes clear it. Bookkeeping never throws into the analysis. */
const MAX_DESCRIPTION_EVENTS = 5000;   // AI's /v1/audio/descriptions events cap

// Generation proof (#692 step 5): a stamp is only ever sent bound to the snapshot
// the analysis actually ran on. Before analysis, capture together: the verified
// Media object id, the byte-source identity (kind+id+object), the clock mapping
// identity (a clip's exact window; a recording's parts or stream), and the
// snapshot's source_revision when it carries a valid one. A registration stamps
// only when a fresh read still matches that proof (object + clock; a DIFFERENT
// valid stamp on the fresh read is a mismatch too); anything missing or changed
// publishes unstamped -- AI stores it unstamped and the reader withholds, never a
// wrong-source proof. The proof is carried in-module across the persisted publish
// retries; a restart loses it, which fails closed (unstamped), never open. The
// production paths (backfill/finalize) pass raw Media metadata, which carries no
// stamp today, so their registrations stay unstamped until a producer snapshot
// (Live #1536's detail stamp) is the thing being analysed.
const REV_RE = /^[0-9a-f]{64}$/;
const proofs = new Map();   // `${kind}:${id}` -> captured proof, bounded in rememberProof
function validRevision(v) { return typeof v === 'string' && REV_RE.test(v) ? v : null; }
function clockIdentity(kind, item) {
    if (!item) return null;
    if (kind === 'clip') {
        const vodId = Number(item.vod_id), start = Number(item.start_time), end = Number(item.end_time);
        return Number.isFinite(vodId) && vodId > 0 && Number.isFinite(start) && Number.isFinite(end) && end > start
            ? `clip:${vodId}:${start}:${end}` : null;
    }
    const parts = item.recording && Array.isArray(item.recording.parts) ? item.recording.parts : null;
    if (parts && parts.length) {
        return 'parts:' + parts.map((p) => [p && p.stream_offset_sec, p && p.start_sec, p && p.duration_sec].map((n) => Number(n)).join(',')).join(';');
    }
    const streamId = Number(item.stream_id);
    return Number.isFinite(streamId) && streamId > 0 ? `stream:${streamId}` : `vod:${item.id}`;
}
async function captureProof(kind, item) {
    const objectId = await resolveObjectId(kind, item).catch(() => null);
    return { kind, id: item && item.id, objectId: objectId || null, clock: clockIdentity(kind, item), revision: validRevision(item && item.source_revision) };
}
function rememberProof(proof) {
    if (!proof || proof.id == null) return;
    const key = `${proof.kind}:${proof.id}`;
    proofs.delete(key);
    proofs.set(key, proof);
    while (proofs.size > 1000) proofs.delete(proofs.keys().next().value);
}
function stampFor(proof, kind, item, objectId) {
    if (!proof || !proof.revision || proof.kind !== kind || String(item && item.id) !== String(proof.id)) return {};
    if (!proof.objectId || !objectId || objectId !== proof.objectId) return {};
    if (!proof.clock || clockIdentity(kind, item) !== proof.clock) return {};
    const itemRev = validRevision(item && item.source_revision);
    if (itemRev && itemRev !== proof.revision) return {};
    return { source_revision: proof.revision };
}

/**
 * Register the VOD's sound events as its descriptions track in OpenVibe.AI (M34): the
 * timeline's classifier events (stream time), mapped into the VOD's own time, capped at
 * AI's events limit by confidence. Media merges the stored cues into the captions track
 * it serves. VODs only — a clip's window into the stream timeline is a later refinement.
 * Same outcome vocabulary as publishSourceCaptions.
 */
async function publishDescriptions(kind, item, lang, proof = null, verifyItem = undefined) {
    if (kind !== 'vod' || !item || !item.stream_id || !aiService.enabled()) return 'skip';
    let events = [];
    try { events = await db.getTimeline(item.stream_id, { kind: 'sound', limit: 20000, strict: true }) || []; } catch { return 'retry'; }
    const shaped = events
        .filter((e) => e && Number.isFinite(Number(e.start_sec)) && String(e.label || '').trim())
        .map((e) => ({ start: Number(e.start_sec), end: Number(e.end_sec ?? e.start_sec), label: String(e.label), confidence: Number(e.confidence) || 0 }));
    if (!shaped.length) return 'skip';
    // Never publish raw stream times (Review 8): without a verified mapping this is a
    // retry — the bounded sweep re-attempts once history/recording metadata lands. ONE
    // resolution verifies and maps (22:21): two reads could straddle a finalized recording
    // and publish stream times verified against a different parts list.
    let mapping = null;
    try { mapping = await clockMapping(item); } catch { mapping = null; }
    if (!mapping) return 'retry';
    let mapped;
    try { mapped = await inVodTime(item, shaped, 'start', { round: false, mapping }); } catch { return 'retry'; }
    // Cap AFTER the recording filter: inVodTime already dropped gap/outside cues, so the
    // confidence cap spends only on events that will actually publish.
    const evts = mapped
        .sort((a, b) => (Number(b.confidence) || 0) - (Number(a.confidence) || 0))
        .slice(0, MAX_DESCRIPTION_EVENTS)
        .sort((a, b) => Number(a.start) - Number(b.start))
        .map((e) => ({ start_sec: Number(e.start), end_sec: Number(e.end ?? e.start), label: e.label, confidence: e.confidence }));
    if (!evts.length) return 'skip';
    const objectId = await resolveObjectId(kind, item);
    if (!objectId) return 'retry';
    const duration = Number(item.duration_seconds) || evts.reduce((m, e) => Math.max(m, e.end_sec), 0);
    const r = await aiService.postAudioRoute('/v1/audio/descriptions', { object_id: objectId, lang, duration, events: evts, ...stampFor(proof, kind, verifyItem !== undefined ? verifyItem : item, objectId) }).catch(() => ({ status: 0 }));
    const status = (r && r.status) || 0;
    if (status === 200 || status === 201 || status === 202) return 'done';
    if (status === 0 || status === 429 || status >= 500) return 'retry';
    console.warn(`[AI media] ${kind} ${item.id}: descriptions registration refused (${status}); not retrying`);
    return 'skip';
}

/** Both pipeline tracks (captions + descriptions, M33+M34) under one persisted outcome:
 *  a transient failure of either schedules the bounded retry (both re-register
 *  idempotently); a permanent skip of one does not block the other's landed state. */
async function publishTracks(kind, item, segments, language, proof = null, verifyItem = undefined) {
    const captions = await publishSourceCaptions(kind, item, segments, language, proof, verifyItem);
    const lang = String(language || '').trim();
    const descriptions = await publishDescriptions(kind, item, lang, proof, verifyItem).catch(() => 'skip');
    if (captions === 'retry' || descriptions === 'retry') return 'retry';
    if (captions === 'done' || descriptions === 'done') return 'done';
    return 'skip';
}

async function recordCaptionPublish(kind, id, outcome, lang) {
    try {
        if (outcome === 'retry') {
            const bump = kind === 'vod' ? db.bumpVodCaptionPublish : db.bumpClipCaptionPublish;
            const attempts = await bump(id, 15, lang);
            if (attempts >= MAX_CAPTION_PUBLISH_ATTEMPTS) {
                const clear = kind === 'vod' ? db.clearVodCaptionPublish : db.clearClipCaptionPublish;
                await clear(id, lang);
                console.warn(`[AI media] ${kind} ${id}: source captions registration gave up after ${attempts} attempts`);
            }
            return;
        }
        const clear = kind === 'vod' ? db.clearVodCaptionPublish : db.clearClipCaptionPublish;
        await clear(id, lang);
    } catch { /* bookkeeping must never fail the analysis */ }
}

/** The sweep's registration-only retries: due publishes re-attempted from the stored
 *  transcript (bounded 2 per tick), never a re-transcription. */
async function publishDueRetries(kind) {
    if (!aiService.enabled()) return 0;
    const rows = await db.getMediaCaptionPublishDue(kind, 2).catch(() => []);
    let tried = 0;
    for (const row of rows || []) {
        let segments = [];
        try { segments = JSON.parse(row.ai_transcript_json || '[]'); } catch { segments = []; }
        let dueItem = { id: row.id };
        let vodReadFailed = false;
        if (kind === 'vod') {
            try {
                // The FULL Media view: joined-recording metadata (recording.parts) must
                // survive the retry (Review 8) — a truncated item maps later parts wrong.
                const v = await media.getVod(row.id);
                if (v) dueItem = { ...v, id: row.id };
                else vodReadFailed = true;
            } catch { vodReadFailed = true; }
        }
        // The proof captured before the original analysis rides the retry (if this
        // process still holds it): the fresh dueItem is the verification read, so a
        // source changed since transcription publishes unstamped, never re-stamped
        // from the refreshed metadata.
        const proof = proofs.get(`${kind}:${row.id}`) || null;
        // Empty stored speech skips only the captions registration (22:21): descriptions
        // still owe their attempt on the same bounded retry.
        const tracksOutcome = Array.isArray(segments) && segments.length
            ? await publishTracks(kind, dueItem, segments, row.caption_publish_lang, proof, dueItem)
            : await publishDescriptions(kind, dueItem, row.caption_publish_lang, proof, dueItem).catch(() => 'retry');
        // Descriptions were never even attempted without the full Media view (21:53): a
        // captions success this round must not clear the owed retry.
        const outcome = vodReadFailed ? 'retry' : tracksOutcome;
        await recordCaptionPublish(kind, row.id, outcome, row.caption_publish_lang);
        if (outcome !== 'retry') proofs.delete(`${kind}:${row.id}`);
        tried++;
    }
    return tried;
}

async function analyze(kind, item) {
    if (!item || !item.id || !['vod', 'clip'].includes(kind)) return null;
    const key = `${kind}:${item.id}`;
    if (inFlight.has(key)) return null;
    inFlight.add(key);
    const bump = kind === 'vod' ? db.bumpVodTranscriptAttempt : db.bumpClipTranscriptAttempt;
    const status = kind === 'vod' ? db.setVodTranscriptStatus : db.setClipTranscriptStatus;
    // A clip trimmed while this ran: its clip.ready cleared the state and moved the attempt on (db.setClipAiWindow), and
    // it gets an analysis of its own. This one describes the old window, so it stores nothing, not even a retry.
    let attemptNo = null;
    const superseded = async () => kind === 'clip' && attemptNo != null
        && (Number((await db.getClipAiState(item.id) || {}).transcript_attempts) || 0) !== attemptNo;
    try {
        const state = kind === 'vod' ? await db.getVodAiState(item.id) : await db.getClipAiState(item.id);
        // One AI run per attempt: a retry after a failure starts a new run, while a run still going when the poll
        // budget ends is re-joined later by the same key (never a second analysis of the same recording at once).
        attemptNo = Number(state && state.transcript_attempts) || 0;
        // Capture the generation proof BEFORE the run transcribes anything (#692):
        // verified object, byte source, clock mapping and revision as one snapshot.
        const proof = await captureProof(kind, item);
        rememberProof(proof);
        const mediaUrl = await source(kind, item);
        if (!mediaUrl) throw new Error('Media did not provide a readable URL');
        // The channel's language (C11): AI hears a Japanese recording as Japanese.
        const language = await require('./transcribe').speechLanguage(item.user_id, { local: false });
        const run = await aiService.run('media.analyze', { media_url: mediaUrl, language, allow_paid: false }, {
            target: { service: 'live', type: kind, id: String(item.id) },
            attribution: aiService.ownerRef(item.user_id),
            idempotencyKey: `live.media.analyze:${kind}:${item.id}:${attemptNo}`,
            // Up to a minute (a clip is usually done by then), never a poll loop: a longer analysis is re-joined
            // in 15 minutes by its key, so the backfill loop is never held for the length of a recording.
            waitMs: Math.max(0, Number(process.env.LIVE_MEDIA_ANALYSIS_WAIT_MS ?? 60000) || 0), pollMs: 0,
        });
        if (run && (run.status === 'queued' || run.status === 'running')) {
            if (!await superseded()) await status(item.id, 'retry', 'OpenVibe.AI is still analysing it', 15);
            return null;
        }
        const out = aiService.usable(run);
        if (!out || !out.overview || typeof out.overview.text !== 'string' || !out.overview.text.trim() || !out.transcript || !Array.isArray(out.transcript.segments)) {
            throw new Error((run && run.error && (run.error.code || run.error.detail)) || (run && run.status) || 'no usable media.analyze result');
        }
        if (await superseded()) return null;
        // The state setters derive ai_overview_short and store segments in the
        // existing [{start,end,text}] JSON format. AI signals/highlights have no
        // corresponding state columns; keep all other Live state untouched.
        const overview = out.overview.text.trim();
        const segments = out.transcript.segments.map(g => ({ start: g.start, end: g.end, text: g.text }));
        // An overview Live already has (a model's, or a person's edit) is kept: AI's fills only a missing one.
        if (!state || !String(state.ai_overview || '').trim()) {
            if (kind === 'vod') await db.setVodAiOverview(item.id, overview);
            else {
                await db.setClipAiOverview(item.id, { overview });
                await require('./explicit').guardAutoClip(item, overview);
                require('./clip-title').soon(item.id);
            }
        }
        const partialSpeech = Array.isArray(out.gaps) && out.gaps.some(g => /^Speech-to-text failed/i.test(String(g)));
        if (out.transcript.available && !partialSpeech) {
            const hasSpeech = !!(segments.length || String(out.transcript.text || '').trim());
            if (hasSpeech || !state || !state.ai_transcript_json) {
                if (kind === 'vod') await db.setVodTranscript(item.id, out.transcript.text || ' ', segments);
                else await db.setClipTranscript(item.id, out.transcript.text || ' ', segments);
            }
            // Tracks publish whenever the transcript landed (22:21): captions skip on empty
            // speech internally, but descriptions still owe their attempt -- gating on
            // hasSpeech used to lose the descriptions retry entirely on a silent replay.
            // Re-read the metadata the proof is checked against: a source replaced
            // while the run transcribed publishes unstamped, never under the old
            // stamp. An unreadable re-read verifies nothing (empty item -> no stamp).
            let verifyItem = {};
            try {
                const fresh = kind === 'vod' ? await media.getVod(item.id) : await media.getClip(item.id);
                if (fresh) verifyItem = { ...fresh, id: item.id };
            } catch { /* keep the empty verification item: unstamped */ }
            const publishOutcome = await publishTracks(kind, item, segments, out.transcript.language, proof, verifyItem);
            await recordCaptionPublish(kind, item.id, publishOutcome, out.transcript.language);
            if (publishOutcome !== 'retry') proofs.delete(`${kind}:${item.id}`);
            await status(item.id, hasSpeech || (state && state.ai_transcript_json) ? 'done' : 'empty');
        } else if (out.streams && out.streams.audio === false) {
            if (!state || !state.ai_transcript_json) {
                if (kind === 'vod') await db.setVodTranscript(item.id, ' ', []);
                else await db.setClipTranscript(item.id, ' ', []);
            }
            await status(item.id, state && state.ai_transcript_json ? 'done' : 'empty', 'no audio stream');
        } else if (!state || !state.ai_transcript_json) {
            const attempt = await bump(item.id);
            await status(item.id, 'retry', partialSpeech ? 'AI speech-to-text incomplete' : 'AI speech-to-text unavailable', retryMinutes(attempt));
        }
        return out;
    } catch (e) {
        if (await superseded().catch(() => false)) return null;
        const attempt = await bump(item.id);
        await status(item.id, 'retry', e.message, retryMinutes(attempt));
        failures++;
        if (failureCounter) failureCounter.inc({ kind });
        console.warn(`[AI media] ${kind} ${item.id}: ${e.message}; retry in ${retryMinutes(attempt)} min`);
        return null;
    } finally {
        inFlight.delete(key);
    }
}

module.exports = { enabled, analyze, publishSourceCaptions, publishDescriptions, publishTracks, recordCaptionPublish, publishDueRetries, resolveObjectId, registerMetrics, stats: () => ({ failures }) };
