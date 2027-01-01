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
 * The recording starts some 2 s after the first byte (the settle wait, the VOD shell, Media's GET), so the relay keeps
 * the first HEAD_MS of each publisher request and a reader that comes within that time gets it first: the VOD then
 * starts with the stream, not 2 s into it, and readerStartedAt() tells the recorder where its time 0 is.
 * Only bytes read while recording was on are kept: each publisher request asks before its first byte is read, the
 * recorder tells the relay what it finds (recordingObserved), and an answer of "off" empties both heads. A streamer who
 * turns VOD on mid-stream gets a replay from then, never the footage from before.
 */
const http = require('http');
const WebSocket = require('ws');

const MAX_WS_BACKPRESSURE = 512 * 1024;
const MAX_READER_BUFFER = 8 * 1024 * 1024;
const MAX_READERS = 4;   // per port: a recording and its next part overlap for a moment, nothing needs more
// A port counts as live for a new recording while its publisher sent within this long.
const SOURCE_LIVE_MS = 5000;
// The start of each publisher request kept for a recording reader: this long, at most this many bytes (then none).
const HEAD_MS = 10000;
const HEAD_BYTES = 4 * 1024 * 1024;
// In production nginx ends TLS on the public address for exactly these ports (9710-9789) and passes them to 127.0.0.1.
const BASE_PORT = 9710;
const PORT_PAIRS = 40;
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
    // Without OpenRestream configured the authority refuses nothing (authority.js): nothing to look up.
    if (!require('../openre/openre-client').enabled()) return false;
    try {
        const db = require('../db/database');
        const user = await db.getUserByStreamKey(streamKey);
        const managedStream = user ? null : await db.getManagedStreamByStreamKey(streamKey);
        if (!user && !managedStream) return false;
        if (!await require('../openre/authority').refusesLiveIngest({ managedStream, user, protocol: 'jsmpeg', failClosed: true })) return false;
        console.log(`[JSMPEG] Rejected: ${managedStream ? `slot ${managedStream.id}` : `personal key of ${user.username}`} is ingested by OpenRestream`);
        return true;
    } catch {
        // A lookup that fails cannot say the slot is Live's: refused, so an OpenRestream slot is never ingested twice.
        // The publisher's ffmpeg is told 404 and its next request asks again.
        console.warn('[JSMPEG] Rejected: the ingest authority could not be read');
        return true;
    }
}

/**
 * Whether a viewer socket on the key's relay port is refused: it asks what every read of a stream by its number asks
 * (stream-gate.js), as the FLV proxy and /ws/broadcast do. A named unlisted slot's picture opens with its name (?slot=,
 * which the player adds), a private agent stream's or a deleted hidden slot's for its streamer and staff only (signed
 * in by the ov_token cookie). The ports count up in pairs, so without this a port found by trying showed the picture
 * without the name. No live JSMPEG stream for the key, or a lookup that fails, refuses.
 * The server's own reader comes in as a recording reader does: straight to 127.0.0.1, no forwarded header, at the key's
 * path (ws://127.0.0.1:<port>/<key>, live-thumbs.js generateJSMPEGThumbnail), so the cards its streamer and staff still
 * see keep their live picture; the key is never handed out, and a socket that nginx passed on carries its header.
 * The relay's host is not the site's, so the ov_token cookie may not come: a view ticket the page was given
 * (?ticket=, jsmpeg-view-ticket.js) stands for its person, who is asked about as if signed in.
 */
async function viewerRefused(streamKey, req) {
    if (isLocalReader(req) && matchesStreamPath(req.url, streamKey)) return false;
    try {
        const db = require('../db/database');
        const gate = require('./stream-gate');
        const id = await require('./first-media').jsmpegStreamIdForKey(streamKey, { live: true });
        const stream = id ? await db.get(gate.STREAM_GATE_SQL, [id]) : null;
        if (!stream || !stream.is_live) return true;
        const ask = new URL(req.url || '/', 'http://localhost').searchParams;
        const slot = ask.get('slot') || '';
        const auth = require('../auth/auth');
        const user = await auth.authenticateWs(auth.extractToken(req)).catch(() => null);
        if (!gate.unlistedStreamClosed({ user, query: { slot } }, stream)) return false;
        const ticketed = require('./jsmpeg-view-ticket').userIdFor(ask.get('ticket'), id);
        const person = ticketed ? await db.getUserById(ticketed) : null;
        return !person || !!person.is_banned || gate.unlistedStreamClosed({ user: person, query: { slot } }, stream);
    } catch {
        return true;
    }
}

/** Resolves once the server accepts connections on host:port; rejects with the reason it cannot. */
function listen(server, port, host) {
    return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, host, () => {
            server.removeListener('error', reject);
            server.on('error', (err) => console.warn(`[JSMPEG] Port ${port}: ${err.message}`));
            resolve();
        });
    });
}

class JSMPEGRelay {
    /**
     * basePort: the first port pair (9710/9711 in production; 0 lets the system pick, for tests); host: where the ports are
     * opened, config.listenHost unless given. In production that is 127.0.0.1: nginx holds the same ports on the public
     * address, so asking for them on every address was refused (EADDRINUSE) and no JSMPEG stream could start.
     */
    constructor({ basePort = BASE_PORT, pairs = PORT_PAIRS, host = null } = {}) {
        /** @type {Map<string, { videoWss: WebSocket.Server, audioWss: WebSocket.Server, videoServer: http.Server, audioServer: http.Server }>} */
        this.channels = new Map();
        this.basePort = basePort;
        this.pairs = pairs;
        this.host = host;
        this.nextPair = 0;   // goes round, so an ended stream's viewers do not land on the next stream at once
        this._opening = new Map();   // streamKey → Promise of its channel
        // Whether the key's live stream records now; asked at each publisher request before its first byte is read.
        this.recordingWantedFor = (streamKey) => require('./recorder').jsmpegRecordingWanted(streamKey);
        // Whether a viewer's socket is refused; asked at each upgrade, before it is taken.
        this.viewerRefusedFor = viewerRefused;
    }

    /**
     * Open the relay of a stream key on a free port pair, or answer the pair it already has. Resolves once both ports
     * accept connections; a pair somebody else holds is passed over; rejects (status 503) when none is free.
     * @param {string} streamKey - Unique stream key
     * @returns {Promise<{ videoPort: number, audioPort: number }>}
     */
    createChannel(streamKey) {
        const ch = this.channels.get(streamKey);
        if (ch) return Promise.resolve({ videoPort: ch.videoPort, audioPort: ch.audioPort });
        let opening = this._opening.get(streamKey);
        if (!opening) {
            opening = this._open(streamKey).finally(() => this._opening.delete(streamKey));
            this._opening.set(streamKey, opening);
        }
        return opening;
    }

    async _open(streamKey) {
        const taken = new Set([...this.channels.values()].map((c) => c.videoPort));
        for (let i = 0; i < this.pairs; i++) {
            const videoPort = this.basePort && this.basePort + 2 * this.nextPair;
            this.nextPair = (this.nextPair + 1) % this.pairs;
            if (taken.has(videoPort)) continue;
            const ch = this._channel(streamKey, videoPort, videoPort && videoPort + 1);
            try {
                await listen(ch.videoServer, ch.videoPort, this.host || require('../config').listenHost);
                await listen(ch.audioServer, ch.audioPort, this.host || require('../config').listenHost);
            } catch (err) {
                ch.videoServer.close(() => {});
                ch.audioServer.close(() => {});
                if (err.code !== 'EADDRINUSE') throw err;
                console.warn(`[JSMPEG] Port ${err.port} is taken, trying the next pair`);
                continue;
            }
            ch.videoPort = ch.videoServer.address().port;
            ch.audioPort = ch.audioServer.address().port;
            this.channels.set(streamKey, ch);
            console.log(`[JSMPEG] Relay for ${require('../utils/redact').maskKey(streamKey)} on ports ${ch.videoPort} (picture) and ${ch.audioPort} (sound)`);
            return { videoPort: ch.videoPort, audioPort: ch.audioPort };
        }
        throw Object.assign(new Error('Every JSMPEG port is in use. Try again in a few minutes, or stream with WebRTC or RTMP.'), { status: 503 });
    }

    /** One channel's servers and state; nothing listens yet. */
    _channel(streamKey, videoPort, audioPort) {
        // Shared data tap set — restream manager registers callbacks here
        const dataTaps = new Set();
        // Recording readers (Media's ffmpeg) per port, and when each port's publisher last sent anything.
        const readers = { video: new Set(), audio: new Set() };
        const lastData = { video: 0, audio: 0 };
        // The start of the current publisher request per port ({ at, chunks, bytes }), and the newest reader's start.
        const heads = { video: null, audio: null };
        const attached = { video: null, audio: null };
        // keep.from: since when recording is known to be on (0: not known, nothing is kept); keep.askedAt: when the
        // answer applied last was asked, so an older answer that arrives later never undoes a newer one.
        const keep = { from: 0, askedAt: 0 };
        const observe = (on, askedAt = Date.now()) => {
            if (askedAt < keep.askedAt) return;
            keep.askedAt = askedAt;
            if (on) { keep.from = keep.from || Date.now(); return; }
            keep.from = 0;
            for (const head of [heads.video, heads.audio]) if (head) Object.assign(head, { at: 0, chunks: [], times: [], bytes: 0 });
        };
        const sending = (kind, now) => lastData[kind] > 0 && now - lastData[kind] <= SOURCE_LIVE_MS;
        const freshHead = (kind, now) => (heads[kind]?.at && now - heads[kind].at <= HEAD_MS ? heads[kind] : null);
        // What a recording reader of `kind` that comes `now` gets first, and when its bytes start. Media's ffmpeg starts
        // each port's bytes at 0 on its own, so while the other port sends too (sound from a second publisher) both
        // readers start at the same moment, as two live readers do: the later of the two heads' starts, or now when the
        // other port keeps no head. Otherwise a sound publisher that started 1 s after the picture plays 1 s early.
        const replay = (kind, now = Date.now()) => {
            const own = freshHead(kind, now);
            if (!own) return { chunks: [], from: now };
            const other = kind === 'video' ? 'audio' : 'video';
            const start = sending(other, now) ? Math.max(own.at, freshHead(other, now)?.at ?? now) : own.at;
            const i = own.times.findIndex((t) => t >= start);
            return i < 0 ? { chunks: [], from: now } : { chunks: own.chunks.slice(i), from: own.times[i] };
        };
        const masked = () => require('../utils/redact').maskKey(streamKey);

        const makeServer = (kind, wss) => http.createServer(async (req, res) => {
            req.socket.setNoDelay(true);
            if (req.method === 'GET' && matchesStreamPath(req.url, streamKey) && isLocalReader(req)
                && readers[kind].size < MAX_READERS) {
                res.writeHead(200, { 'Content-Type': 'video/mp2t', 'Cache-Control': 'no-store' });
                res.flushHeaders();
                const now = Date.now();
                const { chunks, from } = replay(kind, now);
                for (const chunk of chunks) res.write(chunk);
                attached[kind] = { at: now, from };
                readers[kind].add(res);
                res.on('close', () => readers[kind].delete(res));
                return;
            }
            // FFmpeg sends MPEG1 video / MP2 audio via HTTP POST
            if (req.method === 'POST' && matchesStreamPath(req.url, streamKey) && !await refusedByOpenre(streamKey)) {
                // Asked before the first byte is read (nothing reads the body until the 'data' handler below).
                const askedAt = Date.now();
                let wanted = false;
                try { wanted = !!await this.recordingWantedFor(streamKey); } catch { /* not known: keep nothing */ }
                observe(wanted, askedAt);
                // Only coded media proves the stream started. Keep each request's partial packets separate.
                const noteMedia = require('./first-media').jsmpegRequestNotifier(streamKey, {
                    onMedia: () => { void require('./recorder').startOnJsmpegMedia(streamKey); },
                });
                const head = { at: 0, chunks: [], times: [], bytes: 0 };
                heads[kind] = head;
                req.on('close', () => { if (heads[kind] === head) heads[kind] = null; });
                req.on('data', (chunk) => {
                    lastData[kind] = Date.now();
                    noteMedia(chunk);
                    if (heads[kind] === head && keep.from) {
                        if (!head.at) head.at = lastData[kind];
                        if (lastData[kind] - head.at <= HEAD_MS && head.bytes + chunk.length <= HEAD_BYTES) {
                            head.chunks.push(chunk);
                            head.times.push(lastData[kind]);
                            head.bytes += chunk.length;
                        } else heads[kind] = null;
                    }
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

        // A viewer socket is taken only once the gate lets it in (viewerRefused), and only while its port is still open
        // and the viewer still there: a channel destroyed during the lookup has already closed its viewers.
        const admit = async (server, req, socket, take) => {
            socket.on('error', () => {});
            let refused = true;
            try { refused = await this.viewerRefusedFor(streamKey, req); } catch { refused = true; }
            if (socket.destroyed) return;
            if (refused || !server.listening) {
                socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
                return;
            }
            take();
        };

        // ── Video relay ──────────────────────────────────────
        const videoWss = new WebSocket.Server({ noServer: true, perMessageDeflate: false, maxPayload: 64 * 1024 });
        const videoServer = makeServer('video', videoWss);

        videoServer.on('upgrade', (req, socket, head) => admit(videoServer, req, socket, () => {
            videoWss.handleUpgrade(req, socket, head, (ws) => {
                videoWss.emit('connection', ws, req);
                console.log(`[JSMPEG] Video viewer connected (${masked()}), total: ${videoWss.clients.size}`);
                ws.on('close', () => {
                    console.log(`[JSMPEG] Video viewer disconnected (${masked()}), total: ${videoWss.clients.size}`);
                });
            });
        }));

        // ── Audio relay ──────────────────────────────────────
        const audioWss = new WebSocket.Server({ noServer: true, perMessageDeflate: false, maxPayload: 64 * 1024 });
        const audioServer = makeServer('audio', audioWss);

        audioServer.on('upgrade', (req, socket, head) => admit(audioServer, req, socket, () => {
            audioWss.handleUpgrade(req, socket, head, (ws) => {
                audioWss.emit('connection', ws, req);
            });
        }));

        return {
            videoWss, audioWss, videoServer, audioServer,
            videoPort, audioPort,
            dataTaps, readers, lastData, heads, attached, keep, observe, replay,
        };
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
     * `from` is when the bytes a reader of `url` gets would start if it came now (the first kept byte it would be
     * given, both ports from the same moment), or null: then they start when it comes.
     */
    recordingSources(streamKey, { now = Date.now(), liveMs = SOURCE_LIVE_MS } = {}) {
        const ch = this.channels.get(streamKey);
        if (!ch) return null;
        const live = (kind) => ch.lastData[kind] > 0 && now - ch.lastData[kind] <= liveMs;
        const url = (server, port) => `http://127.0.0.1:${server.address()?.port || port}/${encodeURIComponent(streamKey)}/`;
        const from = (kind) => { const r = ch.replay(kind, now); return r.chunks.length ? r.from : null; };
        const audio = live('audio') ? url(ch.audioServer, ch.audioPort) : null;
        if (live('video')) return { url: url(ch.videoServer, ch.videoPort), audioUrl: audio, from: from('video') };
        return audio ? { url: audio, audioUrl: null, from: from('audio') } : null;
    }

    /**
     * When the bytes of the newest reader of `url` (from recordingSources) start, if it came at or after `since`:
     * the first byte of the head it was given, or the moment it came. Null when no such reader came yet.
     */
    readerStartedAt(streamKey, url, since = 0) {
        const ch = this.channels.get(streamKey);
        if (!ch) return null;
        let port = 0;
        try { port = Number(new URL(url).port); } catch { return null; }
        const kind = port === (ch.audioServer.address()?.port || ch.audioPort) ? 'audio' : 'video';
        const a = ch.attached[kind];
        return a && a.at >= since ? a.from : null;
    }

    /**
     * What the recorder found about recording this key, asked at `askedAt`: on, and the heads keep bytes from now
     * (or from the earlier moment it was already known on); off, and both heads are emptied and keep nothing.
     */
    recordingObserved(streamKey, on, askedAt = Date.now()) {
        this.channels.get(streamKey)?.observe(!!on, askedAt);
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
module.exports.HEAD_MS = HEAD_MS;
module.exports.HEAD_BYTES = HEAD_BYTES;
module.exports.isLocalReader = isLocalReader;
