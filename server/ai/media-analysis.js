/**
 * media-analysis.js — extract a spread of video FRAMES + sampled AUDIO from a media
 * file (local path OR presigned B2/R2 URL, via ffmpeg range requests) and turn them
 * into stream memories + an AI overview. This is what gives pre-existing VODs and
 * clips (which never had live memories) real AI overviews, combining vision + local
 * whisper transcription.
 */
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const db = require('../db/database');

function _tmp(ext) {
    return path.join(os.tmpdir(), `openvibe-ma-${Date.now()}-${Math.floor(Math.random() * 1e6)}.${ext}`);
}

// Track spawned ffmpeg/ffprobe children so a shutdown can kill them (see killActive).
const _active = new Set();
function _track(ff) {
    if (!ff) return ff;
    _active.add(ff);
    const drop = () => _active.delete(ff);
    ff.on('close', drop); ff.on('error', drop); ff.on('exit', drop);
    return ff;
}
function killActive() {
    let n = 0;
    for (const ff of _active) { try { ff.kill('SIGKILL'); n++; } catch { /* */ } }
    _active.clear();
    return n;
}

function _runFf(bin, args, killMs) {
    return new Promise((resolve) => {
        let ff;
        try { ff = _track(spawn(bin, args, { stdio: 'ignore' })); } catch { return resolve(false); }
        const t = setTimeout(() => { try { ff.kill('SIGKILL'); } catch { /* */ } }, killMs);
        ff.on('close', (c) => { clearTimeout(t); resolve(c === 0); });
        ff.on('error', () => { clearTimeout(t); resolve(false); });
    });
}

function _ffprobeDuration(src) {
    return new Promise((resolve) => {
        let out = '';
        let ff;
        try { ff = _track(spawn('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=nw=1:nk=1', src], { stdio: ['ignore', 'pipe', 'ignore'] })); }
        catch { return resolve(0); }
        ff.stdout.on('data', (d) => { out += d; });
        const t = setTimeout(() => { try { ff.kill('SIGKILL'); } catch { /* */ } resolve(0); }, 45000);
        ff.on('close', () => { clearTimeout(t); const n = parseFloat(String(out).trim()); resolve(Number.isFinite(n) ? n : 0); });
        ff.on('error', () => { clearTimeout(t); resolve(0); });
    });
}

async function _extractFrame(src, t) {
    const out = _tmp('jpg');
    // -ss before -i = fast seek (HTTP range for remote URLs).
    const ok = await _runFf('ffmpeg', ['-y', '-ss', String(Math.max(0, t)), '-i', src, '-frames:v', '1', '-vf', 'scale=640:-1', '-q:v', '5', out], 60000);
    if (ok && fs.existsSync(out) && fs.statSync(out).size > 512) return out;
    try { fs.existsSync(out) && fs.unlinkSync(out); } catch { /* */ }
    return null;
}

// Detect the "most active" moments cheaply via AUDIO loudness (ebur128 momentary
// loudness). Audio-only decode is far lighter than full video scene-detection, and
// loud moments are a good proxy for exciting/active parts. Returns timestamps (seconds)
// sorted loudest-first. Gated by a duration cap so we never heavy-decode huge VODs.
const ACTIVE_MAX_DURATION = 3 * 3600; // 3h — beyond this we skip detection and space uniformly
function _detectActiveTimes(src) {
    return new Promise((resolve) => {
        // ametadata prints, per frame: "pts_time:<t>" then "lavfi.r128.M=<loudness>".
        const args = ['-hide_banner', '-nostats', '-vn', '-i', src,
            '-af', 'ebur128=metadata=1,ametadata=mode=print:key=lavfi.r128.M',
            '-f', 'null', '-'];
        let ff;
        try { ff = _track(spawn('ffmpeg', args, { stdio: ['ignore', 'ignore', 'pipe'] })); }
        catch { return resolve([]); }
        const points = [];
        let pending = null;
        let buf = '';
        ff.stderr.on('data', (d) => {
            buf += d.toString();
            const lines = buf.split('\n');
            buf = lines.pop() || '';
            for (const line of lines) {
                const pm = line.match(/pts_time:([0-9.]+)/);
                if (pm) { pending = parseFloat(pm[1]); continue; }
                const lm = line.match(/lavfi\.r128\.M=(-?[0-9.]+)/);
                if (lm && pending != null) { points.push({ t: pending, loud: parseFloat(lm[1]) }); pending = null; }
            }
            if (points.length > 20000) { try { ff.kill('SIGKILL'); } catch { /* */ } } // safety cap
        });
        const timer = setTimeout(() => { try { ff.kill('SIGKILL'); } catch { /* */ } }, 180000);
        const done = () => { clearTimeout(timer); resolve(points); };
        ff.on('close', done);
        ff.on('error', () => { clearTimeout(timer); resolve([]); });
    });
}

// Pick up to `count` "active" timestamps spread across the timeline, avoiding anything
// within `minGap` of an already-chosen time. Falls back to uniform spacing when audio
// activity is unavailable (silent stream, detection skipped, etc.).
async function pickActiveTimes(src, duration, count, avoid = [], minGap = 20) {
    if (count <= 0 || !(duration > 0)) return [];
    const chosen = [];
    const tooClose = (t) => avoid.concat(chosen).some((x) => Math.abs(x - t) < minGap);
    if (duration <= ACTIVE_MAX_DURATION) {
        let pts = [];
        try { pts = await _detectActiveTimes(src); } catch { pts = []; }
        // Sort loudest-first; greedily take well-separated peaks.
        pts.sort((a, b) => b.loud - a.loud);
        for (const p of pts) {
            if (chosen.length >= count) break;
            const t = Math.max(1, Math.floor(p.t));
            if (t < 1 || t > duration - 1) continue;
            if (!tooClose(t)) chosen.push(t);
        }
    }
    // Fill any remainder with uniform points (covers silent/undetected media).
    if (chosen.length < count) {
        const need = count - chosen.length;
        for (let i = 1; i <= need + 1 && chosen.length < count; i++) {
            const t = Math.floor((duration * i) / (need + 2));
            if (t >= 1 && t <= duration - 1 && !tooClose(t)) chosen.push(t);
        }
    }
    return chosen.sort((a, b) => a - b);
}

// Extract a frame at each timestamp, vision-analyze it, and (optionally) store a stream
// memory. Returns [{t, description, tags}]. This is the shared frame→memory pipeline.
// see(): what Media says the item is now (frame-visibility.js), asked before each frame is taken and again right before
// it is sent. Anything but 'public' stops the pass: the frames not sent yet stay here, and out.withheld says why.
async function captureFrameMemories(src, times, { streamId = null, userId = null, offsetBase = 0, store = true, see = null } = {}) {
    const ai = require('./ai-analysis');
    const out = [];
    if (typeof see !== 'function') { out.withheld = 'unknown'; return out; }
    const still = async () => { const s = await see().catch(() => 'unknown'); if (s !== 'public') out.withheld = s; return s === 'public'; };
    for (const t of times) {
        if (!await still()) break;
        const fp = await _extractFrame(src, t);
        if (!fp) continue;
        let r = null;
        try { r = await ai.analyzeStreamFrame(fp, null, { guard: still }); } catch { /* */ }
        try { fs.unlinkSync(fp); } catch { /* */ }
        if (out.withheld) break;
        if (r && r.description) {
            out.push({ t, description: r.description, tags: r.tags });
            if (store && streamId) {
                try {
                    await db.addStreamMemory({
                        stream_id: streamId, user_id: userId,
                        offset_seconds: Math.round(offsetBase + t),
                        description: r.description, tags: r.tags, thumbnail_url: null,
                        source: 'recording',   // VOD/clip backfill: never a live observation
                    });
                } catch { /* */ }
            }
        }
    }
    return out;
}

// How many frames a VOD of this length is worth analyzing — scaled so short clips are
// cheap (2 calls) and long streams get proportionally more coverage (capped at 8).
function targetFrameCount(duration) {
    if (duration <= 300) return 2;    // ≤5 min: start + end
    if (duration <= 1200) return 4;   // ≤20 min
    if (duration <= 3600) return 6;   // ≤1 h
    return 8;                          // > 1 h
}

// The REQUIRED anchor timestamps: the very start, right before the end, and (for VODs
// over 5 minutes) the middle. These guarantee the timeline always brackets the VOD.
function anchorTimes(duration) {
    const start = 1;
    const end = Math.max(2, Math.floor(duration - 2));
    const anchors = [start, end];
    if (duration > 300) anchors.push(Math.floor(duration / 2));
    return [...new Set(anchors)].sort((a, b) => a - b);
}

// Build the full set of frame timestamps for a VOD: guaranteed anchors + active-moment
// fills up to the target, skipping anything already covered by `existingOffsets`.
async function pickFrameTimes(src, duration, { existingOffsets = [], maxFrames = null } = {}) {
    const target = maxFrames || targetFrameCount(duration);
    const tol = Math.min(30, Math.max(8, Math.floor(duration * 0.06)));
    const covered = (t) => existingOffsets.some((o) => Math.abs(o - t) <= tol);
    const picks = [];
    for (const a of anchorTimes(duration)) if (!covered(a)) picks.push(a);
    const remaining = target - existingOffsets.length - picks.length;
    if (remaining > 0) {
        const active = await pickActiveTimes(src, duration, remaining, existingOffsets.concat(picks), tol);
        for (const t of active) picks.push(t);
    }
    return [...new Set(picks)].sort((a, b) => a - b);
}

// Transcribe the audio: full for short media, else 3 spread 60s windows. Returns
// { text, segments:[{start,end,text}] } with segment times relative to the recording.
// Does the source carry an audio stream at all? Video-only recordings (screen shares with
// no mic, some RS robots) used to fail ffmpeg's wav extraction, burn 8 retries and end up
// 'failed' — they are simply silent and should be terminal 'empty' on the first pass.
function _ffprobeHasAudio(src) {
    return new Promise((resolve) => {
        let out = '';
        let p;
        try {
            p = _track(spawn('ffprobe', ['-v', 'error', '-select_streams', 'a', '-show_entries', 'stream=codec_type', '-of', 'csv=p=0', src], { stdio: ['ignore', 'pipe', 'ignore'] }));
        } catch { return resolve(null); }
        const t = setTimeout(() => { try { p.kill('SIGKILL'); } catch { /* */ } resolve(null); }, 30000);
        p.stdout.on('data', (d) => { out += d; });
        p.on('close', (c) => { clearTimeout(t); resolve(c === 0 ? /audio/.test(out) : null); });
        p.on('error', () => { clearTimeout(t); resolve(null); });
    });
}

/**
 * One window of a recording, transcribed by OpenVibe.AI (live.media.transcribe; roadmap WS-O task 2): AI reads the
 * recording where it lies (range requests, nothing downloaded), loudness-normalises it and runs whisper.cpp with the
 * same models; low power while streams are live. → { ok, segments, error }
 */
async function _aiWindow(src, start, len, language = 'en', ref = null) {
    const aiService = require('./ai-service');
    const r = await aiService.run('live.media.transcribe', {
        media_url: src, language: language || 'en', start_sec: start, seconds: Math.max(0, Math.round(len)), low_power: require('./transcribe').isLowPower(),
    }, { waitMs: 60000, pollMs: 20 * 60000 });
    const out = aiService.usable(r);
    if (!out) return { ok: false, segments: [], error: (r && r.error && (r.error.code || r.error.detail)) || 'OpenVibe.AI did not transcribe' };
    if (out.floor && out.floor.rule) await flagged(out.floor.rule, src, start, ref);
    return { ok: true, segments: (out.segments || []).filter(g => g && g.text).map(g => ({ start: Number(g.start) || 0, end: Number(g.end) || 0, text: String(g.text) })), error: null, floor: out.floor || null };
}

/**
 * A window whose words read as one of the hard floor's lines (OpenVibe.AI delivers it flagged, never drops it,
 * 2026-11-15): counted for the operator alert (live_transcript_floor_flags_total{rule}, deploy/prometheus), logged
 * with the recording's path and the window's start, and kept for staff review (server/admin/transcript-flags.js: the
 * VOD or clip and the second, the queue on openvibe.network/admin), never the words or the signed URL's query.
 */
let floorCounter = null;
function registerMetrics(registry) {
    if (registry && typeof registry.counter === 'function') {
        floorCounter = registry.counter({ name: 'live_transcript_floor_flags_total', help: 'Transcribed windows whose words read as a hard-floor line, by rule (for review)', labelNames: ['rule'] });
    }
}
async function flagged(rule, src, start, ref = null) {
    const name = String(rule).replace(/[^a-z_]/g, '').slice(0, 32) || 'unknown';
    try { if (floorCounter) floorCounter.inc({ rule: name }); } catch { /* metrics are best-effort */ }
    let where = '';
    try { where = new URL(String(src)).pathname; } catch { where = '(a local file)'; }
    console.warn(`[transcribe] a window of ${where} at ${Math.round(Number(start) || 0)} s reads as the floor's ${name} line: flagged for review`);
    await require('../admin/transcript-flags').record({ rule: name, src, startSec: start, ref });
}

// AI errors that a later attempt will not fix: anything else (its whisper down, a run interrupted, a timeout) is worth
// waiting out rather than skipping the window.
const PERMANENT_AI_ERRORS = new Set(['media.unreadable', 'media.not_found', 'media.too_long', 'validation.failed']);

async function _transcribeSpan(src, duration, { resumeFromSec = 0, priorSegments = null, onWindow = null, userId = null, language = null, ref = null } = {}) {
    const transcribe = require('./transcribe');
    // Recordings on Media are transcribed by OpenVibe.AI; only a local file (legacy) is still decoded here.
    const viaAi = /^https?:\/\//i.test(String(src || '')) && require('./ai-service').enabled();
    if (!viaAi && !transcribe.available()) return { text: '', segments: [], ok: false, error: 'whisper unavailable' };
    // The channel's language (C11): a Japanese stream is heard as Japanese, not decoded as English.
    const lang = language || (userId ? await transcribe.speechLanguage(userId, { local: !viaAi }) : 'en');
    if (viaAi && duration > 0 && duration <= 200) {
        const w = await _aiWindow(src, 0, 0, lang, ref);
        return { text: w.segments.map(g => g.text).join(' ').replace(/\s+/g, ' ').trim(), segments: w.segments, ok: w.ok, error: w.error };
    }
    if (duration > 0 && duration <= 200) {
        return await transcribe.transcribeMediaDetailed(src, { seconds: 0, timeoutMs: 300000, language: lang });
    }
    // FULL coverage, not a sample. This used to take three 60-second windows at 10%/45%/80%
    // of the recording, so a 4-hour VOD produced 3 minutes of transcript and the rest was
    // simply never heard. Walk the whole thing in windows instead.
    //
    // Affordable because the decoder is VAD-gated: measured on this stream only ~13% of
    // audio contains a voice, and VAD cut a 60s decode from 51.0s to 24.0s while also
    // removing a trailing hallucination. Windows are processed one at a time and the whole
    // pass runs from the backfill queue, which already drops to low power while live.
    const WINDOW_SEC = 300;
    const parts = [];
    // Resume support: a deploy/restart used to throw away every finished window of an
    // hour-long VOD. Callers persist progress after each window (onWindow) and hand the
    // finished segments back (priorSegments/resumeFromSec) so we continue, not restart.
    const segments = Array.isArray(priorSegments) ? [...priorSegments] : [];
    let anyOk = segments.length > 0, lastErr = null;
    const total = Math.max(0, Math.floor(duration || 0));
    const windows = [];
    const firstStart = Math.max(0, Math.floor((resumeFromSec || 0) / WINDOW_SEC) * WINDOW_SEC);
    for (let start = firstStart; start < total; start += WINDOW_SEC) windows.push(start);
    if (firstStart > 0) console.log(`[AI] transcript resuming at ${Math.round(firstStart / 60)}min of ${Math.round(total / 60)}min (${segments.length} segments kept)`);
    // Safety valve for absurdly long recordings so one VOD cannot occupy the queue forever.
    const MAX_WINDOWS = Math.max(1, parseInt(process.env.AI_VOD_MAX_WINDOWS, 10) || 96); // 8h
    if (windows.length > MAX_WINDOWS) {
        console.warn(`[AI] VOD is ${Math.round(total / 60)}min — transcribing the first ${MAX_WINDOWS * WINDOW_SEC / 60}min only`);
        windows.length = MAX_WINDOWS;
    }
    let stopped = null;
    for (const start of windows) {
        const len = Math.min(WINDOW_SEC, total - start);
        if (viaAi) {
            const w = await _aiWindow(src, start, len, lang, ref);
            if (w.ok) anyOk = true; else lastErr = w.error || lastErr;
            if (w.segments.length) segments.push(...w.segments);
            if (w.ok && typeof onWindow === 'function') {
                try { await onWindow(Math.min(total, start + len), segments); } catch { /* progress is best-effort */ }
            }
            // A window AI cannot do right now (its whisper's circuit open, the run interrupted): stop here. The caller
            // retries later from this window (progress is saved per window), instead of storing a transcript with a
            // hole where this window was (10-14: 46 windows of one recording failed in the same second and were skipped).
            if (!w.ok && !PERMANENT_AI_ERRORS.has(w.error)) { stopped = { atSec: start, error: w.error || 'OpenVibe.AI did not transcribe' }; break; }
            continue;
        }
        const wav = _tmp('wav');
        const ffOk = await _runFf('ffmpeg', ['-y', '-ss', String(start), '-i', src, '-t', String(len), '-vn', '-ac', '1', '-ar', '16000', '-af', 'loudnorm=I=-16:TP=-1.5:LRA=11', '-f', 'wav', wav], 180000);
        if (ffOk) {
            const r = await transcribe.transcribeWavDetailed(wav, { timeoutMs: 600000, offsetSec: start, language: lang });
            if (r.ok) anyOk = true; else lastErr = r.error || lastErr;
            if (r.segments && r.segments.length) segments.push(...r.segments);
            if (r.ok && typeof onWindow === 'function') {
                try { await onWindow(Math.min(total, start + len), segments); } catch { /* progress is best-effort */ }
            }
        } else { lastErr = 'ffmpeg window extract failed'; }
        try { fs.existsSync(wav) && fs.unlinkSync(wav); } catch { /* */ }
    }
    segments.sort((a, b) => (a.start || 0) - (b.start || 0));
    parts.length = 0;
    for (const s of segments) if (s.text) parts.push(s.text);
    // ok=true only if at least one window ran the full ffmpeg+whisper pipeline cleanly.
    // If every window failed (unreadable source, etc.) we return ok=false so the caller
    // retries instead of marking the VOD permanently silent.
    // Windows are contiguous now, so the transcript reads as continuous prose rather than
    // three disconnected excerpts joined by an ellipsis.
    const text = parts.join(' ').replace(/\s+/g, ' ').trim();
    // partial: stopped at a window worth retrying; the text so far is what came before it.
    if (stopped) return { text, segments, ok: false, partial: true, stoppedAtSec: stopped.atSec, error: stopped.error };
    return { text, segments, ok: anyOk, error: anyOk ? null : lastErr };
}

/**
 * Analyze a media source (ffmpeg-consumable path or URL): spread frames → vision
 * descriptions (optionally stored as memories) + sampled transcript → overview.
 * @returns {{ overview, transcript, segments, transcriptOk, frames, duration }}
 */
async function analyzeMedia(src, { streamId = null, userId = null, numFrames = null, storeMemories = false, offsetBase = 0, audioOnly = false, ref = null } = {}) {
    if (!src) return { overview: null, transcript: '', frames: [], duration: 0 };
    // Lazy require (avoids a load-time circular dep with ai-analysis, which pulls us in).
    const ai = require('./ai-analysis');
    const duration = await _ffprobeDuration(src);
    const vis = require('./frame-visibility');
    const see = ref && (ref.kind === 'vod' || ref.kind === 'clip') && ref.id != null ? () => vis.itemNow(ref.kind, ref.id) : null;
    let frames = [];
    // An audio-only recording has no frame to take (Media#240/R4): skip frame extraction entirely instead of asking
    // ffmpeg for pictures that do not exist on every retry. The transcript is the whole analysis.
    if (audioOnly) frames = [];
    else if (duration <= 2) {
        // Tiny media — one frame.
        const one = await captureFrameMemories(src, [1], { streamId, userId, offsetBase, store: storeMemories, see });
        frames = one;
    } else {
        // Guaranteed start/end (+mid for >5min) plus active-moment fills, cost-scaled.
        const times = await pickFrameTimes(src, duration, { maxFrames: numFrames });
        frames = await captureFrameMemories(src, times, { streamId, userId, offsetBase, store: storeMemories, see });
    }

    const { text: transcript, segments, ok: transcriptOk } = await _transcribeSpan(src, duration, { userId, ref });

    let overview = null;
    if ((frames.length || transcript) && await ai.isEnabled() && await ai.bulkWithinBudget()) {
        // The prompt lives in OpenVibe.AI (workflow live.media.overview). A summary the hard floor refused is held for
        // the moderators (reason 'summary', on the VOD's or clip's AI state row, so the overview sweeps leave it)
        // rather than vanishing; nothing is published for it. A hold that could not be written throws here: the caller
        // would otherwise mark the recording done with nothing to say, and the refusal would be lost with no review.
        let holdFailed = null;
        const o = await require('./ai-service').structured('live.media.overview', { frames: frames.map(f => String(f.description || '').slice(0, 1000)).filter(Boolean).slice(0, 60), transcript: String(transcript || '').slice(0, 200000) }, {
            meter: { kind: 'media_overview', role: 'legacy', ownerUserId: userId },
            onRefused: async (rule) => {
                try { await require('../admin/transcript-flags').holdSummary({ kind: ref && ref.kind, id: ref ? ref.id : null, userId: ref ? ref.userId : null, rule, src }); } catch (e) { holdFailed = e; }
            },
        });
        if (holdFailed) throw new Error(`the refused summary could not be held for review: ${holdFailed.message}`);
        overview = o && o.overview ? String(o.overview).slice(0, 2000) : null;
    }
    // transcriptOk: speech-to-text heard the media (an empty transcript then means no speech, not a failure).
    // withheld: 'hidden' (the words only were used) or 'unknown' (the caller asks again later), when frames were held back.
    return { overview: overview || null, transcript: transcript || '', segments: segments || [], transcriptOk: !!transcriptOk, frames, duration, withheld: frames.withheld || null };
}

/**
 * Transcript-only: probe duration then whisper-transcribe (FREE local, no vision).
 * @returns {Promise<{text:string, segments:Array}>}
 */
async function transcribeOnly(src, opts = {}) {
    if (!src) return { text: '', segments: [], ok: false, error: 'no source' };
    const hasAudio = await _ffprobeHasAudio(src);
    if (hasAudio === false) return { text: '', segments: [], ok: true, noAudio: true, error: null };
    const duration = await _ffprobeDuration(src);
    try { return await _transcribeSpan(src, duration, opts); } catch (e) { return { text: '', segments: [], ok: false, error: e.message }; }
}

module.exports = {
    registerMetrics,
    _flagged: flagged, _aiWindow,
    analyzeMedia, transcribeOnly, killActive,
    probeDuration: _ffprobeDuration,
    pickFrameTimes, pickActiveTimes, captureFrameMemories, anchorTimes, targetFrameCount,
};
