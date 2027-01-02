/**
 * OpenVibe.Live — live-stream thumbnails (Live-local, ephemeral)
 *
 * VOD/clip/paste thumbnails moved to OpenVibe.Media, but LIVE stream thumbnails
 * are transient live-state (refreshed every ~30 s while watched, deleted an hour
 * after the stream ends), so they stay local: captured here (client canvas POST, RTMP FLV
 * grab, or JSMPEG relay tap), written to data/live-thumbs/, and served from
 * /api/thumbnails/stream-<id>-<ts>.jpg by the thumbnails proxy router.
 *
 * Also exports extractFrameToFile() — the shared ffmpeg one-frame extractor the
 * AI jobs use (accepts local paths OR http(s) URLs, e.g. Media playback URLs).
 */
'use strict';
const path = require('path');
const fs = require('fs');
const { spawn } = require('child_process');
const WebSocket = require('ws');
const config = require('../config');
const db = require('../db/database');

const THUMB_DIR = require('../paths').dir('LIVE_THUMBS_PATH', 'live-thumbs');
const THUMB_WIDTH = 640;
const THUMB_QUALITY = 6;
const LIVE_THUMB_MIN_INTERVAL_MS = 30000;
const CLIENT_THUMB_WRITE_MIN_INTERVAL_MS = 15000;
const activeLiveThumbnailJobs = new Set();

if (!fs.existsSync(THUMB_DIR)) fs.mkdirSync(THUMB_DIR, { recursive: true });

async function getStreamThumbnailState(streamId) {
    const row = await db.get('SELECT thumbnail_url FROM streams WHERE id = ?', [streamId]);
    const thumbUrl = row?.thumbnail_url || null;
    if (!thumbUrl) return { thumbUrl: null, filePath: null, exists: false, ageMs: Infinity };
    const filePath = path.join(THUMB_DIR, path.basename(thumbUrl));
    if (!fs.existsSync(filePath)) return { thumbUrl, filePath, exists: false, ageMs: Infinity };
    const stat = fs.statSync(filePath);
    return { thumbUrl, filePath, exists: true, ageMs: Date.now() - stat.mtimeMs };
}

async function shouldRefreshLiveThumbnail(streamId, minAgeMs = LIVE_THUMB_MIN_INTERVAL_MS) {
    const state = await getStreamThumbnailState(streamId);
    return !state.exists || state.ageMs >= minAgeMs;
}

async function getCurrentLiveThumbnailUrl(streamId) {
    return (await getStreamThumbnailState(streamId)).thumbUrl || null;
}

/**
 * A stream's first frame (12-16, the owner on an ended "went live" card in the feed: "so it doesnt look empty, add earliest
 * thumbnail available from that stream itself, have it update if empty at first"): the first live thumbnail a stream gets
 * (a real picture: 2 KB or more) is kept apart for 30 days, so its card still has a picture after the live frames are
 * deleted an hour after the end. Served as /api/thumbnails/first-<id>.jpg (thumbnails.js). Made on first use, never at boot.
 */
const FIRST_DIR = require('../paths').dir('LIVE_FIRST_THUMBS_PATH', 'live-thumbs-first');
const FIRST_KEEP_MS = 30 * 24 * 3600 * 1000;
function firstThumbPath(streamId) { return path.join(FIRST_DIR, `first-${Number(streamId)}.jpg`); }
function keepFirstThumb(streamId, filename) {
    try {
        if (!Number.isSafeInteger(Number(streamId)) || Number(streamId) < 1 || !/\.jpe?g$/i.test(String(filename || ''))) return false;
        const out = firstThumbPath(streamId);
        if (fs.existsSync(out)) return false;
        const src = path.join(THUMB_DIR, path.basename(filename));
        if (!fs.existsSync(src) || fs.statSync(src).size < 2000) return false;
        fs.mkdirSync(FIRST_DIR, { recursive: true });
        fs.copyFileSync(src, out);
        return true;
    } catch { return false; }
}

async function _replaceThumb(streamId, filename) {
    const oldThumb = await db.get('SELECT thumbnail_url FROM streams WHERE id = ?', [streamId]);
    if (oldThumb?.thumbnail_url) {
        const oldFile = path.join(THUMB_DIR, path.basename(oldThumb.thumbnail_url));
        if (fs.existsSync(oldFile)) { try { fs.unlinkSync(oldFile); } catch { /* */ } }
    }
    const thumbUrl = `/api/thumbnails/${filename}`;
    await db.run('UPDATE streams SET thumbnail_url = ? WHERE id = ?', [thumbUrl, streamId]);
    keepFirstThumb(streamId, filename);
    // A fresh still for the DVR hover pictures too (live-dvr-frames.js keeps a
    // small copy for the length of the stream). Fire and forget: a frame the
    // hook drops only means one fewer hover tile, never a broken thumbnail.
    try { require('../streaming/live-dvr-frames').noteThumbnail(streamId, path.join(THUMB_DIR, filename)).catch(() => {}); } catch { /* never break thumbnails */ }
    // A public stream's new picture may be looked at (server/ai/live-picture-check.js; off unless the owner turns it on).
    try { require('../ai/live-picture-check').noteThumbnail(streamId, path.join(THUMB_DIR, filename)).catch(() => {}); } catch { /* never break thumbnails */ }
    return thumbUrl;
}

/** Save a broadcaster-posted live thumbnail (Buffer or base64 JPEG/PNG string). */
async function saveLiveThumbnail(streamId, imageData) {
    try {
        const current = await getStreamThumbnailState(streamId);
        if (current.exists && current.ageMs < CLIENT_THUMB_WRITE_MIN_INTERVAL_MS) {
            return current.thumbUrl;
        }
        let buffer;
        if (Buffer.isBuffer(imageData)) buffer = imageData;
        else if (typeof imageData === 'string') {
            buffer = Buffer.from(imageData.replace(/^data:image\/\w+;base64,/, ''), 'base64');
        } else return null;
        // Validate JPEG (FF D8) or PNG (89 50)
        if (buffer.length < 4 || !((buffer[0] === 0xFF && buffer[1] === 0xD8) || (buffer[0] === 0x89 && buffer[1] === 0x50))) {
            console.warn('[Thumbnails] Invalid image data for stream', streamId);
            return null;
        }
        const filename = `stream-${streamId}-${Date.now()}.jpg`;
        fs.writeFileSync(path.join(THUMB_DIR, filename), buffer);
        return await _replaceThumb(streamId, filename);
    } catch (err) {
        console.error('[Thumbnails] Save live thumbnail error:', err.message);
        return null;
    }
}

/** Grab one frame from an RTMP stream's local HTTP-FLV endpoint. */
function generateLiveStreamThumbnail(streamId, streamKey, opts = {}) {
    return new Promise(async (resolve) => {
        const minAgeMs = Number.isFinite(opts.minAgeMs) ? opts.minAgeMs : LIVE_THUMB_MIN_INTERVAL_MS;
        if (!await shouldRefreshLiveThumbnail(streamId, minAgeMs)) return resolve(await getCurrentLiveThumbnailUrl(streamId));
        const jobKey = `rtmp:${streamId}`;
        if (activeLiveThumbnailJobs.has(jobKey)) return resolve(await getCurrentLiveThumbnailUrl(streamId));
        activeLiveThumbnailJobs.add(jobKey);

        const rtmpHttpPort = opts.rtmpHttpPort || ((config.rtmp?.port || 1935) + 8000);
        const flvUrl = `http://127.0.0.1:${rtmpHttpPort}/live/${streamKey}.flv`;
        const filename = `stream-${streamId}-${Date.now()}.jpg`;
        const outPath = path.join(THUMB_DIR, filename);
        const ff = spawn('ffmpeg', [
            '-y', '-i', flvUrl, '-vframes', '1',
            '-vf', `scale=${THUMB_WIDTH}:-1`, '-q:v', String(THUMB_QUALITY), outPath,
        ], { stdio: 'ignore' });
        const killTimer = setTimeout(() => { try { ff.kill('SIGKILL'); } catch { /* */ } }, 8000);
        ff.on('close', async (code) => {
            activeLiveThumbnailJobs.delete(jobKey);
            clearTimeout(killTimer);
            if (code === 0 && fs.existsSync(outPath)) return resolve(await _replaceThumb(streamId, filename));
            if (fs.existsSync(outPath)) { try { fs.unlinkSync(outPath); } catch { /* */ } }
            resolve(null);
        });
        ff.on('error', () => { activeLiveThumbnailJobs.delete(jobKey); clearTimeout(killTimer); resolve(null); });
    });
}

/**
 * Grab one frame from a WebRTC / WHIP stream straight out of the SFU: a short-lived
 * PlainRTP consumer feeds ffmpeg over loopback, ffmpeg writes one JPEG and exits. No
 * dependency on the broadcaster's browser tab (hidden tabs and OBS/WHIP send nothing) and
 * none on the recording (which can be refused when the disk is low).
 */
/**
 * A WebRTC session OpenRestream holds (a robot's camera, mirrored since Live #1114) never reaches this SFU: its picture
 * is OpenRestream's own live thumbnail (a frame every 30 s, uploaded to Media), copied here so the live card, the AI's
 * frame (stream-memory-job reads the newest file) and the rest find it like any other (11-30: the owner's robot card had
 * no picture and no AI description). Only a Media https URL is fetched, and the same picture is copied once.
 */
const _openreThumbSeen = new Map();   // stream id -> the OpenRestream thumbnail URL last copied
const OPENRE_THUMB_RE = /^https:\/\/([a-z0-9-]+\.)*openvibe\.media\//;
async function openreThumbnail(streamId) {
    try {
        const mirrored = await require('../openre/mirror').sessionForStream(streamId);
        if (!mirrored || mirrored.state !== 'live') return null;
        const sess = await require('../openre/openre-client').getSession(mirrored.session_id);
        const url = String((sess && (sess.thumbnail_url || (sess.media_info && sess.media_info.thumbnail_url))) || '');
        if (!OPENRE_THUMB_RE.test(url)) return null;
        if (_openreThumbSeen.get(streamId) === url) return await getCurrentLiveThumbnailUrl(streamId);
        const r = await fetch(url, { signal: AbortSignal.timeout(8000) });
        if (!r.ok) return null;
        const buf = Buffer.from(await r.arrayBuffer());
        if (buf.length < 2000 || buf.length > 5 * 1024 * 1024) return null;
        const filename = `stream-${streamId}-${Date.now()}.jpg`;
        fs.writeFileSync(path.join(THUMB_DIR, filename), buf);
        _openreThumbSeen.set(streamId, url);
        if (_openreThumbSeen.size > 200) _openreThumbSeen.delete(_openreThumbSeen.keys().next().value);
        return await _replaceThumb(streamId, filename);
    } catch { return null; }
}

let _rtpPort = 31000;
function _nextRtpPort() { const p = _rtpPort; _rtpPort += 2; if (_rtpPort > 31900) _rtpPort = 31000; return p; }
function generateWebrtcThumbnail(streamId, opts = {}) {
    return new Promise(async (resolve) => {
        const minAgeMs = Number.isFinite(opts.minAgeMs) ? opts.minAgeMs : LIVE_THUMB_MIN_INTERVAL_MS;
        if (!await shouldRefreshLiveThumbnail(streamId, minAgeMs)) return resolve(await getCurrentLiveThumbnailUrl(streamId));
        const jobKey = `webrtc:${streamId}`;
        if (activeLiveThumbnailJobs.has(jobKey)) return resolve(await getCurrentLiveThumbnailUrl(streamId));
        let sfu; try { sfu = require('../streaming/webrtc-sfu'); } catch { return resolve(null); }
        const roomId = `stream-${streamId}`;
        const producer = (() => { try { return sfu.findProducerByKind(roomId, 'video'); } catch { return null; } })();
        if (!producer) return resolve(await openreThumbnail(streamId));
        activeLiveThumbnailJobs.add(jobKey);
        // A media plane that carries stills lends the stream's one held consumer (webrtc-sfu.js borrowStill).
        const held = sfu.borrowStill ? await sfu.borrowStill(roomId, producer.id).catch(() => null) : null;
        const port = held ? held.rtpPort : _nextRtpPort();
        const filename = `stream-${streamId}-${Date.now()}.jpg`;
        const outPath = path.join(THUMB_DIR, filename);
        const sdpPath = path.join(require('os').tmpdir(), `openvibe-thumb-${streamId}-${port}.sdp`);
        let consumer = held ? held.info : null;
        const finish = async (ok) => {
            activeLiveThumbnailJobs.delete(jobKey);
            const good = ok && fs.existsSync(outPath) && fs.statSync(outPath).size > 2000;
            try { if (held) await held.release(good); else if (consumer) sfu.closePlainConsumer(roomId, consumer.transportId); } catch { /* */ }
            try { fs.unlinkSync(sdpPath); } catch { /* */ }
            if (good) return resolve(await _replaceThumb(streamId, filename));
            try { if (fs.existsSync(outPath)) fs.unlinkSync(outPath); } catch { /* */ }
            resolve(null);
        };
        try {
            if (!consumer) consumer = await sfu.createPlainConsumer(roomId, producer.id, '127.0.0.1', port, port + 1);
        } catch (e) { console.warn(`[Thumbnails] webrtc grab: consumer failed for stream ${streamId}:`, e.message); return await finish(false); }
        const pt = consumer.payloadType, codec = (consumer.mimeType || 'video/VP8').split('/')[1];
        const fmtp = consumer.codecParameters ? Object.entries(consumer.codecParameters).map(([k, v]) => `${k}=${v}`).join(';') : '';
        const sdp = ['v=0', 'o=- 0 0 IN IP4 127.0.0.1', 's=OpenVibe.Live thumbnail', 'c=IN IP4 127.0.0.1', 't=0 0',
            `m=video ${port} RTP/AVP ${pt}`, `a=rtpmap:${pt} ${codec}/${consumer.clockRate}`,
            consumer.ssrc ? `a=ssrc:${consumer.ssrc} cname:thumb` : '', fmtp ? `a=fmtp:${pt} ${fmtp}` : '', 'a=recvonly', ''].filter(l => l !== '').join('\n') + '\n';
        try { fs.writeFileSync(sdpPath, sdp, 'utf8'); } catch { return await finish(false); }
        // Only a frame decoded from a KEYFRAME may become the thumbnail: the first packets a fresh
        // consumer sees are delta frames with no reference, and decoding those gives the smeared,
        // streaky garbage that showed up on live cards. `-skip_frame nokey` drops everything until
        // the keyframe the consumer requests on creation arrives (≈0–3 s); corrupt/partial frames
        // are discarded too. Then take the SECOND keyframe-decoded output when we can (the first
        // can still be a partial keyframe after packet loss), falling back to the first.
        const ff = spawn('ffmpeg', [
            '-hide_banner', '-loglevel', 'error', '-y', '-protocol_whitelist', 'file,rtp,udp',
            '-analyzeduration', '4000000', '-probesize', '4000000', '-reorder_queue_size', '512',
            '-fflags', '+discardcorrupt', '-skip_frame', 'nokey', '-err_detect', 'crccheck+bitstream+buffer',
            '-i', sdpPath, '-vsync', '0', '-frames:v', '2', '-vf', `scale=${THUMB_WIDTH}:-1`, '-q:v', String(THUMB_QUALITY), outPath.replace(/\.jpg$/, '-%d.jpg'),
        ], { stdio: 'ignore' });
        if (held) held.start().catch(() => {});
        const killTimer = setTimeout(() => { try { ff.kill('SIGKILL'); } catch { /* */ } }, 16000);
        const pick = () => {
            // Prefer the 2nd keyframe-decoded frame; accept the 1st; nothing → fail.
            const base = outPath.replace(/\.jpg$/, '');
            const second = `${base}-2.jpg`, first = `${base}-1.jpg`;
            try {
                if (fs.existsSync(second) && fs.statSync(second).size > 2000) { fs.renameSync(second, outPath); try { fs.unlinkSync(first); } catch { /* */ } return true; }
                if (fs.existsSync(first) && fs.statSync(first).size > 2000) { fs.renameSync(first, outPath); return true; }
            } catch { /* */ }
            try { fs.unlinkSync(first); } catch { /* */ } try { fs.unlinkSync(second); } catch { /* */ }
            return false;
        };
        ff.on('close', async () => { clearTimeout(killTimer); await finish(pick()); });
        ff.on('error', async () => { clearTimeout(killTimer); await finish(false); });
    });
}

/**
 * Grab one frame from a JSMPEG stream by tapping the relay WebSocket at its key's path, as a recording reader does: the
 * relay lets this straight loopback reader in for a stream whose viewers need the slot's name (jsmpeg-relay.js
 * viewerRefused), so an unlisted stream's card keeps its live picture for the streamer and staff who still see it.
 */
function generateJSMPEGThumbnail(streamId, videoPort, streamKey) {
    return new Promise(async (resolve) => {
        if (!await shouldRefreshLiveThumbnail(streamId, LIVE_THUMB_MIN_INTERVAL_MS)) return resolve(await getCurrentLiveThumbnailUrl(streamId));
        const jobKey = `jsmpeg:${streamId}`;
        if (activeLiveThumbnailJobs.has(jobKey)) return resolve(await getCurrentLiveThumbnailUrl(streamId));
        activeLiveThumbnailJobs.add(jobKey);

        const filename = `stream-${streamId}-${Date.now()}.jpg`;
        const outPath = path.join(THUMB_DIR, filename);
        let ws;
        try { ws = new WebSocket(`ws://127.0.0.1:${videoPort}/${streamKey || ''}`); } catch { activeLiveThumbnailJobs.delete(jobKey); return resolve(null); }
        ws.binaryType = 'arraybuffer';
        const chunks = [];
        let totalBytes = 0;
        const MAX_BYTES = 512 * 1024;
        const killTimer = setTimeout(() => { try { ws.close(); } catch { /* */ } }, 6000);
        ws.on('message', (data) => {
            if (data instanceof ArrayBuffer) data = Buffer.from(data);
            chunks.push(data);
            totalBytes += data.length;
            if (totalBytes >= MAX_BYTES) { try { ws.close(); } catch { /* */ } }
        });
        ws.on('error', () => { activeLiveThumbnailJobs.delete(jobKey); clearTimeout(killTimer); resolve(null); });
        ws.on('close', () => {
            clearTimeout(killTimer);
            if (!chunks.length) { activeLiveThumbnailJobs.delete(jobKey); return resolve(null); }
            const ff = spawn('ffmpeg', [
                '-y', '-f', 'mpegts', '-i', 'pipe:0', '-vframes', '1',
                '-vf', `scale=${THUMB_WIDTH}:-1`, '-q:v', String(THUMB_QUALITY), outPath,
            ], { stdio: ['pipe', 'ignore', 'ignore'] });
            for (const chunk of chunks) { try { ff.stdin.write(chunk); } catch { /* */ } }
            try { ff.stdin.end(); } catch { /* */ }
            const ffKill = setTimeout(() => { try { ff.kill('SIGKILL'); } catch { /* */ } }, 5000);
            ff.on('close', async (code) => {
                activeLiveThumbnailJobs.delete(jobKey);
                clearTimeout(ffKill);
                if (code === 0 && fs.existsSync(outPath)) return resolve(await _replaceThumb(streamId, filename));
                if (fs.existsSync(outPath)) { try { fs.unlinkSync(outPath); } catch { /* */ } }
                resolve(null);
            });
            ff.on('error', () => { activeLiveThumbnailJobs.delete(jobKey); clearTimeout(ffKill); resolve(null); });
        });
    });
}

/** Remove live-stream thumbnails older than maxAgeMs (default 1h). */
function cleanupOldThumbnails(maxAgeMs = 3600000) {
    try {
        const files = fs.readdirSync(THUMB_DIR);
        const now = Date.now();
        let cleaned = 0;
        for (const file of files) {
            if (!file.startsWith('stream-')) continue;
            const filePath = path.join(THUMB_DIR, file);
            const stat = fs.statSync(filePath);
            if (now - stat.mtimeMs > maxAgeMs) { fs.unlinkSync(filePath); cleaned++; }
        }
        // The kept first frames go after 30 days.
        if (fs.existsSync(FIRST_DIR)) {
            for (const file of fs.readdirSync(FIRST_DIR)) {
                if (!file.startsWith('first-')) continue;
                const filePath = path.join(FIRST_DIR, file);
                if (now - fs.statSync(filePath).mtimeMs > FIRST_KEEP_MS) { fs.unlinkSync(filePath); cleaned++; }
            }
        }
        if (cleaned > 0) console.log(`[Thumbnails] Cleaned up ${cleaned} old live thumbnails`);
    } catch (err) {
        console.error('[Thumbnails] Cleanup error:', err.message);
    }
}

/**
 * Extract one frame to a file. `source` may be a local path OR an http(s) URL
 * (e.g. a Media playback_url) — with `-ss` before `-i`, ffmpeg range-seeks the
 * remote file and only pulls the bytes around the timestamp.
 */
function extractFrameToFile(source, seekSeconds, outAbsPath) {
    return new Promise((resolve) => {
        const isUrl = /^https?:\/\//i.test(String(source || ''));
        if (!source || (!isUrl && !fs.existsSync(source))) return resolve(false);
        try { fs.mkdirSync(path.dirname(outAbsPath), { recursive: true }); } catch { /* */ }
        const args = ['-y', '-ss', String(Math.max(0.5, Number(seekSeconds) || 1)), '-i', source,
            '-vframes', '1', '-vf', `scale=${THUMB_WIDTH}:-1`, '-q:v', String(THUMB_QUALITY), outAbsPath];
        const ff = spawn('ffmpeg', args, { stdio: 'ignore' });
        const to = setTimeout(() => { try { ff.kill('SIGKILL'); } catch { /* */ } resolve(false); }, isUrl ? 35000 : 15000);
        ff.on('close', (code) => { clearTimeout(to); resolve(code === 0 && fs.existsSync(outAbsPath)); });
        ff.on('error', () => { clearTimeout(to); resolve(false); });
    });
}

module.exports = {
    generateWebrtcThumbnail,
    THUMB_DIR,
    FIRST_DIR,
    firstThumbPath,
    keepFirstThumb,
    getStreamThumbnailState,
    shouldRefreshLiveThumbnail,
    getCurrentLiveThumbnailUrl,
    saveLiveThumbnail,
    generateLiveStreamThumbnail,
    generateJSMPEGThumbnail,
    cleanupOldThumbnails,
    extractFrameToFile,
};
