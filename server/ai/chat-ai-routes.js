/**
 * chat-ai-routes.js — Live's /api/chat-ai reads.
 *
 * The chat-AI summaries (global, anon, relay, the global timeline) are OpenVibe.Chat's with the six chat
 * tables (roadmap T3): Chat serves them at /api/chat/ai/*. What stays here is Live's own work, which
 * folds Chat's chatter insight in where it needs it (server/chat/insight-client.js):
 *   GET /api/chat-ai/user/:id                → { insight (Chat's), streamer (Live's overview + stream memories), user }
 *   GET /api/chat-ai/timeline/:username      → a channel's AI timeline: the streamer overview, every session's AI
 *                                              overview and VOD moments, the chatter insight and a combined overview
 *   GET /api/chat-ai/live-captions/:username → the newest speech rows of the current live stream
 *   GET /api/chat-ai/vod-transcripts?ids=…   → transcripts for a set of Media VOD ids
 *   GET /api/chat-ai/transcript/:streamId    → the full transcript of a stream
 * Read-only.
 */
'use strict';

const express = require('express');
const hiddenStreams = require('../media-proxy/hidden-streams');
const router = express.Router();
const db = require('../db/database');
const insights = require('../chat/insight-client');
const { optionalAuthReadOnly } = require('../auth/auth');
const liveCaptions = require('./live-captions');

router.get('/user/:id', async (req, res) => {
    try {
        const uid = parseInt(req.params.id, 10);
        if (!Number.isFinite(uid)) return res.status(400).json({ error: 'Invalid user id' });
        const user = db.getUserById ? await db.getUserById(uid) : null;
        const insight = await insights.getUser(uid);

        // If this user is a streamer with an AI overview, lead the popover with who they
        // are as a streamer (their overview + recent stream "memories" as context/timeline)
        // before the chat-behavior insight. None when they set their AI overview to hide, as their channel page.
        let streamer = null;
        try {
            const ov = await hiddenStreams.overviewShown(uid);
            if (ov && (ov.overview || ov.overview_short)) {
                // 8 was hardcoded, and duplicates meant a viewer saw ~4 distinct moments —
                // the "memories don't include everything" complaint. Allow a caller to ask
                // for more, and default high enough to read as a real timeline.
                const memLimit = Math.min(200, Math.max(1, parseInt(req.query.memories, 10) || 40));
                const shown = await hiddenStreams.forUser(uid);
                const mems = (shown.complete ? await db.getStreamMemoriesByUser(uid, memLimit, { without: shown.hidden }) : []).map(m => ({
                    description: db.publicMemoryText(m.description),
                    created_at: m.created_at,
                    stream_id: m.stream_id,
                    offset_seconds: m.offset_seconds,
                }));
                streamer = {
                    overview: ov.overview || null,
                    overview_short: ov.overview_short || null,
                    generated_at: ov.generated_at || null,
                    memories: mems,
                };
            }
        } catch { /* streamer context is best-effort */ }

        res.json({
            insight: insight || null,
            streamer,
            user: user ? { id: user.id, username: user.username, display_name: user.display_name } : null,
        });
    } catch (err) {
        res.status(500).json({ error: 'Failed to load user chat insight' });
    }
});

// A single "whole person" overview fusing who they are as a streamer + as a chatter.
// Non-blocking: returns the cached synthesis if fresh, otherwise returns a quick fallback
// NOW and regenerates the AI synthesis in the background for next time (≤1 cheap LLM call
// per user per day, only when the tab is viewed). Falls back to concatenation with no AI.
const _combinedBusy = new Set();
async function _combinedOverview(userId, streamerOv, chatIns) {
    const sOv = (streamerOv && (streamerOv.overview || streamerOv.overview_short)) || '';
    const cOv = (chatIns && (chatIns.overview_alltime || chatIns.overview_24h)) || '';
    if (!sOv && !cOv) return null;
    // Only one side → that's the whole story; no synthesis (and no AI cost) needed.
    if (!sOv || !cOv) return sOv || cOv;

    const key = `ai_whole_overview_${userId}`;
    // What the synthesis was made from, by content: two lengths matched an equal-length rewrite, and the synthesis of a
    // withdrawn overview was shown again (2026-12-23 review). A row keyed the old way never matches, so it is made again.
    const srcLen = 'sha256:' + require('crypto').createHash('sha256').update(sOv).update('\0').update(cOv).digest('hex');
    let cachedText = null, fresh = false, same = false;
    try {
        const raw = await db.getState(key);
        if (raw) { const j = JSON.parse(raw); cachedText = j.text ? String(j.text).replace(/^\s*(combined\s+overview|overview)\s*[:\-–]\s*/i, '').trim() : null; same = j.src === srcLen; fresh = same && (Date.now() - (j.generated_at || 0) < 24 * 60 * 60 * 1000); }
    } catch { /* rebuild */ }
    if (cachedText && fresh) return cachedText;

    // Regenerate in the background (best-effort) so the request never blocks on the LLM.
    const ai = require('./ai-analysis');
    if (!_combinedBusy.has(userId) && ai.isEnabled && await ai.isEnabled() && ai.bulkWithinBudget && await ai.bulkWithinBudget()) {
        _combinedBusy.add(userId);
        // The prompt is OpenVibe.AI's versioned template live.person.overview (WS-O task 2).
        Promise.resolve(require('./ai-service').structured('live.person.overview', { as_streamer: String(sOv).slice(0, 4000), as_chatter: String(cOv).slice(0, 4000) }, { meter: { kind: 'combined_overview', role: 'legacy', ownerUserId: userId } }))
            .then(async out => { const clean = out && out.overview ? String(out.overview).trim() : ''; if (clean) { try { await db.setState(key, JSON.stringify({ text: clean, generated_at: Date.now(), src: srcLen })); } catch { /* */ } } })
            .catch(() => { })
            .finally(() => _combinedBusy.delete(userId));
    }
    // The last synthesis while it was made from these same two texts, else a simple stitch: one made from an overview
    // that was withdrawn since is not shown again.
    return (same && cachedText) || `${sOv}\n\n${cOv}`;
}

// Background: give sessions SHORT, catchy AI titles (streamers reuse literal stream titles,
// and the raw overview is far too long for a title). Batches untitled sessions into one cheap
// LLM call, stores streams.ai_title, and busts the timeline cache so they appear next load.
const _titlingBusy = new Set();
async function _ensureSessionTitles(userId) {
    const ai = require('./ai-analysis');
    if (_titlingBusy.has(userId) || !(ai.isEnabled && await ai.isEnabled() && ai.bulkWithinBudget && await ai.bulkWithinBudget())) return;
    const pending = await db.getUntitledAiSessions(userId, 20);
    if (!pending.length) return;
    _titlingBusy.add(userId);
    // The prompt is OpenVibe.AI's versioned template live.stream.titles (WS-O task 2); Live sends the summaries.
    const summaries = pending.map(p => String(p.ai_overview_short || p.ai_overview || '').replace(/\s+/g, ' ').slice(0, 200) || '(no summary)');
    Promise.resolve(require('./ai-service').structured('live.stream.titles', { summaries }, { meter: { kind: 'session_titles', role: 'legacy', ownerUserId: userId } }))
        .then(async out => {
            if (!out || !Array.isArray(out.titles)) return;
            let touched = 0;
            for (const x of out.titles) {
                const p = pending[x.index];
                if (p && x.title) { await db.setStreamAiTitle(p.id, String(x.title).replace(/^["'\s]+|["'\s]+$/g, '').slice(0, 80)); touched++; }
            }
            if (touched) await db.clearAiTimelineCache(userId);
        })
        .catch(() => { })
        .finally(() => _titlingBusy.delete(userId));
}

// Full AI timeline for a streamer's channel page (streamer overview + every session's AI
// overview + memory moments with VOD timestamps). Lazily assembled + cached (15 min TTL),
// so it only rebuilds when the tab is actually opened and the cache is stale — no LLM cost.
router.get('/timeline/:username', async (req, res) => {
    try {
        const uname = String(req.params.username || '').trim();
        const user = await db.get('SELECT * FROM users WHERE lower(username) = lower(?)', [uname]);
        if (!user) return res.status(404).json({ error: 'Channel not found' });

        // Full timeline, cached 15 min. On a miss, each session's public VOD comes from OpenVibe.Media;
        // a timeline built while Media did not answer is served but not cached.
        let timeline = await db.readStreamerAiTimelineCache(user.id);
        if (!timeline) {
            const vods = await require('../media-proxy/lookups').publicVodIdsByStream(user.id);
            timeline = await db.buildStreamerAiTimeline(user.id, vods.byStream, { store: vods.complete });
        }
        // The kept timeline may be older than a recording's going private: what is hidden now leaves on every read.
        const shown = await hiddenStreams.forUser(user.id);
        const allSessions = shown.complete ? (timeline.sessions || []).filter((s) => !shown.hidden.has(Number(s.id))) : [];
        const offset = Math.max(0, parseInt(req.query.offset, 10) || 0);
        const limit = Math.min(30, Math.max(1, parseInt(req.query.limit, 10) || 12));
        const page = allSessions.slice(offset, offset + limit);

        // On the first page, also ship overview + a lightweight index of EVERY session
        // (no moment bodies) so the client can render a month-jump bar without the payload.
        const first = offset === 0;
        const index = first ? allSessions.map(s => ({
            id: s.id, title: s.title, vod_id: s.vod_id, memory_count: s.memory_count,
            when: s.started_at || s.created_at,
        })) : undefined;

        // First page also carries the CHATTER side (how they behave in chat) + a combined
        // "whole person" overview fusing streamer + chatter. Both are best-effort. The channel's chat
        // insight is the same one shape every Chat room answers (Chat's /api/v1/rooms/channel:<id>/insight).
        let chatInsight, combinedOverview, channelInsight, chatMemory, overview = null;
        if (first) {
            // The row overviewFor checked, not the timeline's copy: that is kept 15 minutes and may hold an overview
            // written again since, because it told of a stream that is hidden now.
            const ov = await hiddenStreams.overviewFor(user.id);
            overview = ov ? { overview: ov.overview, overview_short: ov.overview_short, generated_at: ov.generated_at } : null;
            chatInsight = await insights.getUser(user.id);
            channelInsight = await insights.getChannel(user.id);
            chatMemory = await insights.getPersonMemory(user.username);
            try { combinedOverview = await _combinedOverview(user.id, overview, chatInsight); } catch { combinedOverview = null; }
            try { await _ensureSessionTitles(user.id); } catch { /* background titling is best-effort */ }
        }

        res.json({
            username: user.username,
            display_name: user.display_name || user.username,
            overview: first ? overview : undefined,
            chatInsight,
            chatMemory,
            channelInsight,
            combinedOverview,
            sessionCount: allSessions.length,
            momentCount: allSessions.reduce((n, s) => n + (Array.isArray(s.memories) ? s.memories.length : 0), 0),
            generatedAt: timeline.generatedAt,
            index,
            sessions: page,
            offset, limit,
            hasMore: offset + limit < allSessions.length,
        });
    } catch (err) {
        res.status(500).json({ error: 'Failed to load AI timeline' });
    }
});

/**
 * Live captions feed for a channel: the newest speech rows of the current live stream, with
 * the English rendering for non-English streamers. Poll with ?after=<last id>.
 *   { language:{code,name,flag}, languages:[{code,name,flag}], target?:{code,name,flag}, revised?:[{id,text_to}],
 *     available, live, stream_id, lines:[{id,t,text,text_en,lang,text_to?}] }
 * `?to=<lang>` (any language in `languages`) adds each line's `text_to` in the viewer's chosen language —
 * same-language lines and stored English reuse the row, other lines go through Live's cached i18n batch
 * (never invented text), waiting up to LIVE_CAPTION_DEADLINE_MS (4 s) per poll. With `to`, `revised:[{id,text_to}]`
 * carries lines at or before `after` (the last 10) whose translation is now cached, so one that missed its
 * first poll's deadline still arrives: replace that line's text by id. `available` is false when the AI timeline is off, whisper is missing, or a
 * non-English channel has no multilingual model — the client hides the panel rather than showing an
 * empty one.
 */
router.get('/live-captions/:username', async (req, res) => {
    try {
        const i18n = require('../i18n/translate');
        const wanted = liveCaptions.normalizeTarget(req.query.to, i18n);
        if (wanted.error) return res.status(400).json({ error: wanted.error });
        const user = await db.get('SELECT * FROM users WHERE lower(username) = lower(?)', [String(req.params.username || '').trim()]);
        if (!user) return res.status(404).json({ error: 'Channel not found' });
        const transcribe = require('./transcribe');
        const code = await i18n.channelLanguage(user.id);
        let timelineOn = false;
        try { const v = await db.getSetting('ai_timeline_enabled'); timelineOn = String(v) === 'true' || String(v) === '1'; } catch { /* */ }
        let whisperOk = false, multi = false;
        try { whisperOk = transcribe.available(); multi = !!transcribe.multilingualModel(); } catch { /* */ }
        const available = timelineOn && whisperOk && (code === 'en' || multi);
        const live = (await db.getChannelLiveStreams(user.id, { slot: req.query.slot }))[0] || null;
        const after = Math.max(0, parseInt(req.query.after, 10) || 0);
        const shape = (l) => ({
            id: l.id, t: l.start_sec, text: l.text, text_en: l.text_en || null, lang: l.lang || 'en', at: l.created_at,
        });
        const rows = (live && available) ? (await db.getTimelineSpeechSince(live.id, after, 40)).map(shape) : [];
        // An implicit HEAD is still a read-only header probe: never start model translation for it.
        const target = req.method === 'HEAD' ? null : wanted.target;
        const lines = target ? await liveCaptions.localizeLines(rows, target, { i18n }) : rows;
        // Lines sent on an earlier poll whose translation landed after that poll's deadline (cache only, no model call).
        const revised = (target && live && available && after > 0)
            ? await liveCaptions.lateTranslations((await db.getTimelineSpeechUpTo(live.id, after, liveCaptions.REVISE_WINDOW)).map(shape), target, { i18n })
            : [];
        res.set('Cache-Control', 'no-store');
        res.json({
            language: { code, name: i18n.langName(code), flag: i18n.langFlag(code) },
            languages: liveCaptions.supportedLanguages(i18n),
            ...(target ? { target: { code: target, name: i18n.langName(target), flag: i18n.langFlag(target) }, revised } : {}),
            available, live: !!live, stream_id: live ? live.id : null, lines,
        });
    } catch (err) {
        res.status(500).json({ error: 'Failed to load live captions' });
    }
});

// Full audio transcript for a stream (AI Timeline transcript viewer), with a VOD id for links.
/**
 * Batch VOD transcripts, by Media vod id: /api/chat-ai/vod-transcripts?ids=1,2,3
 *
 * Live owns transcripts — they were moved here at the cutover into
 * vod_ai_state.ai_transcript_json (and now stream_timeline_events). Media still has its
 * own vods.ai_transcript column, but nothing writes it any more, which is why
 * openvibe.media/live/:sel/transcript.json served null for every post-cutover VOD.
 * This is the endpoint Media reads instead of its own dead column.
 */
// Direct person reads forward the caller's token to Media's ACL check; this middleware only verifies an existing
// linked identity read-only and never creates, links or updates a local Live account.
router.get('/vod-transcripts', optionalAuthReadOnly, async (req, res) => {
    try {
        const ids = [...new Set(String(req.query.ids || '')
            .split(',').map(x => parseInt(x, 10)).filter((n) => Number.isSafeInteger(n) && n > 0))].slice(0, 50);
        res.set('Cache-Control', 'private, no-store');
        if (!ids.length) return res.json({ transcripts: {} });

        // Side-effect-free, physical-part transcripts: Media decides who may read each exact VOD object for the
        // forwarded viewer (Authorization) under its current sharing policy, and returns the immutable object id. A
        // private, missing, withdrawn or unverifiable part is left out exactly like an id with no VOD; Live never
        // counts a view or creates a Community thread here. No-store because a forwarded person's answer must not be
        // shared by any cache.
        const media = require('../media-client');
        const items = ids.map((id) => ({ legacy_ref: `legacy:${media.MEDIA_APP_ID}:vod:${id}` }));
        const viewer = req.get('X-OV-Viewer-Subject') || null;
        let results;
        let expectedIds;
        try {
            [results, expectedIds] = await Promise.all([
                media.transcriptAccess(items, { authorization: req.get('Authorization') || null, viewer }),
                Promise.all(ids.map((id) => media.getObjectV2(`legacy:${media.MEDIA_APP_ID}:vod:${id}`, { timeoutMs: 5000, fresh: true })
                    .then((obj) => (obj && typeof obj.id === 'string' && /^med_[0-9A-HJKMNP-TV-Z]{26}$/.test(obj.id) ? obj.id : null), () => null))),
            ]);
        } catch { return res.status(503).json({ error: 'Transcript access is unavailable' }); }
        const allowed = [];
        for (let i = 0; i < ids.length; i++) {
            const id = ids[i], r = results[i], ref = items[i].legacy_ref, expected = expectedIds[i];
            if (!expected || !r || r.allowed !== true || r.app_id !== media.MEDIA_APP_ID || r.kind !== 'vod' || r.legacy_ref !== ref) continue;
            if (typeof r.object_id !== 'string' || r.object_id !== expected) continue;
            allowed.push({ id, objectId: r.object_id });
        }
        if (!allowed.length) return res.json({ transcripts: {} });
        const shown = allowed.map((x) => x.id);

        const out = {};
        const unavailable = () => res.status(503).json({ error: 'Transcripts are unavailable' });
        // Timeline rows are in stream time; a VOD that is one part of a stream (the broadcaster reconnected) starts
        // later than the stream did, so its rows are moved to its own time (streaming/stream-history.js). A storage
        // failure is retryable 503, never an empty success that Media could mistake for a missing/stale transcript.
        const history = require('../streaming/stream-history');
        let offsets;
        try { offsets = await history.vodOffsets(shown, { strict: true }); }
        catch { return unavailable(); }
        for (const { id: vodId, objectId } of allowed) {
            let segments = [];
            let events = [];
            const at = (sec) => (sec == null ? sec : offsets.has(vodId) ? history.vodTime(sec, offsets.get(vodId)) : sec);
            // Prefer the timeline: it covers the whole stream and carries sound events.
            let rows;
            try {
                rows = await db.getTimelineByVod(vodId, { strict: true });
                if (!Array.isArray(rows) || !rows.every((r) => r && typeof r === 'object' && !Array.isArray(r))) throw new Error('malformed timeline rows');
            } catch { return unavailable(); }
            for (const r of rows) {
                if (r.kind === 'speech') segments.push({ start: at(r.start_sec), end: at(r.end_sec), text: r.text });
                else events.push({ start: at(r.start_sec), end: at(r.end_sec), label: r.label, confidence: r.confidence });
            }
            // The timeline and the batch-transcribed blob are two views of the same audio
            // and either can be the more complete one, so take whichever actually carries
            // more speech instead of only falling back when the timeline is empty. A
            // partially-linked timeline used to win by default and truncate the result:
            // vod 2163 served 426 characters from 7 linked rows while its blob held the
            // full 3548. Sound events only exist on the timeline, so they are kept either way.
            let blob = [];
            let state;
            try { state = await db.getVodAiState(vodId); } catch { return unavailable(); }
            if (state && state.ai_transcript_json) {
                try {
                    const parsed = JSON.parse(state.ai_transcript_json);
                    if (!Array.isArray(parsed)) throw new Error('malformed stored transcript');
                    // Validate every stored speech segment before touching its fields: a null/primitive or
                    // segment without string text is corrupt stored state, answered as retryable 503 (never a
                    // 500 mid-render). An empty array is the valid stored answer for silence.
                    if (!parsed.every((s) => s && typeof s === 'object' && !Array.isArray(s)
                        && typeof s.text === 'string'
                        && (s.start == null || Number.isFinite(Number(s.start)))
                        && (s.end == null || Number.isFinite(Number(s.end))))) {
                        throw new Error('malformed stored transcript segment');
                    }
                    blob = parsed;
                } catch { return unavailable(); }
            }
            const spoken = (arr) => arr.reduce((n, x) => n + String(x.text || '').trim().length, 0);
            if (spoken(blob) > spoken(segments)) segments = blob;
            segments.sort((a, b) => (Number(a.start) || 0) - (Number(b.start) || 0));
            const overviewShort = (state && state.ai_overview_short) || null;
            // `segments` may be [] for a VOD whose audio had no speech; that is a real
            // answer, not a missing one, so transcript stays null and segments stays [].

            const text = segments.map(s => String(s.text || '').trim()).filter(Boolean).join(' ');
            out[vodId] = {
                object_id: objectId,
                transcript: text || null,
                segments,
                events,
                ai_overview_short: overviewShort,
            };
        }
        // Reauthorize the same source IDs under current Media access before returning transcript text: access
        // withdrawn or the physical object changed during the read withholds that part, and a Media outage fails closed.
        let recheck;
        try { recheck = await media.transcriptAccess(items, { authorization: req.get('Authorization') || null, viewer }); }
        catch { return res.status(503).json({ error: 'Transcript access is unavailable' }); }
        const stillAllowed = new Map();
        for (let i = 0; i < ids.length; i++) {
            const id = ids[i], r = recheck[i], ref = items[i].legacy_ref, expected = expectedIds[i];
            if (expected && r && r.allowed === true && r.app_id === media.MEDIA_APP_ID && r.kind === 'vod' && r.legacy_ref === ref && r.object_id === expected) {
                stillAllowed.set(id, expected);
            }
        }
        const finalOut = {};
        for (const { id, objectId } of allowed) if (stillAllowed.get(id) === objectId) finalOut[id] = out[id];
        res.json({ transcripts: finalOut });
    } catch (err) {
        res.status(500).json({ error: 'Failed to load transcripts' });
    }
});

router.get('/transcript/:streamId', async (req, res) => {
    try {
        const sid = parseInt(req.params.streamId, 10);
        if (!Number.isFinite(sid)) return res.status(400).json({ error: 'Invalid stream id' });
        // A stream that is not everyone's reads as one without a word (an answer, not a 404: pages opened before this ask for it too).
        if (await hiddenStreams.isHidden(sid)) { res.set('Cache-Control', 'no-store'); return res.json({ streamId: sid, vodId: null, parts: [], segments: [], events: [], coverageSec: 0 }); }
        const segments = await db.getStreamTranscriptSegments(sid) || [];
        let vodId = null;
        try {
            // VODs live in OpenVibe.Media now — resolve the stream's VOD from there.
            const media = require('../media-client');
            const out = await media.listVods({ stream_id: sid, limit: 1 });
            const rows = out?.vods || (Array.isArray(out) ? out : []);
            // lookups.isPublic, the rule of every public list: a recording shared with named people only (share.v1
            // audience 'people') may still read 'public' in Media's list, and is not linked to strangers here. This is
            // only a candidate: the detail read below, after the timeline reads, decides whether it is linked.
            vodId = rows[0] && require('../media-proxy/lookups').isPublic(rows[0]) ? rows[0].id : null;
        } catch { /* Media down: the transcript still loads, without the VOD link */ }
        // Sound events ride alongside the speech segments so the transcript view can show
        // "what was heard" as well as "what was said". Empty for streams captured before
        // the timeline existed, which the frontend treats as speech-only.
        let events = [];
        try { events = await db.getTimeline(sid, { kind: 'sound', limit: 2000 }) || []; } catch { /* */ }
        let coverageSec = 0;
        try { coverageSec = await db.getTimelineCoverage(sid) || 0; } catch { /* */ }
        // A stream recorded in parts (its broadcaster reconnected): each part's VOD and where it starts in stream time, so
        // a line links into the part that recorded it. Public parts only (lookups.isPublic, like vodId): not a private or
        // unlisted one, nor one shared with named people only. A part whose read fails is left out.
        // Each detail read's decision, by VOD id: the lead link below follows the same decision as its part.
        const media = require('../media-client');
        const { isPublic } = require('../media-proxy/lookups');
        const decided = new Map();
        const readPublic = (id) => media.getVod(id).then((v) => isPublic(v), () => false)
            .then((ok) => { decided.set(String(id), ok); return ok; });
        let parts = [];
        try {
            const h = await require('../streaming/stream-history').forStream(sid);
            const shown = await Promise.all(h.parts.map((p) => (p.vod_id ? readPublic(p.vod_id).then((ok) => (ok ? p : null)) : null)));
            parts = shown.filter(Boolean).map((p) => ({ vod_id: p.vod_id, at: p.at, end: p.end }));
        } catch { /* no history: vodId alone */ }
        // The list row was read before the timeline awaits: its audience may have changed since. The lead is linked
        // only when the later detail read (its part's, or its own) still says public; a failed read leaves it out.
        if (vodId != null) {
            let ok = decided.get(String(vodId));
            if (ok === undefined) ok = await readPublic(vodId);
            if (!ok) vodId = null;
        }
        res.json({ streamId: sid, vodId, parts, segments, events, coverageSec });
    } catch (err) {
        res.status(500).json({ error: 'Failed to load transcript' });
    }
});

module.exports = router;
