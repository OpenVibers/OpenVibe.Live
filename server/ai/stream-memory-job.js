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
const sceneMoments = require('./viewers/scene-moments');

let vision = null;
try { vision = require('./stream-vision'); } catch { /* optional */ }

const _last = new Map(); // streamId -> last capture ms (avoids overlap / respects interval)
const _lastSummary = new Map(); // streamId -> { count, at } — throttles the summarizer
const SUMMARY_MIN_NEW = 3;              // re-summarize once this many new memories exist
const SUMMARY_MAX_AGE_MS = 5 * 60 * 1000; // ...or at least this long since the last rollup

// In-flight capture per stream: the periodic job and on-demand callers (AI viewers asking
// for a fresh look) share ONE ffmpeg + ONE vision call instead of racing.
const _inflight = new Map(); // streamId → Promise
/**
 * Analyze the current frame NOW through the normal pipeline (frame → vision → memory row →
 * overview rollup). Used by the AI viewers so a "look at the screen" is never a private,
 * throwaway vision call — the result is cached for every consumer.
 */
async function captureMemoryNow(stream, { allowFfmpeg = true, reason = 'manual' } = {}) {
    if (!stream || !stream.id) return Promise.resolve(false);
    if (!await ai.streamMemoryEnabled()) return Promise.resolve(false);
    const existing = _inflight.get(stream.id);
    if (existing) return existing;
    const p = _analyzeOne(stream, { allowFfmpeg, reason }).then(Boolean).catch(() => false).finally(() => _inflight.delete(stream.id));
    _inflight.set(stream.id, p);
    _last.set(stream.id, Date.now());
    return p;
}

// ── Moment frames ────────────────────────────────────────────
// The live thumbnail a moment used to point at rotates every few seconds and is deleted
// within the hour, so every moment in the timeline ended up showing the placeholder
// pixel (a white box). Keep a small JPEG of the analysed frame per moment instead,
// under data/ai-moments/<streamId>/<offset>.jpg (served at /data/ai-moments/…, ~15 KB).
const MOMENTS_DIR = require('../paths').dir('AI_MOMENTS_PATH', 'ai-moments');
/** Encode the frame privately first; it is published into the public moments directory only after a valid commit. */
async function _prepareMomentFrame(image, streamId, offset) {
    if (!image) return null;
    let tempPath = null;
    try {
        const fs = require('fs'), os = require('os'), path = require('path'), crypto = require('crypto');
        const sharp = require('sharp');
        const file = `${Math.max(0, Math.round(offset))}.jpg`;
        const dir = path.join(MOMENTS_DIR, String(streamId));
        tempPath = path.join(os.tmpdir(), `ov-live-frame-${process.pid}-${crypto.randomBytes(6).toString('hex')}.jpg`);
        // captureFrame may hand back a Buffer, a file path, or a data: URI (the AI viewers'
        // "look now" path). A data URI is not a filename — decode it instead of open()ing it.
        let input;
        if (Buffer.isBuffer(image)) input = image;
        else if (typeof image === 'string' && image.startsWith('data:')) {
            const m = image.match(/^data:[^;,]+;base64,(.*)$/s);
            if (!m) return null;
            input = Buffer.from(m[1], 'base64');
        } else input = fs.readFileSync(image);
        await sharp(input).resize({ width: 320, withoutEnlargement: true }).jpeg({ quality: 72 }).toFile(tempPath);
        return { tempPath, dir, file, url: `/data/ai-moments/${streamId}/${file}` };
    } catch (e) {
        if (tempPath) { try { require('fs').unlinkSync(tempPath); } catch { /* */ } }
        console.warn('[AI-See] moment frame not saved:', e.message);
        return null;
    }
}
function _discardMomentFrame(frame) {
    if (!frame || !frame.tempPath) return;
    try { require('fs').unlinkSync(frame.tempPath); } catch { /* already moved or gone */ }
}
/** Publish the prepared frame only if the exact active part/consent is still current at this handoff. */
async function _publishMomentFrame(frame, stream, expected) {
    if (!frame || !expected) { _discardMomentFrame(frame); return false; }
    let published = false;
    try {
        published = await db.tx(async () => {
            const locked = await db.lockCurrentSceneStream(stream.id);
            if (!locked) return false;
            if (String(locked.user_id) !== String(stream.user_id)) return false;
            if (!_sameScenePart(locked, expected) || !_sameSceneConsent(locked, expected)) return false;
            if (Number(locked.ai_derivation_enabled) !== 1) return false;
            const fs = require('fs'), path = require('path');
            fs.mkdirSync(frame.dir, { recursive: true });
            fs.renameSync(frame.tempPath, path.join(frame.dir, frame.file));
            return true;
        });
    } catch (e) {
        console.warn('[AI-See] moment frame not published:', e.message);
        published = false;
    }
    if (!published) _discardMomentFrame(frame);
    return published;
}
// A live thumbnail URL (/api/thumbnails/stream-…) is never worth storing — it will be gone
// by the time anyone looks; Media-hosted VOD thumbnails are stable and fine.
function _stableThumb(url) {
    const u = String(url || '');
    if (!u || /\/api\/thumbnails\/stream-/.test(u)) return null;
    return u;
}

const _hasOwn = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);
function _sameSceneStart(a, b) {
    if (!a || !b) return false;
    if (a.started_at == null || b.started_at == null) return a.started_at == null && b.started_at == null;
    const aMs = sceneMoments.parseCreatedAt(a.started_at);
    const bMs = sceneMoments.parseCreatedAt(b.started_at);
    return aMs !== null && bMs !== null && aMs === bMs;
}
function _sameScenePart(a, b) {
    return !!a && !!b && String(a.broadcast_id) === String(b.broadcast_id) && _sameSceneStart(a, b);
}
function _sameSceneConsent(a, b) {
    if (!a || !b) return false;
    const norm = value => value == null ? '' : String(value).trim();
    return norm(a.ai_derivation_enabled) === norm(b.ai_derivation_enabled)
        && norm(a.ai_derivation_generation) === norm(b.ai_derivation_generation);
}

async function _analyzeOne(stream, { allowFfmpeg = true, reason = 'periodic' } = {}) {
    // A queued task is not proof the broadcast is still active when capture starts, nor that a
    // provisional row was not replaced by a new broadcast/start while it waited in the queue.
    const current = await db.getCurrentSceneStream(stream.id);
    if (!current || String(current.user_id) !== String(stream.user_id)) return false;
    if (_hasOwn(stream, 'broadcast_id')) {
        const expectedBroadcast = stream.broadcast_id == null ? String(stream.id) : String(stream.broadcast_id);
        if (String(current.broadcast_id) !== expectedBroadcast) return false;
    }
    if (stream.started_at != null && !_sameSceneStart(stream, current)) return false;
    let image = null;
    if (allowFfmpeg) { try { if (vision && vision.captureFrame) image = await vision.captureFrame(stream); } catch { /* */ } }
    const frameObservedAt = image ? Date.now() : null;
    const origin = frameObservedAt != null ? await db.getCurrentSceneStream(stream.id) : current;
    if (!origin || !_sameScenePart(origin, current) || !_sameSceneConsent(origin, current)) return false;
    if (!image) {
        // Fall back to the freshest thumbnail file on disk. These bytes have no verified
        // observation clock and must never trigger an auto-title decision.
        try {
            const thumbSvc = require('../media-proxy/live-thumbs');
            const st = thumbSvc.getStreamThumbnailState && await thumbSvc.getStreamThumbnailState(stream.id);
            if (st && st.filePath) image = st.filePath;
        } catch { /* */ }
    }
    if (!image) return false;

    const r = await ai.analyzeStreamFrame(image, { includeSceneTags: true });
    if (!r || !r.description) return false;

    const startedMs = sceneMoments.parseCreatedAt(current.started_at);
    const at = frameObservedAt ?? Date.now();
    const offset = startedMs == null ? 0 : Math.max(0, Math.round((at - startedMs) / 1000));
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
            const audio = require('./stream-audio').captureAudioChunk ? await require('./stream-audio').captureAudioChunk(stream, CHUNK_SEC) : null;
            if (audio) {
                const transcribe = require('./transcribe');
                const tx = await transcribe.transcribeWavDetailed(audio, { offsetSec: Math.max(0, offset - CHUNK_SEC), language: await transcribe.speechLanguage(stream.user_id) });
                heard = tx.text || '';
                heardSegments = (tx.segments && tx.segments.length) ? tx.segments : null;
                try { require('fs').unlinkSync(audio); } catch { /* */ }
            }
            console.log(`[AI-Hear] stream ${stream.id}: audio=${audio ? 'captured' : 'null'} transcript=${JSON.stringify((heard || '').slice(0, 100))}`);
        } else {
            console.log(`[AI-Hear] stream ${stream.id}: transcription disabled (enabled=${ai.transcriptionEnabled && await ai.transcriptionEnabled()})`);
        }
    } catch (e) { console.warn(`[AI-Hear] stream ${stream.id}: transcription error`, e.message); }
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

    // Inference/audio work may finish after a stop, replacement broadcast or consent transition
    // (including opt-out followed by opt-in). The insert atomically fences the same active part
    // and consent generation again, covering a change between this check and the write; the
    // frame is staged privately and published only after that commit, under a current-part check.
    const final = await db.getCurrentSceneStream(stream.id);
    if (!final || !_sameScenePart(final, current) || !_sameSceneConsent(final, current)) return false;
    const frame = await _prepareMomentFrame(image, stream.id, offset);
    let stored = null;
    try {
        // Only an actually captured live frame has a verified observation clock (frameObservedAt); the cached
        // thumbnail fallback has none and is stored as non-live 'cached' provenance so viewers ignore it.
        const liveObserved = frameObservedAt != null;
        stored = await db.addStreamMemory({
            stream_id: stream.id, user_id: stream.user_id, offset_seconds: offset,
            description: memDesc, tags: r.tags, thumbnail_url: frame ? frame.url : _stableThumb(stream.thumbnail_url),
            transcript_json: heardSegments,
            source: liveObserved ? 'live' : 'cached',
            captured_at: liveObserved ? new Date(frameObservedAt).toISOString() : null,
            broadcastId: current.broadcast_id,
            startedAt: current.started_at,
            consentGeneration: current.ai_derivation_generation,
            sceneTags: liveObserved && Number(current.ai_derivation_enabled) === 1 ? r.sceneTags : null,
        });
    } catch (e) { _discardMomentFrame(frame); console.warn('[AI] memory store failed:', e.message); return false; }
    // A zero-row insert is a stale capture (stopped/replaced part, consent changed before commit)
    // or a duplicate moment: never publish its frame or feed it to titles, labels, summaries or live pastes.
    if (!stored?.changes) { _discardMomentFrame(frame); return false; }
    if (frame) {
        const published = await _publishMomentFrame(frame, stream, final);
        if (!published) {
            try { await db.setStreamMemoryThumbnail(stored.lastInsertRowid, _stableThumb(stream.thumbnail_url)); } catch { /* keep row */ }
        }
    }
    try {
        if (frameObservedAt && Number(stream.is_live) === 1 && Number(stream.is_nsfw) !== 1 && titleSources.enabled()) {
            // No combined memory text: only the fresh vision observation is a frame source.
            titleSources.frame(db.getDb(), { streamId: stream.id, rowId: stored.lastInsertRowid,
                observedAtMs: frameObservedAt, tags: r.tags, description: r.description });
        }
        // Labels from what this frame shows and what was said (2026-11-13: the AI infers them; they apply to this live
        // session at once). A label is a viewer's choice, never a takedown: it blurs or hides only for people who asked.
        try { await db.inferStreamContentLabels(stream.id, contentLabels.suggestFrom({ description: r.description, transcript: heardClean })); } catch (e) { console.warn('[AI-Labels] not stored:', e.message); }
        // Roll this stream's memories into an overview — but only RE-summarize when
        // enough new memories have accumulated (SUMMARY_MIN_NEW) or enough time has
        // passed (SUMMARY_MAX_AGE_MS), NOT on every 120s frame capture. This cuts the
        // summarizer API calls ~2-3x. Between rollups the existing overview is kept
        // (better than overwriting it with a single-frame description).
        try {
            const memories = await db.getStreamMemories(stream.id) || [];
            const now = Date.now();
            const last = _lastSummary.get(stream.id) || { count: 0, at: 0 };
            const grew = (memories.length - last.count) >= SUMMARY_MIN_NEW;
            const stale = (now - last.at) >= SUMMARY_MAX_AGE_MS;
            if (memories.length > 1 && (!last.at || grew || stale)) {
                const summary = await ai.summarizeStreamMemories(memories, stream.id);
                if (summary && summary.overview) {
                    await db.updateStreamAiOverview(stream.id, summary.overview);
                    if (summary.category) await db.setStreamAiCategory(stream.id, summary.category, summary.tags);
                    _lastSummary.set(stream.id, { count: memories.length, at: now });
                }
            } else if (!stream.ai_overview) {
                // Nothing summarized yet — seed the card with the latest observation.
                await db.updateStreamAiOverview(stream.id, r.description);
            }
        } catch { /* keep existing overview */ }
    } catch (e) { console.warn('[AI] memory downstream failed:', e.message); }

    // Live paste: when the vision model flags THIS frame as screenshot-worthy, post it as an image
    // paste right now (no extra AI call — the caption came with the memory). Rate-limited per stream
    // and deduped through the shared moment registry so the paste job / clip job never re-use it.
    try { await _maybeLivePaste(stream, image, r, offset, final); } catch (e) { console.warn('[AI] live paste:', e.message); }
    return true;
}

const LIVE_PASTE_MIN_GAP_MS = 90 * 60 * 1000;
async function _sceneStillEligible(stream, expected) {
    if (!stream || !expected || stream.id == null) return false;
    try {
        const current = await db.getCurrentSceneStream(stream.id);
        if (!current) return false;
        if (String(current.user_id) !== String(stream.user_id)) return false;
        if (!_sameScenePart(current, expected) || !_sameSceneConsent(current, expected)) return false;
        return Number(current.ai_derivation_enabled) === 1;
    } catch { return false; }
}
async function _maybeLivePaste(stream, image, r, offset, expected = null) {
    if (!r || !r.worthy || !r.title || !image) return;
    try { if (String(await db.getSetting('ai_live_pastes_enabled') ?? 'true') === 'false') return; } catch { /* default on */ }
    // The exact active part/consent captured for this memory, never a stale worker snapshot.
    if (!expected) {
        try { expected = await db.getCurrentSceneStream(stream.id); } catch { expected = null; }
    }
    if (!expected || Number(expected.ai_derivation_enabled) !== 1) return;
    // A channel that turned AI Moments off (channels.ai_derivation_enabled) gets no "caught live" pastes.
    try { if (!await db.isAiDerivationEnabled(stream.user_id)) return; } catch { /* default on */ }
    const registry = require('./moment-registry');
    const last = await registry.lastOfKind('paste', { stream_id: stream.id });
    if (last && Date.now() - (last.ts || 0) < LIVE_PASTE_MIN_GAP_MS) return;
    const why = await registry.usedReason({ stream_id: stream.id, offset, desc: r.description, title: r.title });
    if (why) return;
    const moments = require('./ai-moments-job');
    const pastesClient = require('../pastes-client');
    if (typeof image === 'string' && !image.startsWith('data:') && moments.frameTooDark && await moments.frameTooDark(image)) return;
    let buffer = null;
    try { buffer = Buffer.isBuffer(image) ? image : (typeof image === 'string' && image.startsWith('data:') ? Buffer.from(image.split(',')[1] || '', 'base64') : require('fs').readFileSync(image)); } catch { return; }
    if (!buffer || buffer.length < 2000) return;
    const username = stream.username || (await db.getUserById(stream.user_id) || {}).username || 'someone';
    // Public text: nothing about how anyone looks, in the page or its title.
    const desc = r.description;
    const title = moments.publicTitle ? moments.publicTitle(r.title, { title: stream.title, username }, offset, desc) : r.title.slice(0, 80);
    let base = 'https://openvibe.live'; try { const c = require('../config'); base = String(c.baseUrl || c.publicUrl || base).replace(/\/$/, ''); } catch { /* */ }
    // Fence paste publication at the handoff after every lookup: a stop, replacement broadcast/start
    // or consent change (including opt-out) that happened while a lookup waited cancels the paste.
    if (!await _sceneStillEligible(stream, expected)) return;
    // AI output is never filed under a person (roadmap 33): origin 'ai', the stream rides along as its source.
    const paste = await pastesClient.createPaste({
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
