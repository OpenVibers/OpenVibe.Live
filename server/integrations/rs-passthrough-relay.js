/**
 * OpenVibe.Live — RobotStreamer RAW passthrough relay (zero re-encode).
 *
 * Re-encoding the stream for RobotStreamer (the removed ffmpeg "native publisher") or
 * publishing it a SECOND time from the broadcaster's browser both waste CPU and soften
 * the picture. This relay instead forwards the source's ALREADY-ENCODED RTP straight through:
 *
 *   our mediasoup SFU (goosely's producer, NACK-protected)
 *     → DirectTransport consumer (in-process, lossless, encoded RTP)
 *     → werift MediaStreamTrack.writeRtp (packets unchanged, no decode/encode)
 *     → werift RTCPeerConnection (DTLS-SRTP, its own ICE) joined to RS's mediasoup SFU
 *     → RobotStreamer (bit-exact original video, their low-latency WebRTC path)
 *
 * RTCP: RS's PLI/keyframe requests are relayed back to the source via
 * consumer.requestKeyFrame(). No transcode anywhere; RS gets the original bytes.
 *
 * The werift↔mediasoup bridge (hand-rolled SDP answer from RS's transport params) is
 * validated end-to-end in scratch/werift-ms-harness.js. RS's SFU is mediasoup, so the
 * same bridge applies. This is the only RobotStreamer video path; RS_PASSTHROUGH=0 is an
 * emergency kill-switch (chat mirroring keeps working without video).
 *
 * Sources: anything that produces into our mediasoup SFU — browser broadcasts and OBS/WHIP.
 * RTMP and JSMPEG ingests have no SFU producers and are not forwarded (robotstreamer-service
 * skips the relay for them rather than letting it wait for a producer that never comes).
 *
 * Lifecycle: the session ends with its source (producer-removed, the stream row going
 * not-live, or an explicit stop); restarts back off and give up; status(streamId) is what
 * the dashboard polls.
 */
const WebSocket = require('ws');
const https = require('node:https');
const crypto = require('node:crypto');
const dgram = require('node:dgram');
const audioWatch = require('./rs-audio-watch');
const mediaPlane = require('../media-plane/client');
const outboundCap = require('./rs-outbound-cap');

let werift = null;
try { werift = require('werift'); } catch { /* optional dep — relay disabled if absent */ }

const RS_API_HOST = 'api.robotstreamer.com';
// A test's fake RobotStreamer (NODE_ENV=test only): its API at this origin, plain HTTP allowed.
const RS_API_TEST = process.env.NODE_ENV === 'test' && process.env.RS_API_TEST_ORIGIN ? new URL(process.env.RS_API_TEST_ORIGIN) : null;
const UA = 'Mozilla/5.0 (X11; Linux x86_64) OpenVibe.Live-RelayPassthrough';

// Restart policy. Every restart is visible on RobotStreamer as the video cutting out (see
// _scheduleRestart), so restarts back off instead of hammering at a flat 4s, and a session that
// keeps dying gives up rather than looping forever — the old loop never stopped, not even after
// the OpenVibe stream had ended, which is how a robot stayed "live" (black) on robotstreamer.com.
const RESTART_BASE_MS = 3000;
const RESTART_MAX_MS = 30000;
const MAX_RESTARTS = 12;             // consecutive restarts before giving up (a stable run resets it)
const STABLE_MS = 60000;             // a run that stayed live this long resets the restart counter
const SOURCE_CHECK_MS = 5000;        // how often a running session re-checks that its source is live

const DEBUG_MEDIA = process.env.LIVE_DEBUG_MEDIA === '1';
const FLOW_LOG_EVERY = 30;           // stats ticks (10 s each) between flow lines when not debugging: 5 minutes

const signoff = () => require('./rs-signoff');

function log(streamId, ...a) { console.log(`[RS Passthrough ${streamId}]`, ...a); }

/**
 * RobotStreamer's answer text, fit for a log line or an error (which the dashboard shows as last_error): the token
 * masked (RobotStreamer may echo it), on one line, at most 160 characters. Here as in the plane's relay process.
 */
const RS_TEXT_MAX = 160;
function rsText(text, token, max = RS_TEXT_MAX) {
    let s = String(text == null ? '' : text);
    if (token) s = s.split(String(token)).join('[token]');
    s = s.replace(/\s+/g, ' ').trim();
    return s.length > max ? `${s.slice(0, max)}…` : s;
}

// ── RS HTTP API (robot_page_load → rtc_sfu host/port) ────────────────────
function postJson(host, path, body) {
    return new Promise((resolve, reject) => {
        const payload = JSON.stringify(body);
        const req = (RS_API_TEST && RS_API_TEST.protocol === 'http:' ? require('node:http') : https).request({
            hostname: RS_API_TEST ? RS_API_TEST.hostname : host, port: RS_API_TEST ? RS_API_TEST.port : 443, path, method: 'POST',
            headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload), 'User-Agent': UA },
            // api.robotstreamer.com has a valid public certificate; this request carries the user's RS
            // token, so it must not accept an impostor's. (The video server's line below is checked by rs-tls.js.)
            timeout: 15000,
        }, res => {
            let raw = '';
            res.on('data', d => raw += d);
            res.on('end', () => {
                if (res.statusCode >= 400) return reject(new Error(`HTTP ${res.statusCode}: ${rsText(raw, body && body.token)}`));
                try { resolve(JSON.parse(raw)); } catch (e) { reject(new Error(`bad JSON: ${e.message}`)); }
            });
        });
        req.on('error', reject);
        req.on('timeout', () => req.destroy(new Error('RS API timeout')));
        req.write(payload); req.end();
    });
}

// ── protoo peer (mediasoup signaling over WS) ────────────────────────────
class ProtooPeer {
    constructor(url, robotId, onClose, token = null) {
        this.url = url; this.robotId = robotId; this.onClose = onClose; this.token = token;
        this.ws = null; this.nextId = Math.floor(Math.random() * 9000000) + 100000; this.pending = new Map();
    }
    async connect() {
        // The line carries the token: only to robotstreamer.com, and its certificate checked (rs-tls.js).
        const tlsOptions = await require('./rs-tls').prepare(this.url);
        if (this.closed) throw new Error('RS SFU line closed during its check');   // close() came while it ran
        return new Promise((resolve, reject) => {
            this.ws = new WebSocket(this.url, ['protoo'], {
                headers: { Origin: 'https://robotstreamer.com', Referer: `https://robotstreamer.com/robot/${this.robotId}`, 'User-Agent': UA },
                ...tlsOptions, handshakeTimeout: 15000, perMessageDeflate: false,
            });
            const timer = setTimeout(() => reject(new Error('RS SFU ws timeout')), 15000);
            this.ws.on('open', () => { clearTimeout(timer); resolve(); });
            this.ws.on('message', d => this._onMessage(d.toString()));
            this.ws.on('error', err => { clearTimeout(timer); reject(err); });
            this.ws.on('close', (code) => {
                for (const { reject: rej } of this.pending.values()) rej(new Error(`ws closed ${code}`));
                this.pending.clear();
                if (this.onClose) this.onClose(code);
            });
        });
    }
    _onMessage(raw) {
        let msg; try { msg = JSON.parse(raw); } catch { return; }
        if (msg.response && this.pending.has(msg.id)) {
            const p = this.pending.get(msg.id); this.pending.delete(msg.id);
            if (msg.ok) p.resolve(msg.data); else p.reject(new Error(rsText(msg.errorReason || msg.errorCode, this.token) || `request ${msg.id} failed`));
            return;
        }
        // RS may push notifications/requests (e.g. keepalive) — ack requests so it stays happy. onRequest hears them
        // (rs-signoff.js: a newConsumer means somebody really sends to the room).
        if (msg.request && this.onRequest) { try { this.onRequest(msg); } catch { /* the listener's own */ } }
        if (msg.request) { try { this.ws.send(JSON.stringify({ response: true, id: msg.id, ok: true, data: {} })); } catch {} }
    }
    request(method, data = {}) {
        const id = this.nextId++;
        return new Promise((resolve, reject) => {
            this.pending.set(id, { resolve, reject });
            try { this.ws.send(JSON.stringify({ request: true, id, method, data })); }
            catch (e) { this.pending.delete(id); return reject(e); }
            setTimeout(() => { if (this.pending.has(id)) { this.pending.delete(id); reject(new Error(`request timeout: ${method}`)); } }, 15000);
        });
    }
    /**
     * Close the line (1000). Resolves once its close is out (the close handshake is done), or after waitMs at most: the
     * video connection is closed after it, in the order RobotStreamer's own page uses (room.close()).
     */
    close(waitMs = 500) {
        this.closed = true;
        const ws = this.ws;
        if (!ws || ws.readyState === WebSocket.CLOSED) return Promise.resolve();
        return new Promise((resolve) => {
            const timer = setTimeout(resolve, waitMs);
            ws.once('close', () => { clearTimeout(timer); resolve(); });
            try { ws.close(1000); } catch { clearTimeout(timer); resolve(); }
        });
    }
}

/** Line first, then the video connection (when the line's close is out, 500 ms at most). */
function closeInOrder(peer, pc) {
    const closePc = () => { try { pc?.close(); } catch { /* closed */ } };
    if (!peer) { closePc(); return Promise.resolve(); }
    return peer.close().then(closePc, closePc);
}

// ── SDP bridge (werift offer ↔ mediasoup transport params) ───────────────
// Parse werift's local offer into per-m-line media info + session fingerprint.
function parseOffer(sdp) {
    const out = { fingerprint: null, media: [] };
    let cur = null;
    for (const l of sdp.split(/\r?\n/)) {
        if (l.startsWith('a=fingerprint:') && !out.fingerprint) out.fingerprint = l.slice(14).trim();
        else if (l.startsWith('m=')) {
            const kind = l.slice(2).split(' ')[0];
            cur = { kind, pts: [], rtpmap: {}, fmtp: {}, ext: [], ssrc: null, cname: null, mid: null };
            out.media.push(cur);
        } else if (cur) {
            let m;
            if (l.startsWith('a=mid:')) cur.mid = l.slice(6).trim();
            else if ((m = l.match(/^a=rtpmap:(\d+) ([^/]+)\/(\d+)(?:\/(\d+))?/))) { cur.rtpmap[m[1]] = { name: m[2], clock: +m[3], channels: m[4] ? +m[4] : undefined }; if (!cur.pts.includes(m[1])) cur.pts.push(m[1]); }
            else if ((m = l.match(/^a=fmtp:(\d+) (.+)/))) cur.fmtp[m[1]] = m[2];
            else if ((m = l.match(/^a=extmap:(\d+)(?:\/\w+)? (\S+)/))) cur.ext.push({ id: +m[1], uri: m[2] });
            else if ((m = l.match(/^a=ssrc:(\d+) cname:(\S+)/))) { cur.ssrc = +m[1]; cur.cname = m[2]; }
            else if (!cur.ssrc && (m = l.match(/^a=ssrc:(\d+)/))) cur.ssrc = +m[1];
        }
    }
    return out;
}

// Build an SDP answer from RS's WebRtcTransport params. RS is ice-lite + DTLS server,
// so setup:passive → werift becomes DTLS client. One transport, BUNDLE over all m-lines.
function buildAnswer(transportInfo, offer) {
    const fp = (transportInfo.dtlsParameters.fingerprints.find(f => f.algorithm === 'sha-256') || transportInfo.dtlsParameters.fingerprints[0]);
    const ice = transportInfo.iceParameters;
    const mids = offer.media.map(m => m.mid).join(' ');
    const lines = [
        'v=0', 'o=robotstreamer 0 0 IN IP4 127.0.0.1', 's=-', 't=0 0',
        `a=group:BUNDLE ${mids}`, 'a=msid-semantic: WMS *',
    ];
    for (const md of offer.media) {
        const pt = md.pts[0];
        const rm = md.rtpmap[pt];
        const isVideo = md.kind === 'video';
        lines.push(`m=${md.kind} 7 UDP/TLS/RTP/SAVPF ${pt}`);
        lines.push('c=IN IP4 127.0.0.1');
        lines.push('a=rtcp:9 IN IP4 0.0.0.0');
        lines.push(`a=ice-ufrag:${ice.usernameFragment}`);
        lines.push(`a=ice-pwd:${ice.password}`);
        lines.push('a=ice-lite');
        lines.push(`a=fingerprint:sha-256 ${fp.value}`);
        lines.push('a=setup:passive');
        lines.push(`a=mid:${md.mid}`);
        lines.push('a=recvonly');
        lines.push('a=rtcp-mux');
        lines.push('a=rtcp-rsize');
        lines.push(`a=rtpmap:${pt} ${rm.name}/${rm.clock}${rm.channels ? '/' + rm.channels : ''}`);
        if (md.fmtp[pt]) lines.push(`a=fmtp:${pt} ${md.fmtp[pt]}`);
        if (isVideo) {
            lines.push(`a=rtcp-fb:${pt} nack`);
            lines.push(`a=rtcp-fb:${pt} nack pli`);
            lines.push(`a=rtcp-fb:${pt} ccm fir`);
            lines.push(`a=rtcp-fb:${pt} goog-remb`);
            lines.push(`a=rtcp-fb:${pt} transport-cc`);
        } else {
            lines.push(`a=rtcp-fb:${pt} transport-cc`);
        }
        // Echo the extensions werift offered so they stay negotiated on the send path —
        // RS (and its viewers) need transport-cc + abs-send-time or the bandwidth estimator
        // has no feedback and never lets the large keyframe through (endless PLI, black video).
        for (const e of md.ext) lines.push(`a=extmap:${e.id} ${e.uri}`);
    }
    // ICE candidates apply to the whole bundle; attach to first m-line only is fine for werift.
    let candLines = '';
    for (const cand of transportInfo.iceCandidates) {
        candLines += `a=candidate:${cand.foundation} 1 ${cand.protocol} ${cand.priority} ${cand.ip} ${cand.port} typ ${cand.type}${cand.tcpType ? ' tcptype ' + cand.tcpType : ''}\r\n`;
    }
    // insert candidates after the first m-line's attributes (append to whole sdp; werift tolerates)
    return lines.join('\r\n') + '\r\n' + candLines + 'a=end-of-candidates\r\n';
}

// werift's sender stamps header extensions using the IDs we configure on the PC (below),
// NOT the (renumbered) ids in its own offer SDP. So the produce must declare THESE ids to
// match what's actually on the wire, or RS mis-maps transport-cc/abs-send-time.
const CANON_EXT_ID = {
    'urn:ietf:params:rtp-hdrext:sdes:mid': 1,
    'http://www.webrtc.org/experiments/rtp-hdrext/abs-send-time': 4,
    'http://www.ietf.org/id/draft-holmer-rmcat-transport-wide-cc-extensions-01': 5,
    'urn:ietf:params:rtp-hdrext:ssrc-audio-level': 10,
};

// Is this RTP payload the START of a video KEYFRAME? (VP8: P bit 0 on the first partition;
// H264: an IDR / SPS / PPS NAL, incl. FU-A fragments and STAP-A aggregates.)
function isVideoKeyframe(payload, isH264) {
    if (!payload || payload.length < 1) return false;
    if (isH264) {
        const nal = payload[0] & 0x1f;
        if (nal === 5 || nal === 7 || nal === 8) return true;         // IDR / SPS / PPS
        if (nal === 28 || nal === 29) {                                // FU-A / FU-B
            const fu = payload[1] || 0;
            return (fu & 0x80) !== 0 && (fu & 0x1f) === 5;             // start of a fragmented IDR
        }
        if (nal === 24) {                                              // STAP-A: scan aggregated NALs
            let i = 1;
            while (i + 2 <= payload.length) {
                const size = (payload[i] << 8) | payload[i + 1]; i += 2;
                const t = payload[i] & 0x1f;
                if (t === 5 || t === 7 || t === 8) return true;
                i += size;
            }
        }
        return false;
    }
    // VP8 payload descriptor → skip to the VP8 payload header, then test the key-frame (P) bit.
    let i = 0;
    const b0 = payload[i++];
    const X = (b0 & 0x80) !== 0, S = (b0 & 0x10) !== 0, PID = b0 & 0x07;
    if (X) {
        const ext = payload[i++] || 0;
        const I = (ext & 0x80) !== 0, L = (ext & 0x40) !== 0, T = (ext & 0x20) !== 0, K = (ext & 0x10) !== 0;
        if (I) { const pic = payload[i++] || 0; if (pic & 0x80) i++; } // 15-bit picture id
        if (L) i++;
        if (T || K) i++;
    }
    if (!S || PID !== 0 || i >= payload.length) return false;         // only the first packet of a frame
    return (payload[i] & 0x01) === 0;                                  // P==0 → keyframe
}

// mediasoup produce rtpParameters mirroring exactly what werift will send on this m-line.
function buildProduceParams(md) {
    const pt = +md.pts[0];
    const rm = md.rtpmap[md.pts[0]];
    const codec = {
        mimeType: `${md.kind}/${rm.name}`,
        payloadType: pt,
        clockRate: rm.clock,
        parameters: {},
        rtcpFeedback: md.kind === 'video'
            ? [{ type: 'nack' }, { type: 'nack', parameter: 'pli' }, { type: 'ccm', parameter: 'fir' }, { type: 'goog-remb' }, { type: 'transport-cc' }]
            : [{ type: 'transport-cc' }],
    };
    if (rm.channels) codec.channels = rm.channels;
    if (md.fmtp[md.pts[0]]) {
        for (const kv of md.fmtp[md.pts[0]].split(';')) {
            const [k, v] = kv.trim().split('=');
            if (k) codec.parameters[k] = /^\d+$/.test(v) ? +v : v;
        }
    }
    return {
        mid: md.mid,
        codecs: [codec],
        // Declare exactly the extensions werift stamps on each packet (transport-cc /
        // abs-send-time / mid) with the ON-WIRE ids (canonical, not the offer's renumbered
        // ones) so RS reads them and its BWE works — otherwise keyframes never fully arrive
        // and the viewer stays black.
        headerExtensions: md.ext
            .filter(e => CANON_EXT_ID[e.uri] != null)
            .map(e => ({ uri: e.uri, id: CANON_EXT_ID[e.uri], encrypt: false, parameters: {} })),
        encodings: [{ ssrc: md.ssrc }],
        rtcp: { cname: md.cname || 'openvibe-relay', reducedSize: true },
    };
}

// Open a lossless in-process ingest for a producer: a mediasoup PlainTransport consumer
// pipes the producer's ENCODED RTP to a localhost UDP socket we read. (DirectTransport's
// consumer 'rtp' event does not fire in this mediasoup build, so we use the same
// PlainTransport→UDP mechanism the transcode publisher uses — proven to deliver RTP.)
async function openPlainIngest(sfu, roomId, producerId) {
    const socket = dgram.createSocket('udp4');
    await new Promise((res, rej) => {
        socket.once('error', rej);
        socket.bind(0, '127.0.0.1', () => { socket.removeListener('error', rej); res(); });
    });
    try { socket.setRecvBufferSize?.(4 * 1024 * 1024); } catch { /* best effort */ }
    const port = socket.address().port;
    let info;
    try {
        info = await sfu.createPlainConsumer(roomId, producerId, '127.0.0.1', port, port + 1);
    } catch (err) {
        // The socket was bound before the consumer was asked for, and nobody else knows about it: close it here or
        // it stays open (with its receive buffer) for the life of the process.
        try { socket.close(); } catch { /* already closed */ }
        throw err;
    }
    return {
        socket, port, producerId, transportId: info.transportId, consumerId: info.consumerId,
        payloadType: info.payloadType, kind: info.kind, ssrc: info.ssrc,
        mimeType: info.mimeType, clockRate: info.clockRate, channels: info.channels,
        codecParameters: info.codecParameters || {},
        levelExtId: audioWatch.levelExtId(info.headerExtensions),   // the audio-level extension, when the source sends it
    };
}

/**
 * After the relay switches to a new source producer: the offsets that continue RobotStreamer's stream from the last
 * packet sent (`last`: { seq, ts, at }) when the new source's first packet has header `h`. The sequence goes on at
 * last + 1 and the clock advances by the time that passed, so RS's receiver sees one stream with a pause in it, never a
 * jump (its pre-3.12 mediasoup treats a jump past 3000 as phantom loss). Null when nothing was sent yet.
 */
function rebaseFor(last, h, now, clockRate) {
    if (!last) return null;
    const seq = (last.seq + 1 - h.sequenceNumber) & 0xffff;
    const advance = Math.max(1, Math.round(((now - last.at) / 1000) * clockRate));
    const ts = (last.ts + advance - h.timestamp) >>> 0;
    return { seq, ts };
}
/**
 * Hand one source audio packet to RobotStreamer's track (as payload type `pt`, our ingest's header extensions removed)
 * and tell the audio watch what happened: it arrived, it was sent with this level, or the send threw (rethrown).
 */
function sendAudio(watch, track, p, levelExtId, pt, now) {
    audioWatch.noteIn(watch, now);
    const level = audioWatch.levelOf(p.header, levelExtId);
    p.header.payloadType = pt; p.header.extensions = [];
    try { track.writeRtp(p); } catch (e) { audioWatch.noteError(watch); throw e; }
    audioWatch.noteOut(watch, now, level);
}

/** Apply a rebase to a packet header in place (seq mod 2^16, timestamp mod 2^32). */
function applyRebase(h, rb) {
    if (!rb) return;
    h.sequenceNumber = (h.sequenceNumber + rb.seq) & 0xffff;
    h.timestamp = (h.timestamp + rb.ts) >>> 0;
}
/** Remember the newest packet sent: `last` moves only forward (a reordered, older packet leaves it). */
function advanceLast(last, h, now) {
    if (last) {
        const fwd = (h.sequenceNumber - last.seq) & 0xffff;
        if (fwd === 0 || fwd >= 30000) return last;
    }
    return { seq: h.sequenceNumber, ts: h.timestamp, at: now };
}

// ── Relay ────────────────────────────────────────────────────────────────
class RsPassthroughRelay {
    constructor() {
        /** @type {Map<number, object>} streamId → session */
        this.sessions = new Map();
        /** @type {Set<string>} media plane relays stopped while the plane was not attached: stopped at the next attach */
        this._planeStops = new Set();
        /** @type {Map<number, object>} streamId → the plane's relay whose read failed at the attach: left alone until an answer */
        this._undecided = new Map();
        this._attaches = 0;
        this._sfu = null;   // the SFU this relay runs on: Live's (webrtc-sfu.js), or the plane's in its relay process
    }

    available() { return !!werift; }
    sfu() { return this._sfu || require('../streaming/webrtc-sfu'); }

    /**
     * The media plane that runs the passthrough (docs/media-plane.md, step 3b), once Live has taken back what it holds;
     * null: the relay runs in this process, as before (switch off, a plane without 'rs-relay', or inside the plane).
     */
    _plane(roomId) {
        if (this._sfu || !mediaPlane.enabled()) return null;
        const sfu = this.sfu(), w = sfu.worker;
        return sfu.ready && !sfu.onLocal?.(roomId) && w && w.attached && Array.isArray(w.can) && w.can.includes('rs-relay') && typeof w.relay === 'function' ? w : null;
    }

    _newSession(stream, integration) {
        return {
            streamId: stream.id, robotId: integration.robot_id, token: integration.token,
            rtcSfuUrl: integration.rtc_sfu_url || null,
            stopped: false, peer: null, pc: null, ingests: [], roomId: `stream-${stream.id}`,
            restartTimer: null, sourceCheck: null, remote: null, remoteStatus: null,
            state: 'starting', startedAt: 0, liveAt: 0, firstStartedAt: Date.now(),
            restarts: 0, lastError: null, lastRestartReason: null, nextRestartAt: 0,
            stats: null, rs: null,
            integrationId: integration.id || null, userId: integration.user_id || stream.user_id || null,
        };
    }

    /** Ask the plane to run it: the consumer, the peer connection and RobotStreamer's socket all live there. */
    _launchOnPlane(session, plane) {
        this._teardown(session);
        session.state = 'starting'; session.nextRestartAt = 0;
        this._watchRemote(session, plane.relay({ streamId: session.streamId, robotId: session.robotId, roomId: session.roomId, token: session.token }));
    }

    /**
     * Follow a relay the plane runs: its status is what status() answers, and it restarts by today's rules in the plane.
     * Live keeps the check on the stream row (the plane has no database); a relay process that is gone for good comes
     * back through _scheduleRestart.
     */
    _watchRemote(session, remote) {
        Object.assign(session, { remote, remoteStatus: remote.status || null });
        remote.on('status', (st) => { if (session.remote === remote) session.remoteStatus = st; });
        remote.on('error', () => { /* its exit follows */ });
        remote.once('exit', () => {
            if (session.remote !== remote || session.stopped) return;
            Object.assign(session, { remote: null, remoteStatus: null });
            // One that ended with the plane (`lost`) did not fail by itself: it starts again at once, on Live's own worker,
            // where it waits for its source (before, 3 s for nothing: a studio is back in under 1 s).
            const lost = remote.lost === true;
            this._scheduleRestart(session, lost ? 'the media plane went away' : 'the media plane\'s relay process ended', { now: lost })
                .catch(err => log(session.streamId, 'restart check error:', err.message));
        });
        clearInterval(session.sourceCheck);
        session.sourceCheck = setInterval(async () => {
            if (session.stopped || session.remote !== remote) return;
            if (!await this._sourceLive(session.streamId)) { log(session.streamId, 'source stream ended — stopping passthrough'); this.stop(session.streamId); }
        }, SOURCE_CHECK_MS);
        session.sourceCheck.unref?.();
    }

    /**
     * After Live (re)attaches to a media plane (webrtc-sfu.js _adoptPlane): each relay the plane still runs is a session
     * of this process again, so a start for its stream (the boot's restore) starts no second one, and it gets the
     * token again (a renewed one is used at its next connect; the running session goes on). One whose stream ended, or
     * whose RobotStreamer setting was turned off or moved to another robot meanwhile, is stopped. A relay of this
     * process that the plane no longer holds (the plane restarted) has ended.
     */
    async adoptPlaneRelays(relays = []) {
        const { readOnce, askAgain } = require('../media-plane/ask-again');
        const seen = new Set(), attach = ++this._attaches;
        this._undecided.clear();   // asked again by this attach, if the plane still runs them
        for (const remote of relays) {
            const tag = remote.appData.rsRelay || {}, streamId = Number(tag.streamId);
            const had = this.sessions.get(streamId);
            if (had && had.remote && had.remote.id === remote.id) {   // attached again, same Live: its stand-in goes on
                seen.add(remote.id);
                remote._plane.objects.set(remote.id, had.remote);
                Object.assign(had.remote, { _plane: remote._plane, closed: false });
                if (remote.state === 'ended') had.remote._exit(remote.exitCode, remote.signalCode);
                else if (this._planeStops.has(remote.id)) had.remote.close();
                else had.remote.token(had.token).catch(() => {});
                continue;
            }
            const read = () => this._readWanted(streamId);
            const answer = this._planeStops.has(remote.id) ? { value: {} } : await readOnce(read);
            if ('error' in answer) {
                // A failed read is no answer: the relay goes on in the plane, untouched, until the database gives one.
                // Meanwhile a start for its stream waits (_launch) instead of making a second relay.
                this._undecided.set(streamId, remote);
                askAgain(read, { label: `stream ${streamId}: the media plane's relay`, firstError: answer.error, log: (line) => log(streamId, line),
                    stillAsking: () => this._attaches === attach && this._undecided.get(streamId) === remote })
                    .then((again) => {
                        if (!again || remote.closed) return;   // closed: the plane's connection dropped, the next attach asks
                        this._undecided.delete(streamId);
                        this._decideCarried(remote, again.value);
                        const s = this.sessions.get(streamId);
                        if (s) this._goIfWaiting(s);
                    })
                    .catch((err) => log(streamId, 'attach check error:', err.message));
                continue;
            }
            if (this._decideCarried(remote, answer.value)) seen.add(remote.id);
        }
        this._planeStops.clear();
        for (const s of this.sessions.values()) if (s.remote && !seen.has(s.remote.id)) s.remote._exit(null, 'SIGKILL');
        for (const s of [...this.sessions.values()]) this._goIfWaiting(s);   // waited for a relay this attach no longer lists
    }

    /** The two reads the attach decides a carried relay by. Throws when the database gives no answer. */
    async _readWanted(streamId) {
        const stream = await require('../db/database').getStreamById(streamId);
        const integration = stream ? await require('./robotstreamer-service').getIntegrationForStream(stream) : null;
        return { stream, integration };
    }

    /** With the database's answer: take the plane's relay back as this stream's session (→ true), or stop it. */
    _decideCarried(remote, { stream = null, integration = null }) {
        const tag = remote.appData.rsRelay || {}, streamId = Number(tag.streamId);
        const service = require('./robotstreamer-service');
        const session = this.sessions.get(streamId);
        const wanted = !!(stream?.is_live && integration?.enabled && integration.token && service._passthroughEnabledFor(integration));
        if (!wanted || String(integration.robot_id) !== String(tag.robotId) || (session && session.remote)) {
            log(streamId, 'the media plane\'s relay is no longer wanted — stopping it');
            remote.close();
            // A start from before the attach (the boot's restore) for a stream that ended, or whose passthrough
            // was turned off, goes too: its retry would start a relay nobody wants. One for the robot the setting
            // names now, or one the plane already runs, stays.
            if (stream && session && !session.remote && (!wanted || String(session.robotId) !== String(integration.robot_id))) this.stop(streamId);
            return false;
        }
        // A start that came in before the attach (the boot's restore, waiting for the SFU) is this relay.
        const s = session || this._newSession(stream, integration);
        signoff().cancel(integration.robot_id);
        if (s.restartTimer) { clearTimeout(s.restartTimer); s.restartTimer = null; }
        this._teardown(s);
        Object.assign(s, { token: integration.token, state: 'live', stopped: false, waiting: false });
        this.sessions.set(streamId, s);
        this._watchRemote(s, remote);
        remote.token(integration.token).catch(() => {});
        remote.release();
        log(streamId, `carried on by the media plane (relay ${remote.pid}, ${(remote.status && remote.status.state) || remote.state})`);
        return true;
    }

    /** A start for a stream whose carried relay still waits for the database's answer waits too (no second relay). */
    _waitForAnswer(session) {
        if (!this._undecided.has(session.streamId)) return false;
        Object.assign(session, { waiting: true, state: 'starting', nextRestartAt: 0 });
        return true;
    }

    /** That answer came (the relay was not taken back), or the attach no longer asks: the start that waited goes on. */
    _goIfWaiting(session) {
        if (!session.waiting || this._undecided.has(session.streamId)) return;
        session.waiting = false;
        if (!session.stopped && !session.remote && !session.restartTimer && this.sessions.get(session.streamId) === session) this._launch(session);
    }
    isActive(streamId) { return this.sessions.has(streamId); }

    async start(stream, integration) {
        if (!werift) { log(stream.id, 'werift not installed — cannot start passthrough'); return false; }
        signoff().cancel(integration.robot_id);   // a go-live ends a sign-off check of this robot at once
        const existing = this.sessions.get(stream.id);
        if (existing && existing.remote) {
            // The plane runs it, with its own restarts; one that gave up is started again there by a token (Retry).
            if (existing.remoteStatus && existing.remoteStatus.state === 'failed') existing.remote.token(existing.token = integration.token, true).catch(() => {});
            return true;
        }
        if (existing) {
            // A session that gave up stays in the map so its failure is visible; an explicit
            // start (user pressed Retry, integration re-saved) relaunches it from a clean slate.
            if (existing.state !== 'failed') return true;
            existing.stopped = false; existing.restarts = 0; existing.lastError = null;
            if (integration.rtc_sfu_url) existing.rtcSfuUrl = integration.rtc_sfu_url;
            this._launch(existing);
            return true;
        }
        const session = this._newSession(stream, integration);
        this.sessions.set(stream.id, session);
        this._launch(session);
        return true;
    }

    /** Run (or re-run) the passthrough for an existing session record. */
    _launch(session) {
        if (this._waitForAnswer(session)) return;
        const plane = this._plane(session.roomId);
        if (plane) return this._launchOnPlane(session, plane);
        session.state = 'starting'; session.startedAt = Date.now(); session.liveAt = 0; session.nextRestartAt = 0;
        session.stats = null; session.rs = null;
        this._run(session).catch(async err => {
            // A stop that lands while _run is awaiting (RS handshake, ICE) must not leave the
            // half-built peer behind: that peer would keep the robot live on RS after we forgot it.
            if (session.stopped) { this._teardown(session); return; }
            // Masked here too: an error from anywhere in the run (a socket, werift) may carry RobotStreamer's words.
            const why = rsText(err.message, session.token, 400);
            log(session.streamId, 'run error:', why);
            this._teardown(session);
            // A full RobotStreamer bucket (rs-outbound-cap.js) is no failed attempt: wait out the window instead.
            const wait = err.code === outboundCap.CODE ? err.retryAfter * 1000 : 0;
            await this._scheduleRestart(session, why, { wait });
        }).catch(err => log(session.streamId, 'restart check error:', err.message));
    }

    stop(streamId) {
        const undecided = this._undecided.get(streamId);
        if (undecided) {
            // The stream ended or its passthrough was turned off: that is an answer, for the relay that waited for one too.
            this._undecided.delete(streamId);
            undecided.close();
            log(streamId, 'the media plane\'s relay that waited for the database is stopped');
        }
        const s = this.sessions.get(streamId);
        if (!s) return;
        s.stopped = true; s.state = 'stopped';
        if (s.restartTimer) { clearTimeout(s.restartTimer); s.restartTimer = null; }
        this._teardown(s);
        if (s.remote) {
            // The plane's relay; while the plane is not attached it is stopped at the next attach (adoptPlaneRelays).
            if (s.remote.closed) this._planeStops.add(s.remote.id);
            s.remote.close();
            s.remote = null;
        }
        this.sessions.delete(streamId);
        log(streamId, 'stopped');
        // Ended for good: Live looks whether RobotStreamer took the sign-off (rs-signoff.js). Live's process owns that
        // check, also for a relay the media plane ran; the plane's relay process never makes one (checksSignOff).
        if (this.checksSignOff !== false) signoff().ended({ robotId: s.robotId, token: s.token, integrationId: s.integrationId, userId: s.userId });
    }

    /**
     * Cleanly end EVERY passthrough on process shutdown. Closing each protoo peer makes RS's SFU
     * close our producers immediately and notify its viewers (consumerClosed) — instead of the old
     * process dying abruptly and leaving stale producers that RS only reaps on an ICE/DTLS timeout.
     * That timeout race is what black-screened RS video (audio kept playing) on a openvibelive
     * restart until viewers refreshed. Returns the number of sessions closed.
     */
    stopAll() {
        this._attaches++;   // the plane's relays that wait for an answer go on; the next Live asks
        this._undecided.clear();
        const ids = [...this.sessions.keys()];
        let left = 0;
        for (const id of ids) {
            const s = this.sessions.get(id);
            if (!s) continue;
            if (s.remote && !s.remote.closed) {
                // The media plane runs it: it goes on, and the next Live takes it back. Only Live's check ends.
                clearInterval(s.sourceCheck);
                this.sessions.delete(id);
                left++;
                continue;
            }
            s.stopped = true; s.state = 'stopped';
            if (s.restartTimer) { clearTimeout(s.restartTimer); s.restartTimer = null; }
            try { this._teardown(s); } catch { /* */ }
            this.sessions.delete(id);
            // A stream that ends while Live is down has no other end: the next Live looks (rs-signoff.js resume), and lets
            // go at once when the stream goes on.
            // The shutdown waits for this write before it closes the database (rs-signoff settled()).
            if (s.integrationId && !require('../drill').enabled) signoff().markEnded(s.integrationId, Date.now());
        }
        if (left) log('all', `left ${left} RS passthrough session(s) to the media plane`);
        if (ids.length - left) log('all', `closed ${ids.length - left} RS passthrough session(s) for shutdown`);
        return ids.length - left;
    }

    /**
     * Is the OpenVibe stream this session forwards still live? The relay must never outlive its
     * source: RobotStreamer keeps a robot "live" for as long as our producers exist, so a relay
     * that keeps its peer open (or keeps restarting) after the streamer stopped shows RS viewers
     * a live robot with a black picture. Injectable for tests.
     */
    async _sourceLive(streamId) {
        if (this._sourceLiveOverride) return this._sourceLiveOverride(streamId);
        try { return !!(await require('../db/database').getStreamById(streamId))?.is_live; } catch { return true; }
    }

    /**
     * What the broadcaster's dashboard shows for this stream, or null when no session exists.
     * Never includes the RS token.
     */
    status(streamId) {
        const s = this.sessions.get(streamId);
        if (!s) return null;
        if (s.remoteStatus) return s.remoteStatus;   // the plane's relay says it itself (never with the token)
        const now = Date.now();
        const st = s.stats || {};
        return {
            active: !s.stopped && s.state !== 'failed',
            state: s.state,                                   // starting | live | restarting | failed
            robot_id: s.robotId,
            started_at: s.firstStartedAt,
            live_at: s.liveAt || null,
            uptime_ms: s.liveAt && s.state === 'live' ? now - s.liveAt : 0,
            restarts: s.restarts,
            last_error: s.lastError,
            last_restart_reason: s.lastRestartReason,
            next_restart_at: s.nextRestartAt || null,
            has_audio: !!(st.hasAudio),
            audio: s.state === 'live' ? audioWatch.audioState(st.audio, now) : null,   // { state, ok, quiet_ms, level_known, note? }
            video_codec: st.codec || null,
            packets_out: (st.vOut || 0) + (st.aOut || 0),
            keyframe_requests: st.pli || 0,
            ingest_stalls: st.ingestStalls || 0,
            source_switches: st.switches || 0,                // ingest moved to a new source producer (a reconnect), no restart
            rs: s.rs,                                         // { loss_pct, rtt_ms, nacks, plis } from RS's RTCP
        };
    }

    /**
     * Every restart re-produces to RS with a FRESH SSRC, which RobotStreamer surfaces to viewers
     * as a new consumer on a new mid — and RS's viewer client reacts to the matching
     * consumerClosed by blanking the whole MediaStream (srcObject = new MediaStream()), so a
     * restart is directly visible as the stream cutting out. `reason` is therefore not a nicety:
     * it is the difference between "RS dropped our websocket", "ICE/DTLS failed" and "_run threw"
     * (e.g. mediasoup out of RTC ports), which are three unrelated bugs with one symptom.
     *
     * Bails out (stops the session) when the source stream is no longer live, backs off
     * exponentially, and gives up after MAX_RESTARTS consecutive attempts.
     */
    async _scheduleRestart(session, reason = 'unspecified', { now = false, wait = 0 } = {}) {
        if (session.stopped || session.restartTimer) return;
        session.lastRestartReason = reason;
        session.lastError = reason;
        const live = await this._sourceLive(session.streamId);
        // The check is a database read: meanwhile the session may have been stopped, replaced, or given the relay a
        // media plane carries on (adoptPlaneRelays). Then this restart is nobody's: a timer now would start a second
        // relay in the plane and leave the carried one running for nobody (review of #2128).
        if (this._restartUnwanted(session)) return;
        if (!live) {
            log(session.streamId, `source stream is no longer live — stopping passthrough instead of restarting (${reason})`);
            this.stop(session.streamId);
            return;
        }
        // A run that stayed live for a while proves the path works; only count consecutive failures.
        if (session.liveAt && Date.now() - session.liveAt > STABLE_MS) session.restarts = 0;
        if (!wait) session.restarts++; // Waiting for capacity didn't attempt to start a relay.
        if (session.restarts > MAX_RESTARTS) {
            session.state = 'failed';
            session.lastError = `gave up after ${MAX_RESTARTS} restarts — last: ${reason}`;
            log(session.streamId, `❌ ${session.lastError}`);
            return;
        }
        const delay = now ? 0 : Math.max(wait, Math.min(RESTART_BASE_MS * 2 ** Math.max(0, session.restarts - 1), RESTART_MAX_MS));
        session.state = 'restarting';
        session.nextRestartAt = Date.now() + delay;
        log(session.streamId, `⚠️ passthrough restart #${session.restarts}/${MAX_RESTARTS} in ${delay}ms — reason: ${reason} ` +
            `(RS viewers see this as the video cutting out: new SSRC, then a new consumer, then the client blanks the MediaStream)`);
        session.restartTimer = setTimeout(async () => {
            session.restartTimer = null;
            if (session.stopped) return;
            try {
                const stillLive = await this._sourceLive(session.streamId);
                if (this._restartUnwanted(session)) return;
                if (!stillLive) { this.stop(session.streamId); return; }
                log(session.streamId, 'restarting passthrough…');
                this._launch(session);
            } catch (err) { log(session.streamId, 'restart check error:', err.message); }
        }, delay);
    }

    /** A restart is no longer this session's to make: stopped, no longer the stream's session, or carried by the plane. */
    _restartUnwanted(session) {
        return session.stopped || !!session.restartTimer || !!session.remote || this.sessions.get(session.streamId) !== session;
    }

    _teardown(session) {
        if (session.statsTimer) { clearInterval(session.statsTimer); session.statsTimer = null; }
        if (session.ingestWatchdog) { clearInterval(session.ingestWatchdog); session.ingestWatchdog = null; }
        if (session._audioWatch) { try { session._audioWatch(); } catch { /* */ } session._audioWatch = null; }
        if (session._producerWatch) { try { session._producerWatch(); } catch { /* */ } session._producerWatch = null; }
        if (session._followWatch) { try { session._followWatch(); } catch { /* */ } session._followWatch = null; }
        if (session.sourceCheck) { clearInterval(session.sourceCheck); session.sourceCheck = null; }
        const sfu = this.sfu();
        for (const ing of session.ingests) {
            try { ing.socket.removeAllListeners('message'); ing.socket.close(); } catch {}
            try { sfu.closePlainConsumer(session.roomId, ing.transportId); } catch {}
        }
        session.ingests = [];
        const { peer, pc } = session;
        session.pc = null; session.peer = null;
        // Our own close is no reason to restart: a restart that is already on its way must not start a second one.
        if (peer) peer.onClose = null;
        closeInOrder(peer, pc);
    }

    /**
     * The validated slot address is sufficient until the peer fails; discovery takes a call from the one outbound
     * budget (rs-outbound-cap.js) and goes through postJson (the token masked out of its errors, a test's fake allowed).
     * Not through robotstreamer-service: the media plane's relay process (media-plane/rs-relay.js) runs this code too,
     * and has no database.
     */
    async _rtcSfuUrl(session) {
        if (session.rtcSfuUrl) return session.rtcSfuUrl;
        outboundCap.take();
        const page = await postJson(RS_API_HOST, '/v1/robot_page_load', { token: session.token, robot_id: session.robotId, referrer: `https://robotstreamer.com/robot/${session.robotId}` });
        if (!page?.rtc_sfu?.host || !page?.rtc_sfu?.port) throw new Error('robot_page_load missing rtc_sfu');
        const url = `wss://${page.rtc_sfu.host}:${page.rtc_sfu.port}/`;
        if (!session.stopped) session.rtcSfuUrl = url;
        return url;
    }

    async _run(session) {
        const { RTCPeerConnection, MediaStreamTrack, RtpPacket, RtpHeader } = werift;
        const sfu = this.sfu();
        if (!sfu.ready) throw new Error('mediasoup SFU not ready');
        const sid = session.streamId;

        // 1) Source producers on our SFU (wait for video; audio optional).
        //
        // Audio is sampled ONCE here, and the werift peer is built around whatever
        // exists at this instant. A broadcaster who goes live video-only and switches
        // the microphone on afterwards would otherwise stay silent on RobotStreamer for
        // the whole session, because nothing revisits this decision. Give audio a short
        // grace period so a mic that is a moment behind the video producer still makes
        // it into the session, and watch for a later one so we can rebuild.
        const videoProd = await sfu.waitForProducer(session.roomId, 'video', 30000);
        if (session.stopped) throw new Error('stopped during setup');
        let audioProd = sfu.findProducerByKind(session.roomId, 'audio');
        if (!audioProd) {
            try { audioProd = await sfu.waitForProducer(session.roomId, 'audio', 4000); }
            catch { audioProd = null; }        // genuinely a video-only stream
        }
        log(sid, `source producers: video=${videoProd.id}${audioProd ? ` audio=${audioProd.id}` : ' (no audio)'}`);

        // If we ended up without audio, restart the passthrough the moment one appears.
        if (!audioProd) {
            const onAudio = ({ roomId, kind }) => {
                if (session.stopped || kind !== 'audio' || roomId !== session.roomId) return;
                sfu.removeListener?.('producer-added', onAudio);
                log(sid, 'audio producer appeared after start — restarting passthrough to include it');
                this._teardown(session);
                this._scheduleRestart(session, 'audio producer added after a video-only start').catch(err => log(sid, 'restart check error:', err.message));
            };
            sfu.on?.('producer-added', onAudio);
            session._audioWatch = () => sfu.removeListener?.('producer-added', onAudio);
        }

        // The source going away is the ONE event this relay must react to immediately. When the
        // broadcaster's SFU transport closes (tab closed, stream ended, room closed) mediasoup
        // removes the producer; our plain consumer then feeds nothing, but the werift peer to RS
        // stays connected and RS keeps the robot "live" with a black picture until a human
        // notices. Tear down at once: if the OpenVibe stream is over, stop for good; if it is a
        // reconnect (stream still live), come back through the restart path and wait for the new
        // producer.
        const onProducerRemoved = ({ roomId, kind, producerId }) => {
            if (session.stopped || roomId !== session.roomId) return;
            // Forwarding already: the follower below switches to the replacement, or waits for one before restarting.
            if (session.follow) { session.follow.removed(kind, producerId); return; }
            // Before that, only our own video producer matters (a stale one from an earlier connection going away doesn't).
            if (kind !== 'video' || (producerId && producerId !== videoProd.id)) return;
            sfu.removeListener?.('producer-removed', onProducerRemoved);
            session._producerWatch = null;
            log(sid, 'source video producer removed');
            this._teardown(session);
            this._scheduleRestart(session, 'source video producer removed').catch(err => log(sid, 'restart check error:', err.message));
        };
        sfu.on?.('producer-removed', onProducerRemoved);
        session._producerWatch = () => sfu.removeListener?.('producer-removed', onProducerRemoved);

        // Backstop for end paths that never touch the SFU room (a stale-heartbeat sweep, an
        // admin force-end, db.endStream from an ingest handler): stop as soon as the stream row
        // says the source is over.
        session.sourceCheck = setInterval(async () => {
            if (session.stopped) return;
            try {
                if (!await this._sourceLive(sid)) {
                    log(sid, 'source stream ended — stopping passthrough');
                    this.stop(sid);
                }
            } catch (err) { log(sid, 'source check error:', err.message); }
        }, SOURCE_CHECK_MS);
        session.sourceCheck.unref?.();

        // 2) Encoded-RTP ingest (PlainTransport → localhost UDP socket).
        let videoIn = await openPlainIngest(sfu, session.roomId, videoProd.id);
        session.ingests.push(videoIn);
        let audioIn = null;
        if (audioProd) { audioIn = await openPlainIngest(sfu, session.roomId, audioProd.id); session.ingests.push(audioIn); }
        if (session.stopped) throw new Error('stopped during setup');

        // 3) Connect to RS: discover SFU, open protoo.
        const wsUrl = new URL(await this._rtcSfuUrl(session));
        if (session.stopped) throw new Error('stopped during setup');
        if (wsUrl.protocol !== 'wss:') throw new Error('invalid RobotStreamer SFU address');
        wsUrl.searchParams.set('roomId', session.robotId);
        wsUrl.searchParams.set('peerId', `p:${crypto.randomBytes(3).toString('hex')}`);
        const peer = new ProtooPeer(wsUrl.toString(), session.robotId, (code) => {
            if (session.stopped || session.peer !== peer) return;
            session.rtcSfuUrl = null; // The failed peer may be pinned to an address the provider moved.
            this._teardown(session); this._scheduleRestart(session, `RS protoo websocket closed (code ${code})`).catch(err => log(sid, 'restart check error:', err.message));
        }, session.token);
        session.peer = peer;
        try { await peer.connect(); } catch (err) { session.rtcSfuUrl = null; throw err; }
        if (session.stopped) throw new Error('stopped during setup');
        log(sid, 'RS protoo connected');

        const routerRtpCapabilities = await peer.request('getRouterRtpCapabilities');
        try {
            const codecs = (routerRtpCapabilities.codecs || []).map(c => `${c.mimeType}#${c.preferredPayloadType}${(c.rtcpFeedback || []).length ? '[' + c.rtcpFeedback.map(f => f.type + (f.parameter ? '-' + f.parameter : '')).join(',') + ']' : ''}`).join(' | ');
            const exts = (routerRtpCapabilities.headerExtensions || []).map(e => `${e.preferredId}:${e.uri.split('/').pop()}`).join(', ');
            log(sid, 'RS ROUTER CAPS codecs:', codecs);
            log(sid, 'RS ROUTER CAPS exts:', exts);
        } catch { /* */ }

        // 4) Create RS send transport.
        const transportInfo = await peer.request('createWebRtcTransport', { producing: true, consuming: false, streamkey: session.token });
        if (session.stopped) throw new Error('stopped during setup');

        // 5) Build werift peer: sendonly transceivers whose codec MATCHES the source (so RS
        //    decodes the forwarded payload) and that carry the header extensions RS needs
        //    (transport-cc / abs-send-time / mid) for its bandwidth estimator + keyframes.
        const { RTCRtpHeaderExtensionParameters, useH264, useVP8, useOPUS } = werift;
        const EXT_MID = 'urn:ietf:params:rtp-hdrext:sdes:mid';
        const EXT_AST = 'http://www.webrtc.org/experiments/rtp-hdrext/abs-send-time';
        const EXT_TWCC = 'http://www.ietf.org/id/draft-holmer-rmcat-transport-wide-cc-extensions-01';
        const EXT_AUDIO_LEVEL = 'urn:ietf:params:rtp-hdrext:ssrc-audio-level';
        const HX = (uri, id) => new RTCRtpHeaderExtensionParameters({ uri, id });
        // Match the produced codec to the actual source so RS can decode the forwarded
        // payload. Use werift's own codec helpers (correct mimeType casing + registry entry).
        const isH264 = /h264/i.test(videoIn.mimeType || 'video/VP8');
        const videoCodec = isH264 ? useH264({ payloadType: 103 }) : useVP8({ payloadType: 101 });
        const audioCodec = useOPUS({ payloadType: 100 });
        log(sid, `source video codec ${videoIn.mimeType}, producing ${videoCodec.mimeType}`);
        const pc = new RTCPeerConnection({
            codecs: { video: [videoCodec], audio: [audioCodec] },
            headerExtensions: {
                video: [HX(EXT_MID, 1), HX(EXT_AST, 4), HX(EXT_TWCC, 5)],
                audio: [HX(EXT_MID, 1), HX(EXT_AST, 4), HX(EXT_TWCC, 5), HX(EXT_AUDIO_LEVEL, 10)],
            },
        });
        session.pc = pc;
        pc.connectionStateChange.subscribe(() => {
            log(sid, 'werift conn', pc.connectionState);
            if (session.pc !== pc) return;   // a connection this session closed itself
            if ((pc.connectionState === 'failed' || pc.connectionState === 'disconnected') && !session.stopped) {
                this._teardown(session); this._scheduleRestart(session, `werift connectionState=${pc.connectionState} (ICE/DTLS to RS lost)`).catch(err => log(sid, 'restart check error:', err.message));
            }
        });

        const videoTrack = new MediaStreamTrack({ kind: 'video' });
        const videoTx = pc.addTransceiver(videoTrack, { direction: 'sendonly' });
        let audioTrack = null, audioTx = null;
        if (audioIn) { audioTrack = new MediaStreamTrack({ kind: 'audio' }); audioTx = pc.addTransceiver(audioTrack, { direction: 'sendonly' }); }

        const offer = await pc.createOffer();
        await pc.setLocalDescription(offer);
        const parsed = parseOffer(pc.localDescription.sdp);
        const vMedia = parsed.media.find(m => m.kind === 'video');
        const aMedia = parsed.media.find(m => m.kind === 'audio');
        if (!vMedia?.ssrc || !vMedia?.pts.length) throw new Error('werift offer missing video ssrc/pt');

        // 6) Answer from RS transport params → werift connects ICE+DTLS as client.
        await pc.setRemoteDescription({ type: 'answer', sdp: buildAnswer(transportInfo, parsed) });
        if (session.stopped) throw new Error('stopped during setup');

        // 7) Hand RS our DTLS fingerprint (role client) + join.
        const [fpAlg, fpVal] = parsed.fingerprint.split(' ');
        await peer.request('connectWebRtcTransport', { transportId: transportInfo.id, dtlsParameters: { role: 'client', fingerprints: [{ algorithm: fpAlg, value: fpVal }] } });
        await peer.request('join', { displayName: 'OpenVibe.Live', device: { flag: 'openvibe-relay', name: 'werift', version: '1' }, rtpCapabilities: routerRtpCapabilities, token: session.token });
        log(sid, 'RS transport connected + joined');
        if (session.stopped) throw new Error('stopped during setup');

        // 8) Produce (video, then audio) with rtpParameters matching what werift sends.
        const vProd = await peer.request('produce', { transportId: transportInfo.id, kind: 'video', rtpParameters: buildProduceParams(vMedia), appData: { source: 'openvibe-passthrough' } });
        log(sid, 'RS video producer', vProd.id);
        if (aMedia?.ssrc) {
            const aProd = await peer.request('produce', { transportId: transportInfo.id, kind: 'audio', rtpParameters: buildProduceParams(aMedia), appData: { source: 'openvibe-passthrough' } });
            log(sid, 'RS audio producer', aProd.id);
        }

        // 9) Forward encoded RTP straight through (strip our-router ext ids, match declared PT).
        //    Each UDP datagram from the PlainTransport consumer is one RTP packet.
        // Counters are split INGEST (our SFU's plain consumer -> this relay's UDP socket) vs
        // EGRESS (this relay -> werift -> RS). RobotStreamer viewers show the video RTP simply
        // CEASING for tens of seconds at a time (webrtc-internals: bytesReceived/s 0, framesDropped
        // 0, packetsLost ~0.1%, pliCount low — nothing arrives rather than arriving broken), so the
        // single question that matters is which of those two legs went quiet. A combined counter
        // cannot answer it; these can.
        const stats = {
            vIn: 0, vOut: 0, vErr: 0,          // video: received / forwarded / writeRtp threw
            aIn: 0, aOut: 0, aErr: 0,          // audio: same
            pli: 0, lostIn: 0, kf: 0, maxKfGap: 0, inj: 0,
            rtxDeep: 0, rtxMiss: 0, rtxTooOld: 0, gopDamaged: 0, lateFill: 0,
            ingestStalls: 0, ingestStallMs: 0, vAlien: 0, aAlien: 0,
            hasAudio: !!audioIn, codec: videoCodec.mimeType,
            audio: audioWatch.createAudioWatch(!!audioIn),   // is sound really reaching RS (rs-audio-watch.js)
        };
        // RS gave the audio no producer: packets written to the track go nowhere, so this run's sound never reaches RS.
        if (audioIn && !aMedia?.ssrc) stats.audio.refused = true;
        session.stats = stats;
        const vPt = +vMedia.pts[0];

        // ── Deep retransmit cache ────────────────────────────────────────────────────────
        // werift answers NACKs from rtpCache[seq % RTP_HISTORY_SIZE] with RTP_HISTORY_SIZE = 128
        // — roughly 240ms at this stream's ~530 pkt/s — and on eviction the entry belongs to a
        // different sequence number, so it sends NOTHING. RS sits 70-110ms away (spiking past
        // 170ms), so a large share of its NACKs arrive after eviction and the loss is simply
        // never repaired: the picture stays broken until the next keyframe. That is also why a
        // LONGER keyframe interval made the stutters worse instead of better — keyframes were
        // doing the repair that retransmission was failing to do.
        //
        // So we keep our own much deeper ring. werift mutates the RtpPacket we hand it in place
        // into its final on-wire form (ssrc/pt/timestamp/sequence offsets + header extensions)
        // and caches that same object reference, so once writeRtp() has returned our entries
        // hold exactly what went out. Misses are re-sent through the same dtlsTransport.sendRtp
        // call werift itself uses, which keeps the sender's packet/octet counters untouched —
        // inflating those would corrupt the loss statistics RS derives from our RTCP reports.
        const RTX_RING = 4096;                       // ~7.7s of history at 530 pkt/s
        const _rtxRing = new Array(RTX_RING);
        const rtxRemember = (pkt) => {
            try { _rtxRing[pkt.header.sequenceNumber % RTX_RING] = pkt; } catch { /* */ }
        };

        // Pull a fresh keyframe from the SOURCE encoder (goosely's browser) via our plain consumer.
        // HARD rate-limit: every trigger (RS PLI, our loss detectors, startup) funnels through here,
        // and goosely emits a big keyframe for EACH request. Unlimited requests flooded the werift→RS
        // link with keyframes (~4/s measured!) → congestion → loss → more PLIs → more keyframes: a
        // vicious cycle that was itself the freeze cause. Cap it to one real keyframe pull per 2s.
        let _lastActualKeyReq = 0;
        // minGap defaults to the 2s anti-flood floor. The retry backstop passes a shorter gap so
        // it can actually get through — with the flat 2s floor the `setTimeout(reqKey, 300)`
        // retry below was always swallowed by the request that scheduled it, making the
        // "in case it's lost too" backstop dead code and stretching recovery to the full 2s.
        const reqKeyNow = (minGap) => {
            const now = Date.now();
            if (now - _lastActualKeyReq < (typeof minGap === 'number' ? minGap : 2000)) return;
            _lastActualKeyReq = now;
            stats.pli++;
            sfu.requestConsumerKeyFrame(session.roomId, videoIn.consumerId).catch?.(() => {});
        };
        // Arg-safe wrapper: this is handed to PLI subscribers, which invoke it with an event
        // object — that must never be mistaken for a minGap override.
        const reqKey = () => reqKeyNow(2000);

        // Video-loss recovery. A hole in the streamer→relay video (a stutter/drop that PAUSES the
        // RTP, OR partial packet loss that leaves holes while packets keep flowing) makes the
        // current + following frames undecodable until the next keyframe. Without help, RS viewers
        // stay frozen until THEY notice and PLI all the way back — slow, and why audio (which needs
        // no keyframes) keeps playing while video is stuck. So we watch the incoming stream directly
        // and pull a fresh keyframe from the source encoder the instant we see a hole, front-running
        // the viewer's PLI. Two detectors: a time-gap (full pause) and RTP sequence gaps (loss).
        const VIDEO_GAP_MS = 200;
        const SEQ_BURST = 12;        // >~ one frame of packets missing AT ONCE = real loss worth a keyframe
        const KF_STALE_MS = 2000;    // if RS hasn't been sent a keyframe in this long, pull one (recovery ceiling)
        let _lastVideoAt = Date.now();
        let _lastAudioAt = Date.now();
        let _lastKeyReqAt = 0;
        let _maxSeq = -1, _vSsrc = -1;
        let _lastKfAt = Date.now();
        let _lastKfTs = -1;    // dedupe: H264 keyframe = SPS+PPS+IDR sharing one RTP timestamp

        // ── Ingest stall watchdog ────────────────────────────────────────────────────────
        // RS viewers lose video for TENS OF SECONDS at a stretch (webrtc-internals reports
        // pauseCount>0 with 170s of totalPausesDuration in a 394s session) while audio keeps
        // playing, and the picture is perfect whenever it does flow. That is not loss or
        // congestion — the video RTP is simply absent. This watchdog says out loud, with a
        // timestamp and a duration, whether the silence starts UPSTREAM of the relay (our
        // mediasoup plain consumer stopped feeding this socket) and reports the consumer's
        // liveness at that instant, so the next occurrence names its own cause instead of
        // requiring another round of guessing. Audio is watched too: if BOTH legs go quiet
        // it is the process/event loop, not the video path.
        const INGEST_STALL_MS = 1000;   // 1s of no video RTP at ~530 pkt/s is already ~500 missing packets
        let _videoStalledSince = 0;
        let _audioStalledSince = 0;
        const vSenderState = () => {
            try { return `${videoTx.sender?.dtlsTransport?.state || '?'}/${pc.iceConnectionState || '?'}`; }
            catch { return '?'; }
        };
        const noteIngest = (kind, now) => {
            if (kind === 'video') {
                if (_videoStalledSince) {
                    const ms = now - _videoStalledSince;
                    stats.ingestStalls++; stats.ingestStallMs += ms;
                    const peer = sfu.plainConsumerState(session.roomId, videoIn.consumerId);
                    log(sid, `⚠️ VIDEO INGEST RESUMED after ${ms}ms — plain consumer ${JSON.stringify(peer)} ` +
                        `audioAlsoStalled=${!!_audioStalledSince} werift=${pc.connectionState}`);
                    _videoStalledSince = 0;
                }
                _lastVideoAt = now;
            } else {
                if (_audioStalledSince) {
                    log(sid, `⚠️ AUDIO INGEST RESUMED after ${now - _audioStalledSince}ms`);
                    _audioStalledSince = 0;
                }
                _lastAudioAt = now;
            }
        };
        const ingestWatchdog = setInterval(() => {
            const now = Date.now();
            if (!_videoStalledSince && now - _lastVideoAt > INGEST_STALL_MS) {
                _videoStalledSince = _lastVideoAt;
                const peer = sfu.plainConsumerState(session.roomId, videoIn.consumerId);
                log(sid, `⚠️ VIDEO INGEST STALL (no RTP from our SFU for ${now - _lastVideoAt}ms) — ` +
                    `plain consumer ${JSON.stringify(peer)} | audioFlowing=${now - _lastAudioAt < INGEST_STALL_MS} ` +
                    `| werift=${pc.connectionState} dtls=${vSenderState()}`);
            }
            if (audioIn && !_audioStalledSince && now - _lastAudioAt > INGEST_STALL_MS * 3) {
                _audioStalledSince = _lastAudioAt;
                log(sid, `⚠️ AUDIO INGEST STALL (${now - _lastAudioAt}ms) — both legs quiet: the source stopped sending ` +
                    `(a broadcaster reconnecting on a new transport, or their network), or the process stalled`);
            }
            // A stall can mean the source moved to a new producer: the follower checks (and switches).
            if (_videoStalledSince && session.follow) session.follow.stalled('video', now - _videoStalledSince);
            if (audioIn && _audioStalledSince && session.follow) session.follow.stalled('audio', now - _audioStalledSince);
        }, 500);
        ingestWatchdog.unref?.();
        session.ingestWatchdog = ingestWatchdog;

        // ── H264 SPS/PPS caching + re-injection ──────────────────────────────────────────────
        // OBS/WHIP sends H264 parameter sets (SPS/PPS) in-band; mediasoup replays them to its own
        // WebRTC consumers, but the plain-consumer→relay→RS path did not — so if RS lost an SPS/PPS
        // packet it couldn't decode ANY keyframe (video frozen, audio fine, refresh no help) until
        // the params happened to arrive intact again. We cache the latest params and re-inject them
        // ahead of every keyframe so each keyframe RS receives is self-contained. Requires taking
        // control of the outgoing sequence numbers (contiguous) so injected packets slot in cleanly.
        // Sequence handling: we must renumber (injected param-set packets need slots), but we
        // renumber by a running OFFSET rather than a counter. A counter renumbers packets
        // contiguously in ARRIVAL order, which silently erases holes — RS then sees a perfect
        // sequence with missing payload, so it never NACKs and never PLIs, and just feeds the
        // corrupt frame to its decoder (video glitches, audio fine). With an offset, incoming
        // loss stays visible to RS (it NACKs, werift retransmits from its buffer) and reordered
        // packets keep their true relative order.
        //
        // NOTE (2026-08-18): that rationale assumed RS was LOSING param-set packets. Live
        // telemetry says otherwise — RS reports lost=0.0%, nackRx=0, retx=0 for whole sessions
        // while still sending a PLI every ~5s, i.e. its decoders keep failing on keyframes that
        // arrived intact. The injected packets are the only bytes in this stream we synthesise
        // rather than pass through, so they are now OFF by default and gated behind
        // RS_PASSTHROUGH_INJECT_PARAMS=1. With injection off _seqOffset stays 0 and the relay is
        // a true bit-exact passthrough — original sequence numbers, gaps and all.
        const INJECT_PARAMS = process.env.RS_PASSTHROUGH_INJECT_PARAMS === '1';
        let _sps = null, _pps = null, _stapParams = null;
        let _seqOffset = 0;   // outSeq = (inSeq + _seqOffset) & 0xffff
        // Did anything go missing since the last keyframe? An ingest-side loss anywhere in a GOP
        // makes every frame after it undecodable until the next keyframe, so this counts how
        // often the picture SHOULD freeze from upstream loss alone — the damage neither our
        // retransmit cache nor RS's NACKs can undo, because those packets never reached us.
        let _gopHadGap = false;
        const _holes = new Map();   // seq -> first-missed timestamp
        const cacheParamSets = (payload) => {
            if (!payload || payload.length < 1) return;
            const nal = payload[0] & 0x1f;
            if (nal === 7) _sps = Buffer.from(payload);
            else if (nal === 8) _pps = Buffer.from(payload);
            else if (nal === 24) { // STAP-A: cache the whole aggregate if it carries SPS/PPS
                let i = 1, hasParam = false;
                while (i + 2 <= payload.length) { const sz = (payload[i] << 8) | payload[i + 1]; i += 2; const t = payload[i] & 0x1f; if (t === 7 || t === 8) hasParam = true; i += sz; }
                if (hasParam) _stapParams = Buffer.from(payload);
            }
        };
        const injectPkt = (payload, ts, outSeq) => {
            const h = new RtpHeader();
            h.payloadType = vPt; h.sequenceNumber = outSeq; h.timestamp = ts; h.marker = false;
            try {
                const pkt = new RtpPacket(h, Buffer.from(payload));
                videoTrack.writeRtp(pkt);           // werift finalises `pkt` in place …
                rtxRemember(pkt);                   // … so cache it after the write, not before
                stats.vOut++; stats.inj++;
            } catch { /* */ }
        };
        // Slot the cached parameter sets into the sequence space immediately BEFORE the keyframe
        // packet (incoming seq `inSeq`), then advance the offset so the keyframe lands right after
        // them. Everything downstream shifts by the same amount, so real gaps still read as gaps.
        const injectParamSets = (ts, inSeq) => {
            const pkts = _stapParams ? [_stapParams] : [_sps, _pps].filter(Boolean);
            for (const payload of pkts) {
                injectPkt(payload, ts, (inSeq + _seqOffset) & 0xffff);
                _seqOffset = (_seqOffset + 1) & 0xffff;
            }
        };
        const pullKeyframe = (now) => {
            if (now - _lastKeyReqAt < 600) return;   // debounce so sustained loss can't spam keyframes
            _lastKeyReqAt = now;
            reqKey();                                 // pull a keyframe now …
            setTimeout(() => reqKeyNow(250), 300);    // … and a backstop in case it's lost too
        };
        // ── Only the media SSRC may be forwarded ────────────────────────────────────────
        // mediasoup's own RTP probation generator emits bandwidth-probing padding on a FIXED
        // ssrc=1234 / payloadType=127, and those packets land on this same plain-transport
        // socket (measured: ~1.6/s alongside the real H264 ssrc). emitVideo() used to forward
        // them like any other packet — rewriting PT 127 to 103 so they looked like video, while
        // werift rewrote the ssrc to the sender's. What it could NOT rewrite is the sequence
        // number, so RobotStreamer saw ONE video stream whose sequence jumped ~18000 between
        // the media range and the probation range, several times a second.
        //
        // For RS's (pre-3.12) mediasoup that is fatal. RtpStreamRecv::UpdateSeq treats a jump
        // past MaxDropout(3000) as "sequence made a very large jump": it discards the packet and
        // arms badSeq, and its `expected` count is computed off a max_seq that keeps getting
        // yanked into the probation range. The result is enormous PHANTOM loss — RS reported
        // 462203 packets lost, ~72% — which collapses the producer's score to 0. At score 0 its
        // consumers go INACTIVE: video stops reaching viewers and, because inactive consumers do
        // not request keyframes, RS goes quiet rather than PLI-storming (exactly the flat pliRx
        // observed across a measured 37.6s blackout). Audio rides a separate ssrc with no
        // probation traffic on it, so it plays throughout — the reported symptom precisely.
        // Its NackGenerator also NACKs the phantom gaps, which is what fed the retransmit storm.
        //
        // Forwarding a foreign SSRC was never correct: probation padding is not media, and the
        // consumer's own ssrc is authoritative. Prefer it over first-seen so a probation packet
        // arriving first can never define the stream.
        let vSsrcExpect = videoIn.ssrc;
        // After a switch to a new source (the follower below), the first packet sets the offsets that continue RS's
        // sequence and clock; every later packet of that source carries them.
        let _vPendingRebase = false, _vRebase = null, _vLastOut = null;
        const onVideoPacket = (buf) => {
            const now = Date.now();
            const timeGap = (now - _lastVideoAt) > VIDEO_GAP_MS;
            let p;
            try { p = RtpPacket.deSerialize(buf); } catch { return; /* drop malformed */ }
            if (vSsrcExpect != null && p.header.ssrc !== vSsrcExpect) {
                if (stats.vAlien++ === 0) log(sid, `dropping non-media RTP on video ingest: ssrc=${p.header.ssrc} pt=${p.header.payloadType} (mediasoup probation/rtx; forwarding it corrupts RS's sequence accounting)`);
                return;
            }
            if (_vPendingRebase) {
                _vPendingRebase = false;
                _vRebase = rebaseFor(_vLastOut, p.header, now, videoIn.clockRate || 90000);
                _vSsrc = p.header.ssrc; _holes.clear();
            }
            applyRebase(p.header, _vRebase);
            _vLastOut = advanceLast(_vLastOut, p.header, now);
            stats.vIn++;
            noteIngest('video', now);
            // Reorder-tolerant loss detection on the MAIN video stream only (ignore RTX/other SSRCs
            // and out-of-order arrivals — those were inflating the count and spamming keyframes).
            let burst = false;
            if (_vSsrc < 0) _vSsrc = p.header.ssrc;
            if (_holes.size && _holes.delete(p.header.sequenceNumber)) stats.lateFill++;
            if (_holes.size > 512) {   // expire holes older than 2s — those are real losses
                for (const [sq, t] of _holes) { if (now - t > 2000) _holes.delete(sq); }
            }
            if (p.header.ssrc === _vSsrc) {
                if (_maxSeq >= 0) {
                    const adv = (p.header.sequenceNumber - _maxSeq) & 0xffff; // forward distance
                    if (adv >= 1 && adv < 30000) {          // genuine forward progress (not a reorder/wrap)
                        if (adv > 1) {
                            stats.lostIn += (adv - 1); _gopHadGap = true;
                            // Remember the specific holes so we can tell REAL loss from a packet
                            // that merely arrived late. mediasoup NACK-recovers from OBS, and a
                            // recovered packet reaches us out of order — our forward-progress
                            // check books that as loss even though the bytes do turn up. If these
                            // holes get filled, the stream is intact and the freezes are NOT
                            // upstream loss; if they never fill, the loss is real.
                            for (let g = 1; g < adv && g < 64; g++) {
                                _holes.set((_maxSeq + g) & 0xffff, now);
                            }
                        }
                        if (adv > SEQ_BURST) burst = true;   // a whole frame+ missing at once → real hole
                        _maxSeq = p.header.sequenceNumber;
                    }
                    // adv >= 30000 → reordered packet arriving late; not a loss.
                } else _maxSeq = p.header.sequenceNumber;
            }
            if (isH264) cacheParamSets(p.payload);
            // Track keyframes actually reaching RS + how long since the last one (one count per
            // frame — H264's SPS/PPS/IDR share an RTP timestamp, so dedupe on it). On a new keyframe
            // frame, re-inject the cached parameter sets right before it so RS can always decode it.
            const isKf = (p.header.timestamp !== _lastKfTs && isVideoKeyframe(p.payload, isH264));
            if (isKf) {
                _lastKfTs = p.header.timestamp;
                const gap = now - _lastKfAt; if (gap > stats.maxKfGap) stats.maxKfGap = gap;
                _lastKfAt = now; stats.kf++;
                if (_gopHadGap) { stats.gopDamaged++; _gopHadGap = false; }
                if (isH264 && INJECT_PARAMS) injectParamSets(p.header.timestamp, p.header.sequenceNumber);
            }
            // Safety-net: a decoder that lost sync can only recover on a keyframe. If none has been
            // forwarded for KF_STALE_MS, pull one so a freeze can never outlast ~2s.
            const kfStale = (now - _lastKfAt) > KF_STALE_MS;
            if (timeGap || burst || kfStale) pullKeyframe(now);
            emitVideo(p);
        };
        videoIn.socket.on('message', onVideoPacket);

        function emitVideo(p) {
            p.header.payloadType = vPt; p.header.extensions = [];
            // For H264 shift the sequence by the running injection offset so the injected
            // param-set packets slot in cleanly (werift preserves the sequence number) WITHOUT
            // closing real loss gaps. VP8 injects nothing, so it keeps the source sequence as-is.
            if (isH264) p.header.sequenceNumber = (p.header.sequenceNumber + _seqOffset) & 0xffff;
            // writeRtp only throws for SYNCHRONOUS faults. The async half of werift's send path
            // (RTCRtpSender.sendRtp) is dispatched by Event.execute() as an un-awaited async
            // subscriber, so its rejections escape this catch entirely — they land on the
            // process-level unhandledRejection handler in server/index.js, which is what keeps
            // a DTLS hiccup from taking the whole server (and every RS/OpenVibe viewer) down.
            try { videoTrack.writeRtp(p); rtxRemember(p); stats.vOut++; }
            catch (e) { if (stats.vErr++ === 0) log(sid, 'video writeRtp failed (first of run):', e.message); }
        }
        const aPt = aMedia ? +aMedia.pts[0] : null;
        let aSsrcExpect = audioIn ? audioIn.ssrc : null;
        let _aPendingRebase = false, _aRebase = null, _aLastOut = null;
        const onAudioPacket = (buf) => {
            try {
                const now = Date.now();
                const p = RtpPacket.deSerialize(buf);
                if (aSsrcExpect != null && p.header.ssrc !== aSsrcExpect) {
                    if (stats.aAlien++ === 0) log(sid, `dropping non-media RTP on audio ingest: ssrc=${p.header.ssrc} pt=${p.header.payloadType}`);
                    return;
                }
                if (_aPendingRebase) { _aPendingRebase = false; _aRebase = rebaseFor(_aLastOut, p.header, now, (audioIn && audioIn.clockRate) || 48000); }
                applyRebase(p.header, _aRebase);
                _aLastOut = advanceLast(_aLastOut, p.header, now);
                stats.aIn++;
                noteIngest('audio', now);
                sendAudio(stats.audio, audioTrack, p, audioIn && audioIn.levelExtId, aPt, now); stats.aOut++;
            } catch (e) { if (stats.aErr++ === 0) log(sid, 'audio writeRtp failed (first of run):', e.message); }
        };
        if (audioIn && aMedia) audioIn.socket.on('message', onAudioPacket);

        // ── Following the source across a reconnect (the owner, 2026-10-26) ────────────────────────────
        // A broadcaster whose network drops produces again on a new transport while the old producers stay open on the
        // dead one; findProducerByKind picks the newest live one, and the recorder and restreams follow it (10-22). This
        // relay sampled the producer once: on stream 2781 it forwarded the dead one for 32 minutes, so RobotStreamer was
        // black while openvibe.live played. Now its ingest moves to the producer viewers get, and its RS producer, SSRC
        // and consumer stay: RS viewers see a short freeze, not the cut a restart causes (a new SSRC blanks their player).
        // Triggers: a producer added in the room, ours closed (wait for the replacement before restarting), and a stall.
        const FOLLOW_STALL_MS = 2500;     // no video this long: is there a newer producer?
        const REOPEN_STALL_MS = 10000;    // and if not, is our consumer itself gone? reopen it on the same producer
        const REPLACE_WAIT_MS = 20000;    // our producer closed with no replacement yet: keep RS's side this long
        let _switching = false, _lastFollowAt = 0, _lastReopenAt = 0, _replaceTimer = null;
        let follower = null;   // this run's follower: a timer left over from an earlier run (before a restart) does nothing
        const current = () => !session.stopped && session.follow === follower;
        const closeIngest = (ing) => {
            try { ing.socket.removeAllListeners('message'); ing.socket.close(); } catch { /* */ }
            try { sfu.closePlainConsumer(session.roomId, ing.transportId); } catch { /* */ }
        };
        const switchIngest = async (kind, producer, why, force = false) => {
            const cur = kind === 'video' ? videoIn : audioIn;
            if (!current() || _switching || !producer || !cur || (!force && producer.id === cur.producerId)) return false;
            _switching = true;
            try {
                const next = await openPlainIngest(sfu, session.roomId, producer.id);
                if (!current()) { closeIngest(next); return false; }
                // RS was told one codec; a source that changed codec needs a new RS producer (a restart).
                if (kind === 'video' && String(next.mimeType).toLowerCase() !== String(videoIn.mimeType).toLowerCase()) {
                    closeIngest(next);
                    log(sid, `source video codec changed (${videoIn.mimeType} to ${next.mimeType}) — restarting for a new RS producer`);
                    this._teardown(session);
                    this._scheduleRestart(session, 'source video codec changed').catch(err => log(sid, 'restart check error:', err.message));
                    return false;
                }
                if (kind === 'video') { videoIn = next; vSsrcExpect = next.ssrc; _vPendingRebase = true; next.socket.on('message', onVideoPacket); }
                else { audioIn = next; aSsrcExpect = next.ssrc; _aPendingRebase = true; next.socket.on('message', onAudioPacket); }
                session.ingests = session.ingests.filter(i => i !== cur).concat(next);
                closeIngest(cur);
                stats.switches = (stats.switches || 0) + 1;
                log(sid, `switched: ${kind} now from producer ${producer.id} (${why}) — same RS producer and SSRC, no restart`);
                if (kind === 'video') { reqKeyNow(0); setTimeout(() => reqKeyNow(250), 400); }
                return true;
            } finally { _switching = false; }
        };
        const follow = (kind, why) => {
            const cur = kind === 'video' ? videoIn : audioIn;
            if (!cur || !current()) return;
            const best = sfu.findProducerByKind(session.roomId, kind);
            if (best && best.id !== cur.producerId) switchIngest(kind, best, why).catch(err => log(sid, `switching ${kind} failed: ${err.message}`));
        };
        follower = {
            // A new producer may still be connecting (findProducerByKind keeps a healthy one until it is up): look again.
            added: (kind) => { for (const ms of [0, 1500, 4000, 8000]) setTimeout(() => follow(kind, 'a new producer in the room'), ms).unref?.(); },
            removed: (kind, producerId) => {
                const cur = kind === 'video' ? videoIn : audioIn;
                if (!cur || (producerId && producerId !== cur.producerId)) return;   // a stale producer going away
                const best = sfu.findProducerByKind(session.roomId, kind);
                if (best && best.id !== cur.producerId) { switchIngest(kind, best, 'its producer closed').catch(err => log(sid, `switching ${kind} failed: ${err.message}`)); return; }
                if (kind !== 'video') { log(sid, 'source audio producer closed — waiting for a new one'); return; }
                log(sid, `source video producer closed — waiting up to ${REPLACE_WAIT_MS / 1000}s for its replacement before restarting`);
                const until = Date.now() + REPLACE_WAIT_MS;
                clearInterval(_replaceTimer);
                _replaceTimer = setInterval(() => {
                    if (!current()) { clearInterval(_replaceTimer); return; }
                    const b = sfu.findProducerByKind(session.roomId, 'video');
                    if (b && b.id !== videoIn.producerId) {
                        clearInterval(_replaceTimer);
                        switchIngest('video', b, 'the replacement producer').catch(err => log(sid, `switching video failed: ${err.message}`));
                    } else if (Date.now() > until) {
                        clearInterval(_replaceTimer);
                        this._teardown(session);
                        this._scheduleRestart(session, 'source video producer removed').catch(err => log(sid, 'restart check error:', err.message));
                    }
                }, 1000);
                _replaceTimer.unref?.();
            },
            stalled: (kind, ms) => {
                if (ms < FOLLOW_STALL_MS) return;
                const now = Date.now();
                if (now - _lastFollowAt > 2000) { _lastFollowAt = now; follow(kind, `no ${kind} for ${Math.round(ms / 1000)}s`); }
                if (kind !== 'video' || ms < REOPEN_STALL_MS || now - _lastReopenAt < 15000 || _switching) return;
                const st = sfu.plainConsumerState(session.roomId, videoIn.consumerId) || {};
                if (st.found && !st.closed) return;   // our consumer is fine: the source itself is quiet
                const best = sfu.findProducerByKind(session.roomId, 'video');
                if (best) { _lastReopenAt = now; switchIngest('video', best, `no video for ${Math.round(ms / 1000)}s and our consumer is gone: a fresh one`, true).catch(err => log(sid, `reopening video failed: ${err.message}`)); }
            },
            stop: () => clearInterval(_replaceTimer),
        };
        session.follow = follower;
        const onFollowAdded = ({ roomId, kind }) => {
            if (!session.stopped && roomId === session.roomId && (kind === 'video' || kind === 'audio')) session.follow?.added(kind);
        };
        sfu.on?.('producer-added', onFollowAdded);
        session._followWatch = () => { sfu.removeListener?.('producer-added', onFollowAdded); session.follow?.stop(); session.follow = null; };

        // 10) Relay RS keyframe requests (PLI/FIR) back to the source encoder.
        const vSender = videoTx.sender;
        vSender.onPictureLossIndication?.subscribe(reqKey);

        // Throughput heartbeat + loss diagnostics. Splits loss into the two legs so we can see
        // where video freezes originate: IN = streamer→relay (our seq-gap detection), RS = relay→RS
        // (werift's RTCP receiver reports from RobotStreamer). pliRx/firRx = keyframes RS asked for.
        let lastVIn = 0, lastVOut = 0, lastAIn = 0, lastAOut = 0, lastLostIn = 0, lastKf = 0, lastLateFill = 0;
        let flowTicks = 0;
        session.statsTimer = setInterval(() => {
            flowTicks++;
            const s = vSender || {};
            const rsLostPct = typeof s.remoteFractionLost === 'number' ? ((s.remoteFractionLost / 256) * 100).toFixed(1) : '?';
            const kbps = (n) => Math.round(n);
            // rsRemb / bwe are what RobotStreamer's transport is ASKING us to send. Nothing in
            // werift or in this relay acts on either (a raw passthrough has no bitrate knob to
            // turn), so they are logged purely to show whether RS is starving us on purpose or
            // whether the freezes are unrelated to bitrate — the viewer stats say unrelated, and
            // this is the server-side half of that proof.
            const remb = typeof s.receiverEstimatedMaxBitrate === 'number' ? kbps(s.receiverEstimatedMaxBitrate / 1000) + 'k' : '?';
            const bwe = typeof s.senderBWE?.availableBitrate === 'number' ? kbps(s.senderBWE.availableBitrate / 1000) + 'k' : '?';
            const stalled = _videoStalledSince ? ` STALLED-${Date.now() - _videoStalledSince}ms` : '';
            session.rs = {
                loss_pct: typeof s.remoteFractionLost === 'number' ? +((s.remoteFractionLost / 256) * 100).toFixed(1) : null,
                rtt_ms: typeof s.rtt === 'number' ? Math.round(s.rtt * 1000) : null,
                nacks: s.nackCount ?? null, plis: s.pliCount ?? null,
                stalled_ms: _videoStalledSince ? Date.now() - _videoStalledSince : 0,
            };
            // session.rs (for /status) updates every 10 s; the flow line prints every 10 s only under
            // LIVE_DEBUG_MEDIA=1, else the first one, one every 5 minutes, and every one in a stall's first minute (its
            // diagnosis). A stall that lasts goes back to one every 5 minutes: stream 2718's 2.5-hour stall on
            // 2026-10-23 printed 2,176 lines.
            const youngStall = _videoStalledSince && Date.now() - _videoStalledSince < 60000;
            if (DEBUG_MEDIA || youngStall || flowTicks % FLOW_LOG_EVERY === 1) log(sid, `flow: vIn ${Math.round((stats.vIn - lastVIn) / 10)}/s vOut ${Math.round((stats.vOut - lastVOut) / 10)}/s ` +
                `aIn ${Math.round((stats.aIn - lastAIn) / 10)}/s aOut ${Math.round((stats.aOut - lastAOut) / 10)}/s${stalled} ` +
                `| writeErr v=${stats.vErr} a=${stats.aErr} alienSsrc v=${stats.vAlien} a=${stats.aAlien} | stalls=${stats.ingestStalls} (${Math.round(stats.ingestStallMs / 1000)}s total) ` +
                `| kf ${stats.kf - lastKf}/10s maxKfGap ${stats.maxKfGap}ms injSPS/PPS=${stats.inj}${INJECT_PARAMS ? '' : '(off)'} gopDmg=${stats.gopDamaged} ` +
                `| lossIN ${stats.lostIn - lastLostIn} (goosely to relay) lateFill ${stats.lateFill - lastLateFill} ` +
                `| RS lost=${rsLostPct}% pktsLost=${s.remotePacketsLost ?? '?'} pliRx=${s.pliCount ?? '?'} firRx=${s.firCount ?? '?'} nackRx=${s.nackCount ?? '?'} retx=${s.retransmittedPacketsSent ?? '?'} deepRtx=${stats.rtxDeep} rtxMiss=${stats.rtxMiss} rtxTooOld=${stats.rtxTooOld} rtt=${Math.round((s.rtt || 0) * 1000)}ms ` +
                `| rsRemb=${remb} bwe=${bwe} | keyReq=${stats.pli} werift=${pc.connectionState} dtls/ice=${vSenderState()}`);
            lastVIn = stats.vIn; lastVOut = stats.vOut; lastAIn = stats.aIn; lastAOut = stats.aOut;
            lastLostIn = stats.lostIn; lastKf = stats.kf; lastLateFill = stats.lateFill; stats.maxKfGap = 0;
        }, 10000);
        session.statsTimer.unref?.();
        // Answer the NACKs werift could not. It fires this AFTER trying its own 128-packet
        // cache, so anything still missing here is a packet it evicted — exactly the repairs
        // that were silently being dropped on the floor. Serve those from the deep ring.
        vSender.onGenericNack?.subscribe((feedback) => {
            const lost = (feedback && feedback.lost) || [];
            if (!lost.length) return;
            const werHist = (vSender.rtpCache && vSender.rtpCache.length) || 128;
            const off = vSender.seqOffset || 0;
            // How far back a repair is still WORTH sending. RobotStreamer's SFU is mediasoup, and
            // mediasoup's RtpStream::UpdateSeq only accepts a late packet within MaxMisorder (100)
            // of the highest sequence it has seen. Anything older lands in its "sequence number
            // made a very large jump" branch, which does two things: it DISCARDS the packet, and
            // it arms badSeq = seq+1 — so if the very next arrival is that successor (exactly what
            // happens when we repair a RUN of lost packets, which is the normal shape of a NACK
            // list) mediasoup calls InitSeq() and yanks the producer's sequence base backwards to
            // our old packet. Every genuinely-live packet after that looks like a huge forward
            // jump, its NackGenerator blows past MaxNackPackets and demands a keyframe, and its
            // consumers resync. That is a self-inflicted video-only stall — audio has no NACK path
            // here at all, which matches the symptom exactly. So the 7.7s ring is for OUR
            // bookkeeping; only the newest ~90 sequence numbers are safe to actually put on the
            // wire. RTT to RS is 70-110ms and we send ~530 pkt/s, so a timely NACK is well inside
            // that window — the ones we now skip are the ones mediasoup would have thrown away.
            const RTX_SAFE_WINDOW = 90;
            const curSeq = typeof vSender.sequenceNumber === 'number' ? vSender.sequenceNumber : null;
            for (const seqNum of lost) {
                // Skip the ones werift just handled from its own window.
                const near = vSender.rtpCache && vSender.rtpCache[seqNum % werHist];
                if (near && near.header.sequenceNumber === seqNum) continue;
                if (curSeq !== null && ((curSeq - seqNum) & 0xffff) > RTX_SAFE_WINDOW) { stats.rtxTooOld++; continue; }
                // Our ring is keyed by the sequence number we wrote; werift adds a constant
                // seqOffset on top (0 here, but derive it rather than assume).
                const pkt = _rtxRing[((seqNum - off) & 0xffff) % RTX_RING];
                if (!pkt || pkt.header.sequenceNumber !== seqNum) { stats.rtxMiss++; continue; }
                try {
                    // Same call werift uses — bypasses sendRtp so packet/octet counters stay
                    // truthful and RS's loss maths is not skewed by our repairs. It returns a
                    // PROMISE: the try/catch around it only ever caught synchronous faults, so a
                    // rejection here used to escape as an unhandled rejection (fatal on Node >=15).
                    Promise.resolve(vSender.dtlsTransport.sendRtp(pkt.payload, pkt.header))
                        .catch(() => { /* transport closing */ });
                    stats.rtxDeep++;
                } catch { /* transport closing */ }
            }
        });
        // One early keyframe is enough for RS to start decoding. The old flood (plus the plain
        // consumer's own 4 scheduled keyframes) spiked the bitrate on the fresh, fragile werift→RS
        // link and caused a loss burst → the freeze seen right after every (re)connect.
        setTimeout(reqKey, 600);

        session.state = 'live'; session.liveAt = Date.now(); session.lastError = null;
        log(sid, '✅ raw passthrough live (zero re-encode)');
    }
}

module.exports = new RsPassthroughRelay();
// Exposed for the offline bridge test harness.
module.exports._internals = { parseOffer, buildAnswer, buildProduceParams, rebaseFor, applyRebase, advanceLast, sendAudio, rsText, postJson, ProtooPeer, closeInOrder };
