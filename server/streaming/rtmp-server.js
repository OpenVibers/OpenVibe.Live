const { maskKey, redactUrl } = require('../utils/redact');
/**
 * OpenVibe.Live — RTMP Ingest Server
 * 
 * Accepts RTMP streams from OBS/FFmpeg and converts to HLS or relays.
 * Uses node-media-server for RTMP handling.
 */
const EventEmitter = require('events');
const { randomUUID } = require('node:crypto');
const config = require('../config');
const db = require('../db/database');
const recorder = require('./recorder');
const { createResumeGrace, RTMP_RESUME_GRACE_MS } = require('./resume-grace');
const door = require('./rtmp-door');
const refused = require('./obs-refused');

/**
 * Whether a live RTMP stream has already been fed (a reconnect after a Live restart carries it on): Media holds a
 * recording of it. A stream the Go Live page made, still waiting for its first encoder, has none. Media slow or down:
 * not known, treated as new (the stream's start moves to now, as before).
 */
async function wasFed(streamId) {
    try {
        const r = await require('../media-client').listVods({ stream_id: streamId, limit: 1, include_parts: 1, include_recording: 1 }, { timeoutMs: 2000 });
        return !!(r && Array.isArray(r.vods) && r.vods.length);
    } catch { return false; }
}

const RTMP_HEARTBEAT_INTERVAL_MS = 30000; // Refresh live stream timestamp while RTMP session is active
const RECORD_WAIT_VIDEO_MS = 20000;        // how long the recording waits for the publisher's first video
const VIDEO_DECIDE_MS = 3000;              // how long a refused key's next publish waits for its first video
const REFUSE_CLOSE_MS = 1000;              // OBS reads the words (into its log) before its connection is closed

/**
 * Ask Media to pull as soon as this publisher has sent a picture, without the old fixed delay or codec polling.
 * A sequence header can set NMS's videoCodec before any picture; Media still has its own setup and pull latency.
 * Resolves 'video' | 'timeout' | 'gone' | 'none' (recording off for the stream) | 'failed'; never rejects.
 */
async function startRecordingAtFirstVideo({ publisher, streamId, streamKey }) {
    try {
        const seen = await publisher.waitForPicture(RECORD_WAIT_VIDEO_MS);
        if (!publisher.recordingReady()) return 'gone';
        if (seen === 'timeout') console.log(`[RTMP] No video from stream ${streamId} after ${RECORD_WAIT_VIDEO_MS / 1000} s: recording what it sends`);
        const mode = await db.resolveStreamRecordingMode(await db.getStreamById(streamId));
        if (!publisher.recordingReady()) return 'gone';
        if (mode === 'none') return 'none';
        // A publisher that sent nothing lately (the 20 s timeout of one that sends nothing) gets its part once media comes.
        await recorder.startRecording(streamId, 'rtmp', { streamKey }, { mode, stillWanted: publisher.recordingReady, mediaFlow: publisher.flow });
        return seen;
    } catch (e) {
        console.warn(`[RTMP] recording start for stream ${streamId} failed: ${e.message}`);
        return 'failed';
    }
}

/**
 * An encoder that ends says goodbye before its socket closes (FCUnpublish, deleteStream or closeStream); a socket that
 * breaks, times out or goes with a Live restart says nothing. node-media-server 2.7.4 ends a broken socket's session
 * (isStarting false) before it emits donePublish, and acts on deleteStream and closeStream while the session is still
 * open; FCUnpublish it ignores, so the session is marked here when one comes (the command name is the first AMF0
 * string of the message). The restreams through OpenRestream keep a lost stream on its card (openre/live-feed.js).
 */
const FC_UNPUBLISH = Buffer.from([0x02, 0x00, 0x0b, ...Buffer.from('FCUnpublish')]);
function noteGoodbye(session) {
    if (!session || typeof session.rtmpInvokeHandler !== 'function' || session.ovNotesGoodbye) return;
    const invoke = session.rtmpInvokeHandler;
    session.ovNotesGoodbye = true;
    session.rtmpInvokeHandler = function () {
        const p = this.parserPacket;
        const at = p && p.header && p.header.type === 17 ? 1 : 0;   // AMF3 command message: one byte before the AMF0
        if (p && p.payload && p.payload.subarray(at, at + FC_UNPUBLISH.length).equals(FC_UNPUBLISH)) this.ovSaidGoodbye = true;
        return invoke.apply(this, arguments);
    };
}
const saidGoodbye = (session) => !!session && (session.isStarting === true || session.ovSaidGoodbye === true);

/**
 * A publish on the door's loopback port (LIVE_RTMP_DOOR, rtmp-door.js) names a one-time name, not a key. It is put back
 * to the key before node-media-server registers the path, so from here on it is that slot's stream like any OBS: the
 * same checks, the same FLV path for the player, the thumbnails and the recorder. The session's address becomes OBS's
 * (the key question's), not 127.0.0.1. Anything else on that port is refused.
 */
function takeDoorPublishes() {
    const Session = require('node-media-server/src/node_rtmp_session');
    Session.prototype.ovDoorTake = door.take;   // this module's names, also when the library was patched before
    if (Session.prototype.ovDoorPublish) return;
    const onPublish = Session.prototype.onPublish;
    Session.prototype.ovDoorPublish = true;
    Session.prototype.onPublish = function (message) {
        if (this.socket && this.socket.ovDoor === true && message && typeof message.streamName === 'string') {
            const entry = this.ovDoorTake(message.streamName.split('?')[0], this.socket.remoteAddress);
            if (!entry) {
                console.log('[RTMP] Rejected a publish on the door port: not a name Live gave');
                this.reject();
                return;
            }
            this.ovDoor = entry;
            this.ip = entry.address;
            message.streamName = entry.streamKey;
        }
        return onPublish.call(this, message);
    };
}

/**
 * Video Live cannot pass on (obs-refused.js TAKES): the first video message of a publish decides. node-media-server would
 * pass HEVC and AV1 on as FLV codec 12 and 13, which Live's players do not play and the recorder cannot read. Such a
 * publish is closed at once, with the reason in OBS's log (an onStatus error) and for the streamer where they go live.
 */
const FOURCC = { 0x68766331: 'hevc', 0x61763031: 'av1', 0x76703039: 'vp9' };   // hvc1, av01, vp09 (enhanced RTMP)
function videoOf(payload) {
    if (payload[0] & 0x80) return payload.length >= 5 ? FOURCC[payload.readUInt32BE(1)] || 'other' : 'other';
    return { 7: 'avc', 12: 'hevc', 13: 'av1' }[payload[0] & 0x0f] || 'other';
}
function refuseVideoLiveCannotTake() {
    const Session = require('node-media-server/src/node_rtmp_session');
    if (Session.prototype.ovVideoCheck) return;
    const handle = Session.prototype.rtmpVideoHandler;
    Session.prototype.ovVideoCheck = true;
    Session.prototype.rtmpVideoHandler = function () {
        if (this.ovVideoRefused) return undefined;
        const p = this.parserPacket;
        if (!this.ovVideo && this.isPublishing && p && Buffer.isBuffer(p.payload) && p.header.length > 0) {
            this.ovVideo = videoOf(p.payload.subarray(0, p.header.length));
            if (this.ovVideoSeen) this.ovVideoSeen();
            if (!refused.TAKES.includes(this.ovVideo)) {
                const video = this.ovVideoRefused = this.ovVideo;
                console.log(`[RTMP] Refused a publish: ${video} video, which Live cannot pass on`);
                this.sendStatusMessage(this.publishStreamId, 'error', 'NetStream.Publish.Rejected', refused.wordsFor('video_not_taken', video));
                refused.refuse(this.ovDoor || String(this.publishStreamPath).split('/').pop(), video)
                    .catch((e) => console.warn(`[RTMP] refused ${video} video, not kept for the streamer: ${e.message}`));
                setTimeout(() => this.reject(), REFUSE_CLOSE_MS);
                return undefined;
            }
        }
        return handle.apply(this, arguments);
    };
}

let NodeMediaServer;
try {
    NodeMediaServer = require('node-media-server');
} catch {
    console.warn('[RTMP] node-media-server not installed — RTMP streaming disabled');
    console.warn('[RTMP] Install with: npm install node-media-server');
}

class RTMPServer extends EventEmitter {
    constructor() {
        super();
        this.nms = null;
        this.activeStreams = new Map(); // streamKey → { streamId, userId }
        // Streams dead air is ending (beginEnding): streamId → its stream key. Until the end is done, nothing publishes
        // on that key or takes that stream over, so a reconnect can never land on a stream that is being ended.
        this.endingStreams = new Map();
        // A publisher that left is kept for a reconnect (server/streaming/resume-grace.js): the same key publishing again
        // within RTMP_RESUME_GRACE_MS carries on the same stream; after it, the stream ends when the publisher left.
        this.resumeGrace = createResumeGrace({
            graceMs: RTMP_RESUME_GRACE_MS,
            onExpire: async (info) => {
                await this._onResumeExpired(info);
            },
        });
    }

    // Grace expiry can fire while prePublish is awaiting reuse under the lifecycle lock. Wait for that decision:
    // a stream the returning encoder took over must stay live; a rejected one still gets its scheduled cleanup.
    async _onResumeExpired(info) {
        if (info && info.reuseDecision) {
            let reused = false;
            try { reused = await info.reuseDecision; } catch { /* unknown: keep cleanup */ }
            if (reused) return;
        }
        await db.endStream(info.streamId, 'ingest_ended', { atLastHeartbeat: true });
        try { await db.computeAndCacheStreamAnalytics(info.streamId); } catch { /* best effort */ }
        console.log(`[RTMP] Stream ended: ${maskKey(info.streamKey)} (stream ${info.streamId}; no reconnect within ${Math.round(RTMP_RESUME_GRACE_MS / 1000)} s)`);
    }

    // node-media-server 2.7.4 can construct its objects before the TCP bind succeeds. Check the listener.
    hasIngestListener() {
        return this.nms?.nrs?.tcpServer?.listening === true;
    }

    start() {
        if (!NodeMediaServer) {
            console.warn('[RTMP] node-media-server not available, RTMP disabled');
            return;
        }

        const nmsConfig = {
            // ERROR only: the library's info lines print streamPath, i.e. /live/<stream key>, into the
            // journal on every connect/publish/play. Our own [RTMP] lines are redacted.
            logType: 1,
            rtmp: {
                port: config.rtmp.port,
                chunk_size: config.rtmp.chunkSize,
                gop_cache: true,
                ping: 30,
                ping_timeout: 60,
            },
            http: {
                port: config.rtmp.port + 8000, // HTTP-FLV port (9935 by default)
                // Nothing in a browser talks to this port. The web player pulls FLV from
                // /api/streams/:id/flv on the main app, which proxies from 127.0.0.1 here after
                // checking the stream is live and resolving the key; the restreamer's ffmpeg also
                // reads from 127.0.0.1. Neither sends an Origin header or looks at CORS, so a
                // wildcard bought nothing and meant any page anywhere could read this directly if
                // the port were ever reachable.
                //
                // node-media-server 2.7.4 calls httpServer.listen(port) with no host, so this
                // cannot be bound to loopback from config — the port is on every interface by
                // design of the library. It is not reachable from outside today (the provider
                // edge drops it), but that is somebody else's firewall, not ours, so the origin
                // is narrowed here as the part we control.
                allow_origin: config.baseUrl || 'http://127.0.0.1',
                mediaroot: require('../paths').data('media'),
            },
            // NOTE: NMS trans server crashes on v2.7.4 with 'version is not defined'
            // in node_trans_server.js. HTTP-FLV playback works without HLS transcoding.
            // Revisit when NMS releases a fix or after upgrading to a newer version.
            // trans: {
            //     ffmpeg: '/usr/bin/ffmpeg',
            //     tasks: [
            //         {
            //             app: 'live',
            //             hls: true,
            //             hlsFlags: '[hls_time=2:hls_list_size=3:hls_flags=delete_segments]',
            //             hlsKeep: false,
            //             dash: false,
            //         },
            //     ],
            // },
        };

        this.nms = new NodeMediaServer(nmsConfig);
        refuseVideoLiveCannotTake();

        // ── Auth: Validate stream key on publish ─────────────
        this.nms.on('prePublish', async (id, streamPath, args) => {
            console.log(`[RTMP] PrePublish: ${redactUrl(streamPath)} from session ${id}`);
            // Stream path format: /live/STREAM_KEY
            const parts = streamPath.split('/');
            const streamKey = parts[parts.length - 1];

            // What this publisher sends, watched from its first moment: setting its stream up below takes several
            // database calls, and a publisher that sends its first packets and disconnects in that time is still a
            // stream that had media (first-media.js keeps what it sent until the stream is known).
            const publisher = require('./first-media').watchRtmpSession(this.nms, id, { trackPicture: true });
            noteGoodbye(this.nms.getSession(id));
            const doorEntry = this.nms.getSession(id)?.ovDoor || null;   // came through OpenRestream's door
            const session = this.nms.getSession(id);
            const videoRefused = () => !!session?.ovVideoRefused;   // its first video was one Live cannot take: no stream
            const refuse = () => {
                publisher.forget();
                const session = this.nms.getSession(id);
                if (session) session.reject();
            };

            if (!streamPath.startsWith('/live/') || !/^[a-zA-Z0-9_-]{8,128}$/.test(streamKey)) {
                console.log(`[RTMP] Rejected malformed publish path: ${redactUrl(streamPath)}`);
                refuse();
                return;
            }

            const existingActive = this.activeStreams.get(streamKey);
            if (existingActive && existingActive.sessionId !== id) {
                console.log(`[RTMP] Rejected duplicate publisher for stream key ${maskKey(streamKey)}`);
                refuse();
                return;
            }
            if ([...this.endingStreams.values()].includes(streamKey)) {
                console.log(`[RTMP] Rejected publisher for stream key ${maskKey(streamKey)}: its stream is being ended (dead air)`);
                refuse();
                return;
            }

            const user = await db.getUserByStreamKey(streamKey);
            // Also check if key belongs to a managed stream
            const managedStream = !user ? await db.getManagedStreamByStreamKey(streamKey) : null;
            const resolvedUser = user || (managedStream ? await db.getUserById(managedStream.user_id) : null);
            if (!resolvedUser) {
                console.log(`[RTMP] Rejected: invalid stream key ${maskKey(streamKey)}`);
                refuse();
                return;
            }

            if (resolvedUser.is_banned) {
                console.log(`[RTMP] Rejected: banned user ${resolvedUser.username}`);
                refuse();
                return;
            }
            if (doorEntry && await db.isIpBanned(doorEntry.address, null)) {
                console.log(`[RTMP] Rejected: the door's publisher address is banned (${resolvedUser.username})`);
                refuse();
                return;
            }

            // OpenRestream ingests this slot (managed_streams.ingest_authority = 'openre'): refuse
            // here so one stream can never be ingested twice. Slots on 'live' (the default) are
            // untouched. See server/openre/authority.js.
            if (await require('../openre/authority').refusesLiveIngest({ managedStream, user: managedStream ? null : resolvedUser, protocol: 'rtmp' })) {
                console.log(`[RTMP] Rejected: ${managedStream ? `slot ${managedStream.id}` : `personal key of ${resolvedUser.username}`} is ingested by OpenRestream`);
                refuse();
                return;
            }
            // OBS back on a key whose video was refused (it reconnects by itself): nothing is made or taken over, and
            // no follower hears of a go-live, before its first video says Live can take it (OBS sends its video's
            // header as it connects: a fixed OBS waits no longer than that; one with no video goes on after 3 s).
            const ref = doorEntry ? door.refOf(doorEntry) : managedStream ? `live:managed_stream:${managedStream.id}` : `live:user:${resolvedUser.id}`;
            if (session && !session.ovVideo && refused.waitsForVideo(ref)) {
                await new Promise((resolve) => { session.ovVideoSeen = resolve; setTimeout(resolve, VIDEO_DECIDE_MS); });
                session.ovVideoSeen = null;
            }
            if (videoRefused()) { publisher.forget(); return; }

            // Create or update stream record
            // Look for an existing RTMP stream (created via Go Live page) that's waiting for the RTMP
            // client: for a slot key, that slot's own; for the account key, one no other encoder feeds.
            // Any live RTMP stream of the user used to do, so a second slot's encoder took over the first
            // slot's stream: it got the second slot's controls (below) and ended when that encoder left.
            const existingStreams = await db.getLiveStreamsByUserId(resolvedUser.id);
            const fed = new Set([...this.activeStreams.values()].map((info) => info.streamId));
            // The same key back within the grace: its stream, held for it (a blip, or OBS reconnecting).
            // Do not consume the hold before reuse succeeds: a newer Go Live reservation on the slot may own the
            // encoder now, and a superseded held stream must keep its scheduled cleanup if it is not reused.
            const held = this.resumeGrace.held(streamKey);
            let settleHeldReuse = null;
            if (held) {
                let finish;
                const decision = new Promise((resolve) => { finish = resolve; });
                held.reuseDecision = decision;
                settleHeldReuse = (reused) => {
                    if (!finish) return;
                    const done = finish; finish = null;
                    done(!!reused);
                };
            }
            const candidates = existingStreams.filter(s => s.protocol === 'rtmp' && !fed.has(s.id) && !this.endingStreams.has(Number(s.id))
                && (!managedStream || s.managed_stream_id === managedStream.id));
            if (held) {
                const heldRow = existingStreams.find(s => s.id === held.streamId);
                if (heldRow && !candidates.some(c => c.id === heldRow.id)) candidates.push(heldRow);
                // A newer same-slot row (e.g. a Go Live reservation after rollback) owns the encoder before an old held
                // part; for the account key, keep trying its own held stream before another slot's.
                candidates.sort((a, b) => {
                    if (a.managed_stream_id === b.managed_stream_id) return Number(b.id) - Number(a.id);
                    if (a.id === held.streamId) return -1;
                    if (b.id === held.streamId) return 1;
                    return 0;
                });
            }
            let rtmpStream = null, resuming = false, streamId;
            try {
                for (const candidate of candidates) {
                    const isHeld = held && held.streamId === candidate.id;
                    // Carrying on a broadcast (held for this key, or already recorded before a Live restart) keeps its start;
                    // a stream the Go Live page made for this encoder starts now.
                    // A door push that carried this stream before a restart of Live: the same broadcast, whatever Media says.
                    const candidateResuming = isHeld || (!!doorEntry && doorEntry.streamId === Number(candidate.id)) || await wasFed(candidate.id);
                    // Dead air may have begun ending it while wasFed waited: never take over a stream being ended.
                    if (this.endingStreams.has(Number(candidate.id))) continue;
                    // wasFed can wait on Media. Recheck the row under the lifecycle lock before binding this publisher;
                    // an intervening End or successor wins over this stale setup, then the next candidate may own it.
                    if (await db.reuseRtmpStreamIfActive(candidate.id, resolvedUser.id, candidate.managed_stream_id, { resetStart: !candidateResuming })) {
                        rtmpStream = candidate;
                        resuming = candidateResuming;
                        streamId = candidate.id;
                        if (isHeld) this.resumeGrace.take(streamKey);
                        break;
                    }
                }
                if (rtmpStream) {
                    if (resuming) console.log(`[RTMP] Publisher back on stream ${streamId}: the same broadcast goes on`);
                } else if (candidates.length) {
                    refuse();
                    return;
                } else {
                    // No pre-created RTMP stream — auto-create one (direct OBS connect without Go Live page)
                    await db.ensureChannel(resolvedUser.id);
                    if (videoRefused()) { publisher.forget(); return; }
                    const result = await db.createStream({
                        user_id: resolvedUser.id,
                        managed_stream_id: managedStream ? managedStream.id : null,
                        title: `${resolvedUser.display_name}'s Stream`,
                        protocol: 'rtmp',
                    });
                    streamId = result.lastInsertRowid;
                }
            } finally {
                if (settleHeldReuse) settleHeldReuse(!!rtmpStream && !!held && Number(rtmpStream.id) === Number(held.streamId));
            }

            // The stream is known: what the publisher has sent since it connected counts for it now, and the watch
            // goes on for its first packet (first-media.js).
            publisher.bind(streamId);

            // Dedup: end any other stale live session on this slot (keep this one).
            try {
                const streamRow2 = await db.getStreamById(streamId);
                const slotId2 = (managedStream && managedStream.id) || (streamRow2 && streamRow2.managed_stream_id) || null;
                if (slotId2) {
                    const ended = await db.endOtherLiveStreamsForSlot(slotId2, streamId);
                    if (ended.length) {
                        console.log(`[RTMP] Ended ${ended.length} stale duplicate session(s) on slot ${slotId2}: ${ended.join(',')}`);
                        for (const sid of ended) { try { require('./broadcast-server').endStream(sid); } catch { /* */ } }
                    }
                }
            } catch { /* non-critical */ }

            // Ensure heartbeat is always set (for stale-stream cleanup)
            await db.run('UPDATE streams SET last_heartbeat = ov_now() WHERE id = ?', [streamId]);
            // The disconnected publisher can still stamp its first media, but does not own a live slot or start.
            if (!publisher.isCurrent()) {
                // Refused for its video while the stream was being made for it: no stream is left live for it.
                if (videoRefused() && !rtmpStream) await db.endStream(streamId, 'ingest_ended');
                return;
            }

            // A throw inside a timer is an uncaught exception, and the process exits on those — one
            // "database is locked" here would drop every live stream, not just this one.
            const heartbeatTimer = setInterval(async () => {
                try {
                    await db.run('UPDATE streams SET last_heartbeat = ov_now() WHERE id = ?', [streamId]);
                    if (doorEntry) await door.carry(doorEntry, streamId);
                } catch (e) { console.warn(`[RTMP] heartbeat for stream ${streamId} failed: ${e.message}`); }
            }, RTMP_HEARTBEAT_INTERVAL_MS);

            this.activeStreams.set(streamKey, {
                streamId,
                userId: resolvedUser.id,
                sessionId: id,
                connectedAt: new Date().toISOString(),
                heartbeatTimer,
                recordingReady: publisher.recordingReady,
                mediaFlow: publisher.flow,   // when its media last came (first-media.js): the recorder and dead air read it
                publicationCurrent: publisher.isCurrent,
                publicationId: randomUUID(),
                streamPath,
                door: doorEntry,
            });
            if (doorEntry) await door.carry(doorEntry, streamId).catch((e) => console.warn(`[RTMP] door name for stream ${streamId}: ${e.message}`));
            console.log(`[RTMP] Stream started: ${resolvedUser.username} (stream ${streamId})`);
            // A stream of the slot runs: why OBS was refused before is no longer so.
            refused.clear(ref);

            // Emit event for restream auto-start
            this.emit('publish', { streamId, userId: resolvedUser.id, streamKey });

            // Start the recorder independently of the go-live notification.
            void startRecordingAtFirstVideo({ publisher, streamId, streamKey });

            // Discord webhook notification (fire-and-forget)
            const stream = db.getStreamById ? await db.getStreamById(streamId) : { id: streamId, title: `${resolvedUser.display_name}'s Stream` };
            // Followers hear it from Network (live.stream.started via Events); the page banner comes from live-events.
            try {
                // First media announces a pre-existing OpenRestream reservation after native rollback.
                // On reconnect after actual media, keep the usual repeat SSE so existing players recover.
                if (!rtmpStream || rtmpStream.media_seen_at || !await db.isOpenreReservation(streamId)) {
                    const liveEvents = require('./live-events');
                    if (await require('./announce-gate').shouldAnnounceGoLive(stream || { id: streamId }, resolvedUser)) {
                        liveEvents.announceGoLive(stream || { id: streamId }, resolvedUser);
                    }
                }
            } catch { /* optional notification */ }
        });

        this.nms.on('donePublish', async (id, streamPath, args) => {
            const parts = streamPath.split('/');
            const streamKey = parts[parts.length - 1];
            // End the packet watch even if this publisher's stream setup hasn't finished. Evidence already received
            // is kept for binding. Use the session id: the stream key may point to a newer publisher.
            require('./first-media').endRtmpSession(id, streamPath);

            // Said goodbye, or lost? Read before anything is awaited: the library ends a broken socket's session first.
            const bye = saidGoodbye(this.nms.getSession(id));
            const videoGone = !!this.nms.getSession(id)?.ovVideoRefused;   // closed for video Live cannot take
            const info = this.activeStreams.get(streamKey);

            if (info?.sessionId === id) {
                // Stop VOD recording first (SIGINT → FFmpeg writes trailer → finalize)
                recorder.stopRecording(info.streamId);

                // Emit event for restream cleanup
                this.emit('unpublish', { streamId: info.streamId, userId: info.userId, streamKey, lost: !bye });

                if (info.heartbeatTimer) {
                    clearInterval(info.heartbeatTimer);
                    info.heartbeatTimer = null;
                }

                // Not ended yet: the same key may publish again within the grace and carry on this stream (a blip, an
                // encoder reconnecting). Ended after it, at the publisher's last heartbeat. Closed by Live (dead air):
                // its stream is being ended, nothing is held.
                this.activeStreams.delete(streamKey);
                if (info.closedByLive) return;
                if (videoGone) {   // OBS reconnects with the same video and is refused again: nothing to hold it for
                    await db.endStream(info.streamId, 'ingest_ended');
                    return;
                }
                this.resumeGrace.hold(streamKey, { streamId: info.streamId, userId: info.userId, streamKey });
                console.log(`[RTMP] Publisher left stream ${info.streamId} (${maskKey(streamKey)}): kept ${Math.round(RTMP_RESUME_GRACE_MS / 1000)} s for a reconnect`);
            } else {
                console.log(`[RTMP] donePublish received for inactive publisher: ${maskKey(streamKey)}`);
            }
        });

        this.nms.on('prePlay', (id, streamPath, args) => {
            if (args && Object.hasOwn(args, 'ov_ocr_publication') && !this.matchesCapturePlayback(streamPath, args.ov_ocr_publication)) {
                this.nms.getSession(id)?.reject();
            }
        });
        this.nms.on('donePlay', () => {});

        // Bind the HTTP-FLV server to loopback. node-media-server 2.7.4 calls httpServer.listen(port)
        // with no host, so it listened on every interface — but every consumer of it (the FLV
        // proxy route, the restreamer, AI audio/vision, live thumbnails) connects to 127.0.0.1, and browsers only ever reach it through the proxy.
        // The library starts that server synchronously inside run(), so the host is supplied for
        // exactly that one listen() call and the original is put back straight after. RTMP ingest
        // (a net.Server on config.rtmp.port) is not an http.Server and is untouched: streamers
        // still push from anywhere.
        const http = require('http');
        const flvPort = config.rtmp.port + 8000;
        const hadOwnListen = Object.prototype.hasOwnProperty.call(http.Server.prototype, 'listen');
        const origListen = http.Server.prototype.listen;
        http.Server.prototype.listen = function (...args) {
            if (args[0] === flvPort && (args.length === 1 || typeof args[1] === 'function')) {
                args.splice(1, 0, '127.0.0.1');
            }
            return origListen.apply(this, args);
        };
        try {
            this.nms.run();
        } finally {
            if (hadOwnListen) http.Server.prototype.listen = origListen;
            else delete http.Server.prototype.listen;
        }
        console.log(`[RTMP] Server started on port ${config.rtmp.port} (HTTP-FLV on 127.0.0.1:${flvPort})`);
        this.doorStopped = false;
        this.doorReady = door.enabled() ? this.openDoor() : Promise.resolve(false);
    }

    /** The loopback port OpenRestream pushes to (rtmp-door.js). Opened once the names kept over a restart are loaded. */
    async openDoor() {
        takeDoorPublishes();
        const kept = await door.load().catch((e) => { console.warn(`[RTMP] door names not loaded: ${e.message}`); return 0; });
        if (this.doorStopped) return false;   // stopped while the names were read
        const server = require('net').createServer((socket) => {
            socket.ovDoor = true;
            const rtmp = this.nms?.nrs?.tcpServer;
            if (rtmp) rtmp.emit('connection', socket); else socket.destroy();
        });
        this.doorServer = server;
        await new Promise((resolve, reject) => { server.once('error', reject); server.listen(door.port(), '127.0.0.1', resolve); })
            .catch((e) => { console.warn(`[RTMP] door port ${door.port()} not open: ${e.message}`); this.doorServer = null; });
        if (this.doorServer) console.log(`[RTMP] Door open on 127.0.0.1:${door.port()} for OpenRestream (${kept} name(s) kept)`);
        return !!this.doorServer;
    }

    /** A stream OpenRestream pushes through the door: a restart of Live does not cut it (restart-cuts.js). */
    carriedThroughRestart(streamId) {
        const found = this.publisherOf(streamId);
        return !!(found && found.info.door);
    }

    // Used only by Live's loopback OCR sampler. Standard FLV players remain unchanged.
    capturePublication(streamKey, streamId, userId) {
        if (typeof streamKey !== 'string' || !/^[A-Za-z0-9_-]+$/.test(streamKey)) return null;
        const info = this.activeStreams.get(streamKey);
        if (!info || typeof info.publicationId !== 'string'
            || String(info.streamId) !== String(streamId) || String(info.userId) !== String(userId)) return null;
        const current = () => this.activeStreams.get(streamKey) === info
            && info.streamPath === '/live/' + streamKey && info.publicationCurrent?.() === true;
        return current() ? { id: info.publicationId, current } : null;
    }

    // NMS emits prePlay synchronously before choosing a publisher for the FLV request. The pin
    // prevents a reconnect on the same key from substituting a different publisher after selection.
    matchesCapturePlayback(streamPath, publicationId) {
        const info = typeof streamPath === 'string' && streamPath.startsWith('/live/')
            ? this.activeStreams.get(streamPath.slice('/live/'.length)) : null;
        return typeof publicationId === 'string' && !!info && info.streamPath === streamPath
            && info.publicationId === publicationId && info.publicationCurrent?.() === true;
    }

    /** The connected publisher of a stream ({ streamKey, info }), or null. */
    publisherOf(streamId) {
        for (const [streamKey, info] of this.activeStreams) {
            if (Number(info.streamId) === Number(streamId)) return { streamKey, info };
        }
        return null;
    }

    /**
     * Dead air is about to end a stream whose connected publisher sends nothing (dead-air.js sweep). Marked before the end
     * is awaited: the publication's loss opens no reconnect grace, and until close() nothing publishes on its key or takes
     * the stream over (a reconnect is refused; after close() it gets a new stream). `measured(info)` false: the publisher
     * is not the one that was measured, nothing is marked. → { info, close() } or null (no measured publisher connected).
     * close() closes only the measured publication's connection (OBS shows it is no longer connected), then unmarks.
     * A publication through OpenRestream's door: OpenRestream is asked to close OBS first (rtmp-door.js, at most 2 s),
     * or it would push again 500 ms later onto a new stream; until then the mark stays and a push back is refused.
     */
    beginEnding(streamId, measured = () => true) {
        const found = this.publisherOf(streamId);
        if (!found || !measured(found.info)) return null;
        const { streamKey, info } = found;
        const id = Number(streamId);
        info.closedByLive = true;
        this.endingStreams.set(id, streamKey);
        let closed = false;
        return {
            info,
            close: () => {
                if (closed) return undefined;
                closed = true;
                const done = () => {
                    try {
                        this.nms?.getSession?.(info.sessionId)?.stop();   // donePublish, then the socket is destroyed
                    } finally {
                        if (this.endingStreams.get(id) === streamKey) this.endingStreams.delete(id);
                    }
                };
                if (!info.door) return done();
                return door.endRef(door.refOf(info.door), 'dead air').then(done)
                    .catch((e) => console.warn(`[RTMP] closing stream ${id}'s publisher: ${e.message}`));
            },
        };
    }

    getActiveStreams() {
        return Array.from(this.activeStreams.entries()).map(([key, info]) => {
            const { publicationId, publicationCurrent, streamPath, mediaFlow, closedByLive, door: fromDoor, ...visible } = info;
            return { streamKey: key, ...visible, heartbeatActive: !!info.heartbeatTimer };
        });
    }

    /**
     * Check if an RTMP feed is actively being received for a given stream key.
     * @param {string} streamKey
     * @returns {boolean}
     */
    isReceiving(streamKey) {
        return this.activeStreams.has(streamKey);
    }

    /**
     * Get status info for an active RTMP stream.
     * @param {string} streamKey
     * @returns {{ receiving: boolean, connected_at?: string }}
     */
    getStatus(streamKey) {
        const info = this.activeStreams.get(streamKey);
        if (!info) return { receiving: false };
        return {
            receiving: true,
            streamId: info.streamId,
            connected_at: info.connectedAt,
            heartbeatActive: !!info.heartbeatTimer,
        };
    }

    stop() {
        // Stop all active recordings before shutting down RTMP server
        recorder.stopAll();
        this.doorStopped = true;
        if (this.doorServer) { this.doorServer.close(); this.doorServer = null; }
        if (this.nms) {
            this.nms.stop();
        }
    }
}

module.exports = new RTMPServer();
