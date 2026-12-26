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
const frameVis = require('./frame-visibility');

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
 * throwaway vision call — the result is cached for every consumer. Resolves true only when a
 * new memory was stored. `meter` ({ ownerUserId, source, credentialSubject }) names who pays
 * for the runs this capture starts (12-19: the AI viewers' looks are their owner's spend, on the
 * site's AI under their daily cap or on their own key, not the site's stream-memory budget).
 */
// guard(step): the requester's own check right before each send ('see': the vision call, the store and the overview
// rollup it feeds; 'hear': the speech folded in). The AI viewers pass "Nothing leaves this computer"
// and their sense settings read now (viewers/local-only.js senseNow); a guard that refuses or throws stops that send.
// It is asked before the payer's own guard (meter.guard), so the payer's fence stays the last thing asked.
async function captureMemoryNow(stream, { allowFfmpeg = true, reason = 'manual', meter = null, guard = null } = {}) {
    if (stream && stream.unlisted) return false;   // nobody pays for looking at an unlisted stream (migration 0078)
    if (!stream || !stream.id) return Promise.resolve(false);
    if (!await ai.streamMemoryEnabled()) return Promise.resolve(false);
    // A payer's guard is its admission (12-21: a look the AI viewers asked for went on after Pause, Stop or Kill): it
    // is asked here, before the frame grab, and again before each run it pays for (ai-analysis.js _payer). 12-22
    // (review of #1612 on 819923ce): asked before a look joins a capture already running too, so a look its payer
    // refuses (Pause, Stop, Kill, consent, budget) never rides another capture, the site's own included.
    if (meter) {
        try { if (typeof meter.guard !== 'function' || await meter.guard() !== true) return false; } catch { return false; }
    }
    const existing = _inflight.get(stream.id);
    if (existing) return existing;
    const p = _analyzeOne(stream, { allowFfmpeg, reason, meter, guard }).then((ok) => ok === true).catch(() => false).finally(() => _inflight.delete(stream.id));
    _inflight.set(stream.id, p);
    _last.set(stream.id, Date.now());
    return p;
}

// ── Moment frames ────────────────────────────────────────────
// The live thumbnail a moment used to point at rotates every few seconds and is deleted
// within the hour, so every moment in the timeline ended up showing the placeholder
// pixel (a white box). Keep a small JPEG of the analysed frame per moment instead,
// under data/ai-moments/<streamId>/<offset>-<capture>.jpg (about 15 KB).
const MOMENTS_DIR = require('../paths').dir('AI_MOMENTS_PATH', 'ai-moments');
/** Stage on the destination filesystem, under a dot-directory the public route denies. */
async function _prepareMomentFrame(image, streamId, offset) {
    if (!image) return null;
    const fs = require('fs'), path = require('path');
    let frame = null;
    try {
        const sharp = require('sharp');
        // captureFrame returns a Buffer, filename or data URI.
        let input;
        if (Buffer.isBuffer(image)) input = image;
        else if (typeof image === 'string' && image.startsWith('data:')) {
            const m = image.match(/^data:[^;,]+;base64,(.*)$/s);
            if (!m) return null;
            input = Buffer.from(m[1], 'base64');
        } else input = fs.readFileSync(image);
        const dir = path.join(MOMENTS_DIR, String(streamId));
        fs.mkdirSync(dir, { recursive: true });
        const file = Math.max(0, Math.round(offset)) + '-' + require('crypto').randomUUID() + '.jpg';
        const staging = fs.mkdtempSync(path.join(dir, '.frame-'));
        frame = { staging, tempPath: path.join(staging, 'frame.jpg'), dir, file, url: '/data/ai-moments/' + streamId + '/' + file };
        await sharp(input).resize({ width: 320, withoutEnlargement: true }).jpeg({ quality: 72 }).toFile(frame.tempPath);
        return frame;
    } catch (e) {
        _discardMomentFrame(frame);
        console.warn('[AI-See] moment frame not saved:', e.message);
        return null;
    }
}
function _discardMomentFrame(frame) {
    // Remove only this capture's private staging, never a valid published frame.
    if (frame) { try { require('fs').rmSync(frame.staging, { recursive: true, force: true }); } catch { /* best effort */ } }
}
/**
 * Publish the prepared frame only if the exact active part/consent is still current at this handoff.
 * The memory row is inserted without the frame's URL; this transaction points the row at the
 * frame and renames the JPEG into place under the same locks, so a stored frame URL always
 * names bytes that exist. An unknown outcome (the transaction threw after the rename) is settled
 * by the database's own record of that transaction, never by reading the row: a readback can
 * run before a late COMMIT lands. The JPEG is removed only once PostgreSQL reports every
 * transaction that named it as aborted; committed, in progress or unreadable keeps it.
 */
async function _publishMomentFrame(frame, stream, expected, memoryId) {
    if (!frame || !expected || memoryId == null) { _discardMomentFrame(frame); return false; }
    const fs = require('fs'), path = require('path');
    const publicPath = path.join(frame.dir, frame.file);
    let renamed = false, named = false, committed = false;
    const xids = []; // every attempt that renamed the JPEG and could still commit naming it
    try {
        // db.tx may run this again after a retryable failure: only the attempt that returned counts.
        await db.tx(async () => {
            named = false;
            const locked = await db.lockCurrentSceneStream(stream.id);
            if (!locked) return;
            if (String(locked.user_id) !== String(stream.user_id)) return;
            if (!_sameScenePart(locked, expected) || !_sameSceneConsent(locked, expected)) return;
            if (Number(locked.ai_derivation_enabled) !== 1) return;
            const set = await db.setStreamMemoryThumbnail(memoryId, frame.url, { streamId: stream.id });
            if (Number(set?.changes) !== 1) return;
            // The id this transaction wrote under (the UPDATE assigned it), for settling an unknown outcome.
            const xid = (await db.get('SELECT pg_current_xact_id()::text AS xid'))?.xid;
            if (!xid) throw new Error('no transaction id for the frame handoff');
            // A failed rename throws and rolls the URL back with it.
            fs.renameSync(frame.tempPath, publicPath);
            renamed = named = true;
            xids.push(String(xid));
        });
        committed = named;
    } catch (e) {
        console.warn('[AI-See] moment frame handoff:', e.message);
    }
    if (renamed && !committed) {
        const states = [];
        for (const xid of xids) {
            let state = null;
            try { state = (await db.get('SELECT pg_xact_status(?::xid8) AS state', [xid]))?.state ?? null; } catch { /* unknown: keep */ }
            states.push(state);
        }
        if (states.includes('committed')) committed = true;
        else if (states.length && states.every(state => state === 'aborted')) {
            try { fs.rmSync(publicPath, { force: true }); } catch { /* best effort */ }
        } else {
            // In progress or unreadable: the COMMIT may still land, so the JPEG it would name stays.
            console.warn('[AI-See] moment frame handoff unsettled; keeping', frame.url);
        }
    }
    _discardMomentFrame(frame);
    return committed;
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
    return !!a && !!b && String(a.broadcast_id) === String(b.broadcast_id)
        && String(a.managed_stream_id ?? null) === String(b.managed_stream_id ?? null) && _sameSceneStart(a, b);
}
function _sameSceneConsent(a, b) {
    if (!a || !b) return false;
    const norm = value => value == null ? '' : String(value).trim();
    return norm(a.ai_derivation_enabled) === norm(b.ai_derivation_enabled)
        && norm(a.ai_derivation_generation) === norm(b.ai_derivation_generation);
}

async function _analyzeOne(stream, { allowFfmpeg = true, reason = 'periodic', meter = null, guard = null } = {}) {
    if (!meter) return await _analyzeLook(stream, { allowFfmpeg, reason, meter: null, guard });
    // A look the AI viewers pay for holds ONE reservation for all of its runs (the frame and the overview it may roll
    // up), taken before its frame grab and reconciled once when it is over (12-21, review of #1612 on 93a58326:
    // viewers/budget.js reserveLook). No room: no grab, no run.
    let look = null;
    try { look = typeof meter.reserve === 'function' ? await meter.reserve() : null; } catch { look = null; }
    if (!look || typeof look.begin !== 'function') return false;
    try { return await _analyzeLook(stream, { allowFfmpeg, reason, meter: { ...meter, look }, guard }); }
    finally { try { look.close(); } catch { /* */ } }
}

async function _analyzeLook(stream, { allowFfmpeg = true, reason = 'periodic', meter = null, guard = null } = {}) {
    const may = async (step) => { if (!guard) return true; try { return !!await guard(step); } catch { return false; } };
    // A queued task is not proof the broadcast is still active when capture starts, nor that a
    // provisional row was not replaced by a new broadcast/start while it waited in the queue.
    const current = await db.getCurrentSceneStream(stream.id);
    // An unlisted slot (migration 0078) gets no AI look: read at the part, not from the caller's snapshot.
    if (!current || current.unlisted || String(current.user_id) !== String(stream.user_id)) return false;
    if (_hasOwn(stream, 'broadcast_id')) {
        const expectedBroadcast = stream.broadcast_id == null ? String(stream.id) : String(stream.broadcast_id);
        if (String(current.broadcast_id) !== expectedBroadcast) return false;
    }
    if (stream.started_at != null && !_sameSceneStart(stream, current)) return false;
    if (_hasOwn(stream, 'managed_stream_id') && String(current.managed_stream_id ?? null) !== String(stream.managed_stream_id ?? null)) return false;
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
    const gate = { beforeCapture: admit };
    // The audio chunk and its decode: the requester's 'see' and 'hear' first, then the payer's hearing (its guard last).
    const hearsNow = async () => await may('see') && await may('hear') && await hears();
    const audioGate = { beforeCapture: hearsNow };
    let image = null;
    if (allowFfmpeg) { try { if (vision && vision.captureFrame) image = await vision.captureFrame(stream, gate); } catch { /* */ } }
    const frameObservedAt = image ? Date.now() : null;
    const origin = frameObservedAt != null ? await db.getCurrentSceneStream(stream.id) : current;
    if (!origin || origin.unlisted || !_sameScenePart(origin, current) || !_sameSceneConsent(origin, current)) return false;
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

    // The picture goes only while Media says this stream's recording is everybody's (a private, link-only or unreadable
    // one sends none: frame-visibility.js), asked here and again right before the request leaves.
    const look = async () => await may('see') && await frameVis.streamNow(stream) === 'public';
    if (!await look()) return false;
    // Checked again inside the run, right before the request leaves (after the frame's conversion); a payer's guard is
    // asked after these (ai-analysis _payer).
    const r = await ai.analyzeStreamFrame(image, meter, { includeSceneTags: true, guard: async () => await look() && await memoryOn() });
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
    // The speech is taken only for a look that still stands ('see') with hearing still on ('hear').
    if (await may('see') && await may('hear')) try {
        // When the continuous timeline is running it already transcribes ALL of the audio,
        // so grabbing another 12s chunk here would duplicate the work and — worse — open a
        // second PlainRTP consumer on the same producer, which is what made this path start
        // capturing digital silence (-91dB) once continuous capture was switched on.
        // Read the timeline instead: strictly more speech, and free.
        const _timeline = await (async () => { try { return await require('./timeline-job').timelineEnabled(); } catch { return false; } })();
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
            const audio = require('./stream-audio').captureAudioChunk ? await require('./stream-audio').captureAudioChunk(stream, CHUNK_SEC, audioGate) : null;
            if (audio && !await hearsNow()) { try { require('fs').unlinkSync(audio); } catch { /* */ } }
            else if (audio) {
                const transcribe = require('./transcribe');
                // Live audio: the live lane and this stream's turn (12-21: it took the batch slot and waited behind VOD
                // backfill, and could decode beside this stream's Studio captions). Its gate is asked once the turn
                // and a slot are held, right before the decode (a Pause while it waited decodes nothing).
                const tx = await transcribe.transcribeWavDetailed(audio, { offsetSec: Math.max(0, offset - CHUNK_SEC), live: true, streamKey: stream.id, language: await transcribe.speechLanguage(stream.user_id), gate: hearsNow });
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

    // Withdrawn while the vision call or the hearing ran: nothing of it is stored, rolled up or posted.
    if (!await may('see')) return false;
    // Inference/audio work may finish after a stop, replacement broadcast or consent transition
    // (including opt-out followed by opt-in). The insert atomically fences the same active part
    // and consent generation again, covering a change between this check and the write; the
    // frame is staged privately, and the row names it only once it is published after that commit,
    // under a current-part check. An insert whose reply is lost thus never names missing bytes.
    const final = await db.getCurrentSceneStream(stream.id);
    if (!final || final.unlisted || !_sameScenePart(final, current) || !_sameSceneConsent(final, current)) return false;
    const frame = await _prepareMomentFrame(image, stream.id, offset);
    let stored = null;
    try {
        // Only an actually captured live frame has a verified observation clock (frameObservedAt); the cached
        // thumbnail fallback has none and is stored as non-live 'cached' provenance so viewers ignore it.
        const liveObserved = frameObservedAt != null;
        stored = await db.addStreamMemory({
            stream_id: stream.id, user_id: stream.user_id, offset_seconds: offset,
            // Never the staged frame's URL here: it is attached only once its JPEG exists (_publishMomentFrame).
            description: memDesc, tags: r.tags, thumbnail_url: _stableThumb(stream.thumbnail_url),
            transcript_json: heardSegments,
            source: liveObserved ? 'live' : 'cached',
            captured_at: liveObserved ? new Date(frameObservedAt).toISOString() : null,
            broadcastId: current.broadcast_id,
            startedAt: current.started_at,
            consentGeneration: current.ai_derivation_generation,
            managedStreamId: current.managed_stream_id,
            sceneTags: liveObserved && Number(current.ai_derivation_enabled) === 1 ? r.sceneTags : null,
        });
    } catch (e) { _discardMomentFrame(frame); console.warn('[AI] memory store failed:', e.message); return false; }
    // A zero-row insert is a stale capture (stopped/replaced part, consent changed before commit)
    // or a duplicate moment: never publish its frame or feed it to titles, labels, summaries or live pastes.
    if (!stored?.changes) { _discardMomentFrame(frame); return false; }
    if (frame) await _publishMomentFrame(frame, stream, final, stored.lastInsertRowid);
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
            if (memories.length > 1 && (!last.at || grew || stale) && (!meter || await hears())) {
                if (!await may('see')) return true;   // the memory is stored; only the rollup rests
                // A look's overview run sends the stream's speech: Hearing is asked again before it is built and sent.
                const summary = await ai.summarizeStreamMemories(memories, stream.id, meter, { guard: async () => await may('see') && await (meter ? hears() : memoryOn()) });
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

    // Automatic live Paste stays off until Community can authorize the exact Live
    // part and consent generation in its own publication transaction, including retry.
    // Manual Paste creation (the acting-person route) is independent and unchanged.
    return true;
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
