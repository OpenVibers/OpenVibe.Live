/**
 * OpenVibe.Live — Broadcast WebSocket Server
 *
 * Handles browser-based broadcasting and viewing via SFU signaling.
 *
 * Flow:
 *   1. Broadcaster connects with JWT token + streamId
 *   2. Broadcaster auto-publishes audio/video into the Mediasoup SFU
 *   3. Viewer connects, sends 'watch', and is either queued or attached to the SFU
 *
 * Each stream has ONE broadcaster and MANY viewers. The SFU (mediasoup) is the
 * only media path — there is no direct peer-to-peer viewer relay.
 * The server primarily orchestrates SFU transports and viewer queueing.
 */
const { EventEmitter } = require('events');
const WebSocket = require('ws');
const { extractWsToken, authenticateWs, wsTokenAllows } = require('../auth/auth');
const db = require('../db/database');
const webrtcSFU = require('./webrtc-sfu');
const { selectPlaybackProducers } = require('./offers');
// Per-address cap on viewer sockets (a household or office behind one NAT watching several tabs fits).
const MAX_VIEWER_SOCKETS_PER_IP = 16;
const config = require('../config');

// How long a stream stays live after its broadcaster's connection drops (plan L23 R1, owner 2026-10-31: "even if the
// client disconnects, their phone reboots… resuming should be a piece of cake"). A phone that reboots needs a minute or
// two; 60 s ended those streams. During the grace the room, the chat and is_live stay, viewers see "Reconnecting…", and
// the broadcaster's studio (or any device on the same account, through Resume) carries on the same stream.
const RESUME_GRACE_MS = Math.max(30000, Number(process.env.BROADCAST_RESUME_GRACE_MS) || 5 * 60 * 1000);
// A studio that said it went to the background ("away": the streamer switched apps, to answer a message or take a
// screenshot) is waited for longer: a phone stops a hidden tab's camera and, after a while, its connection, and its
// timers do not run until it is back. Stream 3407 (2026-12-17) ended at 04:25 while the owner was in another app for
// 9 minutes; coming back found it over. The phone, not the streamer, decides when to come back, so 30 minutes.
const AWAY_GRACE_MS = Math.max(RESUME_GRACE_MS, Number(process.env.BROADCAST_AWAY_GRACE_MS) || 30 * 60 * 1000);
// A studio's send transport younger than this whose ICE is not up yet is connecting: its viewers wait for it.
const SFU_CONNECTING_MS = 20000;
// A viewer sent sfu-viewer-ready is counted as watching once its SFU transport is connected. If it has not connected
// this long after the ready, the count is told again without it.
const VIEWER_SETUP_GRACE_MS = 3000;
// The standard player's create request times out after 10 s before it re-watches on this socket.
const VIEWER_CREATE_LEASE_MS = 10000;
// A studio's send transport that lost its connection: still down after this long, the viewers on it are told and the
// studio is asked to produce again; still down after this long, it is closed with its producers, so the room holds only
// live ones (in the week to 2026-12-17 none of the 23 such spells ever came back by itself: a median of 134 s).
const SFU_SEND_DOWN_TELL_MS = 2000;
const SFU_SEND_DOWN_CLOSE_MS = 30000;
const { turnEntries } = require('../net/turn');
const whipHandler = require('./whip-handler');
const agentViewers = require('../agent-streams/viewers');
const viewerHealth = require('./viewer-health');
// M30 step 3: the server caption engine's sessions (created lazily, nothing at load beyond this).
const { createCaptionSessions, sanitizeCue, makeCueRateLimiter } = require('../ai/caption-sessions');
const captionSessions = createCaptionSessions({ partialMs: () => config.captions.partialMs });   // 0 (the default): no partial lines
const captionCueRate = makeCueRateLimiter();
// The same final lines, on to the stream's OpenRestream places (LIVE_CAPTIONS_OUT, off by default; never throws).
const captionsOut = require('../openre/captions-out');

const WS_HEARTBEAT_MS = 30000;
// A captions socket refused or closed because the stream's captions are off: the page does not ask again until its
// stream's answer says they are on.
const CAPTIONS_OFF_CODE = 4006;
// One studio page holds a stream (12-29: a stream open in two pages of a phone threw itself off the air, 38 connections
// in 3 min 40 s, each page's 3 s reconnect replacing the other's socket, each taking the camera from the other). A
// studio socket says its page (&page=, random per page) and whether a person pressed for it (&take=1: Go live, Resume,
// Continue here). A press takes the stream over (the older page hears 4010); the same page connecting again replaces
// itself; an automatic reconnect of another page, while the page holding the stream is there, is refused with
// STUDIO_ELSEWHERE_CODE and stops. A page that is gone (closed, or silent past the ping) is replaced as before, and a
// socket without a page (a page from before this) is treated as before.
const STUDIO_ELSEWHERE_CODE = 4011;
const STUDIO_SILENT_MS = WS_HEARTBEAT_MS + 10000;
// A duel anyway (more than this many takeovers between pages in the window): the page last pressed in keeps it.
const STUDIO_DUEL_TAKEOVERS = 4;
const STUDIO_DUEL_WINDOW_MS = 30000;
const MAX_SEND_BACKPRESSURE = 512 * 1024;
// A keyframe ask from a viewer costs every viewer of that stream a large I-frame, so asks are limited per consumer.
// The window is a little shorter than the 2 s pace the viewer's own recovery ladder asks at: with both at exactly 2 s an
// ask that lands a few milliseconds early was thrown away, and a thrown-away ask costs a frozen viewer another 2 s (7 of
// 61 asks in the 48 h to 2026-12-17). The encoder is still protected: webrtc-sfu.js lets one request per producer
// through every 2 s, however many consumers ask.
const VIEWER_KEYFRAME_ASK_MS = 1500;
// How long a reading of what a room's producers have received stays usable for "is the source sending?" (see _sourceState).
const SOURCE_STATE_FRESH_MS = 5000;

/**
 * The agent stream a live session belongs to, or null. A normal slot has no agent row, so the join just finds nothing.
 * Used for the two things an agent stream adds to viewing: its view rule and its curtain.
 */
async function agentRowForStream(stream) {
    if (!stream || !stream.managed_stream_id) return null;
    try { return await require('../agent-streams/service').getByManagedStreamId(stream.managed_stream_id); } catch { return null; }
}

// How long a black picture stands without the studio saying so again (it says its light every 15 s; 12-13).
const PICTURE_STALE_MS = 45000;

class BroadcastServer extends EventEmitter {
    constructor() {
        super();
        this.wss = null;
        /** @type {Map<number, { broadcaster: WebSocket, viewers: Map<string, WebSocket> }>} streamId → room */
        this.rooms = new Map();
        /** @type {Map<WebSocket, { user: object|null, streamId: number, role: string, peerId: string, browser: string }>} */
        this.clients = new Map();
        this.nextPeerId = 1;
        this.draining = false;
        this.heartbeatInterval = null;
    }

    _logMetric(name, fields = {}) {
        const details = Object.entries(fields)
            .filter(([, value]) => value !== undefined && value !== null && value !== '')
            .map(([key, value]) => `${key}=${value}`)
            .join(' ');
        console.log(`[BroadcastMetric] ${name}${details ? ` ${details}` : ''}`);
    }

    _isValidIceServerUrl(url) {
        const trimmed = String(url || '').trim();
        return /^(stun|turn|turns):[^/][^\s]*$/i.test(trimmed);
    }

    _normalizeTurnUrl(url) {
        if (typeof url !== 'string') return '';
        const trimmed = url.trim();
        const normalized = trimmed.replace(/^(turns?):\/\//i, '$1:');
        if (!this._isValidIceServerUrl(normalized)) return '';
        return normalized;
    }

    _sanitizeIceServers(servers) {
        if (!Array.isArray(servers)) return [];
        const result = [];
        for (const server of servers) {
            if (!server || typeof server !== 'object') continue;
            const urls = server.urls;
            const normalizedUrls = Array.isArray(urls) ? urls : [urls];
            const validUrls = normalizedUrls
                .filter((url) => this._isValidIceServerUrl(url))
                .map((url) => String(url).trim());
            if (!validUrls.length) continue;
            const sanitized = { urls: validUrls.length === 1 ? validUrls[0] : validUrls };
            if (server.username) sanitized.username = server.username;
            if (server.credential) sanitized.credential = server.credential;
            result.push(sanitized);
        }
        return result;
    }

    /** Build ICE servers array from config: TURN only (12-18, the owner: "it shouldn't show any IPs": no public STUN,
     *  which learns every viewer's and streamer's address; the media server is reachable directly). */
    _getIceServers(tag = 'sfu') {
        const servers = [];
        if (config.turn?.url) {
            const turnUrl = this._normalizeTurnUrl(config.turn.url);
            if (turnUrl) {
                const entries = turnEntries(turnUrl, tag);
                if (entries.length) servers.push(...entries);
                else if (config.turn.username || config.turn.credential) console.warn('[ICE] Incomplete TURN credentials configured; TURN left out.');
            } else {
                console.warn('[ICE] Skipping invalid TURN_URL; only turn: or turns: URLs are accepted:', config.turn.url);
            }
        }
        return this._sanitizeIceServers(servers);
    }

    _queueViewerForSfu(room, ws, client, reason = 'awaiting_source', detail = '') {
        if (!room._pendingWatchers) room._pendingWatchers = new Set();
        room._pendingWatchers.add(client.peerId);
        this.safeSend(ws, {
            type: 'watch-queued',
            reason,
            detail,
        });
        this._logMetric('viewer.queued', {
            streamId: client.streamId,
            peerId: client.peerId,
            reason,
        });
    }

    _requestSfuProduceWarmup(room, streamId) {
        if (!room?.broadcaster || room.broadcaster.readyState !== WebSocket.OPEN) return false;
        const now = Date.now();
        if (room._sfuProduceRequestedAt && (now - room._sfuProduceRequestedAt) < 4000) {
            return true;
        }
        room._sfuProduceRequestedAt = now;
        const requested = this.requestSfuProduce(streamId);
        if (requested) {
            console.log(`[Broadcast] Requested SFU warm-up for stream ${streamId}`);
        } else {
            room._sfuProduceRequestedAt = 0;
        }
        return requested;
    }

    init(server) {
        this.wss = new WebSocket.Server({ noServer: true, maxPayload: 256 * 1024, perMessageDeflate: false });

        if (this.heartbeatInterval) clearInterval(this.heartbeatInterval);
        this.heartbeatInterval = setInterval(() => {
            if (!this.wss) return;
            this.wss.clients.forEach((ws) => {
                if (ws.isAlive === false) {
                    try { ws.terminate(); } catch {}
                    return;
                }
                ws.isAlive = false;
                try { ws.ping(); } catch {}
            });
        }, WS_HEARTBEAT_MS);

        this.wss.on('connection', (ws, req) => {
            this.handleConnection(ws, req).catch((e) => console.warn('[Broadcast] connection failed:', e && e.message));
        });

        console.log('[Broadcast] WebSocket broadcast server initialized');

        this._bindSfuEvents();

        return this.wss;
    }

    /** The SFU's events, bound once (init binds them; a test binds them by hand). */
    _bindSfuEvents() {
        if (this._sfuEventsBound) return;
        this._sfuEventsBound = true;

        // When a WHIP producer is added to the SFU, notify any pending viewers
        webrtcSFU.on('producer-added', ({ roomId, kind }) => {
            const match = roomId.match(/^stream-(\d+)$/);
            if (!match) return;
            const streamId = parseInt(match[1]);
            if (kind === 'video') this._notifyPendingWatchers(streamId);
            // A broadcaster who reconnected produces again while the old producers stay open on the dead transport.
            // Viewers already watching kept consuming those (frozen picture, no sound, "refresh to get audio back"):
            // once the new producer is the one findProducerByKind picks (its ICE up), tell them to watch again.
            for (const ms of [1500, 5000]) setTimeout(() => this._moveViewersToCurrent(streamId), ms).unref?.();
        });

        // When WHIP ICE connects, pending viewers that were queued during ICE negotiation
        // can now be served — the producers are truly live.
        webrtcSFU.on('whip-ice-connected', ({ streamId }) => {
            this._notifyPendingWatchers(streamId);
        });
        // The same for a studio's send transport (going live, or producing again after a lost connection).
        webrtcSFU.on('sfu-ice-connected', ({ roomId, peerId, transportId }) => {
            const m = String(roomId || '').match(/^stream-(\d+)$/);
            if (!m) return;
            const streamId = parseInt(m[1], 10);
            this._cancelStudioSendTransportDown(streamId, peerId, transportId);
            this._notifyPendingWatchers(streamId);
        });
        // A studio's send transport went down (ICE disconnected or failed) and the server said nothing: it reacted only
        // when a viewer's next "watch" found the dead producers, so on stream 3408 (2026-12-17) four viewers sat on a
        // dead picture for 3 min 27 s. Tell the viewers on it, ask the studio to produce again, close it if it stays down.
        webrtcSFU.on('sfu-ice-down', ({ roomId, peerId, transportId, iceState }) => {
            const m = String(roomId || '').match(/^stream-(\d+)$/);
            if (m) this._onStudioSendTransportDown(parseInt(m[1], 10), peerId, transportId, iceState);
        });

        // The media plane died with these streams (docs/media-plane.md): each studio produces again at once, on Live's own
        // worker (`gone`: its send transport went with the plane; a page from before that ignores it is asked by the backoff).
        webrtcSFU.on('plane-lost', ({ roomIds }) => {
            for (const roomId of roomIds) {
                const m = /^stream-(\d+)$/.exec(roomId);
                if (!m) continue;
                const bws = this.rooms.get(Number(m[1]))?.broadcaster;
                if (bws && bws.readyState === WebSocket.OPEN && this.clients.get(bws)?.role === 'broadcaster') this.safeSend(bws, { type: 'sfu-produce-request', gone: true });
                this._askStaleBroadcaster(Number(m[1]));
            }
        });

        // A player held over a restart that never came back (or whose transport died meanwhile) leaves the count; one whose
        // ICE or DTLS drops (or comes back), or whose consumer closes, while it is held is counted again at once.
        webrtcSFU.on('held-released', (e) => this._onHeldCountChanged(e));
        webrtcSFU.on('held-changed', (e) => this._onHeldCountChanged(e));

        // When a WHIP producer is removed (ICE timeout / DELETE), notify active SFU viewers
        // so they learn the source is gone and can wait cleanly instead of showing frozen video.
        webrtcSFU.on('producer-removed', ({ roomId, kind }) => {
            if (kind !== 'video') return;
            const match = roomId.match(/^stream-(\d+)$/);
            if (!match) return;
            const streamId = parseInt(match[1]);
            // Only notify if there are no remaining healthy producers (avoid false alarms
            // when only one of multiple producers is removed)
            const remaining = webrtcSFU.getProducers(roomId).filter(
                p => !p.paused && p.dtlsState === 'connected' && (p.iceState === 'connected' || p.iceState === 'completed')
            );
            if (remaining.length === 0) {
                this._notifyViewersSourceLost(streamId);
            }
        });

        // A viewer's consumer is closed when its producer goes (the broadcaster reconnected, stopped, or switched camera).
        // The viewer is then consuming nothing of that kind: its picture is frozen, its keyframe asks have nothing to ask,
        // and nothing it does can fix it. Tell it at once — watch the current producer, or the source is gone (streams 3400
        // and 3407, 2026-12-17: 20-24 s frozen while the ladder asked three times, restarted a transport, rebuilt a session).
        webrtcSFU.on('consumer-closed', ({ roomId, consumerId, peerId, kind }) => {
            const match = roomId.match(/^stream-(\d+)$/);
            if (!match) return;
            const streamId = parseInt(match[1]);
            for (const [viewerWs, client] of this.clients) {
                if (client.role !== 'viewer' || client.streamId !== streamId || client.peerId !== peerId) continue;
                if (!client._sfuViewerTransportId || !(client._sfuViewerConsumerIds || []).includes(consumerId)) continue;
                // A moment later, not at once: a camera switch closes the old producer a few milliseconds before the new one
                // is produced, and the player's own "track ended" re-watch may already have reached the new one.
                this._resolveViewerSource(viewerWs, client, kind, 250);
            }
        });

    }

    /** Begin refusing upgrades on this draining process: a reconnecting studio must reach the new process. */
    beginDrain() {
        this.draining = true;
    }

    isDraining() {
        return this.draining === true;
    }

    /** Answer a WebSocket upgrade during drain with plain HTTP 503 (nginx/ws clients retry a moment later): let the
     *  response and Retry-After finish writing before the socket is destroyed. */
    refuseDrainingUpgrade(socket) {
        const response = 'HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\nRetry-After: 1\r\nContent-Length: 0\r\n\r\n';
        let done = false;
        const finish = () => { if (done) return; done = true; try { socket.destroy(); } catch { /* gone */ } };
        try {
            if (typeof socket.end === 'function') socket.end(response, finish);
            else if (typeof socket.write === 'function') socket.write(response, finish);
            else finish();
            if (typeof socket.once === 'function') socket.once('error', finish);
            if (typeof socket.setTimeout === 'function') socket.setTimeout(1000, finish);
        } catch { finish(); }
    }

    handleUpgrade(req, socket, head) {
        if (req.url.startsWith('/ws/broadcast')) {
            if (this.draining) { this.refuseDrainingUpgrade(socket); return true; }
            this.wss.handleUpgrade(req, socket, head, (ws) => {
                this.wss.emit('connection', ws, req);
            });
            return true;
        }
        return false;
    }

    async handleConnection(ws, req) {
        // What the socket says while it is still being checked (the awaits below) is kept and handled in order once it is
        // set up (12-15). The message listener used to come last, so anything sent at once was dropped: a viewer's
        // 'watch' then waited out its 6 s retry, and the picture-in-picture, agent and camera-overlay clients, which
        // speak the moment the socket opens, waited for an answer that never came.
        const early = [];
        const keepEarly = (data) => { if (early.length < 32) early.push(data); };
        ws.on('message', keepEarly);
        const url = new URL(req.url, 'http://localhost');
        const token = extractWsToken(req);
        const streamId = parseInt(url.searchParams.get('streamId'));
        // 'broadcaster', 'viewer', or 'captions': a player whose picture comes another way (HLS, FLV, JSMPEG) and that only
        // hears caption-cue lines on it (ai/encoder-captions.js). It is never a viewer: no room, no count, no media.
        const role = url.searchParams.get('role') || 'viewer';
        const closingForRestart = () => {
            if (!this.draining) return false;
            try { ws.close(1013, 'Server restarting'); } catch { /* gone */ }
            return true;
        };
        if (closingForRestart()) return;

        if (role === 'broadcaster') {
            console.log(`[Broadcast] Broadcaster WS arrived: streamId=${streamId} token=${token ? 'present' : 'missing'}`);
        }

        if (role !== 'broadcaster' && role !== 'viewer' && role !== 'captions') {
            ws.close(4004, 'Invalid role');
            return;
        }

        if (!streamId || isNaN(streamId)) {
            ws.close(4001, 'Missing streamId');
            return;
        }

        ws.isAlive = true;
        ws._heardAt = Date.now();
        ws.on('pong', () => {
            ws.isAlive = true;
            ws._heardAt = Date.now();
            // A quiet room need not change again after this socket's send buffer drains.
            const room = this.rooms.get(streamId);
            if (room?._missedViewerCounts?.has(ws)) this._retryViewerCount(room, ws);
        });
        try { ws._socket?.setNoDelay(true); } catch {}

        // Authenticate
        const user = await authenticateWs(token);
        if (closingForRestart()) return;

        // Broadcaster must be authenticated and own the stream
        if (role === 'broadcaster') {
            if (!user) {
                console.warn(`[Broadcast] Broadcaster auth failed for stream ${streamId}: no valid token (token present=${!!token})`);
                ws.close(4002, 'Authentication required for broadcasting');
                return;
            }
            // Publishing is a stream write: an API token needs its `stream` scope, as on REST (docs/api-tokens.md).
            if (!wsTokenAllows(user, 'stream')) {
                console.warn(`[Broadcast] Broadcaster refused for stream ${streamId}: API token of ${user.username} has no stream scope`);
                ws.close(4003, 'This API token needs the stream scope to broadcast');
                return;
            }
            const stream = await db.getStreamById(streamId);
            if (closingForRestart()) return;
            if (!stream || stream.user_id !== user.id) {
                console.warn(`[Broadcast] Broadcaster ownership check failed for stream ${streamId}: user=${user.username} (${user.id}), stream.user_id=${stream?.user_id}`);
                ws.close(4003, 'Not your stream');
                return;
            }
            // An ended stream takes no broadcaster: its viewers are refused, so a studio that came back after the end
            // sent its picture to nobody, showing "No picture" and 0 viewers (stream 3407, 04:27). The page hears 4005
            // and says so, with Go live one tap away. A new stream is live from its creation (db.createStream).
            if (!stream.is_live) {
                console.warn(`[Broadcast] Broadcaster refused for stream ${streamId}: it has ended (${stream.end_reason || 'no reason'})`);
                ws.close(4005, 'Stream ended');
                return;
            }
            // OpenRestream ingests this slot (or, for a slot-less stream, one of the owner's slots):
            // Live's SFU never takes a second publisher for it. See server/openre/authority.js.
            const openre = require('../openre/authority');
            const managedStream = await openre.slotById(stream.managed_stream_id);
            if (closingForRestart()) return;
            if (await openre.refusesLiveIngest({ managedStream, user: managedStream ? null : user, protocol: 'webrtc' })) {
                console.warn(`[Broadcast] Broadcaster refused for stream ${streamId}: ${managedStream ? `slot ${managedStream.id}` : `personal stream of ${user.username}`} is ingested by OpenRestream`);
                ws.close(4003, 'Stream key not recognized');
                return;
            }
        }

        // Viewers: only for a stream that exists and is live, and only a handful of sockets per address.
        // Any number used to be accepted as streamId, each creating room state, and each socket could
        // ask the SFU for a router and a WebRTC transport — about 100 anonymous sockets exhausted the
        // RTC port range and locked out real viewers and ingest.
        const ip = String(req.headers['cf-connecting-ip'] || (req.socket && req.socket.remoteAddress) || '');
        let agentStream = null;
        let agentSeen = 0;
        let agentAdmission = null;
        if (role === 'viewer' || role === 'captions') {
            let stream = null;
            try { stream = await db.getStreamById(streamId); } catch { stream = null; }
            if (!stream || !stream.is_live) {
                ws.close(4004, 'Stream not live');
                return;
            }
            // An agent stream is watched only by those the view rule allows: the owner, a guest the sharing system let
            // in, or the holder of an unlisted link's secret (all of whom the page exchanged for a view ticket). The
            // route already refuses to hand out the live session id to anybody else; this is the second check, on the
            // socket itself, so a page that forgets its ticket still shows nothing.
            // Read before the row: a change of who may watch from here on is seen below (agent-streams/viewers.js).
            agentSeen = stream.managed_stream_id ? agentViewers.generation(stream.managed_stream_id) : 0;
            agentStream = await agentRowForStream(stream);
            // An agent stream's players watch over WebRTC, whose viewer socket already carries its captions.
            if (agentStream && role === 'captions') {
                ws.close(4004, 'Stream not live');
                return;
            }
            if (agentStream) {
                const isOwner = !!(user && Number(user.id) === Number(agentStream.user_id));
                // A public stream needs no ticket, but one presented is read: it says the viewer came in as the owner (their
                // embed) and so stays when the stream is made private.
                let ticket = null;
                const vt = isOwner ? '' : url.searchParams.get('vt');
                if (vt) {
                    try {
                        const tickets = require('../agent-streams/tickets');
                        ticket = await tickets.findViewById(vt, agentStream.managed_stream_id);
                        // A share's ticket only while the share still lets its person in (tickets.shareLetsIn).
                        if (ticket && !await tickets.shareLetsIn(agentStream, ticket)) ticket = null;
                    } catch { ticket = null; }
                }
                if (!isOwner && agentStream.visibility !== 'public' && !ticket) {
                    console.warn(`[Broadcast] Viewer refused for agent stream ${agentStream.public_id}: no view ticket`);
                    ws.close(4003, 'View ticket required');
                    return;
                }
                // How it came in: a rotated link, a switch to private or a share taken back closes it (closeAgentViewers).
                agentAdmission = agentViewers.admission(agentStream, { user, ticket });
            }
            // Any other stream's picture asks what every read of a stream by its number asks (stream-gate.js): a named
            // unlisted slot's joins with its name (&slot=, which the player and the PIP add), and a session kept unlisted
            // after its slot was deleted for its streamer and staff only. So does an agent stream whose row could not be
            // read (agent_hidden comes with the stream): a failed lookup is not a public stream. Refused as not live, as
            // the reads by number answer 404.
            if (!agentStream && require('./stream-gate').unlistedStreamClosed({ user, query: { slot: url.searchParams.get('slot') || '' } }, stream)) {
                ws.close(4004, 'Stream not live');
                return;
            }
            let fromIp = 0;
            for (const info of this.clients.values()) if (info.role === role && info.ip === ip) fromIp++;
            if (ip && fromIp >= MAX_VIEWER_SOCKETS_PER_IP) {
                ws.close(4029, 'Too many connections');
                return;
            }
            // Captions only while the stream has them: LIVE_CAPTIONS and its slot's switch (encoder-captions.js). The
            // page waits to be told they are on again (its stream's answer) before it asks once more.
            if (role === 'captions' && !await require('../ai/encoder-captions').streamCaptioned(streamId)) {
                ws.close(CAPTIONS_OFF_CODE, 'Captions off');
                return;
            }
        }

        // A pending upgrade (for example one waiting on the ban/identity lookup) must not be admitted once drain began.
        if (closingForRestart()) return;
        // Gone while it was being checked: its close came before there was a handler for it, so registering it now would
        // leave a viewer (or a broadcaster) that nothing ever removes.
        if (ws.readyState !== WebSocket.OPEN) return;

        const page = role === 'broadcaster' && /^[A-Za-z0-9-]{8,64}$/.test(url.searchParams.get('page') || '') ? url.searchParams.get('page') : '';
        const take = !!page && url.searchParams.get('take') === '1';
        const refused = role === 'broadcaster' && this._studioPageRefused(streamId, page, take);
        if (refused) {
            if (refused === 'elsewhere') console.log(`[Broadcast] stream ${streamId}: a studio page reconnected by itself while another page holds the stream: refused (${STUDIO_ELSEWHERE_CODE})`);
            ws.close(STUDIO_ELSEWHERE_CODE, 'The stream goes on in another page');
            return;
        }

        // Who may watch this agent stream changed while it was checked: its ticket may be one that change ended. Refused,
        // and the player asks again with what it has now.
        if (agentStream && agentViewers.moved(agentStream.managed_stream_id, agentSeen, agentAdmission)) {
            ws.close(4003, 'View ticket required');
            return;
        }

        const peerId = `peer-${this.nextPeerId++}`;

        const clientInfo = { user, streamId, role, peerId, ip, ws, page, browser: viewerHealth.socketBrowser(req.headers['user-agent']) };
        if (agentStream) clientInfo.agent = { managedStreamId: Number(agentStream.managed_stream_id), admission: agentAdmission };
        this.clients.set(ws, clientInfo);
        if (role === 'captions') { this._captionsSocket(ws, clientInfo, early, keepEarly); return; }

        // Set up room
        if (!this.rooms.has(streamId)) {
            this.rooms.set(streamId, { broadcaster: null, viewers: new Map() });
        }
        const room = this.rooms.get(streamId);

        if (role === 'broadcaster') {
            room._sfuProduceRequestedAt = 0;
            // Cancel any pending disconnect timer
            if (room._disconnectTimer) {
                clearTimeout(room._disconnectTimer);
                room._disconnectTimer = null;
            }
            // Close old broadcaster if any
            if (take) room._pressedPage = page;
            if (room.broadcaster) {
                const oldWs = room.broadcaster;
                const oldPage = this.clients.get(oldWs)?.page || '';
                if (oldPage !== page) room._takeovers = [...(room._takeovers || []), Date.now()].slice(-STUDIO_DUEL_TAKEOVERS - 1);
                room._missedViewerCounts?.delete(oldWs);
                this.clients.delete(oldWs);
                try { oldWs.close(4010, 'Replaced by new broadcaster'); } catch {}
                // Retire the old caption session NOW (04:27): the new broadcaster's feed
                // restarts its sequence at 0, and a still-active session would drop every
                // segment at or below the old feed's last sequence.
                captionSessions.end(String(streamId), { discard: true });
                captionCueRate.forget(String(streamId));
                captionsOut.stop(streamId);
            }
            room.broadcaster = ws;
            console.log(`[Broadcast] Broadcaster connected: stream ${streamId} (${user.username})`);
            this._startIngestHealth(streamId, room);
            // A studio that connects again says its light afresh within seconds: a black from its last connection never
            // outlives it (12-13: stream 3321 said black at 06:49 and never heard it was back).
            if (room._pictureBlack) this._notePictureLight(streamId, room, 'ok');
            room._pictureAt = 0;
            require('./stream-history').broadcasterBack(streamId).catch(() => {});
            this.emit('broadcaster-connected', { streamId, userId: user.id });

            // Notify existing viewers to re-negotiate
            for (const [viewerPeerId, viewerWs] of room.viewers) {
                this.safeSend(viewerWs, { type: 'broadcaster-ready', peerId: viewerPeerId });
            }

            // Drain any pending watchers that sent 'watch' while broadcaster was disconnected
            if (room._pendingWatchers && room._pendingWatchers.size > 0) {
                for (const pendingPeerId of room._pendingWatchers) {
                    if (room.viewers.has(pendingPeerId)) {
                        const viewerWs = room.viewers.get(pendingPeerId);
                        this.safeSend(viewerWs, { type: 'broadcaster-ready', peerId: pendingPeerId });
                    }
                }
                room._pendingWatchers.clear();
            }
        } else {
            room.viewers.set(peerId, ws);
            console.log(`[Broadcast] Viewer connected: stream ${streamId} (${peerId})`);

            // A viewer who joins while the desk has its curtain up sees nothing until it comes down.
            if (agentStream && Number(agentStream.curtain_up)) {
                try { require('./curtains').raise(streamId); } catch { /* the SFU may not have a room yet */ }
            }

            // If broadcaster is already connected, notify viewer
            if (room.broadcaster && room.broadcaster.readyState === WebSocket.OPEN) {
                this.safeSend(ws, { type: 'broadcaster-ready', peerId });
            }
            // Joining, or joining again after a dropped socket, hears both at once, either way (12-13: Maticus on the owner's
            // stream 3321 kept "shows only black" over a picture until he refreshed: his socket had missed "back", and a
            // join only ever said "paused" or "black", never that they had ended).
            this.safeSend(ws, { type: 'video-paused', paused: !!room._videoPaused });
            this.safeSend(ws, { type: 'picture-dark', black: !!room._pictureBlack, screen: !!room._pictureScreen });
        }

        // The welcome and the separate count (used by older players) must agree.
        const viewerCount = this._watchingViewers(room, streamId);
        this.safeSend(ws, {
            type: 'welcome',
            peerId,
            role,
            streamId,
            viewerCount,
            captions: !!(config.captions && config.captions.enabled),
            iceServers: this._getIceServers(),
        });

        this.broadcastViewerCount(streamId, ws, viewerCount);

        // Handle messages
        const onMessage = (data) => {
            ws._heardAt = Date.now();
            try {
                const msg = JSON.parse(data);
                this.handleMessage(ws, msg);
            } catch (err) {
                console.error('[Broadcast] Invalid message:', err.message);
            }
        };
        ws.off('message', keepEarly);
        ws.on('message', onMessage);

        ws.on('close', () => {
            this.handleDisconnect(ws);
        });

        ws.on('error', (err) => {
            console.error('[Broadcast] WS error:', err.message);
            this.handleDisconnect(ws);
        });

        // Then what it said while it was checked, after the welcome above.
        for (const data of early.splice(0)) onMessage(data);
    }

    /**
     * Whether a studio socket of `page` (pressed for: `take`) is refused because another page holds the stream (see
     * STUDIO_ELSEWHERE_CODE): false, 'elsewhere', or 'duel'. Nobody holding it, or a holder silent past the ping, is not
     * holding it.
     */
    _studioPageRefused(streamId, page, take) {
        const room = this.rooms.get(streamId);
        const holder = room && room.broadcaster;
        const info = holder && holder.readyState === WebSocket.OPEN && this.clients.get(holder);
        if (!info || Date.now() - (holder._heardAt || 0) > STUDIO_SILENT_MS) return false;
        const held = info.page || '';
        if (page && page === held) return false;
        const now = Date.now();
        const recent = (room._takeovers || []).filter((at) => now - at < STUDIO_DUEL_WINDOW_MS).length;
        if (recent > STUDIO_DUEL_TAKEOVERS && room._pressedPage && held === room._pressedPage && !take) {
            if (!room._duelSaidAt || now - room._duelSaidAt > STUDIO_DUEL_WINDOW_MS) {
                room._duelSaidAt = now;
                console.log(`[Broadcast] stream ${streamId}: two studio pages took the stream from each other ${recent} times in ${STUDIO_DUEL_WINDOW_MS / 1000} s; the page last pressed in keeps it`);
            }
            return 'duel';
        }
        return !!page && !take ? 'elsewhere' : false;
    }

    /**
     * The viewer sockets of this agent stream that `keep(admission)` does not keep are closed (4003) and their picture
     * stops now, not after the close handshake (agent-streams/viewers.js). Returns how many.
     */
    closeAgentViewers(managedStreamId, keep) {
        let closed = 0;
        for (const [ws, info] of [...this.clients]) {
            if (!info || info.role !== 'viewer' || !info.agent || info.agent.managedStreamId !== Number(managedStreamId)) continue;
            if (keep(info.agent.admission)) continue;
            closed++;
            try { ws.close(4003, 'View ticket required'); } catch { /* gone */ }
            this.handleDisconnect(ws);
        }
        return closed;
    }

    /**
     * A captions socket (role=captions): told welcome, then only caption-cue lines and pong. It joins no room, so it is
     * not counted, asks for no media and gets no ICE servers; a message other than ping is ignored.
     */
    _captionsSocket(ws, client, early, keepEarly) {
        ws.off('message', keepEarly);
        const onMessage = (data) => {
            ws._heardAt = Date.now();
            let msg = null;
            try { msg = JSON.parse(data); } catch { return; }
            if (msg && msg.type === 'ping') this.safeSend(ws, { type: 'pong', t: msg.t });
        };
        ws.on('message', onMessage);
        const gone = () => { if (this.clients.get(ws) === client) this.clients.delete(ws); };
        ws.on('close', gone);
        ws.on('error', gone);
        this.safeSend(ws, { type: 'welcome', peerId: client.peerId, role: 'captions', streamId: client.streamId });
        for (const data of early.splice(0)) onMessage(data);
    }

    /** The stream's captions ended (its switch off, the stream over): its captions sockets close, and do not ask again. */
    closeCaptionSockets(streamId, { code = CAPTIONS_OFF_CODE, reason = 'Captions off' } = {}) {
        let n = 0;
        for (const [ws, info] of [...this.clients]) {
            if (!info || info.role !== 'captions' || info.streamId !== Number(streamId)) continue;
            this.clients.delete(ws);
            try { ws.close(code, reason); } catch { /* gone */ }
            n++;
        }
        return n;
    }

    /** M30 step 4: one caption cue to every viewer socket of a stream. */
    /** A cue from the server caption engine. The studio gets every one (partial lines too, for
     *  its preview); viewers get finals only, the same as browser voices, whose studio relays
     *  only final cues (broadcast-studio.js). A cue with no `final` field is a final. */
    _forwardServerCaption(ws, room, streamId, cue) {
        if (!cue || room.broadcaster !== ws) return;
        this.safeSend(ws, { type: 'caption-cue', ...cue });
        if (cue.final !== false) this._relayCaption(streamId, cue);
    }

    /** A stream with no studio (OBS, an encoder: ai/encoder-captions.js) names its `owner` and when each line was said
     *  (`saidAtMs`, wall clock); a studio's cue is its broadcaster's, timed by captions-out.js. */
    _relayCaption(streamId, cue, { owner, saidAtMs } = {}) {
        for (const [ws, info] of this.clients) {
            if (info && info.streamId === streamId && (info.role === 'viewer' || info.role === 'captions')) {
                this.safeSend(ws, { type: 'caption-cue', ...cue });
            }
        }
        const room = this.rooms.get(streamId);
        const studio = room && room.broadcaster ? this.clients.get(room.broadcaster) : null;
        captionsOut.take(streamId, cue, { owner: owner != null ? owner : (studio && studio.user ? studio.user.id : null), saidAtMs });
    }

    handleMessage(ws, msg) {
        const client = this.clients.get(ws);
        if (!client) return;

        const room = this.rooms.get(client.streamId);
        if (!room) return;

        switch (msg.type) {
            case 'ping':
                // A page checks its socket after a network change (a half-open one still looks open to it).
                this.safeSend(ws, { type: 'pong', t: msg.t });
                break;
            case 'away':
                // The studio went to the background (true) or came back (false): a drop while away waits AWAY_GRACE_MS.
                if (client.role === 'broadcaster' && room.broadcaster === ws) {
                    room._awayAt = msg.away ? Date.now() : 0;
                    console.log(`[Broadcast] stream ${client.streamId}: the studio is ${msg.away ? 'in the background' : 'back'}`);
                }
                break;
            case 'watch':
                // Viewer requests to watch
                if (client.role === 'viewer') {
                    this._tryCreateSfuViewer(ws, client).then(handled => {
                        if (handled) return; // SFU viewer signaling started

                        if (room.broadcaster && room.broadcaster.readyState === WebSocket.OPEN) {
                            this._requestSfuProduceWarmup(room, client.streamId);
                            this._queueViewerForSfu(
                                room,
                                ws,
                                client,
                                'warming_up',
                                'The broadcaster is connected, but the live source is still publishing into the SFU.'
                            );
                            console.log(`[Broadcast] Viewer ${client.peerId} queued while SFU warm-up completes for stream ${client.streamId}`);
                        } else {
                            this._queueViewerForSfu(
                                room,
                                ws,
                                client,
                                'awaiting_broadcaster',
                                'This stream shows as live, but nobody is sending to it right now. It starts playing as soon as the streamer does.'
                            );
                            console.log(`[Broadcast] Viewer ${client.peerId} wants to watch stream ${client.streamId} but no broadcaster or SFU source is ready — queued as pending`);
                        }
                    }).catch(err => {
                        console.error(`[Broadcast] SFU viewer error for ${client.peerId}:`, err.message);
                        if (room.broadcaster && room.broadcaster.readyState === WebSocket.OPEN) {
                            this._requestSfuProduceWarmup(room, client.streamId);
                        }
                        this._queueViewerForSfu(
                            room,
                            ws,
                            client,
                            'sfu_error',
                            'The low-latency media path hit a setup error. The server will keep retrying in SFU-only mode.'
                        );
                    });
                }
                break;

            case 'stats':
                // Broadcaster reporting stats — relay to room or store
                if (client.role === 'broadcaster') {
                    // Could store stats, for now just track
                }
                break;

            case 'picture':
                // The broadcaster's studio says how much its camera sees (12-12, OVCapture.light; VOD 6908 was five
                // minutes of black and nobody was told). Viewers hear when the picture is all black, and when it is back.
                if (client.role === 'broadcaster') this._notePictureLight(client.streamId, room, msg.state, msg.screen);
                break;

            case 'shape':
                // The broadcaster's studio: the picture it sends changed size (a phone turned, WebRTC lowered the
                // resolution). Kept in the stream's history (stream-history.js) for seeks and the record.
                if (client.role === 'broadcaster') require('./stream-history').shape(client.streamId, msg.width, msg.height, { why: msg.why, kbps: msg.kbps });
                break;

            case 'caption-segment-stop': {
                // Captions toggled off (05:06): discard queued transcriptions for this
                // stream -- work already fed must not publish to viewers after Off.
                if (config.captions && config.captions.enabled && client.role === 'broadcaster' && room.broadcaster === ws) {
                    captionSessions.end(String(client.streamId), { discard: true });
                    captionCueRate.forget(String(client.streamId));
                    captionsOut.stop(client.streamId);
                }
                break;
            }

            case 'caption-segment': {
                // M30 step 3: PCM16 from the studio (the authenticated broadcaster socket only;
                // the stream key is the socket's own streamId, never a payload claim). Cues come
                // back on this socket; step 4 relays them to viewers.
                if (config.captions && config.captions.enabled && client.role === 'broadcaster' && room.broadcaster === ws && typeof msg.pcm16 === 'string' && msg.pcm16.length <= 200000) {
                    let pcm = null;
                    try { pcm = Buffer.from(msg.pcm16, 'base64'); } catch { pcm = null; }
                    if (pcm && pcm.length) {
                        // owner: the authenticated broadcaster, whose channel language the words are decoded in.
                        captionSessions.feed(String(client.streamId), { seq: msg.seq, t0_ms: msg.t0_ms, pcm16: pcm, owner: client.user && client.user.id },
                            // Ownership re-checked at forward time (04:36): a cue produced
                            // by the previous broadcaster's buffered work must not reach
                            // viewers (or the old socket) after replacement.
                            (cue) => this._forwardServerCaption(ws, room, client.streamId, cue));
                    }
                }
                break;
            }
            case 'caption-cue-out': {
                // M30 step 4: a browser-engine cue from the studio, relayed to viewers.
                // Broadcaster socket only, sanitized and rate-limited; the studio previews
                // its own words locally either way.
                if (config.captions && config.captions.enabled && client.role === 'broadcaster' && room.broadcaster === ws) {
                    const cue = sanitizeCue(msg.cue || msg);
                    if (cue && captionCueRate(String(client.streamId))) this._relayCaption(client.streamId, cue);
                }
                break;
            }
            case 'chat-tts':
                // TTS message from chat to broadcaster
                if (room.broadcaster && room.broadcaster.readyState === WebSocket.OPEN) {
                    this.safeSend(room.broadcaster, {
                        type: 'chat-tts',
                        text: msg.text,
                        username: msg.username,
                    });
                }
                break;

            // ── SFU Produce Signaling (for WebRTC → RTMP restreaming) ──
            case 'sfu-get-capabilities':
                if (client.role === 'broadcaster') {
                    console.log(`[SFU Signaling] stream ${client.streamId}: get-capabilities`);
                    this._handleSfuGetCapabilities(ws, client);   // floating-ok: the handler catches and reports its own errors (never rejects)
                }
                break;
            case 'sfu-create-transport':
                if (client.role === 'broadcaster') {
                    console.log(`[SFU Signaling] stream ${client.streamId}: create-transport`);
                    this._handleSfuCreateTransport(ws, client);   // floating-ok: the handler catches and reports its own errors (never rejects)
                }
                break;
            case 'sfu-connect-transport':
                if (client.role === 'broadcaster') {
                    console.log(`[SFU Signaling] stream ${client.streamId}: connect-transport`);
                    this._handleSfuConnectTransport(ws, client, msg);   // floating-ok: the handler catches and reports its own errors (never rejects)
                }
                break;
            case 'sfu-produce':
                if (client.role === 'broadcaster') {
                    console.log(`[SFU Signaling] stream ${client.streamId}: produce (${msg.kind})`);
                    this._handleSfuProduce(ws, client, msg);   // floating-ok: the handler catches and reports its own errors (never rejects)
                }
                break;
            case 'sfu-resume':
                // A media plane kept this studio's send transport through a Live restart: it takes it back with its key.
                if (client.role === 'broadcaster' && room.broadcaster === ws) this._handleSfuResume(ws, client, msg);
                break;
            case 'sfu-stop-produce':
                if (client.role === 'broadcaster') {
                    console.log(`[SFU Signaling] stream ${client.streamId}: stop-produce`);
                    this._handleSfuStopProduce(ws, client);
                }
                break;

            // Diagnostic: browser reports SFU produce outcome
            case 'sfu-produce-status':
                if (client.role === 'broadcaster') {
                    const status = msg.status || 'unknown';
                    const detail = msg.error || msg.detail || '';
                    console.log(`[SFU Signaling] stream ${client.streamId}: produce-status=${status}${detail ? ' — ' + detail : ''}`);
                }
                break;

            // The broadcaster replaced its video track (a camera flip): its encoder may be sending frames no
            // decoder can use until a keyframe arrives — ask every consumer of this producer for one (PLI).
            case 'sfu-track-replaced':
                if (client.role === 'broadcaster') {
                    console.log(`[SFU Signaling] stream ${client.streamId}: track replaced (${msg.kind || 'video'}) — asking viewers for a keyframe`);
                    this._handleSfuTrackReplaced(client, msg);
                }
                break;

            // ── SFU Viewer Signaling (mediasoup-client on viewer side) ──
            case 'sfu-viewer-create-transport':
                if (client.role === 'viewer') {
                    this._runSfuViewerSetup(ws, client, 'create-transport', () => this._handleSfuViewerCreateTransport(ws, client));
                }
                break;
            case 'sfu-viewer-connect-transport':
                if (client.role === 'viewer') {
                    this._runSfuViewerSetup(ws, client, 'connect-transport', () => this._handleSfuViewerConnectTransport(ws, client, msg));
                }
                break;
            case 'sfu-viewer-consume':
                if (client.role === 'viewer') {
                    this._runSfuViewerSetup(ws, client, 'consume', () => this._handleSfuViewerConsume(ws, client, msg));
                }
                break;

            // ── Viewer health (plan L23): telemetry, keyframe asks, transport restarts ──
            case 'sfu-viewer-resume':
                if (client.role === 'viewer') this._handleSfuViewerResume(ws, client, msg);
                break;
            case 'sfu-viewer-telemetry':
                if (client.role === 'viewer') this._handleSfuViewerTelemetry(ws, client, msg);
                break;
            case 'sfu-viewer-keyframe':
                if (client.role === 'viewer') {
                    this._handleSfuViewerKeyframe(ws, client).catch(err => {
                        console.warn(`[Broadcast] Keyframe ask failed for ${client.peerId}:`, err && err.message);
                    });
                }
                break;
            case 'sfu-viewer-restart':
                if (client.role === 'viewer') this._handleSfuViewerRestart(ws, client);
                break;
            // Why a viewer's set-up failed, as the player saw it (the server only knows how far it got).
            case 'sfu-viewer-setup':
                if (client.role === 'viewer') this._handleSfuViewerSetup(client, msg);
                break;

            default:
                break;
        }
    }

    /**
     * Every 5 s while a broadcaster is connected: what the SFU really receives (plan L23 R2), sent to that broadcaster
     * as ingest-health { video: { present, kbps, score }, audio: { present, kbps } }. The studio shows "No picture"
     * when its camera is on and the server gets none, instead of a sender-side "Good".
     */
    _startIngestHealth(streamId, room) {
        this._stopIngestHealth(room);
        const roomId = `stream-${streamId}`;
        let last = null;
        room._ingestTimer = setInterval(async () => {
            const ws = room.broadcaster;
            if (!ws || ws.readyState !== WebSocket.OPEN) return;
            let h;
            try { h = await webrtcSFU.ingestHealth(roomId); } catch { return; }
            const at = Date.now();
            const kbps = (kind) => {
                if (!last || !h[kind].present || !last[kind].present) return null;
                const bytes = h[kind].bytes - last[kind].bytes;
                return bytes >= 0 ? Math.round((bytes * 8) / Math.max(1, at - last.at)) : null;   // a new producer starts from 0
            };
            const report = {
                type: 'ingest-health',
                video: { present: h.video.present, kbps: kbps('video'), score: h.video.score },
                audio: { present: h.audio.present, kbps: kbps('audio') },
            };
            last = { at, video: h.video, audio: h.audio };
            this.safeSend(ws, report);
            this._notePicturePause(streamId, room, report);
            this._expirePictureLight(streamId, room);
        }, 5000);
        if (room._ingestTimer.unref) room._ingestTimer.unref();
    }

    /**
     * 12-11 (the owner on a phone: "freezes on first frame anytime I try and go live"): Android stops a browser tab's
     * camera while the streamer is in another app and keeps its microphone, so viewers sat on a frozen picture with sound
     * and no word why (streams 3293 and 3294: 18, 24 and 45 s at a time). Video that stops as sound flows on is a paused
     * picture: the players say so, and say when it is back.
     */
    _notePicturePause(streamId, room, report) {
        const vk = report.video.kbps;
        const ak = report.audio.kbps;
        if (vk == null) return;
        const paused = !!(report.video.present && vk < 1 && ak != null && ak > 0);
        if (paused === !!room._videoPaused) return;
        room._videoPaused = paused;
        console.log(`[Broadcast] stream ${streamId}: the picture ${paused ? 'paused (no video, the sound goes on)' : 'is back'}`);
        room.viewers.forEach((viewerWs) => this.safeSend(viewerWs, { type: 'video-paused', paused }));
    }

    /**
     * The camera or the screen share shows only black (the studio's OVCapture.light): players say so, and say when it is
     * back. `screen` says which of the two it is; a studio from before that field sends none, and what the room heard last
     * stands (12-18: a black screen share was announced to viewers as a camera).
     */
    _notePictureLight(streamId, room, state, screen) {
        if (!['black', 'dark', 'ok'].includes(state)) return;
        room._pictureAt = Date.now();
        const black = state === 'black';
        const scr = screen === undefined ? !!room._pictureScreen : screen === true;
        // Nothing new to say, unless what is black changed under a standing black (a camera swapped for a screen share).
        if (black === !!room._pictureBlack && !(black && scr !== !!room._pictureScreen)) return;
        room._pictureBlack = black;
        room._pictureScreen = scr;
        console.log(`[Broadcast] stream ${streamId}: the ${scr ? 'screen share' : 'camera'} ${black ? 'shows only black' : 'shows a picture again'}`);
        room.viewers.forEach((viewerWs) => this.safeSend(viewerWs, { type: 'picture-dark', black, screen: scr }));
    }

    /**
     * A black the studio stopped confirming ends (12-13): the studio says its light every 15 s, so one not heard for
     * PICTURE_STALE_MS is a studio that stopped watching or lost the change. Saying nothing beats saying black over a
     * picture.
     */
    _expirePictureLight(streamId, room, now = Date.now()) {
        if (!room || !room._pictureBlack || !room._pictureAt || now - room._pictureAt <= PICTURE_STALE_MS) return;
        console.log(`[Broadcast] stream ${streamId}: no word on the picture's light for ${Math.round((now - room._pictureAt) / 1000)} s, so not black any more`);
        this._notePictureLight(streamId, room, 'ok');
    }

    _stopIngestHealth(room) {
        if (room && room._ingestTimer) { clearInterval(room._ingestTimer); room._ingestTimer = null; }
    }

    handleDisconnect(ws) {
        const client = this.clients.get(ws);
        if (!client) return;
        if (client.role === 'captions') { this.clients.delete(ws); return; }   // no room, no media, no count

        if (client._sfuViewerCountTimer) { clearTimeout(client._sfuViewerCountTimer); client._sfuViewerCountTimer = null; }
        // From here its transport and consumers closing are part of leaving: the count is told once, below, not once each.
        client._sfuViewerLeaving = true;
        // A socket that was sent sfu-viewer-ready and never got a picture: one line, so the next pass can see how far it
        // got (77 of 482 viewer set-ups in the week to 12-17 left 7 to 12 s after the ready, in groups of four, without
        // ever connecting a transport or consuming).
        if (client.role === 'viewer' && client._sfuViewerReadyAt && !client._sfuViewerEverConsumed) {
            const age = ((Date.now() - client._sfuViewerReadyAt) / 1000).toFixed(1);
            console.log(`[Broadcast] Viewer left without a picture: stream ${client.streamId} (${client.peerId}) — ready sent ${age} s ago, transport ${client._sfuViewerCreatedAt ? 'created' : 'not created'}, ${client._sfuViewerConnectedAt ? 'connected' : client._sfuViewerAckedAt ? 'connect accepted, never finished' : 'never connected'}, nothing consumed`);
        }

        // The media worker's room can still exist after the websocket room is gone.
        if (client.role === 'viewer') this._cleanupSfuViewerTransport(client);
        const room = this.rooms.get(client.streamId);
        if (room) {
            room._missedViewerCounts?.delete(ws);
            if (client.role === 'broadcaster') {
                const wasCurrentBroadcaster = room.broadcaster === ws;
                if (wasCurrentBroadcaster) this._stopIngestHealth(room);
                // Only the current broadcaster's leave clears the slot: a replaced
                // socket's late close must not null the new feed's pointer.
                if (wasCurrentBroadcaster) room.broadcaster = null;
                room._sfuProduceRequestedAt = 0;
                console.log(`[Broadcast] Broadcaster disconnected: stream ${client.streamId}`);
                require('./stream-history').broadcasterLeft(client.streamId);
                // Only the CURRENT broadcaster's close retires the caption session: a
                // replaced socket's late close must not end the new feed's session.
                // A discard: a cue from this socket's feed reaches nobody once it is gone
                // (the forward below re-checks room.broadcaster === ws), so its queued and
                // partial windows are dropped instead of decoded on the live lane for no one.
                if (wasCurrentBroadcaster) {
                    captionSessions.end(String(client.streamId), { discard: true });
                    captionCueRate.forget(String(client.streamId));
                    captionsOut.stop(client.streamId);
                }

                // Start a grace timer — if the broadcaster doesn't come back, end the stream cleanly. A studio that said
                // it went to the background gets AWAY_GRACE_MS, any other drop RESUME_GRACE_MS.
                const graceMs = room._awayAt ? AWAY_GRACE_MS : RESUME_GRACE_MS;
                if (room._awayAt) console.log(`[Broadcast] stream ${client.streamId}: the studio is in the background — waiting ${Math.round(graceMs / 60000)} min`);
                if (room._disconnectTimer) clearTimeout(room._disconnectTimer);
                room._disconnectTimer = setTimeout(async () => {
                    // Check if broadcaster reconnected
                    const currentRoom = this.rooms.get(client.streamId);
                    if (currentRoom && !currentRoom.broadcaster) {
                        console.log(`[Broadcast] Broadcaster did not reconnect, ending stream ${client.streamId}`);
                        try {
                            await db.endStream(client.streamId, 'broadcaster_left');
                            require('./recorder').finalizeStream(client.streamId).catch((err) => {
                                console.warn(`[Broadcast] Failed to finalize VOD for stale stream ${client.streamId}:`, err.message);
                            });
                            // Everything that forwards this stream elsewhere must stop with it. This
                            // path (tab closed, laptop lid shut) used to end only the room, so
                            // ffmpeg restreams kept their outbound connections open and the
                            // platform stayed "live" showing nothing.
                            this._stopForwarders(client.streamId);
                            webrtcSFU.closeRoom(`stream-${client.streamId}`);
                        } catch (err) {
                            console.error('[Broadcast] Failed to end stale stream:', err.message);
                        }
                        // Notify all viewers
                        for (const [, vWs] of (currentRoom.viewers || new Map())) {
                            this.safeSend(vWs, { type: 'stream-ended' });
                        }
                    }
                }, graceMs);

                // Notify all viewers (they may get a reconnection): they wait as long as the server does.
                for (const [peerId, viewerWs] of room.viewers) {
                    this.safeSend(viewerWs, { type: 'broadcaster-disconnected', graceMs, away: !!room._awayAt });
                }
            } else {
                room.viewers.delete(client.peerId);
                if (room._pendingWatchers) room._pendingWatchers.delete(client.peerId);

                console.log(`[Broadcast] Viewer disconnected: stream ${client.streamId} (${client.peerId})`);
            }

            this.broadcastViewerCount(client.streamId);

            // Clean up empty room
            if (!room.broadcaster && room.viewers.size === 0) {
                this.rooms.delete(client.streamId);
            }
        }

        this.clients.delete(ws);
    }

    /**
     * Tell a stream's broadcaster something about their stream (its recording: 11-17, Maticus streamed 16 minutes not
     * knowing the server could not record). → whether it was sent (a WHIP or RTMP stream has no broadcaster socket).
     */
    notifyBroadcaster(streamId, msg) {
        const room = this.rooms.get(Number(streamId));
        if (!room?.broadcaster || room.broadcaster.readyState !== WebSocket.OPEN) return false;
        this.safeSend(room.broadcaster, msg);
        return true;
    }

    // Several transports, consumers or setup timers can change in the same event-loop turn.
    // Only their final room count matters. A direct join/leave recount supersedes queued work.
    _queueViewerCount(streamId) {
        const room = this.rooms.get(streamId);
        if (!room || room._viewerCountPending) return;
        room._viewerCountPending = setImmediate(() => {
            room._viewerCountPending = null;
            if (this.rooms.get(streamId) === room) this.broadcastViewerCount(streamId);
        });
    }

    _sendViewerCount(room, ws, msg) {
        if (!this.safeSend(ws, msg) && ws.readyState === WebSocket.OPEN) {
            (room._missedViewerCounts ||= new Set()).add(ws);
        } else {
            room._missedViewerCounts?.delete(ws);
        }
    }

    _retryViewerCount(room, ws) {
        // At most one pending count per live member; intermediate counts are never replayed.
        const peerId = this.clients.get(ws)?.peerId;
        if (ws.readyState !== WebSocket.OPEN || (room.broadcaster !== ws && room.viewers.get(peerId) !== ws)) {
            room._missedViewerCounts.delete(ws);
            return;
        }
        if (ws.bufferedAmount <= MAX_SEND_BACKPRESSURE) {
            this._sendViewerCount(room, ws, { type: 'viewer-count', count: room._lastViewerCount });
        }
    }

    broadcastViewerCount(streamId, joinedWs, knownCount) {
        const room = this.rooms.get(streamId);
        if (!room) return;
        if (room._viewerCountPending) {
            clearImmediate(room._viewerCountPending);
            room._viewerCountPending = null;
        }
        const count = knownCount ?? this._watchingViewers(room, streamId);
        const msg = { type: 'viewer-count', count };
        if (room._lastViewerCount === count) {
            for (const missed of room._missedViewerCounts || []) {
                if (missed !== joinedWs) this._retryViewerCount(room, missed);
            }
            if (joinedWs) this._sendViewerCount(room, joinedWs, msg);
            return;
        }
        room._lastViewerCount = count;
        if (room.broadcaster) this._sendViewerCount(room, room.broadcaster, msg);
        for (const [, viewerWs] of room.viewers) this._sendViewerCount(room, viewerWs, msg);
    }

    safeSend(ws, data) {
        try {
            if (ws.readyState !== WebSocket.OPEN) {
                // Don't log — disconnect handlers already log this
                return false;
            }
            if (ws.bufferedAmount > MAX_SEND_BACKPRESSURE) {
                const client = this.clients.get(ws);
                console.warn(`[Broadcast] Dropping ${data?.type || 'unknown'} message — backpressure ${ws.bufferedAmount} bytes (${client?.role || '?'} ${client?.peerId || '?'} stream ${client?.streamId || '?'})`);
                return false;
            }
            ws.send(JSON.stringify(data));
            return true;
        } catch (err) {
            const client = this.clients.get(ws);
            console.warn(`[Broadcast] safeSend error for ${data?.type || 'unknown'}: ${err.message} (${client?.role || '?'} ${client?.peerId || '?'})`);
            return false;
        }
    }

    getViewerCount(streamId) {
        const room = this.rooms.get(streamId);
        return room ? this._watchingViewers(room, streamId) : this._heldViewers(streamId);
    }

    /** A held player's watching changed (webrtc-sfu 'held-changed', 'held-released'): the room's count is sent again. */
    _onHeldCountChanged({ roomId, role } = {}) {
        const m = role === 'viewer' && /^stream-(\d+)$/.exec(String(roomId || ''));
        if (m) this._queueViewerCount(Number(m[1]));
    }

    /** Players still watching over a media plane while Live restarts, whose pages have not taken their transports back yet. */
    _heldViewers(streamId) {
        try { return Number(webrtcSFU.heldViewers(`stream-${streamId}`)) || 0; } catch { return 0; }
    }

    /**
     * How many of a room's viewer sockets are watching. A socket that was sent sfu-viewer-ready is watching while its
     * SFU transport is really up and carries an open consumer; one that never went through SFU setup is counted as
     * before (a stream whose picture does not come through the SFU has no transport to look at, and a socket that has
     * not asked to watch yet is not known either way). Counting every open socket made four sockets that never
     * connected a transport look like four viewers for the 7 to 12 s they stayed (77 of 482 viewer set-ups in the week
     * to 2026-12-17).
     */
    _watchingViewers(room, streamId) {
        let n = 0, onSfu = 0;
        for (const [, viewerWs] of room.viewers) {
            const client = this.clients.get(viewerWs);
            if (!client || !client._sfuViewerReadyAt) { n++; continue; }
            if (this._sfuViewerWatching(client)) { n++; onSfu++; }
        }
        // After a restart on a media plane (docs/media-plane.md) the players held for their pages still watch: the count
        // has them from the first moment, not 0 until each page is back. A page that joined but has not taken its
        // transport back yet is one of them, so it is not counted twice: the larger of the sockets and held + watching.
        const held = streamId == null ? 0 : this._heldViewers(streamId);
        return held ? Math.max(n, held + onSfu) : n;
    }

    /**
     * Is this viewer watching the picture? The server's own record: its SFU transport is not closed, its DTLS is
     * connected and its ICE is connected or completed, and an open consumer sits on that transport. Answering the
     * viewer's transport.connect() proves none of that (the handshake goes on after the answer), and a connected
     * transport whose consume failed carries no picture.
     */
    _sfuViewerWatching(client) {
        const transport = this._sfuViewerTransport(client);
        if (!transport || transport.closed || transport.dtlsState !== 'connected') return false;
        if (transport.iceState !== 'connected' && transport.iceState !== 'completed') return false;
        const room = webrtcSFU.rooms?.get(client._sfuViewerRoomId);
        // A room-wide scan per viewer makes a recount quadratic. Resolve only this viewer's IDs;
        // a late consume after a rewatch must still match its current peer and transport.
        for (const id of client._sfuViewerConsumerIds || []) {
            const entry = room?.consumers?.get(id);
            const consumer = entry?.consumer;
            if (consumer && !consumer.closed && entry.peerId === client.peerId && entry.transportId === client._sfuViewerTransportId) return true;
        }
        return false;
    }

    /** This viewer's SFU transport, as the SFU room holds it (null when it has none). */
    _sfuViewerTransport(client) {
        if (!client._sfuViewerTransportId || !client._sfuViewerRoomId) return null;
        const room = webrtcSFU.rooms?.get(client._sfuViewerRoomId);
        if (client._sfuViewerRoom && room !== client._sfuViewerRoom) return null;
        return room?.transports?.get(`${client.peerId}-${client._sfuViewerTransportId}`) || null;
    }

    /**
     * Something a viewer's watching depends on changed: its transport's DTLS or ICE state, the transport closing, a
     * consumer made or closed. Once it is watching, coalesce changes by the end of this turn. While it is still
     * setting up, hold its last announced count so a real viewer joining does not make it dip. Reconcile when
     * the grace ends; only a change in the announced room total goes to existing sockets.
     */
    _viewerCountChanged(ws, client) {
        if (this.clients.get(ws) !== client || client._sfuViewerLeaving) return;   // it is leaving: its disconnect tells the count, once
        const watching = this._sfuViewerWatching(client);
        if (client._sfuViewerCountTimer) {
            if (!watching) return;                                      // still inside its set-up grace
            clearTimeout(client._sfuViewerCountTimer);
            client._sfuViewerCountTimer = null;
        }
        if (client._sfuCountObserved === watching) return;
        client._sfuCountObserved = watching;
        this._queueViewerCount(client.streamId);
    }

    /** Follow what a viewer's transport really does: for the count, and for the line a set-up that never got a picture leaves. */
    _followViewerTransport(ws, client, transport) {
        const onState = () => {
            if (transport.dtlsState === 'connected' && !client._sfuViewerConnectedAt) {
                client._sfuViewerConnectedAt = Date.now();
                const took = client._sfuViewerAckedAt ? `, ${Date.now() - client._sfuViewerAckedAt} ms after the connect was accepted` : '';
                console.log(`[Broadcast] SFU viewer ${client.peerId} transport up for stream ${client.streamId} (ICE ${transport.iceState}, DTLS connected${took})`);
            }
            this._viewerCountChanged(ws, client);
        };
        transport.on('dtlsstatechange', onState);
        transport.on('icestatechange', onState);
        const onClose = () => {
            if (transport.off) { transport.off('dtlsstatechange', onState); transport.off('icestatechange', onState); }
            this._viewerCountChanged(ws, client);
        };
        // mediasoup's transport says it is gone on its observer; a plain emitter says 'transportclose'.
        if (transport.observer?.once) transport.observer.once('close', onClose);
        else if (transport.once) transport.once('transportclose', onClose);
    }

    /** Follow a consumer of a viewer's to its end, whichever way it ends (closed here, its transport closed, its producer closed). */
    _followViewerConsumer(ws, client, consumer) {
        const changed = () => this._viewerCountChanged(ws, client);
        if (consumer.observer?.once) { consumer.observer.once('close', changed); return; }
        for (const event of ['close', 'transportclose', 'producerclose']) if (consumer.once) consumer.once(event, changed);
    }

    /**
     * A viewer just sent sfu-viewer-ready is still counted, so a real viewer joining does not make the number dip while
     * its transport connects. Its transport's connect answer is not the end of that, so the count is not told then; if
     * it is still not watching a moment later, the count is told without it.
     */
    _scheduleViewerCountAfterSetup(ws, client) {
        if (client._sfuViewerCountTimer) clearTimeout(client._sfuViewerCountTimer);
        client._sfuCountObserved = undefined;                            // fresh setup, including after a rewatch
        const timer = setTimeout(() => {
            client._sfuViewerCountTimer = null;
            this._viewerCountChanged(ws, client);
        }, VIEWER_SETUP_GRACE_MS);
        if (timer.unref) timer.unref();
        client._sfuViewerCountTimer = timer;
    }

    // ── SFU Produce Signaling (for WebRTC → RTMP restreaming) ────

    /**
     * Signal the broadcaster to start producing into the Mediasoup SFU.
     * Called by the restream manager when a WebRTC restream is requested.
     * @param {number} streamId
     * @returns {boolean} true if signal was sent
     */
    requestSfuProduce(streamId) {
        const room = this.rooms.get(streamId);
        if (!room?.broadcaster || room.broadcaster.readyState !== WebSocket.OPEN) return false;
        this.safeSend(room.broadcaster, { type: 'sfu-produce-request' });
        return true;
    }

    /**
     * Check if a broadcaster is connected for a stream.
     * @param {number} streamId
     * @returns {boolean}
     */
    isBroadcasterConnected(streamId) {
        const room = this.rooms.get(streamId);
        return !!(room?.broadcaster && room.broadcaster.readyState === WebSocket.OPEN);
    }

    async _handleSfuGetCapabilities(ws, client) {
        try {
            const roomId = `stream-${client.streamId}`;
            const caps = await webrtcSFU.getRouterCapabilities(roomId);
            this.safeSend(ws, { type: 'sfu-capabilities', rtpCapabilities: caps });
        } catch (err) {
            console.error('[Broadcast] SFU get-capabilities error:', err.message);
            this.safeSend(ws, { type: 'sfu-error', error: err.message });
        }
    }

    async _handleSfuCreateTransport(ws, client) {
        try {
            const roomId = `stream-${client.streamId}`;
            // On a media plane the transport outlives Live, and only this page's key takes it back (docs/media-plane.md).
            const hold = webrtcSFU.holdTag('studio', roomId);
            const transport = await webrtcSFU.createTransport(roomId, `sfu-${client.peerId}`, hold ? { appData: hold.appData } : {});
            const iceServers = this._getIceServers();
            console.log(`[Broadcast] SFU create transport for ${client.peerId} using ${iceServers.length} ICE server(s)`);
            this.safeSend(ws, { type: 'sfu-transport-created', ...transport, iceServers, ...(hold ? { resumeKey: hold.key } : {}) });
        } catch (err) {
            console.error('[Broadcast] SFU create-transport error:', err.message);
            this.safeSend(ws, { type: 'sfu-error', error: err.message });
        }
    }

    async _handleSfuConnectTransport(ws, client, msg) {
        try {
            const roomId = `stream-${client.streamId}`;
            await webrtcSFU.connectTransport(
                roomId, `sfu-${client.peerId}`, msg.transportId, msg.dtlsParameters
            );
            this.safeSend(ws, { type: 'sfu-transport-connected', transportId: msg.transportId });
        } catch (err) {
            console.error('[Broadcast] SFU connect-transport error:', err.message);
            this.safeSend(ws, { type: 'sfu-error', error: err.message });
        }
    }

    async _handleSfuProduce(ws, client, msg) {
        try {
            const roomId = `stream-${client.streamId}`;
            const result = await webrtcSFU.produce(
                roomId, `sfu-${client.peerId}`, msg.transportId, msg.kind, msg.rtpParameters
            );
            // First picture or sound from this producer: the stream is a stream (streams.media_seen_at, migration 0058).
            const made = webrtcSFU.rooms.get(roomId)?.producers.get(result.id);
            if (made) require('./first-media').watchSfuProducer(roomId, made.producer);
            this.safeSend(ws, { type: 'sfu-produced', id: result.id, kind: msg.kind });
            client._sfuReproduceTries = 0;   // producing again: the next loss starts its backoff from 3 s
            // Record from the first picture or sound (recorder.startOnProduce), not from the next 45 s reconcile.
            require('./recorder').startOnProduce(client.streamId).catch(() => {});

            // Promote to streamer role on first real feed ingest
            if (client.userId) {
                await db.ensureStreamerRoleOnFeed(client.userId);
            }
        } catch (err) {
            console.error('[Broadcast] SFU produce error:', err.message);
            this.safeSend(ws, { type: 'sfu-error', error: err.message });
        }
    }

    /**
     * After a Live restart on a media plane, the studio's socket is new and its send transport and producers are still
     * in the plane: with its key the page takes them back and goes on sending, with the same producers (no new produce,
     * so viewers stay on them). Anything else is answered ok: false, and the page produces again as today.
     */
    _handleSfuResume(ws, client, msg) {
        const roomId = `stream-${client.streamId}`;
        const got = webrtcSFU.claimTransport(roomId, msg.transportId, msg.key, 'studio', `sfu-${client.peerId}`);
        if (!got) return this.safeSend(ws, { type: 'sfu-resumed', ok: false });
        // A send transport with no producer left sends nothing: let it go and say no, so the page produces again at once
        // (as the player's viewer transport with no consumer, below).
        if (!got.producers.length) {
            webrtcSFU.closeTransport(roomId, `sfu-${client.peerId}`, got.transport.id);
            return this.safeSend(ws, { type: 'sfu-resumed', ok: false });
        }
        console.log(`[Broadcast] stream ${client.streamId}: the studio took its send transport ${got.transport.id} back (${got.producers.length} producer(s))`);
        this.safeSend(ws, { type: 'sfu-resumed', ok: true, transportId: got.transport.id, producers: got.producers.map((p) => ({ id: p.id, kind: p.kind })) });
        this._notifyPendingWatchers(client.streamId);
    }

    /**
     * The same for a viewer of the site's player: its receive transport and consumers become this socket's, so it is
     * counted once, as before the restart, and its picture never stopped. Not held or not its key: ok: false, and the
     * player watches again as today.
     */
    _handleSfuViewerResume(ws, client, msg) {
        const roomId = `stream-${client.streamId}`;
        const got = !client._sfuViewerTransportId && !client._sfuViewerCreating
            && webrtcSFU.claimTransport(roomId, msg.transportId, msg.key, 'viewer', client.peerId);
        if (!got) return this.safeSend(ws, { type: 'sfu-viewer-resumed', ok: false });
        // A transport with no consumer left (its producer went while Live was away) shows nothing: let it go and say no,
        // so the player watches again at once instead of a black picture until its health check notices (about 10 s).
        if (!got.consumers.length) {
            webrtcSFU.closeTransport(roomId, client.peerId, got.transport.id);
            return this.safeSend(ws, { type: 'sfu-viewer-resumed', ok: false });
        }
        const now = Date.now();
        Object.assign(client, {
            _sfuViewerTransportId: got.transport.id, _sfuViewerRoomId: roomId, _sfuViewerRoom: webrtcSFU.rooms.get(roomId),
            _sfuViewerConsumerIds: got.consumers.map((c) => c.id), _sfuViewerHadConsumers: got.consumers.length > 0,
            _sfuViewerEverConsumed: true, _sfuViewerReadyAt: now, _sfuViewerCreatedAt: now, _sfuViewerConnectedAt: now, _sfuCountObserved: undefined,
        });
        this._followViewerTransport(ws, client, got.transport);
        for (const consumer of got.consumers) this._followViewerConsumer(ws, client, consumer);
        this._viewerCountChanged(ws, client);
        console.log(`[Broadcast] Viewer ${client.peerId} took its transport ${got.transport.id} back for stream ${client.streamId} (${got.consumers.length} consumer(s))`);
        this.safeSend(ws, { type: 'sfu-viewer-resumed', ok: true, transportId: got.transport.id, consumers: got.consumers.map((c) => c.id) });
    }

    /**
     * A camera flip replaced the broadcaster's video track (12-17, stream 3407: viewers froze for 34 s because
     * the phone's encoder kept sending frames built on the old camera's picture and nobody asked for a keyframe).
     * Ask every video consumer of this broadcaster's producer for one (mediasoup PLIs the producer), now and
     * once more past the 2 s keyFrameRequestDelay throttle — a PLI just before the flip would otherwise swallow
     * the first ask. Audio, other peers' producers and closed consumers are never asked.
     */
    _handleSfuTrackReplaced(client, msg) {
        if (!msg || msg.kind === 'audio') return;
        const room = webrtcSFU.rooms?.get(`stream-${client.streamId}`);
        if (!room) return;
        const peerId = `sfu-${client.peerId}`;
        const producerIds = new Set();
        for (const [id, entry] of room.producers) {
            if (entry.peerId === peerId && entry.producer.kind === 'video' && !entry.producer.closed) producerIds.add(id);
        }
        if (!producerIds.size) return;
        const ask = () => {
            for (const { consumer } of room.consumers.values()) {
                if (consumer.closed || consumer.kind !== 'video' || !producerIds.has(consumer.producerId)) continue;
                consumer.requestKeyFrame().catch(() => {});
            }
        };
        ask();
        const t = setTimeout(ask, 2500);
        if (t.unref) t.unref();
    }

    _handleSfuStopProduce(ws, client) {
        // Close the SFU room producers for this broadcaster
        // The room itself stays open — PlainTransport consumers will detect producer close
        const roomId = `stream-${client.streamId}`;
        const room = webrtcSFU.rooms?.get(roomId);
        if (!room) return;

        const peerId = `sfu-${client.peerId}`;
        const toRemove = [];
        for (const [id, { producer, peerId: pid }] of room.producers) {
            if (pid === peerId) {
                try { producer.close(); } catch {}
                toRemove.push(id);
            }
        }
        for (const id of toRemove) room.producers.delete(id);
        if (toRemove.length) console.log(`[Broadcast] SFU: Closed ${toRemove.length} producer(s) for ${peerId}`);
        this._scheduleSfuReproduce(ws, client);
    }

    /**
     * A broadcaster that stopped producing but is still connected is asked to produce again. The page stops when its
     * send transport fails (a phone moving from mobile data to Wi-Fi) and, before 12-16, only produced again after a
     * whole signaling reconnect: stream 3407 (2026-12-17 03:57) kept its socket, never produced again, and its viewers
     * saw "source unavailable" until the streamer reloaded. The page ignores a request while it is producing, so a
     * stop that is part of its own restart costs one "already-producing" reply. Backoff 3 s, 6 s, … 30 s; a produce
     * resets it.
     */
    _scheduleSfuReproduce(ws, client) {
        const tries = client._sfuReproduceTries = (client._sfuReproduceTries || 0) + 1;
        const delay = Math.min(3000 * 2 ** (tries - 1), 30000);
        if (client._sfuReproduceTimer) clearTimeout(client._sfuReproduceTimer);
        client._sfuReproduceTimer = setTimeout(() => {
            client._sfuReproduceTimer = null;
            const room = this.rooms.get(client.streamId);
            if (!room || room.broadcaster !== ws || ws.readyState !== WebSocket.OPEN) return;
            if (this._broadcasterProducing(client)) return;
            console.log(`[Broadcast] stream ${client.streamId}: the broadcaster stopped producing and is still connected — asking it to produce again (try ${tries})`);
            this.safeSend(ws, { type: 'sfu-produce-request' });
        }, delay);
        if (client._sfuReproduceTimer.unref) client._sfuReproduceTimer.unref();
    }

    /** Does this broadcaster have a producer whose transport is up (ICE connected or completed, DTLS connected)? */
    _broadcasterProducing(client) {
        const peerId = `sfu-${client.peerId}`;
        return webrtcSFU.getProducers(`stream-${client.streamId}`).some((p) => p.peerId === peerId
            && p.dtlsState === 'connected' && (p.iceState === 'connected' || p.iceState === 'completed'));
    }

    /**
     * Viewers found only dead producers: if the stream's browser broadcaster is connected and has none that work, ask it
     * to produce again (once a backoff step, not on every viewer's retry). Covers a page whose "stop producing" never
     * arrived, as well as producers left from a socket that was replaced (stream 3407 kept two from 03:47 all evening).
     */
    _askStaleBroadcaster(streamId) {
        const room = this.rooms.get(streamId);
        const bws = room && room.broadcaster;
        const b = bws && this.clients.get(bws);
        if (!b || b.role !== 'broadcaster' || bws.readyState !== WebSocket.OPEN || b._sfuReproduceTimer) return;
        if (this._broadcasterProducing(b)) return;
        this._scheduleSfuReproduce(bws, b);
    }

    /**
     * A studio's send transport lost its connection (ICE disconnected or failed). A short grace first — a phone
     * changing networks is "disconnected" for a moment — then, while it is still down: the viewers watching its
     * producers are told (their picture cannot move), the studio is asked to produce again, and the transport is
     * closed after a longer grace so the room holds only live producers. Coming back up cancels all of it.
     */
    _onStudioSendTransportDown(streamId, peerId, transportId, iceState) {
        if (!this._sendTransportDowns) this._sendTransportDowns = new Map();
        const key = `${streamId}:${peerId}:${transportId}`;
        if (this._sendTransportDowns.has(key)) return;
        const entry = { tell: null, close: null };
        this._sendTransportDowns.set(key, entry);
        // "failed" never comes back by itself: nothing to wait for.
        const tellMs = iceState === 'failed' ? 0 : SFU_SEND_DOWN_TELL_MS;
        entry.tell = setTimeout(() => {
            entry.tell = null;
            const state = webrtcSFU.transportState(`stream-${streamId}`, peerId, transportId);
            if (!state || state.closed || state.iceState === 'connected' || state.iceState === 'completed') {
                this._cancelStudioSendTransportDown(streamId, peerId, transportId);
                return;
            }
            const told = this._tellViewersSendTransportDown(streamId, peerId, transportId);
            this._askStaleBroadcaster(streamId);
            console.log(`[Broadcast] Stream ${streamId}: the studio's send transport is ${state.iceState} — ${told} viewer(s) on it told, asking the studio to produce again, closing it in ${Math.round((SFU_SEND_DOWN_CLOSE_MS - tellMs) / 1000)} s if it stays down`);
        }, tellMs);
        entry.close = setTimeout(() => {
            this._sendTransportDowns.delete(key);
            const state = webrtcSFU.transportState(`stream-${streamId}`, peerId, transportId);
            if (!state || state.closed || state.iceState === 'connected' || state.iceState === 'completed') return;
            const closed = webrtcSFU.closeTransport(`stream-${streamId}`, peerId, transportId);
            if (closed >= 0) console.log(`[Broadcast] Stream ${streamId}: a studio send transport stayed down for ${SFU_SEND_DOWN_CLOSE_MS / 1000} s — closed it and its ${closed} producer(s)`);
        }, SFU_SEND_DOWN_CLOSE_MS);
        if (entry.tell.unref) entry.tell.unref();
        if (entry.close.unref) entry.close.unref();
    }

    /** A send transport that was down came back up (or is gone): nothing left to tell, ask or close. */
    _cancelStudioSendTransportDown(streamId, peerId, transportId) {
        const key = `${streamId}:${peerId}:${transportId}`;
        const entry = this._sendTransportDowns && this._sendTransportDowns.get(key);
        if (!entry) return;
        if (entry.tell) clearTimeout(entry.tell);
        if (entry.close) clearTimeout(entry.close);
        this._sendTransportDowns.delete(key);
    }

    /**
     * Tell the viewers watching a studio send transport's producers that it went down. A viewer with a healthy
     * producer of the kind it lost is asked to watch again (sfu-source-moved); one whose picture has none is told the
     * source is gone (sfu-source-unavailable) instead of sitting on a frozen frame until its own timers run — a page
     * behind another app runs none. A viewer that lost only its sound, with no sound to move to, is not told: "source
     * unavailable" over a moving picture would be a lie (the sweep when a producer is added moves it). Returns how
     * many were told.
     */
    _tellViewersSendTransportDown(streamId, peerId, transportId) {
        const roomId = `stream-${streamId}`;
        const room = webrtcSFU.rooms?.get(roomId);
        if (!room) return 0;
        const all = webrtcSFU.getProducers(roomId);
        const onIt = new Set(all.filter((p) => p.peerId === peerId && p.transportId === transportId).map((p) => p.id));
        if (!onIt.size) return 0;
        const up = (p) => !p.paused && p.dtlsState === 'connected' && (p.iceState === 'connected' || p.iceState === 'completed');
        const healthy = (kind) => all.some((p) => p.kind === kind && !onIt.has(p.id) && up(p));
        const now = Date.now();
        let told = 0;
        for (const [viewerWs, client] of this.clients) {
            if (client.role !== 'viewer' || client.streamId !== streamId || !client._sfuViewerTransportId || client._sfuViewerRoomId !== roomId) continue;
            const kinds = (client._sfuViewerConsumerIds || []).map((cid) => room.consumers.get(cid)?.consumer)
                .filter((c) => c && !c.closed && onIt.has(c.producerId)).map((c) => c.kind);
            if (!kinds.length) continue;
            // Two transports going down seconds apart (stream 3408) are one event for the viewer.
            if (client._lastSendDownToldAt && now - client._lastSendDownToldAt < 3000) continue;
            const kind = kinds.includes('video') ? 'video' : 'audio';
            if (kind === 'audio' && !healthy('audio')) continue;
            client._lastSendDownToldAt = now;
            if (healthy(kind)) this.safeSend(viewerWs, { type: 'sfu-source-moved' });
            else this.safeSend(viewerWs, { type: 'sfu-source-unavailable', reason: 'ingest_down' });
            told++;
        }
        return told;
    }

    // ── SFU Viewer Path (mediasoup-client signaling) ──────────
    /**
     * Is this viewer consuming something other than the stream's current producers (findProducerByKind: the newest
     * transport whose ICE is up)? True when a consumer's producer is not the current one of its kind, a kind the
     * stream now has (audio arriving later) is missing, or every consumer it had has been closed and the stream has a
     * producer to give it.
     */
    _viewerOnStaleProducers(client) {
        const room = client._sfuViewerRoomId && webrtcSFU.rooms?.get(client._sfuViewerRoomId);
        if (!room) return false;
        const consumed = new Map();
        for (const cid of client._sfuViewerConsumerIds || []) {
            const c = room.consumers.get(cid)?.consumer;
            if (c && !c.closed) consumed.set(c.kind, c.producerId);
        }
        if (!consumed.size) {
            // Nothing live. Either the viewer has a transport and is still setting its consumers up (nothing to do), or
            // every consumer it had was closed when their producer went: a viewer left on a dead producer, which is exactly
            // the one that must watch again. Until 2026-12-17 this read as "not stale", so it was never moved (stream 3407).
            if (!client._sfuViewerHadConsumers) return false;
            return ['video', 'audio'].some((kind) => !!webrtcSFU.findProducerByKind(client._sfuViewerRoomId, kind));
        }
        for (const kind of ['video', 'audio']) {
            const cur = webrtcSFU.findProducerByKind(client._sfuViewerRoomId, kind);
            if (cur && consumed.get(kind) !== cur.id) return true;
        }
        return false;
    }

    /** Ask every viewer of a stream that is on stale producers to watch again (it then gets the current ones). */
    _moveViewersToCurrent(streamId) {
        let moved = 0;
        for (const [viewerWs, client] of this.clients) {
            if (client.streamId !== streamId || client.role !== 'viewer' || !client._sfuViewerTransportId) continue;
            if (!this._viewerOnStaleProducers(client)) continue;
            this.safeSend(viewerWs, { type: 'sfu-source-moved' });
            moved++;
        }
        if (moved) console.log(`[Broadcast] Stream ${streamId}: ${moved} viewer(s) on an old producer asked to watch the current one`);
    }

    /**
     * Check if SFU producers exist and notify viewer to start mediasoup-client flow.
     * Returns true if an sfu-viewer-ready was sent.
     */
    async _tryCreateSfuViewer(ws, client) {
        const roomId = `stream-${client.streamId}`;
        // Keep a fresh create, but do not suppress ordinary re-watches after their setup times out.
        const pending = client._sfuViewerCreating;
        if (pending) {
            if (pending.room === webrtcSFU.rooms?.get(roomId) &&
                performance.now() - pending.startedAt < VIEWER_CREATE_LEASE_MS) return true;
            this._cleanupSfuViewerTransport(client);
        }
        if (!whipHandler.hasSfuProducers(client.streamId)) return false;

        // If viewer already has a DTLS-connected transport, do not tear it down.
        // A re-watch at this point was almost certainly triggered by the client-side stall
        // timer firing before the first keyframe arrived — NOT by a real transport failure.
        // Instead, nudge the producer with a keyframe request to unstick the decoder.
        if (client._sfuViewerTransportId && client._sfuViewerRoomId) {
            const existingRoom = webrtcSFU.rooms?.get(client._sfuViewerRoomId);
            if (existingRoom) {
                const tKey = `${client.peerId}-${client._sfuViewerTransportId}`;
                const existingTransport = existingRoom.transports.get(tKey);
                if (existingTransport && !existingTransport.closed && existingTransport.dtlsState === 'connected') {
                    const activeConsumerIds = (client._sfuViewerConsumerIds || []).filter(cid => {
                        const entry = existingRoom.consumers.get(cid);
                        return entry?.consumer && !entry.consumer.closed;
                    });

                    if (activeConsumerIds.length > 0 && this._viewerOnStaleProducers(client)) {
                        // Alive, but on producers the broadcaster left behind (a reconnect): a keyframe nudge would ask
                        // the dead producer again. A fresh consume of the current ones below.
                        console.log(`[Broadcast] Viewer ${client.peerId} re-watch on an old producer — moving it to the current ones`);
                        this._cleanupSfuViewerTransport(client);
                    } else if (activeConsumerIds.length > 0) {
                        // Consumers are alive — nudge with keyframe and ack the client so
                        // startWatchOfferTimeout doesn't fire and loop.
                        // Throttle: a looping client (or many viewers re-watching at once) must
                        // not turn into a keyframe storm on the broadcaster's encoder — every
                        // PLI forces a large I-frame and tanks quality for EVERY viewer.
                        const nowMs = Date.now();
                        const throttled = client._lastKeyframeNudgeAt && (nowMs - client._lastKeyframeNudgeAt) < 2000;
                        client._rewatchNudges = (client._rewatchNudges || 0) + 1;
                        console.log(`[Broadcast] Viewer ${client.peerId} re-watch with connected SFU transport ${client._sfuViewerTransportId} (${activeConsumerIds.length} consumers) — ${throttled ? 'keyframe nudge throttled' : 'requesting keyframe'}${client._rewatchNudges > 10 ? ` (${client._rewatchNudges} re-watches this session — client likely looping)` : ''}`);
                        if (throttled) { this.safeSend(ws, { type: 'sfu-keyframe-requested' }); return true; }
                        client._lastKeyframeNudgeAt = nowMs;
                        for (const cid of activeConsumerIds) {
                            const entry = existingRoom.consumers.get(cid);
                            if (entry?.consumer && entry.consumer.kind === 'video') {
                                entry.consumer.requestKeyFrame().catch(err => {
                                    console.warn(`[Broadcast] Keyframe re-request failed for consumer ${cid}:`, err.message);
                                });
                            }
                        }
                        this.safeSend(ws, { type: 'sfu-keyframe-requested' });
                        return true; // handled — viewer session is still alive
                    }

                    // Transport is connected but no consumers — the client's consume setup
                    // failed (e.g. Firefox codec negotiation). Reset so a fresh transport
                    // and sfu-viewer-ready are sent on the fall-through path below.
                    console.log(`[Broadcast] Viewer ${client.peerId} re-watch: connected transport but no active consumers — resetting for fresh consume`);
                    this._cleanupSfuViewerTransport(client);
                }
            }
        }

        // Clean up previous SFU viewer transport (e.g. on re-watch after real transport failure)
        // when the expired-create path above did not already do so.
        if (!pending) this._cleanupSfuViewerTransport(client);

        // Get router capabilities and producer list
        const caps = await webrtcSFU.getRouterCapabilities(roomId);
        const allProducers = webrtcSFU.getProducers(roomId);
        if (!caps || !allProducers || allProducers.length === 0) return false;

        // Filter to only producers whose backing transport is connected
        // (producers on a transport that never completed ICE/DTLS have no RTP data)
        const liveProducers = allProducers.filter(p => {
            if (p.paused) {
                console.log(`[Broadcast] Skipping paused producer ${p.id} (${p.kind}) for viewer ${client.peerId}`);
                return false;
            }
            if (p.dtlsState !== 'connected') {
                console.log(`[Broadcast] Skipping producer ${p.id} (${p.kind}) — DTLS: ${p.dtlsState}, ICE: ${p.iceState} (not connected)`);
                return false;
            }
            // Also require ICE to be in a healthy state — DTLS is application-layer and stays
            // 'connected' even after ICE drops, but no RTP flows without ICE connectivity.
            if (p.iceState !== 'connected' && p.iceState !== 'completed') {
                console.log(`[Broadcast] Skipping producer ${p.id} (${p.kind}) — ICE state unhealthy: ${p.iceState} (DTLS: ${p.dtlsState})`);
                return false;
            }
            return true;
        });

        if (liveProducers.length === 0) {
            if (allProducers.length > 0) {
                // Producers exist but none have healthy ICE/DTLS.
                // Check if this is a brand-new WHIP session still establishing ICE (within 30s).
                // In that case, queue the viewer as pending so they are notified when ICE connects,
                // rather than immediately sending ingest_stale which causes a reconnect loop.
                const recentWhipSession = Array.from(whipHandler.sessions.values()).find(
                    s => s.streamId === client.streamId && (Date.now() - (s.createdAt || 0)) < 30000
                );
                // A studio's producers on a transport made seconds ago are connecting, not dead (going live: four viewers
                // were told "source unavailable" in the first second of stream 3407 and froze while they retried).
                const connecting = allProducers.every((p) => p.ageMs != null && p.ageMs < SFU_CONNECTING_MS
                    && p.iceState !== 'disconnected' && p.iceState !== 'closed');
                if (recentWhipSession || connecting) {
                    // The queue message says why, like the other two queue paths (12-17: this one said nothing, and the
                    // viewer read the generic "warming up" line while the source was still connecting).
                    this._queueViewerForSfu(
                        this.rooms.get(client.streamId),
                        ws,
                        client,
                        'connecting',
                        recentWhipSession
                            ? 'The live source is still connecting to the server. This viewer gets the picture as soon as it is.'
                            : 'The studio is still connecting to the server. This viewer gets the picture as soon as it is.'
                    );
                    console.log(`[Broadcast] ${recentWhipSession ? 'WHIP' : 'Studio'} ICE establishing for stream ${client.streamId} — queueing viewer ${client.peerId} as pending`);
                    return true;
                }
                // True stale: ICE never connected or has definitively failed.
                console.log(`[Broadcast] All ${allProducers.length} producer(s) are stale for stream ${client.streamId} — sending source-unavailable to ${client.peerId}`);
                this.safeSend(ws, { type: 'sfu-source-unavailable', reason: 'ingest_stale' });
                this._askStaleBroadcaster(client.streamId);
                return true; // handled — source-unavailable already sent
            }
            console.log(`[Broadcast] No live SFU producers for stream ${client.streamId} (${allProducers.length} total, all dead/disconnected) — viewer will be queued`);
            return false;
        }

        // One producer per kind: the current one (findProducerByKind), never also the one a reconnect left behind. A
        // viewer given both played the first video track it got, which could be the dead one.
        const chosen = selectPlaybackProducers(webrtcSFU, roomId, liveProducers);
        // Send capabilities + producer list — viewer will use mediasoup-client Device
        this.safeSend(ws, {
            type: 'sfu-viewer-ready',
            rtpCapabilities: caps,
            producers: chosen.map(p => ({ id: p.id, kind: p.kind })),
        });
        // From here the socket is an SFU viewer: it counts once its transport is really up and carries an open consumer.
        client._sfuViewerReadyAt = Date.now();
        this._scheduleViewerCountAfterSetup(ws, client);

        console.log(`[Broadcast] SFU viewer ready sent to ${client.peerId} for stream ${client.streamId} (${chosen.length} chosen of ${liveProducers.length}/${allProducers.length} live producer(s))`);
        return true;
    }

    _sfuViewerSetupCurrent(ws, client, generation) {
        return this.clients.get(ws) === client && ws.readyState === WebSocket.OPEN &&
            !client._sfuViewerLeaving && client._sfuViewerGeneration === generation;
    }

    _runSfuViewerSetup(ws, client, step, start) {
        const roomId = client._sfuViewerRoomId || `stream-${client.streamId}`;
        const room = webrtcSFU.rooms?.get(roomId);
        const pending = start();
        // Create installs its generation synchronously. Re-check at the send, not only in the handler:
        // these untagged errors can settle every in-flight request on a legacy viewer.
        const generation = client._sfuViewerGeneration;
        pending.catch(err => {
            if (!this._sfuViewerSetupCurrent(ws, client, generation) || webrtcSFU.rooms?.get(roomId) !== room) return;
            console.error(`[Broadcast] SFU viewer ${step} error for ${client.peerId}:`, err.message);
            this.safeSend(ws, { type: 'sfu-viewer-error', error: err.message });
        });
    }

    _sfuViewerOperation(ws, client, transportId) {
        if (!transportId || client._sfuViewerTransportId !== transportId) return null;
        const roomId = client._sfuViewerRoomId;
        const room = webrtcSFU.rooms?.get(roomId);
        const transport = this._sfuViewerTransport(client);
        const generation = client._sfuViewerGeneration;
        const current = () => this._sfuViewerSetupCurrent(ws, client, generation) &&
            client._sfuViewerTransportId === transportId && webrtcSFU.rooms?.get(roomId) === room &&
            this._sfuViewerTransport(client) === transport;
        return { roomId, room, transport, current };
    }

    async _handleSfuViewerCreateTransport(ws, client) {
        const roomId = `stream-${client.streamId}`;
        // A viewer consumes an existing broadcast; never create or replace a router for it.
        const room = webrtcSFU.rooms?.get(roomId);
        if (!room) throw new Error('No live media for this stream');
        this._cleanupSfuViewerTransport(client);
        const generation = client._sfuViewerGeneration;
        const current = () => this._sfuViewerSetupCurrent(ws, client, generation) && webrtcSFU.rooms.get(roomId) === room;
        const pending = { room, startedAt: performance.now() };
        client._sfuViewerCreating = pending;

        try {
            const hold = webrtcSFU.holdTag('viewer', roomId);
            const transport = await webrtcSFU.createTransport(roomId, client.peerId, { viewerCurrent: current, ...(hold ? { appData: hold.appData } : {}) });
            if (!transport) return;
            // A disconnect/restart can run between the SFU registering the object and this continuation.
            if (!current()) { transport.release(); return; }
            if (!transport.isUsable()) {
                transport.release();
                throw new Error('Transport closed during viewer setup');
            }
            client._sfuViewerTransportId = transport.id;
            client._sfuViewerRoomId = roomId;
            client._sfuViewerRoom = room;
            client._sfuViewerConsumerIds = [];
            client._sfuViewerHadConsumers = false;   // still setting up: a sweep that finds no consumer must leave it alone
            client._sfuViewerCreatedAt = Date.now();
            // Follow the real transport: the count follows what it really does, not what the viewer's connect answered.
            const sfuTransport = this._sfuViewerTransport(client);
            if (sfuTransport) this._followViewerTransport(ws, client, sfuTransport);

            const iceServers = this._getIceServers();
            console.log(`[Broadcast] SFU viewer transport ${transport.id} created for ${client.peerId} with ${iceServers.length} ICE server(s)`);
            this.safeSend(ws, {
                type: 'sfu-viewer-transport-created',
                id: transport.id,
                iceParameters: transport.iceParameters,
                iceCandidates: transport.iceCandidates,
                dtlsParameters: transport.dtlsParameters,
                iceServers,
                ...(hold ? { resumeKey: hold.key } : {}),
            });
        } catch (err) {
            if (current()) throw err;
        } finally {
            if (client._sfuViewerCreating === pending) client._sfuViewerCreating = null;
        }
    }

    async _handleSfuViewerConnectTransport(ws, client, msg) {
        const op = this._sfuViewerOperation(ws, client, msg.transportId);
        if (!op || !op.current()) return;
        if (!op.transport || op.transport.closed) throw new Error('Transport not found');
        try {
            await webrtcSFU.connectTransport(op.roomId, client.peerId, msg.transportId, msg.dtlsParameters);
        } catch (err) {
            if (op.current()) throw err;
            return;
        }
        if (!op.current()) return;
        if (op.transport.closed) throw new Error('Transport closed during viewer setup');
        this.safeSend(ws, { type: 'sfu-viewer-transport-connected', transportId: msg.transportId });
        // This answer only says the SFU took the DTLS parameters: ICE and DTLS are still to finish, so nothing about
        // the count changes here. The transport's own state changes tell the count (see _followViewerTransport).
        client._sfuViewerAckedAt = Date.now();
        console.log(`[Broadcast] SFU viewer ${client.peerId} connect accepted for stream ${client.streamId} — handshake pending`);
    }

    async _handleSfuViewerConsume(ws, client, msg) {
        const op = this._sfuViewerOperation(ws, client, msg.transportId);
        if (!op || !op.current()) return;
        if (!op.room || !op.transport || op.transport.closed) throw new Error('Transport not found');
        const viewerCurrent = () => op.current() && !op.transport.closed;
        let result;
        try {
            result = await webrtcSFU.consume(
                op.roomId, client.peerId, msg.transportId, msg.producerId, msg.rtpCapabilities, { viewerCurrent }
            );
        } catch (err) {
            if (op.current()) throw err;
            return;
        }
        if (!op.current()) { result?.release(); return; }
        if (!viewerCurrent() || (result && !result.isUsable())) {
            result?.release();
            throw new Error('Consumer closed during viewer setup');
        }
        if (!result) return;
        if (!client._sfuViewerConsumerIds) client._sfuViewerConsumerIds = [];
        client._sfuViewerConsumerIds.push(result.id);
        // From here on, consumers that all vanish are a viewer left on a dead producer, not one still setting up.
        client._sfuViewerHadConsumers = true;
        client._sfuViewerEverConsumed = true;
        // A consumer made or closed changes whether this viewer is watching: follow it, and tell the count.
        const consumer = op.room.consumers.get(result.id).consumer;
        this._followViewerConsumer(ws, client, consumer);
        this._viewerCountChanged(ws, client);
        // The curtain stays up for a viewer who arrives while it is up: their new consumer starts paused.
        try { require('./curtains').applyToConsumer(client.streamId, result.id); } catch { /* not an agent stream */ }

        this.safeSend(ws, {
            type: 'sfu-viewer-consumed',
            id: result.id,
            producerId: result.producerId,
            kind: result.kind,
            rtpParameters: result.rtpParameters,
        });
        console.log(`[Broadcast] SFU viewer ${client.peerId} consuming ${result.kind} for stream ${client.streamId}`);
    }

    /**
     * A viewer's telemetry (plan L23): the decoder's own numbers, every 5 s.
     *
     * The freeze test lives in server/streaming/viewer-health.js: no new decoded frame for 2 s
     * while packets keep arriving, or the player's own freezeCount went up. A freeze is logged
     * once — the stream, the peer, the codec, the browser — and counted for the metric.
     */
    _handleSfuViewerTelemetry(ws, client, msg, now = Date.now()) {
        const payload = msg && typeof msg.data === 'object' && msg.data ? msg.data : {};
        // A viewer may send these faster than the 5 s the player uses; one every 2 s is plenty.
        if (client._lastViewerTelemetryAt && now - client._lastViewerTelemetryAt < 2000) return;
        client._lastViewerTelemetryAt = now;

        if (!client._viewerTracker) client._viewerTracker = new viewerHealth.ViewerTracker();
        const seen = client._viewerTracker.observe(payload, now);
        // One freeze, one line, one count — the same freeze seen again in the next sample is
        // not a second freeze.
        if (!seen.freeze || !seen.first) return;

        const codec = seen.codec || 'unknown';
        const total = viewerHealth.noteFreeze({
            streamId: client.streamId,
            peerId: client.peerId,
            codec,
            decoder: seen.decoder,
            reason: seen.reason,
            detail: seen.detail,
            hold: seen.hold,
            cause: seen.cause,
            fresh: seen.fresh,
        });
        // hold= says why the player's ladder was waiting rather than recovering: the source's picture was paused, black or
        // gone (a freeze the viewer cannot fix), or it was held for a source that sends nothing. cause=device: the pictures
        // arrived and the viewer's device did not draw them (not counted as ours).
        console.log(`[Broadcast] Viewer ${client.peerId} froze on stream ${client.streamId} — ${seen.reason} | codec=${codec} decoder=${seen.decoder || 'unknown'} browser=${client.browser || 'unknown'} hold=${seen.hold || 'none'} cause=${seen.cause || 'none'} | ${seen.detail} | ${total} freeze(s) on this stream`);
    }

    /**
     * The player's own account of a failed set-up (sfu-viewer-setup): which step, and what it said. The server only
     * knows how far the set-up got, so a set-up that failed and re-watched left no trace. The words come from the
     * browser: they are cut short, made one line, and at most three reports are logged per socket.
     */
    _handleSfuViewerSetup(client, msg) {
        const n = (client._sfuViewerSetupReports || 0) + 1;
        client._sfuViewerSetupReports = n;
        if (n > 3) return;
        const word = (v, max) => String(v == null ? '' : v).replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
        const outcome = word(msg && msg.outcome, 24) || 'unknown';
        const step = word(msg && msg.step, 32) || 'unknown';
        const detail = word(msg && msg.detail, 160);
        console.log(`[Broadcast] Viewer ${client.peerId} set-up ${outcome} on stream ${client.streamId} at ${step}${detail ? ' — ' + detail : ''}`);
    }

    /**
     * A viewer asks for a keyframe (the first step of its recovery ladder).
     *
     * The ask goes to the broadcaster's encoder as a PLI. Every PLI forces a large I-frame, so it
     * is expensive for every viewer of that stream: one ask per consumer every 1.5 s, and only for
     * this viewer's own video consumer.
     *
     * The answer also says what the source is doing, so a viewer frozen for a reason no keyframe can fix stops climbing
     * its ladder: `source: 'silent'` (the producers are sending nothing: a paused camera, a stalled phone, a still screen
     * share), `'moved'`/`'gone'` (this viewer's consumer was closed; it is told to watch the current producer, or that
     * there is none), `'sending'` (the source sends; the fault is this viewer's) or `'unknown'` (no fresh reading yet).
     */
    async _handleSfuViewerKeyframe(ws, client) {
        const roomId = client._sfuViewerRoomId || `stream-${client.streamId}`;
        const room = webrtcSFU.rooms?.get(roomId);
        if (!room) {
            const source = this._resolveViewerSource(ws, client, 'video') || 'unknown';
            console.log(`[Broadcast] Viewer ${client.peerId} asked for a keyframe on stream ${client.streamId} — asked=0 throttled=0 source=${source}`);
            this.safeSend(ws, { type: 'sfu-keyframe-requested', asked: 0, throttled: 0, source });
            return;
        }
        const now = Date.now();
        if (!client._lastKeyframeAskAt) client._lastKeyframeAskAt = new Map();
        let asked = 0;
        let throttled = 0;
        for (const cid of (client._sfuViewerConsumerIds || [])) {
            const entry = room.consumers.get(cid);
            if (!entry?.consumer || entry.consumer.closed || entry.consumer.kind !== 'video') continue;
            const last = client._lastKeyframeAskAt.get(cid) || 0;
            if (now - last < VIEWER_KEYFRAME_ASK_MS) { throttled++; continue; }
            client._lastKeyframeAskAt.set(cid, now);
            asked++;
            entry.consumer.requestKeyFrame().catch(err => {
                console.warn(`[Broadcast] Keyframe ask failed for consumer ${cid} (${client.peerId}): ${err.message}`);
            });
        }
        let source;
        if (asked === 0 && throttled === 0) {
            // Nothing to ask: this viewer's video consumer is closed (its producer went) or it never had one. A PLI cannot
            // help, so say what is true: the viewer stops asking and gets the current producer, or waits for one.
            source = this._resolveViewerSource(ws, client, 'video') || 'unknown';
        } else {
            source = await this._sourceState(roomId);
        }
        console.log(`[Broadcast] Viewer ${client.peerId} asked for a keyframe on stream ${client.streamId} — asked=${asked} throttled=${throttled} source=${source}`);
        this.safeSend(ws, { type: 'sfu-keyframe-requested', asked, throttled, source });
    }

    /**
     * A viewer's consumer of one kind is gone (its producer went: the broadcaster reconnected, stopped, or switched
     * camera). If the stream has a current producer of that kind the viewer is told to watch again — it then gets the
     * current one — and if it has none it is told the source is gone. One answer per viewer per second: a transport closing
     * takes a viewer's video and audio consumers at once.
     * @param {number} [deferMs] wait this long first (a replacement producer may be about to appear)
     * @returns {'moved'|'gone'|null} what was sent, or null when nothing was (already watching the current one, debounced)
     */
    _resolveViewerSource(ws, client, kind = 'video', deferMs = 0) {
        if (deferMs > 0) {
            setTimeout(() => {
                if (this.clients.get(ws) === client) this._resolveViewerSource(ws, client, kind, 0);
            }, deferMs).unref?.();
            return null;
        }
        const roomId = client._sfuViewerRoomId || `stream-${client.streamId}`;
        const room = webrtcSFU.rooms?.get(roomId);
        const current = webrtcSFU.findProducerByKind(roomId, kind);
        // Already watching the current producer (the viewer's own re-watch got there first)? Then there is nothing to do.
        const live = (client._sfuViewerConsumerIds || []).some((cid) => {
            const c = room?.consumers.get(cid)?.consumer;
            return !!c && !c.closed && c.kind === kind && (!current || c.producerId === current.id);
        });
        if (live) return null;
        // The sound went while the picture goes on: nothing to say (a "source unavailable" over a moving picture would be
        // a lie). The sweep when a producer is added moves the viewer to the new sound.
        if (!current && kind !== 'video') return null;
        const now = Date.now();
        if (client._lastSourceResolvedAt && now - client._lastSourceResolvedAt < 1000) return null;
        client._lastSourceResolvedAt = now;
        if (current) {
            console.log(`[Broadcast] Viewer ${client.peerId} lost its ${kind} on stream ${client.streamId} — asked to watch the current producer`);
            this.safeSend(ws, { type: 'sfu-source-moved' });
            return 'moved';
        }
        console.log(`[Broadcast] Viewer ${client.peerId} lost its ${kind} on stream ${client.streamId} and the stream has no other — source unavailable`);
        this.safeSend(ws, { type: 'sfu-source-unavailable', reason: 'producer_removed' });
        return 'gone';
    }

    /**
     * Is a room's source sending anything at all? Two readings of the bytes its producers have received, at least a second
     * apart: rising is 'sending', level is 'silent' (a paused camera, a phone that stopped, a still screen share). A frozen
     * viewer's ladder asks every 2 s, so one reading a second per room is plenty; the first ask after a quiet spell has only
     * a stale reading to compare with and is answered 'unknown' (the next ask, 2 s later, gets a real answer).
     */
    async _sourceState(roomId) {
        const now = Date.now();
        if (!this._sourceReadings) this._sourceReadings = new Map();
        const last = this._sourceReadings.get(roomId);
        if (last && now - last.at < 1000) return last.state;
        let bytes = 0;
        try { bytes = await webrtcSFU.producerBytes(roomId); } catch { return 'unknown'; }
        const state = last && now - last.at <= SOURCE_STATE_FRESH_MS
            ? (bytes > last.bytes ? 'sending' : 'silent')
            : 'unknown';
        this._sourceReadings.set(roomId, { at: now, bytes, state });
        // Rooms come and go; the readings of one that is long gone are dropped when the map grows.
        if (this._sourceReadings.size > 64) {
            for (const [key, reading] of this._sourceReadings) {
                if (now - reading.at > 10 * 60 * 1000) this._sourceReadings.delete(key);
            }
        }
        return state;
    }

    /**
     * A viewer asks for a fresh receive transport (the second step of its recovery ladder): the
     * picture froze, the keyframes did not unstick it. The old transport is dropped and a new
     * sfu-viewer-ready goes out, so the media session is rebuilt without the page reloading.
     */
    _handleSfuViewerRestart(ws, client) {
        console.log(`[Broadcast] Viewer ${client.peerId} asked for a fresh transport on stream ${client.streamId}`);
        // The new transport starts a new decoder: its framesDecoded counts from zero. A tracker
        // carried over would read that reset as "no new frames" and invent a freeze.
        client._viewerTracker = null;
        client._lastViewerTelemetryAt = 0;
        this._cleanupSfuViewerTransport(client);
        this._tryCreateSfuViewer(ws, client).then((handled) => {
            if (!handled) this.safeSend(ws, { type: 'sfu-source-unavailable', reason: 'ingest_stale' });
        }).catch(err => {
            console.error(`[Broadcast] SFU viewer restart failed for ${client.peerId}: ${err.message}`);
            this.safeSend(ws, { type: 'sfu-viewer-error', error: err.message });
        });
    }

    _cleanupSfuViewerTransport(client) {
        // Invalidate pending allocations even when no transport ID has been registered yet.
        client._sfuViewerGeneration = (client._sfuViewerGeneration || 0) + 1;
        client._sfuViewerCreating = null;
        if (!client._sfuViewerTransportId) return;
        const roomId = client._sfuViewerRoomId || `stream-${client.streamId}`;
        // Close consumers
        const room = client._sfuViewerRoom || webrtcSFU.rooms?.get(roomId);
        if (room) {
            for (const cid of (client._sfuViewerConsumerIds || [])) {
                const entry = room.consumers.get(cid);
                if (entry) {
                    try { entry.consumer.close(); } catch {}
                    room.consumers.delete(cid);
                }
            }
            // Close transport
            const tKey = `${client.peerId}-${client._sfuViewerTransportId}`;
            const transport = room.transports.get(tKey);
            if (transport) {
                try { transport.close(); } catch {}
                room.transports.delete(tKey);
            }
        }
        client._sfuViewerTransportId = null;
        client._sfuViewerRoomId = null;
        client._sfuViewerRoom = null;
        client._sfuViewerConsumerIds = null;
        client._sfuViewerHadConsumers = false;
    }

    /**
     * Notify active SFU viewers that the ingest source is gone so they can
     * wait cleanly instead of showing a frozen frame until the stall timer fires.
     * Only sent to viewers that currently have an SFU transport open.
     */
    _notifyViewersSourceLost(streamId) {
        let notified = 0;
        for (const [viewerWs, client] of this.clients) {
            if (client.streamId === streamId && client.role === 'viewer' && client._sfuViewerTransportId) {
                this.safeSend(viewerWs, { type: 'sfu-source-unavailable', reason: 'producer_removed' });
                notified++;
            }
        }
        if (notified > 0) {
            console.log(`[Broadcast] Notified ${notified} SFU viewer(s) of source loss for stream ${streamId}`);
        }
    }

    /**
     * Notify pending viewers that SFU producers are now available.
     * Called when a WHIP producer is added.
     */
    _notifyPendingWatchers(streamId) {
        const room = this.rooms.get(streamId);
        if (!room?._pendingWatchers?.size) return;

        for (const peerId of room._pendingWatchers) {
            const viewerWs = room.viewers.get(peerId);
            if (viewerWs?.readyState === WebSocket.OPEN) {
                this.safeSend(viewerWs, { type: 'broadcaster-ready', peerId });
                this._logMetric('viewer.notified', { streamId, peerId, reason: 'source_ready' });
            }
        }
        room._sfuProduceRequestedAt = 0;
        room._pendingWatchers.clear();
        console.log(`[Broadcast] Notified pending viewers of SFU producers for stream ${streamId}`);
    }

    /** Stop every outbound forwarder (ffmpeg restreams, chat relays, AI bots) for a stream. */
    _stopForwarders(streamId) {
        try { require('./restream-manager').stopAllForStream(streamId); } catch (err) { console.warn('[Broadcast] restream stop failed:', err.message); }
        try { require('../integrations/chat-relay-service').stopForStream(streamId); } catch { /* non-critical */ }
        try { require('../integrations/ai-chatbot-service').stopForStream(streamId); } catch { /* non-critical */ }
    }

    /**
     * Cleanly end a stream: close broadcaster WS, notify viewers, clear room.
     * Called from DELETE /streams/:id and stale heartbeat cleanup.
     */
    endStream(streamId) {
        this.closeCaptionSockets(streamId, { code: 4020, reason: 'Stream ended' });
        const room = this.rooms.get(streamId);
        if (!room) return;

        // Cancel any pending disconnect timer
        if (room._disconnectTimer) {
            clearTimeout(room._disconnectTimer);
            room._disconnectTimer = null;
        }

        // The stream's caption work dies with it: the broadcaster's client is removed before its close below, so
        // handleDisconnect never ends the caption session, which would otherwise stay mapped (its buffered audio
        // kept) and decode its queued windows for a stream that has ended.
        captionSessions.end(String(streamId), { discard: true });
        captionCueRate.forget(String(streamId));
        captionsOut.stop(streamId);

        // Close broadcaster WS
        if (room.broadcaster) {
            this.safeSend(room.broadcaster, { type: 'stream-ended' });
            this.clients.delete(room.broadcaster);
            try { room.broadcaster.close(4020, 'Stream ended'); } catch {}
            room.broadcaster = null;
        }
        this._stopIngestHealth(room);

        // Notify all viewers
        for (const [, viewerWs] of room.viewers) {
            this.safeSend(viewerWs, { type: 'stream-ended' });
        }

        this.rooms.delete(streamId);
    }

    getTotalConnections() {
        return this.clients.size;
    }

    /**
     * A deploy that restarts ingest tells every live studio now (plan-continuity-1217, until the separate ingest service
     * lands): the page reconnects in a moment instead of waiting out its backoff, and the stream continues as a new
     * part of the same broadcast. Viewers keep their own reconnect path; only a broadcaster socket gets this frame.
     */
    announceRestart({ reconnectInMs = 500, graceMs = RESUME_GRACE_MS } = {}) {
        this.beginDrain();
        const wait = Number.isFinite(Number(reconnectInMs)) ? Math.min(3000, Math.max(250, Math.round(Number(reconnectInMs)))) : 500;
        const hold = Number.isFinite(Number(graceMs)) ? Math.max(RESUME_GRACE_MS, Math.round(Number(graceMs))) : RESUME_GRACE_MS;
        const message = { type: 'server-restarting', reconnectInMs: wait, graceMs: hold };
        let sent = 0;
        for (const [ws, info] of this.clients) {
            if (!info || info.role !== 'broadcaster') continue;
            if (this.safeSend(ws, message)) sent++;
        }
        return sent;
    }

    close() {
        if (this.wss) {
            if (this.heartbeatInterval) {
                clearInterval(this.heartbeatInterval);
                this.heartbeatInterval = null;
            }
            for (const ws of this.clients.keys()) {
                try { ws.close(); } catch {}
            }
            this.clients.clear();
            this.rooms.clear();
        }
    }
}

module.exports = new BroadcastServer();
