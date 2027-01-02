/**
 * stream-audio.js — Capture a short audio chunk from a LIVE stream to a wav file,
 * for feeding into speech-to-text. Supports both ingest paths:
 *   - RTMP:  pull the HTTP-FLV output (http://127.0.0.1:<flvPort>/live/<key>.flv)
 *   - WHIP:  create a mediasoup PlainRTP consumer off the live audio producer
 *            (mirrors the thumbnail service's video grabber).
 *
 * Returns a path to a 16kHz mono wav on success, or null. Caller deletes the file.
 */
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const config = require('../config');
const { allocateRtpPair } = require('../streaming/rtp-ports');
const { SDP_ARG } = require('../media-plane/client');
const db = require('../db/database');

const FLV_PORT = (config.rtmp?.port || 1935) + 8000;

function tmpWav(streamId) {
    return path.join(os.tmpdir(), `openvibe-aihear-${streamId}-${Date.now()}.wav`);
}

async function resolveStreamKey(stream) {
    if (stream.managed_stream_key) return stream.managed_stream_key;
    try { return (await db.getUserById(stream.user_id))?.stream_key || null; } catch { return null; }
}

function runFfmpeg(args, killMs) {
    return new Promise((resolve) => {
        let ff;
        try { ff = spawn('ffmpeg', args, { stdio: 'ignore' }); }
        catch { return resolve(false); }
        const killTimer = setTimeout(() => { try { ff.kill('SIGKILL'); } catch {} }, killMs);
        ff.on('close', (code) => { clearTimeout(killTimer); resolve(code === 0); });
        ff.on('error', () => { clearTimeout(killTimer); resolve(false); });
    });
}

// A one-shot chunk may be asked for by work that can be revoked while it waits (an AI viewers' look: Pause, Stop,
// Kill, consent; Stream Memory switched off). Its gate { beforeCapture, signal } is asked after every await and right
// before a decode starts or an SFU consumer or OpenRestream tap is opened (12-21, review of #1612 on e5386dfa); an
// aborted signal closes it as well.
async function mayCapture(gate) {
    if (!gate) return true;
    if (gate.signal?.aborted) return false;
    try { if (typeof gate.beforeCapture === 'function' && await gate.beforeCapture() !== true) return false; }
    catch { return false; }
    return !gate.signal?.aborted;
}

async function captureRtmp(stream, seconds, gate = null) {
    if (!await mayCapture(gate)) return null;
    const streamKey = await resolveStreamKey(stream);
    if (!streamKey) return null;
    if (!await mayCapture(gate)) return null;
    const out = tmpWav(stream.id);
    const url = `http://127.0.0.1:${FLV_PORT}/live/${streamKey}.flv`;
    const ok = await runFfmpeg([
        '-y',
        '-rw_timeout', '10000000',
        '-analyzeduration', '3000000', '-probesize', '2000000',
        '-i', url,
        '-t', String(seconds),
        '-vn', '-ac', '1', '-ar', '16000',
        '-f', 'wav', out,
    ], (seconds + 10) * 1000);
    if (ok && await mayCapture(gate) && fs.existsSync(out) && fs.statSync(out).size > 1024) return out;
    try { fs.existsSync(out) && fs.unlinkSync(out); } catch {}
    return null;
}

function formatFmtp(params) {
    if (!params || typeof params !== 'object') return '';
    return Object.entries(params)
        .filter(([, v]) => v !== undefined && v !== null && v !== '')
        .map(([k, v]) => `${k}=${v}`)
        .join(';');
}

// Open a long-lived mediasoup PlainRTP consumer on the stream's audio producer and write
// the SDP ffmpeg needs to decode it. Shared by the one-shot chunk grab and the continuous
// capture, so there is exactly one copy of the SDP construction.
// Returns { sdpPath, cleanup } or null.
async function _prepareWebrtcSource(stream, gate = null, { plane = false } = {}) {
    let webrtcSFU;
    try { webrtcSFU = require('../streaming/webrtc-sfu'); } catch { return null; }
    const roomId = `stream-${stream.id}`;

    let audioProducer;
    try { audioProducer = await webrtcSFU.waitForProducer(roomId, 'audio', 6000); }
    catch { console.warn(`[AI-Hear] stream ${stream.id}: no audio producer (waitForProducer timeout)`); return null; }
    if (!audioProducer) { console.warn(`[AI-Hear] stream ${stream.id}: no audio producer`); return null; }

    // RTP port range distinct from recorder (25100) and thumbnail (26100). Probe for a
    // genuinely free pair rather than deriving one from stream.id — the old arithmetic
    // jittered across only 20 slots and never checked, so overlapping captures could aim
    // mediasoup at a socket another capture already owned.
    let rtpPort, rtcpPort;
    try { ({ rtpPort, rtcpPort } = await allocateRtpPair(26300)); }
    catch (e) { console.warn(`[AI-Hear] stream ${stream.id}: ${e.message}`); return null; }

    if (!await mayCapture(gate)) return null;
    let consumer;
    try {
        // On a media plane that runs the capture, the transport says whose it is, for the next Live (adoptPlaneCaptures).
        consumer = await webrtcSFU.createPlainConsumer(roomId, audioProducer.id, '127.0.0.1', rtpPort, rtcpPort,
            plane ? { appData: { capture: { streamId: stream.id, kind: 'speech' } } } : undefined);
    } catch (e) { console.warn(`[AI-Hear] stream ${stream.id}: plain consumer failed:`, e.message); return null; }

    const pt = consumer.payloadType;
    const codecName = (consumer.mimeType || 'audio/opus').split('/')[1] || 'opus';
    const clockRate = consumer.clockRate || 48000;
    const channels = consumer.channels || 2;
    const aCodec = consumer.rtpParameters?.codecs?.[0] || {};
    const audioProtocol = Array.isArray(aCodec.rtcpFeedback) && aCodec.rtcpFeedback.length > 0 ? 'RTP/AVPF' : 'RTP/AVP';

    // Build the SDP the SAME way the (working) VOD recorder does — including the
    // opus fmtp params and the rtcp line, which ffmpeg needs to decode cleanly.
    const sdpLines = [
        'v=0',
        'o=- 0 0 IN IP4 127.0.0.1',
        's=OpenVibe.Live AI Hear',
        'c=IN IP4 127.0.0.1',
        't=0 0',
        `m=audio ${rtpPort} ${audioProtocol} ${pt}`,
        `a=rtpmap:${pt} ${codecName}/${clockRate}/${channels}`,
        `a=rtcp:${rtcpPort} IN IP4 127.0.0.1`,
    ];
    if (consumer.ssrc) sdpLines.push(`a=ssrc:${consumer.ssrc} cname:aihear-audio`);
    const fmtp = formatFmtp(consumer.codecParameters);
    if (fmtp) sdpLines.push(`a=fmtp:${pt} ${fmtp}`);
    if (Array.isArray(consumer.headerExtensions)) {
        for (const ext of consumer.headerExtensions) {
            if (ext && ext.uri && ext.id) sdpLines.push(`a=extmap:${ext.id} ${ext.uri}`);
        }
    }
    sdpLines.push('a=recvonly');
    sdpLines.push('');
    const sdpContent = sdpLines.join('\r\n');
    const sdpPath = path.join(os.tmpdir(), `openvibe-aihear-${stream.id}-${Date.now()}.sdp`);

    const cleanup = () => {
        try { webrtcSFU.closePlainConsumer(roomId, consumer.transportId); } catch {}
        try { fs.existsSync(sdpPath) && fs.unlinkSync(sdpPath); } catch {}
    };

    if (plane) return { sdp: sdpContent, cleanup, producerId: audioProducer.id, transportId: consumer.transportId };
    try { fs.writeFileSync(sdpPath, sdpContent, 'utf8'); }
    catch { cleanup(); return null; }
    return { sdpPath, cleanup, producerId: audioProducer.id };
}

// OpenRestream holds this stream's ingest (a robot's camera, a WHIP or RTMP encoder on an OpenRestream slot): its audio
// is OpenRestream's, never on Live's SFU or FLV output (12-05: 0 of 51 robot streams in a week had a transcript, so no
// AI moments and no Rundown). WebRTC: a tap (OpenRestream POST /api/v1/sessions/:id/taps) sends the audio as RTP to a
// port here; RTMP: OpenRestream's own HTTP-FLV playback. Answers null when OpenRestream does not hold the stream, and
// { inputArgs: null } when it does but has nothing to give yet (the caller then tries again later, not Live's paths).
async function _prepareOpenreSource(stream, gate = null) {
    let mirror;
    try { mirror = require('../openre/mirror'); } catch { return null; }
    const session = await mirror.sessionForStream(stream.id).catch(() => null);
    if (!session) return null;
    const none = { inputArgs: null, cleanup: () => {}, producerId: null };
    const client = require('../openre/openre-client');
    if (session.state !== 'live' || !client.enabled()) return none;
    if (String(stream.protocol || '').toLowerCase() === 'rtmp') {
        const pb = await client.playback(session.session_id).catch(() => null);
        const url = pb && pb.flv && pb.flv.internal_url;
        if (!url || !/^http:\/\/127\.0\.0\.1:\d+\//.test(String(url))) return none;
        return { inputArgs: ['-thread_queue_size', '2048', '-i', String(url)], cleanup: () => {}, producerId: null };
    }
    let rtpPort;
    try { ({ rtpPort } = await allocateRtpPair(26300)); } catch (e) { console.warn(`[AI-Hear] stream ${stream.id}: ${e.message}`); return none; }
    if (!await mayCapture(gate)) return none;
    let tap;
    try {
        const r = await client.request('POST', `/api/v1/sessions/${session.session_id}/taps`, { body: { audio_port: rtpPort } });
        tap = r && r.tap;
    } catch (e) {
        console.warn(`[AI-Hear] stream ${stream.id}: OpenRestream tap refused (${e.status || ''} ${e.message})`);
        return none;
    }
    if (!tap || !tap.id || !/m=audio /.test(String(tap.sdp || ''))) return none;
    const sdpPath = path.join(os.tmpdir(), `openvibe-aihear-${stream.id}-${Date.now()}.sdp`);
    const cleanup = () => {
        client.request('DELETE', `/api/v1/sessions/${session.session_id}/taps/${tap.id}`).catch(() => {});
        try { fs.existsSync(sdpPath) && fs.unlinkSync(sdpPath); } catch { /* */ }
    };
    try { fs.writeFileSync(sdpPath, String(tap.sdp), 'utf8'); } catch { cleanup(); return none; }
    return { inputArgs: [...SDP_INPUT_ARGS, '-i', sdpPath], cleanup, producerId: null };
}

// Common ffmpeg input flags for reading an RTP/SDP source. Tolerant of the packet loss and
// timestamp weirdness that shows up on a live ingest.
const SDP_INPUT_ARGS = [
    '-protocol_whitelist', 'file,rtp,udp',
    '-thread_queue_size', '2048',
    '-analyzeduration', '5000000', '-probesize', '5000000',
    '-use_wallclock_as_timestamps', '1',
    '-fflags', '+genpts+discardcorrupt+igndts',
    '-err_detect', 'ignore_err',
];

// Loudness normalisation. Measured capture level on this stream was mean -32.8dB /
// max -4.4dB — plenty of headroom but a low average, which is exactly the signal a
// recogniser struggles with. loudnorm brought a real 60s clip from -31.1dB to -26.2dB.
const LOUDNORM = 'loudnorm=I=-16:TP=-1.5:LRA=11';

async function captureWebrtc(stream, seconds, gate = null) {
    if (!await mayCapture(gate)) return null;
    const ext = await _prepareOpenreSource(stream, gate).catch(() => null);
    if (!await mayCapture(gate)) { try { if (ext && ext.cleanup) ext.cleanup(); } catch { /* */ } return null; }
    let src = ext;
    if (!ext) {
        const sfu = await _prepareWebrtcSource(stream, gate);
        src = sfu ? { inputArgs: [...SDP_INPUT_ARGS, '-i', sfu.sdpPath], cleanup: sfu.cleanup } : null;
    }
    if (!src || !src.inputArgs) return null;
    const { cleanup } = src;
    if (!await mayCapture(gate)) { try { cleanup(); } catch { /* */ } return null; }
    const out = tmpWav(stream.id);

    const ok = await runFfmpeg([
        '-y', ...src.inputArgs,
        '-t', String(seconds),
        '-vn', '-ac', '1', '-ar', '16000', '-af', LOUDNORM,
        '-f', 'wav', out,
    ], (seconds + 12) * 1000);

    cleanup();
    if (ok && !await mayCapture(gate)) {
        try { fs.existsSync(out) && fs.unlinkSync(out); } catch {}
        return null;
    }
    const size = (ok && fs.existsSync(out)) ? fs.statSync(out).size : 0;
    if (size > 8000) { // >~0.25s of 16k mono; smaller = effectively empty
        // Size proves nothing: WAV is uncompressed, so 12s of pure SILENCE is the same
        // 384KB as 12s of speech. Measure the actual level — an empty transcript on a
        // silent capture is an audio-path bug, on a loud capture it is a model problem,
        // and until now we could not tell the two apart.
        try {
            // volumedetect reports on STDERR, so spawnSync (execFileSync returns stdout).
            const { spawnSync } = require('child_process');
            const r = spawnSync('ffmpeg', ['-hide_banner', '-i', out, '-af', 'volumedetect', '-f', 'null', '-'],
                { encoding: 'utf8', timeout: 15000 });
            const err = (r && r.stderr) || '';
            const mean = /mean_volume:\s*(-?[\d.]+) dB/.exec(err);
            const max = /max_volume:\s*(-?[\d.]+) dB/.exec(err);
            console.log(`[AI-Hear] stream ${stream.id}: capture level mean=${mean ? mean[1] : '?'}dB max=${max ? max[1] : '?'}dB (${size} bytes)`);
        } catch (e) { console.log(`[AI-Hear] stream ${stream.id}: volumedetect failed: ${e.message}`); }
        return out;
    }
    console.warn(`[AI-Hear] stream ${stream.id}: capture produced ${size} bytes (ffmpeg ok=${ok}) — treating as empty`);
    try { fs.existsSync(out) && fs.unlinkSync(out); } catch {}
    return null;
}

/**
 * Capture ~`seconds` of the stream's audio to a 16kHz mono wav.
 * Picks the ingest path from the stream protocol, with a fallback.
 * @returns {Promise<string|null>} wav path (caller unlinks) or null.
 */
async function captureAudioChunk(stream, seconds = 12, gate = null) {
    if (!stream) return null;
    if (!await mayCapture(gate)) return null;
    const proto = String(stream.protocol || '').toLowerCase();
    try {
        // An OpenRestream stream (either protocol) is heard through OpenRestream (_prepareOpenreSource).
        if (await require('../openre/mirror').ownsStream(stream.id).catch(() => false)) {
            if (!await mayCapture(gate)) return null;
            return await captureWebrtc(stream, seconds, gate);
        }
        if (proto === 'rtmp') {
            return await captureRtmp(stream, seconds, gate);
        }
        // webrtc/whip (and jsmpeg, which also flows through the SFU room) → try SFU first
        const viaSfu = await captureWebrtc(stream, seconds, gate);
        if (viaSfu) return viaSfu;
        if (!await mayCapture(gate)) return null;
        // Fallback: some setups still expose an FLV mirror
        return await captureRtmp(stream, seconds, gate);
    } catch (err) {
        console.warn(`[AI-Hear] audio capture failed for stream ${stream.id}:`, err.message);
        return null;
    }
}

// ── Continuous capture ────────────────────────────────────────────────────────────────
// The old model grabbed a 12s chunk every 120s. Measured against real stream audio that
// captures almost nothing: the stream is only ~13% speech, so sampling 10% of wall-clock
// caught roughly 1% of what was actually said — six of ten sampled slices contained no
// speech at all and produced only a bare "you", which the noise filter then deleted.
//
// Instead run ONE long-lived ffmpeg per stream that writes rolling WAV segments. Latency
// is explicitly not a concern here, so segments are consumed behind live at low priority.
// Cost is bounded by VAD: only the ~13% of audio containing a voice reaches the decoder.
// Segment length is the dominant term in transcription lag: audio at the START of a
// segment cannot be decoded until the whole segment has been written, so a 30s segment
// meant ~30s of latency before whisper even saw it. Shorter segments trade a little
// accuracy — a phrase spanning a boundary gets split in two — for much lower lag.
// 10s is the balance point; most boundaries land in silence anyway, since only ~13% of
// this audio is speech. Tune with AI_HEAR_SEGMENT_SEC.
const SEGMENT_SEC = Math.max(5, Math.min(120, parseInt(process.env.AI_HEAR_SEGMENT_SEC, 10) || 10));
// A stream whose viewers see its words as captions (encoder-captions.js) waits less with shorter segments: a line
// shows up to a segment after it was said. Only for those streams, and only while the live lane carries them
// (timeline-job.js restarts the capture with this length, and back). Tune with AI_HEAR_CAPTION_SEGMENT_SEC.
const CAPTION_SEGMENT_SEC = Math.max(2, Math.min(SEGMENT_SEC, parseInt(process.env.AI_HEAR_CAPTION_SEGMENT_SEC, 10) || 4));
const segSecOf = (v) => (Number(v) > 0 ? Number(v) : SEGMENT_SEC);
const SPOOL_ROOT = require('../paths').data('asr');
// Hard cap on spooled audio per stream. The box has ~34GB free on a filesystem that
// openvibe.media is actively growing into, so an unbounded spool is not an option.
const MAX_SPOOL_FILES = Math.max(4, parseInt(process.env.AI_HEAR_MAX_SPOOL, 10) || 40);

const _capturing = new Map();   // streamId -> { ff, dir, cleanup, startedAt, producerId, firstIndex }
// Streams whose spool this process has started: only the first start drops leftover segments (a previous process's,
// numbered from 0 again); a restart in this process continues the numbering and keeps what was captured.
const _startedHere = new Set();
// streamId → [{ firstIndex, baseSec, segSec }]: each capture run's first segment number, when it began in stream time
// (seconds since streams.started_at) and how long its segments are (SEGMENT_SEC, or CAPTION_SEGMENT_SEC for a captioned
// stream: a restart for captions changes it). A capture that restarts (the broadcaster reconnected) numbers on from the last
// segment, but the seconds it missed are not in any segment: offsets counted from the index alone fell behind the
// stream by every gap, and started a few seconds after it went live. With each run's start, a segment's offset is
// stream time, the time the stream's history measures recording parts in (streaming/stream-history.js).
const _runs = new Map();
function noteRun(streamId, firstIndex, baseSec, segSec = SEGMENT_SEC) {
    if (baseSec == null) return;
    const runs = (_runs.get(streamId) || []).filter((r) => r.firstIndex < firstIndex);
    runs.push({ firstIndex, baseSec, segSec: segSecOf(segSec) });
    _runs.set(streamId, runs);
}
// ffmpeg that ends soon after it started (no RTP from a dead producer, an input it cannot probe) is retried after a
// growing pause instead of every timeline tick, and logged once per streak with its last error line.
const _retry = new Map();       // streamId -> { at, delayMs, fails, reason }
const RETRY_MIN_MS = 20_000, RETRY_MAX_MS = 5 * 60_000, SHORT_RUN_MS = 60_000;

function spoolDir(streamId) { return path.join(SPOOL_ROOT, String(streamId)); }

function isCapturing(streamId) { return _capturing.has(streamId); }
/** The segment length the stream's running capture writes, or null when none runs. */
function captureSegmentSec(streamId) { const e = _capturing.get(streamId); return e ? segSecOf(e.segmentSec) : null; }

function _segmentIndexes(dir) {
    try { return fs.readdirSync(dir).filter(n => /^seg-\d{6}\.wav$/.test(n)).map(n => parseInt(n.slice(4, 10), 10)); }
    catch { return []; }
}

// A broadcaster who produces audio again on a new transport (a phone changing networks) leaves the capture reading
// the old, dead producer: stop it so the next timeline tick starts again on the new one (webrtc-sfu picks it).
let _producerWatch = null;
function _watchProducers() {
    if (_producerWatch) return;
    let webrtcSFU;
    try { webrtcSFU = require('../streaming/webrtc-sfu'); } catch { return; }
    _producerWatch = ({ roomId, producerId, kind }) => {
        if (kind !== 'audio') return;
        const m = /^stream-(\d+)$/.exec(String(roomId || ''));
        const entry = m && _capturing.get(Number(m[1]));
        if (!entry || !entry.producerId || entry.producerId === producerId) return;
        console.log(`[AI-Hear] stream ${m[1]}: the broadcaster produced audio again — moving capture to the new producer`);
        _retry.delete(Number(m[1]));
        stopContinuousCapture(Number(m[1]), { quiet: true });
    };
    webrtcSFU.on('producer-added', _producerWatch);
}

/**
 * Start continuous audio capture for a live stream. Idempotent.
 * Segments land in data/asr/<streamId>/seg-NNNNNN.wav, each SEGMENT_SEC long, already
 * 16kHz mono and loudness-normalised — i.e. exactly what the recogniser wants.
 * `segmentSec`: CAPTION_SEGMENT_SEC for a captioned stream (timeline-job.js), else SEGMENT_SEC.
 * @returns {Promise<boolean>} true if capture is running
 */
async function startContinuousCapture(stream, { segmentSec = SEGMENT_SEC } = {}) {
    if (!stream || !stream.id) return false;
    const segSec = segSecOf(segmentSec);
    if (_capturing.has(stream.id)) return true;
    const retry = _retry.get(stream.id);
    if (retry && Date.now() < retry.at) return false;
    _watchProducers();

    const dir = spoolDir(stream.id);
    try { fs.mkdirSync(dir, { recursive: true }); } catch { return false; }
    // A previous process (deploy restart) may have left segments here. Their indexes
    // restart at 0 for the new ffmpeg, so old files would be mis-ordered against new ones
    // — the "newest file is still being written" rule then skipped a stale file and fed a
    // half-written one to whisper. Drop them; the VOD transcript covers that audio.
    // A restart within this process instead numbers on from the last segment, so the audio
    // the previous ffmpeg wrote is still transcribed (on 2026-10-22 a capture restarting
    // every 22 s dropped its own segment each time).
    let firstIndex = 0;
    if (!_startedHere.has(stream.id)) {
        _runs.delete(stream.id);
        try {
            const stale = fs.readdirSync(dir).filter(n => /^seg-\d{6}\.wav$/.test(n));
            for (const n of stale) { try { fs.unlinkSync(path.join(dir, n)); } catch { /* */ } }
            if (stale.length) console.log(`[AI-Hear] stream ${stream.id}: dropped ${stale.length} stale spool segment(s) from a previous run`);
        } catch { /* */ }
    } else {
        const indexes = _segmentIndexes(dir);
        if (indexes.length) firstIndex = Math.max(...indexes) + 1;
    }

    // Resolve an input the same way the one-shot grab does: WHIP/WebRTC via a plain RTP
    // consumer, RTMP via the local HTTP-FLV output.
    let inputArgs = null;
    let cleanup = () => {};
    let producerId = null;
    // A media plane that says `capture` runs this ffmpeg itself, so it outlives a Live restart (docs/media-plane.md).
    const onPlane = _planeCaptures(`stream-${stream.id}`);
    const ext = await _prepareOpenreSource(stream).catch(() => null);
    const src = ext ? null : await _prepareWebrtcSource(stream, null, { plane: onPlane }).catch(() => null);
    // The plane's capture of this stream was taken back while this one was being prepared (a boot's first tick).
    if (_capturing.has(stream.id)) { try { (ext || src || { cleanup() {} }).cleanup(); } catch { /* */ } return true; }
    if (ext) {
        // OpenRestream's stream: its tap or FLV, or nothing yet (the caller's next pass tries again).
        if (!ext.inputArgs) return false;
        inputArgs = ext.inputArgs;
        cleanup = ext.cleanup;
    } else if (src) {
        inputArgs = [...SDP_INPUT_ARGS, '-i', src.sdp ? SDP_ARG : src.sdpPath];
        cleanup = src.cleanup;
        producerId = src.producerId;
    } else {
        const streamKey = await resolveStreamKey(stream);
        if (!streamKey) return false;
        inputArgs = ['-thread_queue_size', '2048', '-i', `http://127.0.0.1:${FLV_PORT}/live/${streamKey}.flv`];
    }

    const args = [
        '-y', ...inputArgs,
        '-vn', '-ac', '1', '-ar', '16000', '-af', LOUDNORM,
        '-f', 'segment', '-segment_time', String(segSec),
        '-segment_start_number', String(firstIndex),
        '-reset_timestamps', '0',          // keep timestamps continuous across segments
        '-segment_format', 'wav',
        '-strftime', '0',
        path.join(dir, 'seg-%06d.wav'),
    ];

    const startedAt = Date.now();
    noteRun(stream.id, firstIndex, require('../streaming/stream-history').streamSeconds(stream, startedAt), segSec);
    let ff;
    try {
        ff = src && src.sdp
            ? require('../streaming/webrtc-sfu').worker.spawn({ program: 'ffmpeg', args: ['-hide_banner', '-loglevel', 'error', ...args], sdp: src.sdp,
                appData: { capture: { streamId: stream.id, kind: 'speech', transportId: src.transportId, producerId, firstIndex, startedAt, segmentSec: segSec, runs: _runs.get(stream.id) || [] } } })
            : spawn('ffmpeg', ['-hide_banner', '-loglevel', 'error', ...args], { stdio: ['ignore', 'ignore', 'pipe'] });
    } catch { cleanup(); return false; }

    const entry = { ff, dir, cleanup, startedAt, producerId, firstIndex, segmentSec: segSec, plane: !!(src && src.sdp) };
    _capturing.set(stream.id, entry);
    _startedHere.add(stream.id);
    _follow(stream.id, entry);
    if (!retry) console.log(`[AI-Hear] stream ${stream.id}: continuous capture started (${segSec}s segments to ${dir}${entry.plane ? ', in the media plane' : ''})`);
    return true;
}

/** An ffmpeg that ends by itself while its stream is live is tried again after a growing pause. */
function _follow(streamId, entry) {
    const { ff, cleanup } = entry;
    let lastErr = '';
    ff.stderr.on('data', (d) => { const lines = String(d).trim().split('\n'); lastErr = (lines[lines.length - 1] || lastErr).slice(0, 200); });
    let exited = false;
    const onExit = (code) => {
        if (exited) return;
        exited = true;
        const mine = _capturing.get(streamId) === entry;
        if (mine) _capturing.delete(streamId);
        try { cleanup(); } catch { /* */ }
        if (!mine || entry.stopped) return;
        // The media plane died with it (docs/media-plane.md): not its own failure, so the next tick starts it again at once,
        // on Live's own worker.
        if (ff.lost) { _retry.delete(streamId); return; }
        // ffmpeg ended by itself while the stream is live: pause before the next try when it did not last.
        const ran = Date.now() - entry.startedAt;
        const prev = _retry.get(streamId);
        if (ran >= SHORT_RUN_MS) { _retry.delete(streamId); return; }
        const delayMs = prev ? Math.min(RETRY_MAX_MS, prev.delayMs * 2) : RETRY_MIN_MS;
        const reason = lastErr || (typeof code === 'number' ? `exit ${code}` : String(code || 'ended'));
        _retry.set(streamId, { at: Date.now() + delayMs, delayMs, fails: (prev ? prev.fails : 0) + 1, reason });
        if (!prev || prev.reason !== reason) console.warn(`[AI-Hear] stream ${streamId}: capture ended after ${Math.round(ran / 1000)}s (${reason}); retrying in ${Math.round(delayMs / 1000)}s, then less often`);
    };
    ff.on('close', onExit);
    ff.on('error', (e) => onExit(e && e.message));
}

function _planeCaptures(roomId) {
    let sfu;
    try { sfu = require('../streaming/webrtc-sfu'); } catch { return false; }
    return typeof sfu.planeCan === 'function' && sfu.planeCan('capture', roomId) && typeof sfu.worker.spawn === 'function';
}

/**
 * The next Live, attached to a media plane (webrtc-sfu.js _adoptPlane): each speech capture the plane still runs is
 * this process's again, numbering on where it is, so no segment is dropped as a previous run's and no second ffmpeg
 * starts. One that ended meanwhile is closed, and the next tick starts another that numbers on. A tagged plain
 * transport no capture reads is closed, and so is a capture whose transport is gone.
 */
function adoptPlaneCaptures(processes = [], plains = new Map()) {
    const read = new Set(), taken = new Set();
    for (const proc of processes) {
        const tag = proc.appData.capture || {};
        const id = Number(tag.streamId), plain = plains.get(tag.transportId);
        const had = _capturing.get(id);
        if (had && had.plane && had.ff.closed) _capturing.delete(id);   // the plane's connection dropped: this one replaces it
        _startedHere.add(id);
        for (const r of Array.isArray(tag.runs) ? tag.runs : []) noteRun(id, Number(r.firstIndex) || 0, r.baseSec, r.segSec);
        if (proc.state === 'ended' || !plain || !plain.consumer || _capturing.has(id)) { proc.close(); continue; }
        read.add(tag.transportId);
        taken.add(id);
        const sfu = require('../streaming/webrtc-sfu');
        const entry = { ff: proc, dir: spoolDir(id), cleanup: () => sfu.closePlainConsumer(plain.roomId, tag.transportId),
            startedAt: Number(tag.startedAt) || Date.now(), producerId: tag.producerId || null, firstIndex: Number(tag.firstIndex) || 0,
            segmentSec: segSecOf(tag.segmentSec), plane: true };
        _capturing.set(id, entry);
        _follow(id, entry);
        proc.release();   // watched now: an end heard during the adoption reaches _follow's listeners (client.js)
        _watchProducers();
        console.log(`[AI-Hear] stream ${id}: the media plane's capture goes on (ffmpeg ${proc.pid})`);
    }
    for (const [id, e] of [..._capturing]) if (e.plane && e.ff.closed && !taken.has(id)) _capturing.delete(id);   // the plane lost it
    for (const [tid, plain] of plains) {
        if (!read.has(tid)) require('../streaming/webrtc-sfu').closePlainConsumer(plain.roomId, tid);
    }
}

function stopContinuousCapture(streamId, { quiet = false } = {}) {
    const entry = _capturing.get(streamId);
    if (!entry) return false;
    entry.stopped = true;
    _capturing.delete(streamId);
    try { entry.ff.kill('SIGKILL'); } catch { /* */ }
    try { entry.cleanup(); } catch { /* */ }
    if (!quiet) console.log(`[AI-Hear] stream ${streamId}: continuous capture stopped`);
    return true;
}

/** Live's shutdown: every capture stops, except the ones a media plane runs, which the next Live takes back. */
function stopAllCaptures() {
    let n = 0;
    for (const [id, entry] of [..._capturing]) {
        if (entry.plane && !entry.ff.closed) { entry.stopped = true; _capturing.delete(id); continue; }
        if (stopContinuousCapture(id)) n++;
    }
    return n;
}

/**
 * List finished segments awaiting transcription, oldest first.
 * The most recent file is skipped — ffmpeg is still writing to it.
 * Each entry carries the absolute offset (seconds into the stream) its audio starts at,
 * derived from the segment index and its run's segment length, so timeline timestamps stay correct, and that length
 * (segmentSec): a capture restarted with another length numbers on, and its older segments keep theirs.
 */
function pendingSegments(streamId, { includeLast = false } = {}) {
    const dir = spoolDir(streamId);
    let names;
    try { names = fs.readdirSync(dir).filter(n => /^seg-\d{6}\.wav$/.test(n)).sort(); }
    catch { return []; }
    // Normally the newest file is still being written by ffmpeg, so it is not eligible.
    // Once capture has STOPPED there is no writer, so the final segment is complete and
    // must be included — otherwise the last seconds of every stream are silently dropped.
    if (!includeLast && names.length <= 1) return [];
    const ready = includeLast ? names : names.slice(0, -1);
    // Drop the oldest if the spool has run away (slow transcriber / very long stream).
    const overflow = Math.max(0, ready.length - MAX_SPOOL_FILES);
    for (let i = 0; i < overflow; i++) {
        try { fs.unlinkSync(path.join(dir, ready[i])); } catch { /* */ }
    }
    const cur = _capturing.get(streamId) || {};
    if (overflow) console.warn(`[AI-Hear] stream ${streamId}: transcriber ${overflow * segSecOf(cur.segmentSec)}s behind — dropped ${overflow} oldest segment(s)`);
    const startedAt = cur.startedAt || null;
    const firstIndex = cur.firstIndex || 0;
    const curSec = segSecOf(cur.segmentSec);
    const runs = _runs.get(streamId) || [];
    return ready.slice(overflow).map(name => {
        const index = parseInt(name.slice(4, 10), 10);
        let run = null;
        for (const r of runs) if (r.firstIndex <= index) run = r;
        const segmentSec = run ? segSecOf(run.segSec) : index >= firstIndex ? curSec : SEGMENT_SEC;
        return {
            name,
            path: path.join(dir, name),
            index,
            offsetSec: run ? Math.round((run.baseSec + (index - run.firstIndex) * segmentSec) * 10) / 10 : index * segmentSec,
            segmentSec,
            // Wall-clock instant this segment's audio ENDED, so the job can report how far
            // behind live the transcript actually is. Only the running capture's own segments know it.
            endedAtMs: startedAt && index >= firstIndex ? startedAt + (index - firstIndex + 1) * curSec * 1000 : null,
        };
    });
}

function discardSegment(streamId, name) {
    try { fs.unlinkSync(path.join(spoolDir(streamId), name)); return true; } catch { return false; }
}

/** Stream ids that currently have a spool directory on disk, live or not. */
function spooledStreamIds() {
    try {
        return fs.readdirSync(SPOOL_ROOT, { withFileTypes: true })
            .filter(d => d.isDirectory() && /^\d+$/.test(d.name))
            .map(d => parseInt(d.name, 10));
    } catch { return []; }
}

/**
 * Does this stream still have audio waiting for the transcriber (a live capture, or the tail drained after it ended)?
 * Until it is drained its timeline's speech is not complete. Reads the directory only: unlike pendingSegments it never
 * drops a segment. A directory that cannot be read for another reason than being gone counts as waiting.
 */
function hasPendingAudio(streamId) {
    try { return fs.readdirSync(spoolDir(streamId)).some((n) => /^seg-\d{6}\.wav$/.test(n)); }
    catch (err) { return !(err && err.code === 'ENOENT'); }
}

/** Remove a stream's whole spool directory (call when the stream ends). */
function purgeSpool(streamId) {
    _startedHere.delete(streamId);
    _runs.delete(streamId);
    _retry.delete(streamId);
    try { fs.rmSync(spoolDir(streamId), { recursive: true, force: true }); return true; }
    catch { return false; }
}

module.exports = {
    captureAudioChunk,
    startContinuousCapture, stopContinuousCapture, stopAllCaptures, isCapturing,
    pendingSegments, hasPendingAudio, discardSegment, purgeSpool, spoolDir, spooledStreamIds, captureSegmentSec,
    SEGMENT_SEC, CAPTION_SEGMENT_SEC, _noteRun: noteRun, _prepareOpenreSource, adoptPlaneCaptures,
};
