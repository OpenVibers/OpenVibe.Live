'use strict';
/**
 * First media (streams.media_seen_at, migration 0058): when a stream's source first sends picture or sound.
 *
 * A stream row is made by a "Go live" press, before any camera reaches the server, and sometimes none ever does
 * (the X8 audit, 12-10..17: 15 of 140 streams). The home said "Not recorded" for those, like a lost recording.
 * Each ingest path says here, once, the moment media arrives, that the stream is a stream:
 *   - the SFU (browser studio, WHIP, agent streams): mediasoup reports every RTP packet a producer receives
 *     (Producer 'trace' events, asked for until the first one), so a source that sends and leaves within a second is
 *     seen. Aggregate stats cannot prove media: their transport bytes include padding-only packets;
 *   - RTMP: the publisher's session has its audio or video codec set (node-media-server does that on the first
 *     packet); watched from the moment it connects, before its stream is known, read every 200 ms, and once more as
 *     the publisher leaves;
 *   - JSMPEG: the first data of each encoder request for the key;
 *   - a mirrored OpenRestream session: it is live when Live is told (the note is made in server/openre/).
 * Nothing starts at boot or at module load (drill mode, test/drill-mode.test.js): a watch begins when a producer or a
 * publisher is made, and ends by itself.
 */
const db = require('../db/database');

// Streams this process has already noted: nothing to watch for them again.
const noted = new Set();
const pending = new Set();
// Pending siblings need no further packet reports after the first real payload. A slow or failed write must not leave
// them probing forever, but never age out a stream that still hasn't supplied any first-media evidence.
const sfuProbes = new Map();
const RESIDUAL_PROBE_MS = 2500;
const MAX_NOTED = 4096;
const RETRY_MS = [250, 1000];

// Padding-only RTP packets (bandwidth probing, keep-alive) carry this payload type (libwebrtc and most encoders):
// they are not picture or sound.
const PADDING_PAYLOAD_TYPE = 127;

// RTMP publishers being watched: session id → { id, sent, session, ... }. 'id' is the stream the watch is for (0 until
// rtmp-server.js has resolved it), 'sent' what the session has shown so far.
const watching = new Map();

// How long a publisher's evidence waits for a stream that never comes (a setup that threw on the way): after it the
// entry goes, so nothing keeps a session in memory.
const RTMP_EVIDENCE_WAIT_MS = 5 * 60 * 1000;

/**
 * Stamp streams.media_seen_at for a stream, once. → true when this call is the one that stamped it. Never rejects.
 */
async function note(streamId) {
    const id = Number(streamId);
    if (!Number.isInteger(id) || id <= 0 || noted.has(id) || pending.has(id)) return false;
    pending.add(id);
    const residual = [...(sfuProbes.get(id) || [])];
    const expiry = residual.length ? setTimeout(() => {
        for (const stop of residual) stop();
    }, RESIDUAL_PROBE_MS).unref() : null;
    try {
        for (let attempt = 0; attempt <= RETRY_MS.length; attempt++) {
            if (attempt) await new Promise((resolve) => setTimeout(resolve, RETRY_MS[attempt - 1]).unref());
            let written;
            try { written = await db.noteStreamMedia(id); }
            catch (err) { console.warn('[FirstMedia] stream', id, 'not noted:', err && err.message); }
            if (written === true || written === 'already') {
                noted.add(id);
                if (noted.size > MAX_NOTED) noted.delete(noted.values().next().value);
                if (expiry) clearTimeout(expiry);
                for (const stop of sfuProbes.get(id) || []) stop();
                return written === true;
            }
            if (written === false) return false;   // the row does not exist, not a database error
        }
        return false;
    } finally {
        pending.delete(id);
    }
}

/** The stream id of an SFU room (stream-<id>), or null for any other room. */
function streamIdOfRoom(roomId) {
    const m = /^stream-(\d+)$/.exec(String(roomId || ''));
    return m ? Number(m[1]) : null;
}

/**
 * Watch inbound SFU RTP until it carries a nonempty media payload. Stats' byteCount includes RTP framing and padding
 * (mediasoup RtpStreamRecv::FillBufferStats), so it must never replace a payload-level observation.
 */
function watchSfuProducer(roomId, producer) {
    const id = streamIdOfRoom(roomId);
    const idle = () => {};
    if (!id || !producer || producer.closed || noted.has(id) || pending.has(id)
        || typeof producer.on !== 'function' || typeof producer.enableTraceEvent !== 'function') return idle;
    let stopped = false;
    if (!sfuProbes.has(id)) sfuProbes.set(id, new Set());
    const probes = sfuProbes.get(id);
    const onTrace = (ev) => {
        if (stopped || ev?.type !== 'rtp' || ev.direction !== 'in') return;
        const packet = ev.info?.rtpPacket;
        if (!packet || packet.payloadType === PADDING_PAYLOAD_TYPE || !(Number(packet.payloadSize) > 0)) return;
        stop();
        void note(id);
    };
    const stop = () => {
        if (stopped) return;
        stopped = true;
        probes.delete(stop);
        if (!probes.size) sfuProbes.delete(id);
        producer.off?.('trace', onTrace);
        producer.off?.('transportclose', stop);
        producer.observer?.off?.('close', stop);
        if (!producer.closed) {
            try { Promise.resolve(producer.enableTraceEvent([])).catch(() => {}); }
            catch { /* closed meanwhile */ }
        }
    };
    probes.add(stop);
    producer.on('trace', onTrace);
    producer.once?.('transportclose', stop);
    producer.observer?.once?.('close', stop);
    try { Promise.resolve(producer.enableTraceEvent(['rtp'])).catch(stop); }
    catch { stop(); }
    return stop;
}

/**
 * Watch an RTMP publisher's session from the moment it connects, before its stream is known: node-media-server sets
 * audioCodec and videoCodec on the session's first packet of each kind, and what the session has sent is kept here
 * until rtmp-server.js has resolved the stream. A publisher that sends media and disconnects while that is still being
 * set up is then still evidence for its stream (12-17: the watch used to start after the setup's database calls, and
 * a publisher that was gone by then left no trace at all).
 * → { bind(streamId), forget() }: bind gives the evidence its stream and goes on watching for the first packet;
 * forget drops it (a publisher that was refused). Calling it again for a session returns the same watch.
 */
function watchRtmpSession(nms, sessionId, { everyMs = 200 } = {}) {
    const idle = { bind() {}, forget() {} };
    if (!nms || typeof nms.getSession !== 'function') return idle;
    const key = String(sessionId);
    const already = watching.get(key);
    if (already) return { bind: already.bind, forget: already.forget };
    const entry = { id: 0, sent: false, gone: false, session: null, timer: null, expiry: null, bind: null, forget: null };
    const current = () => { try { return nms.getSession(sessionId) || null; } catch { return null; } };
    const stopTimer = () => { if (entry.timer) { clearInterval(entry.timer); entry.timer = null; } };
    const drop = () => {
        stopTimer();
        if (entry.expiry) { clearTimeout(entry.expiry); entry.expiry = null; }
        if (watching.get(key) === entry) watching.delete(key);
        entry.gone = true;
        entry.session = null;
    };
    // What the session shows now. Its own object is kept, so it can still be read after node-media-server let go of it.
    const look = () => {
        const now = current();
        if (now) entry.session = now; else entry.gone = true;
        const s = entry.session;
        if (s && (s.videoCodec || s.audioCodec)) entry.sent = true;
    };
    entry.look = look;   // the last look as the publisher leaves (noteRtmpSession)
    const stamp = () => {
        if (!entry.sent || !entry.id) return;
        const id = entry.id;
        drop();
        note(id);
    };
    const tick = () => {
        look();
        if (!entry.gone && !entry.sent) return;   // nothing yet: keep watching
        stopTimer();   // it has sent, or it has left: nothing more will arrive
        if (entry.sent && entry.id) stamp();
        else if (!entry.sent) drop();   // it left without sending anything
        // else: it sent, and its stream is not known yet: bind() stamps it
    };
    entry.bind = (streamId) => {
        const id = Number(streamId);
        if (watching.get(key) !== entry || entry.id) return;
        if (!Number.isInteger(id) || id <= 0 || noted.has(id)) return drop();
        entry.id = id;
        look();
        if (entry.sent) stamp();
        else if (entry.gone) drop();
    };
    entry.forget = drop;
    watching.set(key, entry);
    entry.expiry = setTimeout(() => { entry.expiry = null; if (!entry.id) drop(); }, RTMP_EVIDENCE_WAIT_MS);
    if (entry.expiry.unref) entry.expiry.unref();
    tick();
    if (!entry.gone && !entry.sent) {
        entry.timer = setInterval(tick, everyMs);
        if (entry.timer.unref) entry.timer.unref();
    }
    return { bind: entry.bind, forget: entry.forget };
}

/**
 * The publisher's session as it leaves (node-media-server's donePublish): the last look, for one that sent media and
 * disconnected between two checks, or while its stream was still being set up. The stream is stamped when it is known;
 * when it is not yet, what the session sent stays for bind(). → true when this call stamped the stream. Never rejects.
 */
async function noteRtmpSession(sessionId) {
    const entry = watching.get(String(sessionId));
    if (!entry) return false;
    entry.look();
    if (entry.timer) { clearInterval(entry.timer); entry.timer = null; }   // it is leaving: nothing more will arrive
    if (!entry.id) {
        if (!entry.sent) entry.forget();
        return false;
    }
    const id = entry.id;
    entry.forget();
    if (!entry.sent || noted.has(id)) return false;
    return await note(id);
}

/**
 * The JSMPEG relay got data for a key: the stream of that key (its slot's key, or the account key for a stream on no
 * slot) has media. The newest such stream, live or not: an encoder that sends its first bytes and drops at once is
 * still a stream that had media. → true when this call stamped it. Never rejects.
 */
async function noteJsmpegKey(streamKey) {
    if (!streamKey) return false;
    try {
        const row = await db.get(`SELECT s.id FROM streams s
            LEFT JOIN managed_streams m ON m.id = s.managed_stream_id
            LEFT JOIN users u ON u.id = s.user_id
            WHERE s.protocol = 'jsmpeg'
              AND (m.stream_key = ? OR (s.managed_stream_id IS NULL AND u.stream_key = ?))
            ORDER BY s.id DESC LIMIT 1`, [streamKey, streamKey]);
        return row ? await note(row.id) : false;
    } catch (err) {
        console.warn('[FirstMedia] JSMPEG key not noted:', err && err.message);
        return false;
    }
}

/**
 * → a function for one encoder request: its first data chunk notes the key, later chunks do nothing. One per request,
 * so an encoder that aborts can never leave the next one unobserved.
 */
function jsmpegRequestNotifier(streamKey) {
    let done = false;
    return () => {
        if (done) return;
        done = true;
        noteJsmpegKey(streamKey).catch(() => {});
    };
}

module.exports = { note, watchSfuProducer, watchRtmpSession, noteRtmpSession, noteJsmpegKey, jsmpegRequestNotifier, streamIdOfRoom, _noted: noted, _watching: watching };
