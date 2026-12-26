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
const frameVis = require('./frame-visibility');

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

// step: the send being checked ('see' / 'hear', see captureMemoryNow); guards that check the stream ignore it.
async function _guardAllows(guard, step) {
    if (guard == null) return true;
    if (typeof guard !== 'function') return false;
    try { return (await guard(step)) === true; } catch { return false; }
}
async function _guardsAllow(guards, step) {
    for (const g of guards || []) {
        if (!await _guardAllows(g, step)) return false;
    }
    return true;
}
function _pubMs(v) {
    if (v == null || v === '') return null;
    const raw = String(v);
    const d = new Date(/^\d{4}-\d{2}-\d{2} /.test(raw) ? raw.replace(' ', 'T') + 'Z' : raw);
    return Number.isFinite(d.getTime()) ? d.getTime() : null;
}
/** Current published broadcast proof guard (also bounds a periodic capture to its exact starting part). */
function _publicationGuard(stream) {
    return async () => {
        if (!stream || stream.id == null || stream.user_id == null || _pubMs(stream.started_at) == null) return false;
        try {
            const current = await db.getCurrentPublishedBroadcast(stream.id);
            return !!current && String(current.id) === String(stream.id)
                && String(current.user_id) === String(stream.user_id)
                && String(current.broadcast_id ?? current.id) === String(stream.broadcast_id ?? stream.id)
                && String(current.managed_stream_id ?? '') === String(stream.managed_stream_id ?? '')
                && _pubMs(current.started_at) === _pubMs(stream.started_at);
        } catch { return false; }
    };
}
/**
 * Analyze the current frame NOW through the normal pipeline (frame → vision → memory row →
 * overview rollup). Used by the AI viewers so a "look at the screen" is never a private,
 * throwaway vision call — the result is cached for every consumer. Resolves true only when a
 * new memory was stored. `meter` ({ ownerUserId, source, credentialSubject }) names who pays
 * for the runs this capture starts (12-19: the AI viewers' looks are their owner's spend, on the
 * site's AI under their daily cap or on their own key, not the site's stream-memory budget).
 * An optional `guard`/`authorize` callback is rechecked before joining an in-flight capture,
 * before frame capture, before AI analysis and before persisting the memory; a denied/errored
 * guard returns false without capturing, calling the model or writing a memory. Every caller,
 * including the periodic job, needs current publication regardless of its optional guard.
 */
// guard(step): the requester's own check right before each send ('see': the vision call, the store that feeds the
// overview rollup; 'hear': the speech folded in). The AI viewers pass "Nothing leaves this computer" and their sense
// settings read now (viewers/local-only.js senseNow) with their stream checks; a guard that refuses or throws stops
// that send (a refused 'hear' only leaves the speech out).
// It is asked before the payer's own guard (meter.guard), so the payer's fence stays the last thing asked.
async function captureMemoryNow(stream, { allowFfmpeg = true, reason = 'manual', meter = null, guard = null, authorize = null, signal = null } = {}) {
    if (stream && stream.unlisted) return false;   // nobody pays for looking at an unlisted stream (migration 0078)
    if (!stream || !stream.id) return false;
    const gated = guard != null || authorize != null;
    const g = typeof guard === 'function' ? guard : (typeof authorize === 'function' ? authorize : (guard != null ? guard : authorize));
    const pubGuard = _publicationGuard(stream);
    const effective = async (step = 'see') => {
        if (signal?.aborted || !await _guardAllows(pubGuard, step)) return false;
        if (gated && !await _guardAllows(g, step)) return false;
        return !signal?.aborted;
    };
    if (!await effective()) return false;
    let enabled = false;
    try { enabled = !!(await ai.streamMemoryEnabled()); } catch { enabled = false; }
    if (!enabled) return false;
    if (!await effective()) return false;
    // A payer's guard is its admission (12-21: a look the AI viewers asked for went on after Pause, Stop or Kill): it
    // is asked here, before the frame grab, and again before each run it pays for (ai-analysis.js _payer). 12-22
    // (review of #1612 on 819923ce): asked before a look joins a capture already running too, so a look its payer
    // refuses (Pause, Stop, Kill, consent, budget) never rides another capture, the site's own included.
    const payerAdmits = async () => {
        if (!meter) return true;
        try { return typeof meter.guard === 'function' && await meter.guard() === true; } catch { return false; }
    };
    if (!await payerAdmits()) return false;
    for (;;) {
        const existing = _inflight.get(stream.id);
        if (existing) {
            if (!await effective() || !await payerAdmits()) return false;
            if (!existing.guards.includes(effective)) existing.guards.push(effective);
            let ok = false;
            try { ok = await existing.promise; } catch { ok = false; }
            if (!ok) return false;
            return await effective();
        }
        if (!await effective() || !await payerAdmits()) return false;
        if (_inflight.has(stream.id)) continue;   // another caller created the shared capture while the guard awaited
        const entry = { guards: [effective] };
        const entryGuard = async (step = 'see') => await _guardsAllow(entry.guards, step);
        const p = _analyzeOne(stream, { allowFfmpeg, reason, meter, guard: entryGuard, signal })
            .then((ran) => ran === true)
            .catch(() => false)
            .finally(() => { if (_inflight.get(stream.id) === entry) _inflight.delete(stream.id); });
        entry.promise = p;
        _inflight.set(stream.id, entry);
        _last.set(stream.id, Date.now());
        let ok = false;
        try { ok = await p; } catch { ok = false; }
        return ok && await effective();
    }
}

// ── Moment frames ────────────────────────────────────────────
// The live thumbnail a moment used to point at rotates every few seconds and is deleted
// within the hour, so every moment in the timeline ended up showing the placeholder
// pixel (a white box). Keep a small JPEG of the analysed frame per moment instead,
// under data/ai-moments/<streamId>/<offset>-<uuid>.jpg (served at /data/ai-moments/…, ~15 KB).
// Encode into a hidden spool on the same filesystem. An immutable URL gets its own filename;
// a losing same-second insert cannot overwrite, publish, or unlink a previous winner's frame.
const MOMENTS_DIR = require('../paths').dir('AI_MOMENTS_PATH', 'ai-moments');
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const removeFrameFile = (file) => { if (file) { try { fs.unlinkSync(file); } catch { /* already absent */ } } };
async function stageMomentFrame(image, streamId, offset, guard) {
    if (!image || !await _guardAllows(guard)) return null;
    let tmp = null;
    try {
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
        const buffer = await require('sharp')(input).resize({ width: 320, withoutEnlargement: true }).jpeg({ quality: 72 }).toBuffer();
        if (!buffer?.length || !await _guardAllows(guard)) return null;
        const dir = path.join(MOMENTS_DIR, String(streamId));
        const name = `${Math.max(0, Math.round(offset))}-${randomUUID()}.jpg`;
        fs.mkdirSync(dir, { recursive: true });
        tmp = path.join(dir, `.${name}.tmp`);
        // The temporary name is never a routed image. The final name needs a committed database pointer.
        fs.writeFileSync(tmp, buffer, { flag: 'wx', mode: 0o644 });
        return { tmp, file: path.join(dir, name), url: `/data/ai-moments/${streamId}/${name}` };
    } catch (e) {
        removeFrameFile(tmp);
        console.warn('[AI-See] moment frame not staged:', e.message);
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

async function _analyzeOne(stream, { allowFfmpeg = true, reason = 'periodic', meter = null, guard = null, signal = null } = {}) {
    if (!meter) return await _analyzeLook(stream, { allowFfmpeg, reason, meter: null, guard, signal });
    // A look the AI viewers pay for holds ONE reservation for all of its runs (the frame and the overview it may roll
    // up), taken before its frame grab and reconciled once when it is over (12-21, review of #1612 on 93a58326:
    // viewers/budget.js reserveLook). No room: no grab, no run.
    let look = null;
    try { look = typeof meter.reserve === 'function' ? await meter.reserve() : null; } catch { look = null; }
    if (!look || typeof look.begin !== 'function') return false;
    try { return await _analyzeLook(stream, { allowFfmpeg, reason, meter: { ...meter, look }, guard, signal }); }
    finally { try { look.close(); } catch { /* */ } }
}

async function _analyzeLook(stream, { allowFfmpeg = true, reason = 'periodic', meter = null, guard = null, signal = null } = {}) {
    // step: 'see' (the frame, its vision call, the store and rollup) unless named; 'hear' for the speech folded in.
    const allowed = async (step = 'see') => {
        if (guard == null) return true;
        if (typeof guard !== 'function') return false;
        try { return (await guard(step)) === true; } catch { return false; }
    };
    // A capture is queued (two at a time) and each step awaits, so the start's admission does not hold for the steps.
    // 12-21 (review of #1612 on e5386dfa): Stream Memory and, for a payer, its guard (ownership, slot, consent, Pause,
    // Stop, Kill, budget) are asked again right before the frame's RTMP decode or SFU consumer, before the audio
    // chunk's capture and its decode, and before each billed run (ai-analysis _payer, and ai-service before the POST).
    // The payer's guard is always the last thing asked: it ends on Pause, Stop and Kill with no await after them.
    const memoryOn = async () => { try { return await ai.streamMemoryEnabled() === true; } catch { return false; } };
    const admit = async () => {
        if (!await memoryOn()) return false;
        if (!meter) return true;
        try { return typeof meter.guard === 'function' && await meter.guard() === true; } catch { return false; }
    };
    // Hearing (12-21, review of #1612 on 93a58326): a look the AI viewers pay for listens only while their Hearing is on
    // now, for this slot (meter.hears reads the current settings, then asks the look's guard). With Hearing off the
    // look is seeing-only: no audio chunk captured or decoded, no speech read from the timeline, and no overview (its
    // run reads the stream's speech). Asked before the speech read, before the audio capture, after it, and by
    // transcribe.js right before the decode starts (after the stream's turn and a live slot were waited for).
    const hears = async () => {
        if (!await memoryOn()) return false;
        if (!meter) return true;
        try { return typeof meter.hears === 'function' && await meter.hears() === true; } catch { return false; }
    };
    // The frame grab: the requester's check first, then Stream Memory and the payer (its guard last).
    const gate = { beforeCapture: async () => await allowed() && await admit(), signal };
    // The audio chunk and its decode: the requester's 'see' and 'hear' first, then the payer's hearing (its guard last).
    const hearsNow = async () => await allowed('see') && await allowed('hear') && await hears();
    const audioGate = { beforeCapture: hearsNow, signal };
    if (!await allowed()) return false;
    let image = null;
    if (allowFfmpeg) {
        if (!await allowed()) return false;
        try { if (vision && vision.captureFrame) image = await vision.captureFrame(stream, gate); } catch { /* */ }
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
    if (!image) return false;

    // The picture goes only while Media says this stream's recording is everybody's (a private, link-only or unreadable
    // one sends none: frame-visibility.js), asked here and again right before the request leaves.
    const look = async () => await allowed() && await frameVis.streamNow(stream) === 'public';
    if (!await look()) return false;
    // Checked again inside the run, right before the request leaves (after the frame's conversion); a payer's guard is
    // asked after these (ai-analysis _payer).
    const r = await ai.analyzeStreamFrame(image, meter, { guard: async () => await look() && await memoryOn() });
    if (!await allowed()) return false;
    if (!r || !r.description) return false;

    const startedMs = _pubMs(stream.started_at);
    if (startedMs == null) return false;
    const offset = Math.max(0, Math.round((Date.now() - startedMs) / 1000));
    const CHUNK_SEC = 12;

    // Free local audio transcription (whisper.cpp) folded into the memory, so the
    // overview reflects what was SAID, not just what's on screen. Cleaned of the
    // usual whisper hallucinations; segment timestamps are stored (absolute stream
    // time) as contextual data for the AI system.
    let heard = '';
    let heardSegments = null;
    // The speech is taken only for a look that still stands ('see') with hearing still on ('hear').
    const hearStill = async () => await allowed('see') && await allowed('hear');
    if (await hearStill()) try {
        // When the continuous timeline is running it already transcribes ALL of the audio,
        // so grabbing another 12s chunk here would duplicate the work and — worse — open a
        // second PlainRTP consumer on the same producer, which is what made this path start
        // capturing digital silence (-91dB) once continuous capture was switched on.
        // Read the timeline instead: strictly more speech, and free.
        const _timeline = await (async () => { try { return await require('./timeline-job').timelineEnabled(); } catch { return false; } })();
        if (!await allowed()) return false;
        if (meter && !await hears()) {
            console.log(`[AI-Hear] stream ${stream.id}: seeing-only look (the AI viewers' Hearing is off)`);
        } else if (_timeline) {
            try {
                const from = Math.max(0, offset - await ai.captureIntervalSec());
                const rows = (!meter || await hears()) ? await db.getTimeline(stream.id, { kind: 'speech', from, to: offset, limit: 200 }) || [] : [];
                heard = rows.map(r => String(r.text || '').trim()).filter(Boolean).join(' ');
                heardSegments = rows.length
                    ? rows.map(r => ({ start: r.start_sec, end: r.end_sec, text: r.text }))
                    : null;
            } catch { /* fall through to empty */ }
            console.log(`[AI-Hear] stream ${stream.id}: from timeline transcript=${JSON.stringify((heard || '').slice(0, 100))}`);
        } else if (ai.transcriptionEnabled && await ai.transcriptionEnabled() && await hears()) {
            if (!await allowed()) return false;
            let audio = null;
            try {
                audio = require('./stream-audio').captureAudioChunk ? await require('./stream-audio').captureAudioChunk(stream, CHUNK_SEC, audioGate) : null;
                if (!await allowed()) return false;
                if (audio && await hearsNow()) {
                    const transcribe = require('./transcribe');
                    const language = await transcribe.speechLanguage(stream.user_id);
                    if (!await allowed()) return false;
                    // Live audio: the live lane and this stream's turn (12-21: it took the batch slot and waited behind VOD
                    // backfill, and could decode beside this stream's Studio captions). Its gate is asked once the turn
                    // and a slot are held, right before the decode (a Pause while it waited decodes nothing).
                    const tx = await transcribe.transcribeWavDetailed(audio, { offsetSec: Math.max(0, offset - CHUNK_SEC), live: true, streamKey: stream.id, language, guard: hearStill, gate: hearsNow });
                    if (!await allowed()) return false;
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
    // Hearing withdrawn while the speech was read: none of it is stored or rolled up.
    if ((heard || heardSegments) && (!await allowed('hear') || (meter && !await hears()))) { heard = ''; heardSegments = null; }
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

    let staged = null;
    let stored = null;
    let databaseAttempted = false;
    let committed = false;
    try {
        staged = await stageMomentFrame(image, stream.id, offset, allowed);
        if (!await allowed()) return false;
        // The file must already exist when PostgreSQL first makes the row visible.
        // Until then, the same-URL lookup in moment-frames refuses the prepared JPEG.
        if (staged) fs.renameSync(staged.tmp, staged.file);
        databaseAttempted = true;
        stored = await db.addStreamMemory({
            stream_id: stream.id, user_id: stream.user_id, offset_seconds: offset,
            description: memDesc, tags: r.tags, thumbnail_url: staged?.url || _stableThumb(stream.thumbnail_url),
            transcript_json: heardSegments,
            commitGuard: allowed, expectedBroadcast: stream.broadcast_id ?? stream.id, expectedStart: stream.started_at,
        });
        if (!stored?.changes || !await allowed()) return false;
        committed = true;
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
            if (memories.length > 1 && (!last.at || grew || stale) && (!meter || await hears())) {
                if (!await allowed()) return false;
                // A look's overview run sends the stream's speech: Hearing is asked again before it is built and sent.
                const summary = await ai.summarizeStreamMemories(memories, stream.id, meter, { guard: async () => await allowed('see') && await (meter ? hears() : memoryOn()) });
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
        return true;
    } catch (e) {
        console.warn('[AI] memory store failed:', e.message);
        return false;
    } finally {
        removeFrameFile(staged?.tmp);
        if (stored?.changes && !committed) {
            // Remove only this insert; concurrent readers never see its pointer without the file.
            try { await db.discardStreamMemory(stored.lastInsertRowid, stream.id); } catch (err) {
                console.warn('[AI] rejected frame reference not discarded:', err.message);
            }
        }
        if (staged && !committed) {
            // A failed response may hide a successful COMMIT. Never remove bytes still named by a
            // row, and leave an unreadable/ambiguous orphan inaccessible rather than breaking a receipt.
            let referenced = databaseAttempted;
            try { if (databaseAttempted) referenced = await db.hasStreamMemoryFrame(stream.id, staged.url); } catch { /* cannot prove absence */ }
            if (!referenced) removeFrameFile(staged.file);
        }
    }
}

const _captures = require('../utils/limit')('stream-memory-capture', 2);

async function tick() {
    if (!await ai.streamMemoryEnabled()) return;
    let streams = [];
    try { streams = await db.getListedStreams() || []; } catch { return; }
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

module.exports = { start, tick, captureMemoryNow };
