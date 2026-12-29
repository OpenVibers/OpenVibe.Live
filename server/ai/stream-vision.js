/**
 * stream-vision.js — Grab a single video frame from a LIVE stream as a base64
 * JPEG (data URL), for feeding into a vision-capable AI model so bots know what
 * is visibly happening on screen. Mirrors stream-audio.js: RTMP via HTTP-FLV,
 * WHIP via a mediasoup PlainRTP video consumer (same path the thumbnail uses).
 */
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { randomUUID } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');
const config = require('../config');
const { allocateRtpPair } = require('../streaming/rtp-ports');
const db = require('../db/database');

const FLV_PORT = (config.rtmp?.port || 1935) + 8000;
const FRAME_WIDTH = 640;

function tmpFile(streamId, ext) {
    return path.join(os.tmpdir(), `openvibe-aisee-${streamId}-${randomUUID()}.${ext}`);
}

async function resolveStreamKey(stream) {
    if (stream.managed_stream_key) return stream.managed_stream_key;
    try { return (await db.getUserById(stream.user_id))?.stream_key || null; } catch { return null; }
}

function runFfmpeg(args, killMs, signal) {
    return new Promise((resolve) => {
        if (signal?.aborted) return resolve(false);
        let ff;
        try { ff = spawn('ffmpeg', args, { stdio: 'ignore' }); }
        catch { return resolve(false); }
        const stop = () => { try { ff.kill('SIGKILL'); } catch {} };
        const killTimer = setTimeout(stop, killMs);
        const done = (ok) => {
            clearTimeout(killTimer);
            signal?.removeEventListener('abort', stop);
            resolve(ok && !signal?.aborted);
        };
        signal?.addEventListener('abort', stop, { once: true });
        ff.on('close', (code) => done(code === 0));
        ff.on('error', () => done(false));
    });
}

function jpgToDataUrl(filePath) {
    try {
        const buf = fs.readFileSync(filePath);
        if (!buf || buf.length < 512) return null;
        return `data:image/jpeg;base64,${buf.toString('base64')}`;
    } catch { return null; }
}

function formatFmtp(params) {
    if (!params || typeof params !== 'object') return '';
    return Object.entries(params)
        .filter(([, v]) => v !== undefined && v !== null && v !== '')
        .map(([k, v]) => `${k}=${v}`)
        .join(';');
}

async function mayCapture(gate) {
    const { signal, beforeCapture } = gate || {};
    if (signal?.aborted) return false;
    try { return (!beforeCapture || await beforeCapture() === true) && !signal?.aborted; }
    catch { return false; }
}

async function captureRtmp(stream, gate) {
    const strict = typeof gate?.bindPublication === 'function';
    // OCR only reads the key proven by its own publication row. It never resolves an account fallback.
    if (gate && !strict && stream.managed_stream_id != null && !stream.managed_stream_key) return null;
    const streamKey = strict ? stream.publication_key : await resolveStreamKey(stream);
    if (!streamKey) return null;
    const publication = strict && require('../streaming/rtmp-server').capturePublication(streamKey, stream.id, stream.user_id);
    if (strict && (!publication || !gate.bindPublication(publication.current))) return null;
    if ((gate && !await mayCapture(gate)) || (strict && !publication.current())) return null;
    const out = tmpFile(stream.id, 'jpg');
    const pin = strict ? `?ov_ocr_publication=${publication.id}` : '';
    const url = `http://127.0.0.1:${FLV_PORT}/live/${streamKey}.flv${pin}`;
    try {
        const ok = await runFfmpeg([
            '-y', '-rw_timeout', '10000000',
            '-analyzeduration', '3000000', '-probesize', '3000000',
            '-i', url,
            '-frames:v', '1', '-vf', `scale=${FRAME_WIDTH}:-1`, '-q:v', '5',
            out,
        ], 15000, gate?.signal);
        return ok && await mayCapture(gate) && (!strict || publication.current())
            ? jpgToDataUrl(out) : null;
    } finally {
        try { fs.unlinkSync(out); } catch { /* no temporary frame remains */ }
    }
}

// A producer listed in the SFU may never have connected, may be paused, or may only be a stale
// predecessor. Reuse the live recorder's proof of an actual video packet on this exact transport.
async function waitForLiveVideo(sfu, roomId, signal) {
    const samples = new Map();
    const deadline = Date.now() + 6000;
    try {
        while (Date.now() < deadline && !signal?.aborted) {
            const sources = await sfu.producerLiveness(roomId, 'video', samples, { deadline });
            const source = sources.find(p => p.state === 'sending' && sfu.producerEvidenceCurrent(roomId, p));
            if (source) return source;
            await delay(125, undefined, { signal });
        }
    } catch { /* unavailable or cancelled */ }
    finally { sfu.closeProducerProbes(samples); }
    return null;
}

async function captureWebrtc(stream, gate) {
    let webrtcSFU;
    try { webrtcSFU = require('../streaming/webrtc-sfu'); } catch { return null; }
    const roomId = `stream-${stream.id}`;

    const strict = typeof gate?.bindPublication === 'function';
    let videoProducer;
    try {
        videoProducer = strict ? await waitForLiveVideo(webrtcSFU, roomId, gate.signal)
            : await webrtcSFU.waitForProducer(roomId, 'video', 6000);
    } catch { return null; }
    if (!videoProducer) return null;
    const publishing = () => !strict || webrtcSFU.producerEvidenceCurrent(roomId, videoProducer);
    if (strict && !gate.bindPublication(publishing)) return null;

    let consumer, rtpPort, rtcpPort;
    if ((gate && !await mayCapture(gate)) || !publishing()) return null;
    // A media plane that carries stills lends the stream's one held consumer, paused until start() (webrtc-sfu.js).
    const held = webrtcSFU.borrowStill ? await webrtcSFU.borrowStill(roomId, videoProducer.id).catch(() => null) : null;
    if (held) ({ rtpPort, rtcpPort, info: consumer } = held);
    // Otherwise probe for a free pair instead of deriving one from stream.id (see rtp-ports.js): only now, so a held
    // grab claims none, and the claim is fresh after a wait for the still.
    else {
        try { ({ rtpPort, rtcpPort } = await allocateRtpPair(26700)); }
        catch (e) { console.warn(`[AI-See] stream ${stream.id}: ${e.message}`); return null; }
    }
    try {
        if (!held) consumer = await webrtcSFU.createPlainConsumer(roomId, videoProducer.id, '127.0.0.1', rtpPort, rtcpPort,
            strict ? { paused: true } : undefined);
    } catch (e) { console.warn(`[AI-See] stream ${stream.id}: plain consumer failed:`, e.message); return null; }

    const pt = consumer.payloadType;
    const codecName = (consumer.mimeType || 'video/VP8').split('/')[1] || 'VP8';
    const clockRate = consumer.clockRate || 90000;
    const vCodec = consumer.rtpParameters?.codecs?.[0] || {};
    const proto = Array.isArray(vCodec.rtcpFeedback) && vCodec.rtcpFeedback.length > 0 ? 'RTP/AVPF' : 'RTP/AVP';

    const sdpLines = [
        'v=0', 'o=- 0 0 IN IP4 127.0.0.1', 's=OpenVibe.Live AI See',
        'c=IN IP4 127.0.0.1', 't=0 0',
        `m=video ${rtpPort} ${proto} ${pt}`,
        `a=rtpmap:${pt} ${codecName}/${clockRate}`,
        `a=rtcp:${rtcpPort} IN IP4 127.0.0.1`,
    ];
    if (consumer.ssrc) sdpLines.push(`a=ssrc:${consumer.ssrc} cname:aisee-video`);
    const fmtp = formatFmtp(consumer.codecParameters);
    if (fmtp) sdpLines.push(`a=fmtp:${pt} ${fmtp}`);
    if (Array.isArray(vCodec.rtcpFeedback)) {
        for (const fb of vCodec.rtcpFeedback) {
            if (fb && fb.type) sdpLines.push(`a=rtcp-fb:${pt} ${fb.type}${fb.parameter ? ` ${fb.parameter}` : ''}`);
        }
    }
    if (Array.isArray(consumer.headerExtensions)) {
        for (const ext of consumer.headerExtensions) {
            if (ext && ext.uri && ext.id) sdpLines.push(`a=extmap:${ext.id} ${ext.uri}`);
        }
    }
    sdpLines.push('a=recvonly');
    sdpLines.push('');
    const sdpPath = tmpFile(stream.id, 'sdp');
    const out = tmpFile(stream.id, 'jpg');
    let data = null;
    const cleanup = () => {
        try { if (held) held.release(!!data).catch(() => {}); else webrtcSFU.closePlainConsumer(roomId, consumer.transportId); } catch {}
        try { fs.existsSync(sdpPath) && fs.unlinkSync(sdpPath); } catch {}
    };

    try {
        if (!await mayCapture(gate) || !publishing()) return null;
        fs.writeFileSync(sdpPath, sdpLines.join('\r\n'), 'utf8');
        if (held) await held.start();
        else if (strict) await webrtcSFU.setPlainConsumerPaused(roomId, consumer.transportId, false);
        if (strict && (!await mayCapture(gate) || !publishing())) return null;

        const ok = await runFfmpeg([
            '-y',
            '-protocol_whitelist', 'file,rtp,udp',
            '-thread_queue_size', '2048',
            '-analyzeduration', '5000000', '-probesize', '5000000',
            '-use_wallclock_as_timestamps', '1',
            '-fflags', '+genpts+discardcorrupt+igndts',
            '-err_detect', 'ignore_err',
            '-i', sdpPath,
            '-frames:v', '1', '-vf', `scale=${FRAME_WIDTH}:-1`, '-q:v', '5',
            out,
        ], 12000, gate?.signal);
        data = ok && await mayCapture(gate) && publishing() ? jpgToDataUrl(out) : null;
        if (!data) console.warn(`[AI-See] stream ${stream.id}: frame capture empty (ffmpeg ok=${ok})`);
        return data;
    } finally {
        cleanup();
        try { fs.unlinkSync(out); } catch { /* no temporary frame remains */ }
    }
}

/**
 * Capture one frame from the live stream as a base64 JPEG data URL (or null).
 * A caller with revocable capture permission can recheck it after transport awaits, before acquiring or sampling pixels.
 */
async function captureFrame(stream, gate = null) {
    if (!stream || gate?.signal?.aborted) return null;
    const proto = String(stream.protocol || '').toLowerCase();
    try {
        if (proto === 'rtmp') return await captureRtmp(stream, gate);
        if (typeof gate?.bindPublication === 'function') return proto === 'webrtc' ? await captureWebrtc(stream, gate) : null;
        const viaSfu = await captureWebrtc(stream, gate);
        if (viaSfu) return viaSfu;
        return await captureRtmp(stream, gate);
    } catch (err) {
        console.warn(`[AI-See] frame capture failed for stream ${stream.id}:`, err.message);
        return null;
    }
}

module.exports = { captureFrame };
