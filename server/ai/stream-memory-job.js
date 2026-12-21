/**
 * OpenVibe.Live — Stream memory job
 *
 * Periodically captures a frame from each live stream and asks the vision model
 * what's happening, storing a timestamped "memory". The latest memory doubles as
 * the stream's home-card "AI Overview". Gated by `ai_enabled` +
 * `ai_stream_memory_enabled` (default OFF) and the configured capture interval, so
 * it costs nothing until an admin turns it on.
 */
const db = require('../db/database');
const ai = require('./ai-analysis');
const contentLabels = require('../labels');
const titleSources = require('../streaming/auto-title-sources');

let vision = null;
try { vision = require('./stream-vision'); } catch { /* optional */ }

const _last = new Map(); // streamId -> last capture ms (avoids overlap / respects interval)
const _lastSummary = new Map(); // streamId -> { count, at } — throttles the summarizer
const SUMMARY_MIN_NEW = 3;              // re-summarize once this many new memories exist
const SUMMARY_MAX_AGE_MS = 5 * 60 * 1000; // ...or at least this long since the last rollup

// In-flight capture per stream: the periodic job and on-demand callers (AI viewers asking
// for a fresh look) share ONE ffmpeg + ONE vision call instead of racing. Each entry keeps
// the union of guards supplied by callers sharing it, so a superseded/revoked request can
// still fail closed before the AI analysis step.
const _inflight = new Map(); // streamId → { promise, guards }

async function _guardAllows(guard) {
    if (guard == null) return true;
    if (typeof guard !== 'function') return false;
    try { return (await guard()) === true; } catch { return false; }
}
async function _guardsAllow(guards) {
    for (const g of guards || []) {
        if (!await _guardAllows(g)) return false;
    }
    return true;
}
/**
 * Analyze the current frame NOW through the normal pipeline (frame → vision → memory row →
 * overview rollup). Used by the AI viewers so a "look at the screen" is never a private,
 * throwaway vision call — the result is cached for every consumer.
 * An optional `guard`/`authorize` callback is rechecked before joining an in-flight capture,
 * before frame capture, before AI analysis and before persisting the memory; a denied/errored
 * guard returns false without capturing, calling the model or writing a memory. Callers without
 * a guard keep the previous behavior.
 */
async function captureMemoryNow(stream, { allowFfmpeg = true, reason = 'manual', guard = null, authorize = null } = {}) {
    if (!stream || !stream.id) return false;
    const gated = guard != null || authorize != null;
    const g = typeof guard === 'function' ? guard : (typeof authorize === 'function' ? authorize : (guard != null ? guard : authorize));
    if (gated && !await _guardAllows(g)) return false;
    let enabled = false;
    try { enabled = !!(await ai.streamMemoryEnabled()); } catch { enabled = false; }
    if (!enabled) return false;
    if (gated && !await _guardAllows(g)) return false;
    for (;;) {
        const existing = _inflight.get(stream.id);
        if (existing) {
            if (gated) {
                if (!await _guardAllows(g)) return false;
                if (!existing.guards.includes(g)) existing.guards.push(g);
            }
            let ok = false;
            try { ok = await existing.promise; } catch { ok = false; }
            if (!ok) return false;
            if (gated && !await _guardAllows(g)) return false;
            return true;
        }
        if (gated && !await _guardAllows(g)) return false;
        if (_inflight.has(stream.id)) continue;   // another caller created the shared capture while the guard awaited
        const entry = { guards: gated ? [g] : [] };
        const entryGuard = async () => await _guardsAllow(entry.guards);
        const p = _analyzeOne(stream, { allowFfmpeg, reason, guard: entryGuard })
            .then((ran) => ran !== false)
            .catch(() => false)
            .finally(() => { if (_inflight.get(stream.id) === entry) _inflight.delete(stream.id); });
        entry.promise = p;
        _inflight.set(stream.id, entry);
        _last.set(stream.id, Date.now());
        let ok = false;
        try { ok = await p; } catch { ok = false; }
        if (!ok) return false;
        if (gated && !await _guardAllows(g)) return false;
        return true;
    }
}

// ── Moment frames ────────────────────────────────────────────
// The live thumbnail a moment used to point at rotates every few seconds and is deleted
// within the hour, so every moment in the timeline ended up showing the placeholder
// pixel (a white box). Keep a small JPEG of the analysed frame per moment instead,
// under data/ai-moments/<streamId>/<offset>.jpg (served at /data/ai-moments/…, ~15 KB).
const MOMENTS_DIR = require('../paths').dir('AI_MOMENTS_PATH', 'ai-moments');
async function _persistMomentFrame(image, streamId, offset, guard = null) {
    if (!image) return null;
    if (!await _guardAllows(guard)) return null;
    try {
        const fs = require('fs'), path = require('path');
        const sharp = require('sharp');
        const dir = path.join(MOMENTS_DIR, String(streamId));
        fs.mkdirSync(dir, { recursive: true });
        const file = `${Math.max(0, Math.round(offset))}.jpg`;
        const filePath = path.join(dir, file);
        // captureFrame may hand back a Buffer, a file path, or a data: URI (the AI viewers'
        // "look now" path). A data URI is not a filename — decode it instead of open()ing it.
        let input;
        if (Buffer.isBuffer(image)) input = image;
        else if (typeof image === 'string' && image.startsWith('data:')) {
            const m = image.match(/^data:[^;,]+;base64,(.*)$/s);
            if (!m) return null;
            input = Buffer.from(m[1], 'base64');
        } else input = fs.readFileSync(image);
        if (!await _guardAllows(guard)) return null;
        await sharp(input).resize({ width: 320, withoutEnlargement: true }).jpeg({ quality: 72 }).toFile(filePath);
        if (!await _guardAllows(guard)) {
            try { fs.unlinkSync(filePath); } catch { /* denied capture leaves no file */ }
            return null;
        }
        return { url: `/data/ai-moments/${streamId}/${file}`, file: filePath };
    } catch (e) {
        console.warn('[AI-See] moment frame not saved:', e.message);
        return null;
    }
}
// A live thumbnail URL (/api/thumbnails/stream-…) is never worth storing — it will be gone
// by the time anyone looks; Media-hosted VOD thumbnails are stable and fine.
function _stableThumb(url) {
    const u = String(url || '');
    if (!u || /\/api\/thumbnails\/stream-/.test(u)) return null;
    return u;
}

async function _analyzeOne(stream, { allowFfmpeg = true, reason = 'periodic', guard = null } = {}) {
    const allowed = async () => {
        if (guard == null) return true;
        if (typeof guard !== 'function') return false;
        try { return (await guard()) === true; } catch { return false; }
    };
    if (!await allowed()) return false;
    let image = null;
    if (allowFfmpeg) {
        if (!await allowed()) return false;
        try { if (vision && vision.captureFrame) image = await vision.captureFrame(stream); } catch { /* */ }
    }
    if (!await allowed()) return false;
    const frameObservedAt = image ? Date.now() : null;
    if (!image) {
        // Fall back to the freshest thumbnail file on disk. These bytes have no verified
        // observation clock and must never trigger an auto-title decision.
        try {
            const thumbSvc = require('../media-proxy/live-thumbs');
            if (!await allowed()) return false;
            const st = thumbSvc.getStreamThumbnailState && await thumbSvc.getStreamThumbnailState(stream.id);
            if (!await allowed()) return false;
            if (st && st.filePath) image = st.filePath;
        } catch { /* */ }
    }
    if (!await allowed()) return false;
    if (!image) return true;

    if (!await allowed()) return false;
    const r = await ai.analyzeStreamFrame(image, { guard: allowed });
    if (!await allowed()) return false;
    if (!r || !r.description) return true;

    const startedMs = stream.started_at ? new Date(String(stream.started_at).replace(' ', 'T') + 'Z').getTime() : Date.now();
    const offset = Math.max(0, Math.round((Date.now() - startedMs) / 1000));
    const CHUNK_SEC = 12;

    // Free local audio transcription (whisper.cpp) folded into the memory, so the
    // overview reflects what was SAID, not just what's on screen. Cleaned of the
    // usual whisper hallucinations; segment timestamps are stored (absolute stream
    // time) as contextual data for the AI system.
    let heard = '';
    let heardSegments = null;
    try {
        // When the continuous timeline is running it already transcribes ALL of the audio,
        // so grabbing another 12s chunk here would duplicate the work and — worse — open a
        // second PlainRTP consumer on the same producer, which is what made this path start
        // capturing digital silence (-91dB) once continuous capture was switched on.
        // Read the timeline instead: strictly more speech, and free.
        const _timeline = await (async () => { try { return await require('./timeline-job').timelineEnabled(); } catch { return false; } })();
        if (!await allowed()) return false;
        if (_timeline) {
            try {
                const from = Math.max(0, offset - await ai.captureIntervalSec());
                const rows = await db.getTimeline(stream.id, { kind: 'speech', from, to: offset, limit: 200 }) || [];
                heard = rows.map(r => String(r.text || '').trim()).filter(Boolean).join(' ');
                heardSegments = rows.length
                    ? rows.map(r => ({ start: r.start_sec, end: r.end_sec, text: r.text }))
                    : null;
            } catch { /* fall through to empty */ }
            console.log(`[AI-Hear] stream ${stream.id}: from timeline transcript=${JSON.stringify((heard || '').slice(0, 100))}`);
        } else if (ai.transcriptionEnabled && await ai.transcriptionEnabled()) {
            if (!await allowed()) return false;
            let audio = null;
            try {
                audio = require('./stream-audio').captureAudioChunk ? await require('./stream-audio').captureAudioChunk(stream, CHUNK_SEC) : null;
                if (!await allowed()) return false;
                if (audio) {
                    const transcribe = require('./transcribe');
                    const language = await transcribe.speechLanguage(stream.user_id);
                    if (!await allowed()) return false;
                    const tx = await transcribe.transcribeWavDetailed(audio, { offsetSec: Math.max(0, offset - CHUNK_SEC), language });
                    heard = tx.text || '';
                    heardSegments = (tx.segments && tx.segments.length) ? tx.segments : null;
                }
                console.log(`[AI-Hear] stream ${stream.id}: audio=${audio ? 'captured' : 'null'} transcript=${JSON.stringify((heard || '').slice(0, 100))}`);
            } finally {
                // A denied or failed capture never leaves its temporary audio chunk behind.
                if (audio) { try { require('fs').unlinkSync(audio); } catch { /* */ } }
            }
            if (!await allowed()) return false;
        } else {
            console.log(`[AI-Hear] stream ${stream.id}: transcription disabled (enabled=${ai.transcriptionEnabled && await ai.transcriptionEnabled()})`);
        }
    } catch (e) { console.warn(`[AI-Hear] stream ${stream.id}: transcription error`, e.message); }
    if (!await allowed()) return false;
    // Only fold in the "heard" part when the transcript is actual speech. Whisper emits
    // non-speech markers on silence/noise (>> continuation, [INAUDIBLE], [BLANK_AUDIO],
    // (music), etc.) — strip those and, if nothing with real words remains, drop the
    // "heard" clause entirely rather than storing `heard: ">> [INAUDIBLE]"`.
    const heardClean = String(heard || '')
        .replace(/[<>]{2,}/g, ' ')                    // >> / << continuation markers
        .replace(/[\[(][^\])]*[\])]/g, ' ')           // [INAUDIBLE] / (music) / [ silence ] …
        .replace(/\s+/g, ' ')
        .trim();
    const hasSpeech = /[a-z0-9]/i.test(heardClean);
    if (!hasSpeech) heardSegments = null;             // don't keep inaudible-only segments either
    const memDesc = hasSpeech ? `${r.description} — heard: "${heardClean.slice(0, 500)}"` : r.description;

    try {
        let thumbUrl = null;
        let persistedFrame = null;
        try {
            if (!await allowed()) return false;
            persistedFrame = await _persistMomentFrame(image, stream.id, offset, allowed);
            if (!await allowed()) {
                if (persistedFrame && persistedFrame.file) { try { require('fs').unlinkSync(persistedFrame.file); } catch { /* */ } }
                return false;
            }
            thumbUrl = persistedFrame ? persistedFrame.url : null;
        } catch { thumbUrl = null; }
        if (!await allowed()) return false;
        const stored = await db.addStreamMemory({
            stream_id: stream.id, user_id: stream.user_id, offset_seconds: offset,
            description: memDesc, tags: r.tags, thumbnail_url: thumbUrl || _stableThumb(stream.thumbnail_url),
            transcript_json: heardSegments,
        });
        if (!await allowed()) return false;
        if (frameObservedAt && Number(stream.is_live) === 1 && Number(stream.is_nsfw) !== 1 && stored?.changes && titleSources.enabled()) {
            // No combined memory text: only the fresh vision observation is a frame source.
            titleSources.frame(db.getDb(), { streamId: stream.id, rowId: stored.lastInsertRowid,
                observedAtMs: frameObservedAt, tags: r.tags, description: r.description });
        }
        // Labels from what this frame shows and what was said (2026-11-13: the AI infers them; they apply to this live
        // session at once). A label is a viewer's choice, never a takedown: it blurs or hides only for people who asked.
        if (!await allowed()) return false;
        try { await db.inferStreamContentLabels(stream.id, contentLabels.suggestFrom({ description: r.description, transcript: heardClean })); } catch (e) { console.warn('[AI-Labels] not stored:', e.message); }
        // Roll this stream's memories into an overview — but only RE-summarize when
        // enough new memories have accumulated (SUMMARY_MIN_NEW) or enough time has
        // passed (SUMMARY_MAX_AGE_MS), NOT on every 120s frame capture. This cuts the
        // summarizer API calls ~2-3x. Between rollups the existing overview is kept
        // (better than overwriting it with a single-frame description).
        try {
            if (!await allowed()) return false;
            const memories = await db.getStreamMemories(stream.id) || [];
            if (!await allowed()) return false;
            const now = Date.now();
            const last = _lastSummary.get(stream.id) || { count: 0, at: 0 };
            const grew = (memories.length - last.count) >= SUMMARY_MIN_NEW;
            const stale = (now - last.at) >= SUMMARY_MAX_AGE_MS;
            if (memories.length > 1 && (!last.at || grew || stale)) {
                if (!await allowed()) return false;
                const summary = await ai.summarizeStreamMemories(memories, stream.id, { guard: allowed });
                if (!await allowed()) return false;
                if (summary && summary.overview) {
                    if (!await allowed()) return false;
                    await db.updateStreamAiOverview(stream.id, summary.overview);
                    if (!await allowed()) return false;
                    if (summary.category) await db.setStreamAiCategory(stream.id, summary.category, summary.tags);
                    _lastSummary.set(stream.id, { count: memories.length, at: now });
                }
            } else if (!stream.ai_overview) {
                // Nothing summarized yet — seed the card with the latest observation.
                if (!await allowed()) return false;
                await db.updateStreamAiOverview(stream.id, r.description);
            }
        } catch { /* keep existing overview */ }
    } catch (e) { console.warn('[AI] memory store failed:', e.message); }

    // Live paste: when the vision model flags THIS frame as screenshot-worthy, post it as an image
    // paste right now (no extra AI call — the caption came with the memory). Rate-limited per stream
    // and deduped through the shared moment registry so the paste job / clip job never re-use it.
    if (!await allowed()) return false;
    try { await _maybeLivePaste(stream, image, r, offset, allowed); } catch (e) { console.warn('[AI] live paste:', e.message); }
    return true;
}

const LIVE_PASTE_MIN_GAP_MS = 90 * 60 * 1000;
async function _maybeLivePaste(stream, image, r, offset, guard = null) {
    if (!r || !r.worthy || !r.title || !image) return;
    if (!await _guardAllows(guard)) return;
    try { if (String(await db.getSetting('ai_live_pastes_enabled') ?? 'true') === 'false') return; } catch { /* default on */ }
    if (!await _guardAllows(guard)) return;
    // A channel that turned AI Moments off (channels.ai_derivation_enabled) gets no "caught live" pastes.
    try { if (!await db.isAiDerivationEnabled(stream.user_id)) return; } catch { /* default on */ }
    if (!await _guardAllows(guard)) return;
    const registry = require('./moment-registry');
    const last = await registry.lastOfKind('paste', { stream_id: stream.id });
    if (!await _guardAllows(guard)) return;
    if (last && Date.now() - (last.ts || 0) < LIVE_PASTE_MIN_GAP_MS) return;
    const why = await registry.usedReason({ stream_id: stream.id, offset, desc: r.description, title: r.title });
    if (!await _guardAllows(guard)) return;
    if (why) return;
    const moments = require('./ai-moments-job');
    if (typeof image === 'string' && !image.startsWith('data:') && moments.frameTooDark && await moments.frameTooDark(image)) return;
    if (!await _guardAllows(guard)) return;
    let buffer = null;
    try { buffer = Buffer.isBuffer(image) ? image : (typeof image === 'string' && image.startsWith('data:') ? Buffer.from(image.split(',')[1] || '', 'base64') : require('fs').readFileSync(image)); } catch { return; }
    if (!buffer || buffer.length < 2000) return;
    const username = stream.username || (await db.getUserById(stream.user_id) || {}).username || 'someone';
    if (!await _guardAllows(guard)) return;
    // Public text: nothing about how anyone looks, in the page or its title.
    const desc = r.description;
    const title = moments.publicTitle ? moments.publicTitle(r.title, { title: stream.title, username }, offset, desc) : r.title.slice(0, 80);
    let base = 'https://openvibe.live'; try { const c = require('../config'); base = String(c.baseUrl || c.publicUrl || base).replace(/\/$/, ''); } catch { /* */ }
    if (!await _guardAllows(guard)) return;
    // AI output is never filed under a person (roadmap 33): origin 'ai', the stream rides along as its source.
    const paste = await require('../pastes-client').createPaste({
        slug: moments.makeSlug ? moments.makeSlug() : undefined, user_id: stream.user_id,
        title, content: `${desc}\n\n🔴 Caught live on @${username}'s stream — ${base}/@${encodeURIComponent(username)}`, language: 'text', visibility: 'public',
        stream_id: stream.id, metadata: JSON.stringify({ ai_moment: true, live: true, stream_id: stream.id, offset, username, vod_link: null }),
        ai_summary: desc, ai_tags: JSON.stringify(Array.isArray(r.tags) ? r.tags.slice(0, 8) : []),
        screenshot: { buffer, filename: `live-${stream.id}-${offset}.jpg`, contentType: 'image/jpeg' },
    }, { origin: 'ai' });
    if (paste) {
        await registry.record({ kind: 'paste', stream_id: stream.id, offset, desc: r.description, title: r.title });
        console.log(`[AI-Moments] live paste for stream ${stream.id} at ${offset}s: "${title}"`);
    }
}

const _captures = require('../utils/limit')('stream-memory-capture', 2);

async function tick() {
    if (!await ai.streamMemoryEnabled()) return;
    let streams = [];
    try { streams = await db.getLiveStreams() || []; } catch { return; }
    const intervalMs = await ai.captureIntervalSec() * 1000;
    const now = Date.now();
    for (const stream of streams) {
        if (now - (_last.get(stream.id) || 0) < intervalMs) continue;
        _last.set(stream.id, now); // set before the async work so we don't double-capture
        if (_inflight.has(stream.id)) continue;
        // Two at a time across all live streams: each is an ffmpeg frame grab plus a vision call, and
        // with several streams live they all came due in the same 30s tick.
        _captures.run(async () => await captureMemoryNow(stream, { allowFfmpeg: true, reason: 'periodic' }), { maxQueue: 20 }).catch(() => {});
    }
    // GC entries for streams no longer live.
    if (_last.size > 300 || _lastSummary.size > 300) {
        const liveIds = new Set(streams.map(s => s.id));
        for (const id of _last.keys()) if (!liveIds.has(id)) _last.delete(id);
        for (const id of _lastSummary.keys()) if (!liveIds.has(id)) _lastSummary.delete(id);
    }
}

function start() {
    setInterval(() => { tick().catch(() => {}); }, 30000);
    console.log('[AI] Stream memory job started (30s poll; captures at the configured interval when enabled)');
}

module.exports = { start, tick, captureMemoryNow, _internals: { maybeLivePaste: _maybeLivePaste } };
