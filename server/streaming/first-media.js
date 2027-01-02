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
 *   - RTMP: a complete audio or video message with a media body arrives on the publisher's RTMP stream.
 *     The watch starts before the database has resolved the stream. Codec configuration and control aren't media.
 *     It goes on until the publication ends and keeps when media last came (flow, for the recorder and dead air);
 *   - JSMPEG: the first MPEG picture slice or complete MP2 audio frame in each encoder request;
 *   - a mirrored OpenRestream session: it is live when Live is told (the note is made in server/openre/).
 * Nothing starts at boot or at module load (drill mode, test/drill-mode.test.js): a watch begins when a producer or a
 * publisher is made, and ends by itself.
 */
const db = require('../db/database');
const { subscribeInboundMediaPayload } = require('./rtp-trace');
const { watchRtmpMediaPayload } = require('./rtmp-media-payload');
const { createJsmpegMediaProbe } = require('./jsmpeg-media-payload');

// Streams this process has already noted: nothing to watch for them again.
const noted = new Set();
const pending = new Set();
// Pending siblings need no further packet reports after the first real payload. A slow or failed write must not leave
// them probing forever, but never age out a stream that still hasn't supplied any first-media evidence.
const sfuProbes = new Map();
const RESIDUAL_PROBE_MS = 2500;
const MAX_NOTED = 4096;
const RETRY_MS = [250, 1000];

// Only the active publication occupies the socket's slot. Sealed evidence stays with its own prePublish callback
// until it binds or expires, even if the socket has already started another publication.
const watching = new Map();
const RTMP_EVIDENCE_WAIT_MS = 5 * 60 * 1000;

// Whether an RTMP publisher still sends (12-31: OBS connected 15 to 35 minutes sending nothing; the recorder made 11 to 15
// parts of the server's last cached seconds). Each publication keeps `flow` = { at, count }: when its latest audio or
// video message with a media body came, and how many came. Two numbers written in place per message: no allocation and
// no timer. `clock` is what `at` is read from (a test runs it by hand).
const clock = { now: () => Date.now() };
const MEDIA_FRESH_MS = 10 * 1000;
/** Media arrived within the last 10 s (or `withinMs`). A publication that sent nothing yet is not flowing. */
function mediaFlowing(flow, withinMs = MEDIA_FRESH_MS) {
    return !!flow && flow.count > 0 && clock.now() - flow.at <= withinMs;
}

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
            try {
                written = await db.noteStreamMedia(id, { afterPublication: (streamId) => {
                    // A committed payload can release either a marked reservation or a native
                    // successor still waiting to announce after rollback. Normal ingest keeps its own announcement.
                    void require('./live-events').announceGoLive({ id: streamId }, null, { wakeUnannounced: true });
                } });
            } catch (err) { console.warn('[FirstMedia] stream', id, 'not noted:', err && err.message); }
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
    let release;
    const stop = () => {
        if (stopped) return;
        stopped = true;
        probes.delete(stop);
        if (!probes.size) sfuProbes.delete(id);
        release?.();
    };
    probes.add(stop);
    release = subscribeInboundMediaPayload(producer, () => {
        if (stopped) return;
        stop();
        void note(id);
    }, { onStop: stop });
    return stop;
}

/**
 * Observe the publisher before its stream is known. A real packet followed by an immediate disconnect is evidence
 * even if stream setup is still awaiting the database. Refusing the publisher discards any unbound evidence.
 * The recording gate tracks picture separately: an audio stamp is not evidence a camera has started.
 */
function watchRtmpSession(nms, sessionId, { trackPicture = false } = {}) {
    const idle = { bind() {}, forget() {}, isCurrent: () => false, recordingReady: () => false,
        waitForPicture: async () => 'gone', flow: { at: 0, count: 0 } };
    const key = String(sessionId);
    if (watching.has(key)) return idle; // NMS does not accept another publish until the current one unpublishes.
    const session = nms?.getSession?.(sessionId);
    if (!session) return idle;

    let id = 0;
    let sent = false;
    let closedEvidence = false;
    let picture = trackPicture ? 'pending' : 'off';
    let pictureTimer, picturePromise, resolvePicture;
    let socket = session.socket;
    let release;
    const flow = { at: 0, count: 0 };
    const unwatch = () => {
        release?.();
        release = null;
    };
    const finishPicture = (state) => {
        if (picture !== 'pending') return;
        picture = state;
        clearTimeout(pictureTimer);
        resolvePicture?.(state);
        resolvePicture = null;
    };
    const detach = () => {
        unwatch();
        socket?.removeListener('close', end);
        socket = null;
        if (watching.get(key) === entry) watching.delete(key);
    };
    // The evidence is settled, but the watch goes on until the publication ends (detach): it keeps `flow`.
    const closeEvidence = () => {
        closedEvidence = true;
        clearTimeout(expiry);
    };
    const forget = () => {
        finishPicture('gone');
        closeEvidence();
        detach();
    };
    const stamp = () => {
        // The socket is still publishing. Retain its slot until it really unpublishes, but stop probing.
        closeEvidence();
        return note(id);
    };
    const end = () => {
        finishPicture('gone');
        if (sent) detach(); // A later bind may use this closure, not the socket's new active publication.
        else forget();
    };
    release = watchRtmpMediaPayload(session, (kind) => {
        flow.at = clock.now();
        flow.count++;
        if (picture === 'pending' && kind === 'video') finishPicture('video');
        if (sent || closedEvidence) return;
        sent = true;
        if (id) void stamp();
    });
    const isCurrent = () => watching.get(key) === entry && nms.getSession(sessionId) === session
        && session.isPublishing && session.publishStreamPath === entry.streamPath
        && session.publishStreamId === entry.messageStreamId;
    const entry = {
        bind(streamId) {
            if (closedEvidence || id) return;
            id = Number(streamId);
            if (!Number.isInteger(id) || id <= 0 || noted.has(id)) return closeEvidence();
            clearTimeout(expiry);
            return sent ? stamp() : undefined;
        },
        forget,
        end,
        isCurrent,
        recordingReady: () => isCurrent() && (picture === 'video' || picture === 'timeout'),
        waitForPicture(timeoutMs) {
            if (!isCurrent()) return Promise.resolve('gone');
            if (picture !== 'pending') return Promise.resolve(picture);
            if (!picturePromise) picturePromise = new Promise((resolve) => {
                resolvePicture = resolve;
                pictureTimer = setTimeout(() => finishPicture('timeout'), timeoutMs);
            });
            return picturePromise;
        },
        streamPath: session.publishStreamPath,
        messageStreamId: session.publishStreamId,
        flow,
    };
    const expiry = setTimeout(closeEvidence, RTMP_EVIDENCE_WAIT_MS).unref();
    watching.set(key, entry);
    socket?.once('close', end); // Also covers a disconnect with no donePublish event.
    return entry;
}

function endRtmpSession(sessionId, streamPath) {
    const entry = watching.get(String(sessionId));
    if (entry && entry.streamPath === streamPath) entry.end();
}

/**
 * The JSMPEG relay verified picture or sound for a key: the stream of that key (its slot's key, or the account key for a stream on no
 * slot) has media. The newest such stream, live or not: an encoder that sends its first media and drops at once is
 * still a stream that had media. → true when this call stamped it. Never rejects.
 */
async function noteJsmpegKey(streamKey) {
    if (!streamKey) return false;
    try {
        const id = await jsmpegStreamIdForKey(streamKey);
        return id ? await note(id) : false;
    } catch (err) {
        console.warn('[FirstMedia] JSMPEG key not noted:', err && err.message);
        return false;
    }
}

/** The newest JSMPEG stream of a key (its slot's key, or the account key for a stream on no slot); `live` asks for a live one. */
async function jsmpegStreamIdForKey(streamKey, { live = false } = {}) {
    if (!streamKey) return null;
    const row = await db.get(`SELECT s.id FROM streams s
        LEFT JOIN managed_streams m ON m.id = s.managed_stream_id
        LEFT JOIN users u ON u.id = s.user_id
        WHERE s.protocol = 'jsmpeg'${live ? ' AND s.is_live = 1' : ''}
          AND (m.stream_key = ? OR (s.managed_stream_id IS NULL AND u.stream_key = ?))
        ORDER BY s.id DESC LIMIT 1`, [streamKey, streamKey]);
    return row ? Number(row.id) : null;
}

/**
 * One detector per encoder request; it consumes split transport packets without buffering the stream.
 * After real media is found, stop inspecting this request. The next request always gets a fresh detector.
 */
function jsmpegRequestNotifier(streamKey, { onMedia = null } = {}) {
    let probe = createJsmpegMediaProbe();
    return (chunk) => {
        if (!probe?.(chunk)) return;
        probe = null;
        noteJsmpegKey(streamKey).catch(() => {});
        // The relay starts the recording here (recorder.startOnJsmpegMedia): no one has to open the endpoint page.
        if (onMedia) { try { onMedia(); } catch { /* the media note matters more */ } }
    };
}

module.exports = { note, watchSfuProducer, watchRtmpSession, endRtmpSession, mediaFlowing, MEDIA_FRESH_MS, noteJsmpegKey, jsmpegStreamIdForKey, jsmpegRequestNotifier, streamIdOfRoom, _noted: noted, _watching: watching, _clock: clock };
