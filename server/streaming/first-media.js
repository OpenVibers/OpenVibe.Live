'use strict';
/**
 * First media (streams.media_seen_at, migration 0055): when a stream's source first sends picture or sound.
 *
 * A stream row is made by a "Go live" press, before any camera reaches the server, and sometimes none ever does
 * (the X8 audit, 12-10..17: 15 of 140 streams). The home said "Not recorded" for those, like a lost recording.
 * Each ingest path says here, once, the moment media arrives, that the stream is a stream:
 *   - the SFU (browser studio, WHIP, agent streams): mediasoup reports every RTP packet a producer receives
 *     (Producer 'trace' events, asked for until the first one), so a source that sends and leaves within a second is
 *     seen; the producer's byte count is still read once a second as a second way;
 *   - RTMP: the publisher's session has its audio or video codec set (node-media-server does that on the first
 *     packet); read every 200 ms, and once more as the publisher leaves;
 *   - JSMPEG: the first data of each encoder request for the key;
 *   - a mirrored OpenRestream session: it is live when Live is told (the note is made in server/openre/).
 * Nothing starts at boot or at module load (drill mode, test/drill-mode.test.js): a watch begins when a producer or a
 * publisher is made, and ends by itself.
 */
const db = require('../db/database');

// Streams this process has already noted: nothing to watch for them again.
const noted = new Set();

// Padding-only RTP packets (bandwidth probing, keep-alive) carry this payload type (libwebrtc and most encoders):
// they are not picture or sound.
const PADDING_PAYLOAD_TYPE = 127;

// RTMP publishers being watched: session id → stream id, for the last look as one leaves.
const watching = new Map();

/**
 * Stamp streams.media_seen_at for a stream, once. → true when this call is the one that stamped it. Never rejects.
 */
async function note(streamId) {
    const id = Number(streamId);
    if (!Number.isInteger(id) || id <= 0 || noted.has(id)) return false;
    noted.add(id);
    try {
        return await db.noteStreamMedia(id);
    } catch (err) {
        noted.delete(id);
        console.warn('[FirstMedia] stream', id, 'not noted:', err && err.message);
        return false;
    }
}

/** The stream id of an SFU room (stream-<id>), or null for any other room. */
function streamIdOfRoom(roomId) {
    const m = /^stream-(\d+)$/.exec(String(roomId || ''));
    return m ? Number(m[1]) : null;
}

/**
 * Watch a new SFU producer until it sends something, and note the stream then. Ingress first: mediasoup reports each
 * RTP packet the producer receives (Producer 'trace', type 'rtp', asked for with enableTraceEvent), and the first one
 * that is not padding-only ends the watch. The byte count (Producer.getStats) is read every `everyMs` as a second way.
 * The watch ends by itself, and when the producer closes. → a function that ends it now (nothing needs to call it).
 */
function watchSfuProducer(roomId, producer, { everyMs = 1000 } = {}) {
    const id = streamIdOfRoom(roomId);
    const idle = () => {};
    if (!id || !producer || typeof producer.getStats !== 'function' || noted.has(id)) return idle;
    let stopped = false;
    let timer = null;
    function onTrace(ev) {
        if (stopped || !ev || ev.type !== 'rtp' || ev.direction === 'out') return;
        const packet = ev.info && ev.info.rtpPacket;
        // No packet in the event, or padding only: nothing that proves picture or sound.
        if (!packet || packet.payloadType === PADDING_PAYLOAD_TYPE) return;
        stop();
        note(id);
    }
    const stop = () => {
        if (stopped) return;
        stopped = true;
        if (timer) { clearInterval(timer); timer = null; }
        if (typeof producer.off === 'function') producer.off('trace', onTrace);
        // A trace event is a message per packet: none more for this producer.
        if (typeof producer.enableTraceEvent === 'function') {
            try {
                const off = producer.enableTraceEvent([]);
                if (off && typeof off.catch === 'function') off.catch(() => {});
            } catch { /* closed meanwhile */ }
        }
    };
    const tick = async () => {
        if (stopped) return;
        if (producer.closed) return stop();
        let bytes = 0;
        try {
            for (const st of await producer.getStats()) bytes += Number(st && st.byteCount) || 0;
        } catch { return stop(); }
        if (stopped) return;
        if (bytes > 0) { stop(); note(id); }
    };
    if (typeof producer.on === 'function' && typeof producer.enableTraceEvent === 'function') {
        producer.on('trace', onTrace);
        try {
            const on = producer.enableTraceEvent(['rtp']);
            if (on && typeof on.catch === 'function') on.catch(() => {});
        } catch { /* the byte count still sees it */ }
    }
    timer = setInterval(() => { tick().catch(() => {}); }, everyMs);
    if (timer.unref) timer.unref();
    if (typeof producer.once === 'function') producer.once('transportclose', stop);
    return stop;
}

/**
 * Watch an RTMP publisher's session until it has sent audio or video (node-media-server sets audioCodec and
 * videoCodec on the first packet of each). The stream is noted once; the watch ends when the session is gone.
 * → a function that ends it now (nothing needs to call it).
 */
function watchRtmpSession(nms, sessionId, streamId, { everyMs = 200 } = {}) {
    const id = Number(streamId);
    const idle = () => {};
    if (!nms || typeof nms.getSession !== 'function' || !Number.isInteger(id) || id <= 0 || noted.has(id)) return idle;
    const entry = { id, stop: null };
    let stopped = false;
    let timer = null;
    const stop = () => {
        if (stopped) return;
        stopped = true;
        if (timer) { clearInterval(timer); timer = null; }
        if (watching.get(String(sessionId)) === entry) watching.delete(String(sessionId));
    };
    entry.stop = stop;
    watching.set(String(sessionId), entry);
    const check = () => {
        if (stopped) return;
        let session = null;
        try { session = nms.getSession(sessionId); } catch { return stop(); }
        if (!session) return stop();
        if (session.videoCodec || session.audioCodec) { stop(); note(id); }
    };
    check();   // a publisher that already sent its first packet
    if (stopped) return idle;
    timer = setInterval(check, everyMs);
    if (timer.unref) timer.unref();
    return stop;
}

/**
 * The publisher's session as it leaves (node-media-server's donePublish), for one that sent media and disconnected
 * between two checks: the session still says what it sent. The look is made at once, in the call, for the stream the
 * watch of that session is for. → true when this call stamped the stream. Never rejects.
 */
async function noteRtmpSession(nms, sessionId) {
    const watch = watching.get(String(sessionId));
    const id = watch ? watch.id : 0;
    if (!nms || typeof nms.getSession !== 'function' || !Number.isInteger(id) || id <= 0 || noted.has(id)) return false;
    let session = null;
    try { session = nms.getSession(sessionId); } catch { return false; }
    if (!session || !(session.videoCodec || session.audioCodec)) return false;
    watch.stop();   // it is leaving and the stream is noted: nothing left to watch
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
