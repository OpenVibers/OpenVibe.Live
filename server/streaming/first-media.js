'use strict';
/**
 * First media (streams.media_seen_at, migration 0055): when a stream's source first sends picture or sound.
 *
 * A stream row is made by a "Go live" press, before any camera reaches the server, and sometimes none ever does
 * (the X8 audit, 12-10..17: 15 of 140 streams). The home said "Not recorded" for those, like a lost recording.
 * Each ingest path says here, once, the moment bytes arrive, that the stream is a stream:
 *   - the SFU (browser studio, WHIP, agent streams): a new producer's byte count is read until it is above zero
 *     (mediasoup has no "first packet" event);
 *   - RTMP: the publisher's session has its audio or video codec set (node-media-server does that on the first packet);
 *   - JSMPEG: the relay gets its first data for the key;
 *   - a mirrored OpenRestream session: it is live when Live is told (the note is made in server/openre/).
 * Nothing starts at boot or at module load (drill mode, test/drill-mode.test.js): a watch begins when a producer or a
 * publisher is made, and ends by itself.
 */
const db = require('../db/database');

// Streams this process has already noted: nothing to watch for them again.
const noted = new Set();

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
 * Watch a new SFU producer until it sends something: its byte count (mediasoup Producer.getStats) is read every
 * `everyMs`, and the stream is noted once the count is above zero. The watch then ends, and so does it when the
 * producer closes. → a function that ends it now (nothing needs to call it).
 */
function watchSfuProducer(roomId, producer, { everyMs = 1000 } = {}) {
    const id = streamIdOfRoom(roomId);
    const idle = () => {};
    if (!id || !producer || typeof producer.getStats !== 'function' || noted.has(id)) return idle;
    let stopped = false;
    let timer = null;
    const stop = () => {
        stopped = true;
        if (timer) { clearInterval(timer); timer = null; }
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
function watchRtmpSession(nms, sessionId, streamId, { everyMs = 1000 } = {}) {
    const id = Number(streamId);
    const idle = () => {};
    if (!nms || typeof nms.getSession !== 'function' || !Number.isInteger(id) || id <= 0 || noted.has(id)) return idle;
    let stopped = false;
    let timer = null;
    const stop = () => {
        stopped = true;
        if (timer) { clearInterval(timer); timer = null; }
    };
    timer = setInterval(() => {
        if (stopped) return;
        let session = null;
        try { session = nms.getSession(sessionId); } catch { return stop(); }
        if (!session) return stop();
        if (session.videoCodec || session.audioCodec) { stop(); note(id); }
    }, everyMs);
    if (timer.unref) timer.unref();
    return stop;
}

/**
 * The JSMPEG relay got data for a key: the live JSMPEG stream of that key (its slot's key, or the account key for a
 * stream on no slot) has media. → true when this call stamped it. Never rejects.
 */
async function noteJsmpegKey(streamKey) {
    if (!streamKey) return false;
    try {
        const row = await db.get(`SELECT s.id FROM streams s
            LEFT JOIN managed_streams m ON m.id = s.managed_stream_id
            LEFT JOIN users u ON u.id = s.user_id
            WHERE s.is_live = 1 AND s.protocol = 'jsmpeg'
              AND (m.stream_key = ? OR (s.managed_stream_id IS NULL AND u.stream_key = ?))
            ORDER BY s.id DESC LIMIT 1`, [streamKey, streamKey]);
        return row ? await note(row.id) : false;
    } catch (err) {
        console.warn('[FirstMedia] JSMPEG key not noted:', err && err.message);
        return false;
    }
}

module.exports = { note, watchSfuProducer, watchRtmpSession, noteJsmpegKey, streamIdOfRoom, _noted: noted };
