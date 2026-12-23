/**
 * OpenVibe.Live — JSMPEG WebSocket Relay
 * 
 * Receives MPEG1 video/audio from FFmpeg via HTTP POST,
 * relays to browser clients via WebSocket (JSMpeg.js decoder).
 * 
 * Architecture (per RobotStreamer):
 *   FFmpeg → HTTP POST → this relay → WebSocket → browser canvas
 *
 * Recording: OpenVibe.Media's ffmpeg pulls `GET /<streamKey>/` on the video (and, when sound arrives there, the audio)
 * port from 127.0.0.1 and gets what the publisher sends as `video/mp2t` (recorder.js, Media's /ingest/mpegts). Only a
 * loopback socket that no proxy forwarded may read; a reader that falls 8 MB behind is dropped, never the publisher.
 */
const http = require('http');
const WebSocket = require('ws');

const MAX_WS_BACKPRESSURE = 512 * 1024;
const MAX_READER_BUFFER = 8 * 1024 * 1024;
const MAX_READERS = 4;   // per port: a recording and its next part overlap for a moment, nothing needs more
// A port counts as live for a new recording while its publisher sent within this long.
const SOURCE_LIVE_MS = 5000;
const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);

/** A reader on this machine that came straight here: nginx (and any proxy) in front of the relay adds a forwarded header. */
function isLocalReader(req) {
    if (!LOOPBACK.has(req.socket?.remoteAddress)) return false;
    const h = req.headers || {};
    return !h['x-forwarded-for'] && !h.forwarded && !h['x-real-ip'];
}

function matchesStreamPath(url, streamKey) {
    try {
        const pathname = new URL(url || '/', 'http://localhost').pathname;
        const parts = pathname.split('/').filter(Boolean);
        return parts[0] === streamKey;
    } catch {
        return false;
    }
}

/**
 * Consult the per-protocol ingest authority for each publish: a slot (or personal key)
 * ingested by OpenRestream publishes JSMPEG to OpenRestream, never to Live's relay.
 */
async function refusedByOpenre(streamKey) {
    try {
        const db = require('../db/database');
        const user = await db.getUserByStreamKey(streamKey);
        const managedStream = user ? null : await db.getManagedStreamByStreamKey(streamKey);
        if (!user && !managedStream) return false;
        if (!await require('../openre/authority').refusesLiveIngest({ managedStream, user, protocol: 'jsmpeg' })) return false;
        console.log(`[JSMPEG] Rejected: ${managedStream ? `slot ${managedStream.id}` : `personal key of ${user.username}`} is ingested by OpenRestream`);
        return true;
    } catch {
        return false;
    }
}

class JSMPEGRelay {
    /** basePort: the first port pair (9710/9711 in production; a test gives it a free one). */
    constructor({ basePort = 9710 } = {}) {
        /** @type {Map<string, { videoWss: WebSocket.Server, audioWss: WebSocket.Server, videoServer: http.Server, audioServer: http.Server }>} */
        this.channels = new Map();
        this.nextVideoPort = basePort;
        this.nextAudioPort = basePort + 1;
    }

    /**
     * Create a new JSMPEG channel for a stream
     * @param {string} streamKey - Unique stream key
     * @returns {{ videoPort: number, audioPort: number }}
     */
    createChannel(streamKey) {
        if (this.channels.has(streamKey)) {
            const ch = this.channels.get(streamKey);
            return { videoPort: ch.videoPort, audioPort: ch.audioPort };
        }

        const videoPort = this.nextVideoPort;
        const audioPort = this.nextAudioPort;
        this.nextVideoPort += 2;
        this.nextAudioPort += 2;

        // Shared data tap set — restream manager registers callbacks here
        const dataTaps = new Set();
        // Recording readers (Media's ffmpeg) per port, and when each port's publisher last sent anything.
        const readers = { video: new Set(), audio: new Set() };
        const lastData = { video: 0, audio: 0 };
        const masked = () => require('../utils/redact').maskKey(streamKey);

        const makeServer = (kind, wss) => http.createServer(async (req, res) => {
            req.socket.setNoDelay(true);
            if (req.method === 'GET' && matchesStreamPath(req.url, streamKey) && isLocalReader(req)
                && readers[kind].size < MAX_READERS) {
                res.writeHead(200, { 'Content-Type': 'video/mp2t', 'Cache-Control': 'no-store' });
                res.flushHeaders();
                readers[kind].add(res);
                res.on('close', () => readers[kind].delete(res));
                return;
            }
            // FFmpeg sends MPEG1 video / MP2 audio via HTTP POST
            if (req.method === 'POST' && matchesStreamPath(req.url, streamKey) && !await refusedByOpenre(streamKey)) {
                // Only coded media proves the stream started. Keep each request's partial packets separate.
                const noteMedia = require('./first-media').jsmpegRequestNotifier(streamKey, {
                    onMedia: () => { void require('./recorder').startOnJsmpegMedia(streamKey); },
                });
                req.on('data', (chunk) => {
                    lastData[kind] = Date.now();
                    noteMedia(chunk);
                    // Broadcast to WebSocket viewers
                    if (wss.clients.size > 0) {
                        wss.clients.forEach(client => {
                            if (client.readyState !== WebSocket.OPEN) return;
                            if (client.bufferedAmount > MAX_WS_BACKPRESSURE) return;
                            client.send(chunk, { binary: true, compress: false }, () => {});
                        });
                    }
                    // Feed the recording readers; one that cannot keep up is cut off, never the publisher or viewers.
                    for (const reader of readers[kind]) {
                        if (reader.writableLength > MAX_READER_BUFFER) {
                            readers[kind].delete(reader);
                            reader.destroy();
                            console.warn(`[JSMPEG] Dropped a ${kind} recording reader that fell 8 MB behind (${masked()})`);
                            continue;
                        }
                        reader.write(chunk);
                    }
                    // Feed data taps (restream FFmpeg processes)
                    if (dataTaps.size > 0) {
                        for (const tap of dataTaps) {
                            try { tap(kind, chunk); } catch (e) { console.error(`[JSMPEG] ${kind === 'video' ? 'Video' : 'Audio'} data tap error (${masked()}):`, e.message); }
                        }
                    }
                });
                req.on('end', () => {
                    res.writeHead(200);
                    res.end();
                });
            } else {
                res.writeHead(404);
                res.end();
            }
        });

        // ── Video relay ──────────────────────────────────────
        const videoWss = new WebSocket.Server({ noServer: true, perMessageDeflate: false, maxPayload: 64 * 1024 });
        const videoServer = makeServer('video', videoWss);

        videoServer.on('upgrade', (req, socket, head) => {
            videoWss.handleUpgrade(req, socket, head, (ws) => {
                videoWss.emit('connection', ws, req);
                console.log(`[JSMPEG] Video viewer connected (${masked()}), total: ${videoWss.clients.size}`);
                ws.on('close', () => {
                    console.log(`[JSMPEG] Video viewer disconnected (${masked()}), total: ${videoWss.clients.size}`);
                });
            });
        });

        videoServer.listen(videoPort, () => {
            console.log(`[JSMPEG] Video relay for ${masked()} on port ${videoPort}`);
        });

        // ── Audio relay ──────────────────────────────────────
        const audioWss = new WebSocket.Server({ noServer: true, perMessageDeflate: false, maxPayload: 64 * 1024 });
        const audioServer = makeServer('audio', audioWss);

        audioServer.on('upgrade', (req, socket, head) => {
            audioWss.handleUpgrade(req, socket, head, (ws) => {
                audioWss.emit('connection', ws, req);
            });
        });

        audioServer.listen(audioPort, () => {
            console.log(`[JSMPEG] Audio relay for ${masked()} on port ${audioPort}`);
        });

        this.channels.set(streamKey, {
            videoWss, audioWss, videoServer, audioServer,
            videoPort, audioPort,
            dataTaps, readers, lastData,
        });

        return { videoPort, audioPort };
    }

    /**
     * Register a data tap for restreaming. Callback receives (type, chunk)
     * where type is 'video' or 'audio' and chunk is a Buffer.
     * @param {string} streamKey
     * @param {function} callback - (type: 'video'|'audio', chunk: Buffer) => void
     * @returns {boolean} true if channel exists and tap was registered
     */
    registerDataTap(streamKey, callback) {
        const ch = this.channels.get(streamKey);
        if (!ch) return false;
        ch.dataTaps.add(callback);
        return true;
    }

    /**
     * Unregister a data tap.
     */
    unregisterDataTap(streamKey, callback) {
        const ch = this.channels.get(streamKey);
        if (!ch?.dataTaps) return;
        ch.dataTaps.delete(callback);
    }

    /**
     * What Media should pull to record this key: `{ url, audioUrl }` (127.0.0.1 URLs holding the key: never log them),
     * or null while no publisher has sent within SOURCE_LIVE_MS. Publishers mostly mux sound into the video port; some
     * send sound alone to the audio port, which is passed only when it is live too. Sound alone records as sound alone.
     */
    recordingSources(streamKey, { now = Date.now(), liveMs = SOURCE_LIVE_MS } = {}) {
        const ch = this.channels.get(streamKey);
        if (!ch) return null;
        const live = (kind) => ch.lastData[kind] > 0 && now - ch.lastData[kind] <= liveMs;
        const url = (server, port) => `http://127.0.0.1:${server.address()?.port || port}/${encodeURIComponent(streamKey)}/`;
        const audio = live('audio') ? url(ch.audioServer, ch.audioPort) : null;
        if (live('video')) return { url: url(ch.videoServer, ch.videoPort), audioUrl: audio };
        return audio ? { url: audio, audioUrl: null } : null;
    }

    /**
     * Get viewer count for a channel
     */
    getViewerCount(streamKey) {
        const ch = this.channels.get(streamKey);
        if (!ch) return 0;
        return ch.videoWss.clients.size;
    }

    /**
     * Destroy a channel when stream ends
     */
    destroyChannel(streamKey) {
        const ch = this.channels.get(streamKey);
        if (!ch) return;

        ch.dataTaps.clear();
        // The recording readers end cleanly after the last bytes they were sent, so Media's ffmpeg finishes its file.
        for (const kind of ['video', 'audio']) {
            for (const reader of ch.readers[kind]) reader.end();
            ch.readers[kind].clear();
        }
        ch.videoWss.clients.forEach(c => c.close());
        ch.audioWss.clients.forEach(c => c.close());
        ch.videoServer.close();
        ch.audioServer.close();
        this.channels.delete(streamKey);
        console.log(`[JSMPEG] Channel destroyed: ${require("../utils/redact").maskKey(streamKey)}`);
    }

    /**
     * Get channel info
     */
    getChannelInfo(streamKey) {
        const ch = this.channels.get(streamKey);
        if (!ch) return null;
        return {
            videoPort: ch.videoPort,
            audioPort: ch.audioPort,
            viewers: ch.videoWss.clients.size,
        };
    }

    /**
     * Close all channels
     */
    closeAll() {
        for (const key of this.channels.keys()) {
            this.destroyChannel(key);
        }
    }
}

module.exports = new JSMPEGRelay();
module.exports.JSMPEGRelay = JSMPEGRelay;
module.exports.MAX_READER_BUFFER = MAX_READER_BUFFER;
module.exports.isLocalReader = isLocalReader;
