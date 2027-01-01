/**
 * OpenVibe.Live — WebRTC SFU via Mediasoup
 * 
 * Provides low-latency WebRTC streaming using Mediasoup as an SFU.
 * Producers (streamers) send media, consumers (viewers) receive it.
 * 
 * Also provides PlainRtpTransport-based consumers for extracting RTP
 * from the SFU — used by the restream manager to pipe WebRTC → FFmpeg → RTMP.
 */
const crypto = require('crypto');
const EventEmitter = require('events');
const config = require('../config');
const { subscribeInboundMediaPayload } = require('./rtp-trace');
const mediaPlane = require('../media-plane/client');
const { allocateRtpPair, holdRtpPair } = require('./rtp-ports');

// Bound probing rather than tracing a padding-only producer for a whole broadcast. A persistent watch (late
// track) may retry after a quiet interval; ordinary start waits close every probe as soon as they finish.
// Whole-millisecond overrides within bounds only (see recorder.js envPositiveMs): a zero,
// negative or fractional probe window would expire every late track's observation at once
// (Node timers reduce sub-1ms/fractional delays to 1ms) and lose it from the VOD.
const envProbeMs = (value, fallback) => { const n = Number(value); return Number.isInteger(n) && n > 0 && n <= fallback ? n : fallback; };
const RTP_PROBE_MS = envProbeMs(process.env.WEBRTC_RTP_PROBE_MS, 5000);
const RTP_PROBE_REST_MS = envProbeMs(process.env.WEBRTC_RTP_PROBE_REST_MS, 1000);

const DEBUG_MEDIA = process.env.LIVE_DEBUG_MEDIA === '1';   // per-request keyframe lines (off: one line per failure only)

let mediasoup;
try {
    mediasoup = require('mediasoup');
} catch {
    console.warn('[WebRTC] mediasoup not installed — WebRTC streaming disabled');
    console.warn('[WebRTC] Install with: npm install mediasoup');
}

class WebRTCSFU extends EventEmitter {
    constructor() {
        super();
        /** @type {Map<string, { router: any, producers: Map, consumers: Map, transports: Map }>} */
        this.rooms = new Map();
        this._recorderTransportEpoch = new WeakMap();   // invalidate pre-disconnect RTP observations
        this._recorderProducerEpoch = new WeakMap();
        this._recorderEvidence = new WeakMap();
        this.worker = null;   // where a new room goes: Live's own worker, or with LIVE_MEDIA_PLANE the plane when attached
        this.local = null;    // Live's own worker under LIVE_MEDIA_PLANE: new streams go to it while no plane is attached
        this.ready = false;
        this._planeState = { attached: false, since: Date.now(), reason: 'starting' };
    }

    async init() {
        if (mediaPlane.enabled()) return this._attachPlane();
        if (!mediasoup) {
            console.warn('[WebRTC] Mediasoup not available, SFU disabled');
            return;
        }

        try {
            this.worker = await mediasoup.createWorker({
                logLevel: 'warn',
                rtcMinPort: config.mediasoup.minPort,
                rtcMaxPort: config.mediasoup.maxPort,
            });

            this.worker.on('died', () => {
                console.error('[WebRTC] Mediasoup Worker died! Restarting...');
                this.ready = false;
                // Close all rooms gracefully before reinit — prevents unhandled
                // errors from orphaned transports/consumers cascading into crashes.
                for (const roomId of this.rooms.keys()) {
                    try { this.closeRoom(roomId); } catch (e) {
                        console.warn(`[WebRTC] Error closing room ${roomId} after worker death:`, e.message);
                    }
                }
                this.rooms.clear();
                setTimeout(() => this.init().catch((e) => console.warn('[WebRTC] reinit failed:', e && e.message)), 2000);
            });

            this.ready = true;
            console.log('[WebRTC] Mediasoup Worker started (PID:', this.worker.pid, ')');
        } catch (err) {
            console.error('[WebRTC] Failed to create Mediasoup worker:', err.message);
        }
    }

    /**
     * LIVE_MEDIA_PLANE (docs/media-plane.md): the worker is the media plane's, in its own process. Its routers,
     * transports, producers and consumers come back as rooms here, and the WHIP and WHEP sessions on them as sessions.
     * A plane that is not there yet is asked again every 2 s; a lost connection is attached again.
     */
    async _attachPlane() {
        if (this._closed) return;
        let plane;
        try { plane = new mediaPlane.Plane(); } catch (err) {
            console.error(`[WebRTC] media plane: ${err.message}`);
            return this._planeAway('no_secret');   // no secret comes without a restart: Live's own worker it is
        }
        try {
            await plane.attach();
        } catch (err) {
            await this._planeAway(mediaPlane.awayReason(err));
            setTimeout(() => this._attachPlane(), 2000).unref();
            return;
        }
        plane.once('died', () => this._planeLost(plane));
        this.worker = plane;
        await this._adoptPlane(await plane.snapshot());
        if (this.worker !== plane) return;   // it died meanwhile: _planeLost has said so and asks again
        this.ready = true;
        this._planeState = { attached: true, since: Date.now() };
        const own = [...this.rooms.values()].filter((r) => r.local).length;
        const drain = mediaPlane.draining() && await this._startLocal();
        console.log(`[WebRTC] media plane attached (release ${plane.release || 'unknown'}, worker PID ${plane.pid}, ${this.rooms.size - own} room(s) carried on${own ? `, ${own} stay on Live's own worker until they end` : ''}); new streams go to ${drain ? 'Live\'s own worker (draining)' : 'the plane'}`);
        this._retireLocal();
    }

    /**
     * No plane attached (not running, refused, a version apart, or it died): new streams start on Live's own worker at
     * once, on the upper half of the RTP range. One log line when the reason changes, not one per try.
     */
    async _planeAway(reason) {
        if (this._closed) return;   // Live is shutting down: no worker is started for it
        const was = this._planeState;
        const went = was.attached || was.reason === 'starting';
        if (went || was.reason !== reason) {
            this._planeState = { attached: false, since: went ? Date.now() : was.since, reason };
            // A plane that died is `lost` and then `not_running` while systemd starts it again: one line, not two.
            if (went || was.reason !== 'lost') console.warn(`[WebRTC] media plane away (${reason}): new streams start on Live's own mediasoup worker${reason === 'no_secret' ? '' : '; asking the plane again every 2 s'}`);
        }
        const local = await this._startLocal();
        if (local && !(this.worker && this.worker.attached)) { this.worker = local; this.ready = true; }
    }

    _startLocal() {
        if (this.local || !mediasoup) return Promise.resolve(this.local);
        if (!this._localStarting) {
            const { min, max } = config.mediasoup.splitPorts().live;
            this._localStarting = mediasoup.createWorker({ logLevel: 'warn', rtcMinPort: min, rtcMaxPort: max }).then((worker) => {
                this.local = worker;
                worker.on('died', () => this._localDied(worker));
                console.log(`[WebRTC] Live's own mediasoup worker started (PID ${worker.pid}, RTP ${min}-${max})`);
                return worker;
            }, (err) => {
                if (!this._localFailed) console.error(`[WebRTC] Live's own mediasoup worker did not start: ${err.message}`);
                this._localFailed = true;
                return null;
            }).finally(() => { this._localStarting = null; });
        }
        return this._localStarting;
    }

    /**
     * Live's own worker died under the switch: its rooms close as today's worker death closes them. Draining, the next
     * new stream starts it again (getOrCreateRoom), so new streams never go back to the plane meanwhile.
     */
    _localDied(worker) {
        if (this.local !== worker) return;
        console.error('[WebRTC] Live\'s own mediasoup worker died');
        this.local = null;
        for (const [roomId, room] of [...this.rooms]) if (room.local) { try { this.closeRoom(roomId); } catch { /* closing */ } }
        if (this.worker === worker) {
            this.worker = null;
            this.ready = false;
            setTimeout(() => this._planeAway(this._planeState.reason || 'lost'), 2000).unref();
        }
    }

    /** The plane is attached and Live's own worker holds no stream any more: it stops. */
    _retireLocal() {
        const w = this.local;
        // A room still opening on it (a stream that began just before the attach) keeps it too: it is local once made.
        if (!w || this._closed || this.worker === w || mediaPlane.draining() || this._localOpening
            || [...this.rooms.values()].some((r) => r.local)) return;
        this.local = null;
        w.close();
        console.log('[WebRTC] Live\'s own mediasoup worker stopped: every stream is on the media plane');
    }

    /**
     * The plane died with streams on it. They carry on as after a restart of Live, onto Live's own worker: their WHIP
     * and WHEP sessions are dropped (each stream stays live; its publisher comes back with a new offer), their pages are
     * told the source is gone and the studio is asked to produce again, and nothing waits for the plane.
     */
    _planeLost(plane) {
        if (this.worker === plane) { this.worker = null; this.ready = false; }
        this._dropHeld();   // what the plane still holds is unknown until the next attach lists it
        const lost = [];
        for (const [roomId, room] of [...this.rooms]) {
            if (room.local) continue;
            this._forgetPlaneRoom(roomId, room);
            lost.push(roomId);
            for (const { producer } of room.producers.values()) this.emit('producer-removed', { roomId, producerId: producer.id, kind: producer.kind });
        }
        const away = this._planeAway('lost');
        require('./whip-handler').dropPlaneSessions(lost).catch((err) => console.warn(`[WebRTC] media plane: sessions not dropped: ${err.message}`));
        require('./whep-handler').dropPlaneSessions(lost);
        away.then(() => this.emit('plane-lost', { roomIds: lost }));
        setTimeout(() => this._attachPlane(), 500).unref();
    }

    /**
     * A room on Live's own worker while the switch is on (it stays there until it ends). One that is not there yet is
     * asked about too (a RobotStreamer relay starts at go-live, before the studio produces): draining, it will be.
     */
    onLocal(roomId) {
        const room = roomId && this.rooms.get(roomId);
        return room ? !!room.local : !!roomId && mediaPlane.enabled() && mediaPlane.draining();
    }

    /** For /api/ready: the switch, whether the plane is attached and since when (or why not), and the streams on each. */
    mediaPlaneStatus() {
        if (!mediaPlane.enabled()) return { switch: 'off', streams: { live: this.rooms.size } };
        // Draining: before the plane is stopped, streams.plane is 0 (docs/media-plane.md, the way back).
        const own = [...this.rooms.values()].filter((r) => r.local).length;
        const { attached, since, reason } = this._planeState;
        return { switch: mediaPlane.draining() ? 'drain' : 'on', attached, since: new Date(since).toISOString(), ...(attached ? {} : { reason }),
            streams: { plane: this.rooms.size - own, live: own } };
    }

    /**
     * Rooms from what the plane holds. WHIP and WHEP connections, the recorder's plain transports, the restreams'
     * (with their FFmpeg), the site's player's and the browser studio's (held for their pages) and the RobotStreamer
     * passthroughs outlive a Live; the rest closed with it.
     */
    async _adoptPlane(objects) {
        for (const [roomId, room] of [...this.rooms]) if (!room.local) this._forgetPlaneRoom(roomId, room);   // Live's own rooms stay
        this._dropHeld();
        const byRouter = new Map(), byTransport = new Map(), recordings = [], restreams = new Map(), processes = [], relays = [];
        const captures = new Map(), captureRuns = [], stills = [];
        for (const o of objects) {
            if (o._t === 'relay') {
                relays.push(o);   // its plain consumers are the relay's own in the plane, not in this list
            } else if (o._t === 'process') {
                (o.appData.capture ? captureRuns : processes).push(o);
            } else if (o._t === 'router') {
                if (!o.appData.roomId) { o.close(); continue; }
                // The same stream on Live's own worker meanwhile: the one with a source keeps it.
                const own = this.rooms.get(o.appData.roomId);
                if (own && own.producers.size) { o.close(); continue; }
                if (own) this.closeRoom(o.appData.roomId);
                const room = this._newRoom(o);
                this.rooms.set(o.appData.roomId, room);
                byRouter.set(o.id, room);
            } else if (o._t === 'transport') {
                const room = byRouter.get(o._parent);
                if (room && (o.appData.recording || o.appData.restream || o.appData.capture || o.appData.still)) {
                    const carried = { ...(o.appData.recording || {}), mediaStartedAt: o.appData.mediaStartedAt || null,
                        roomId: room.router.appData.roomId, transport: o, consumer: null };
                    room.transports.set(`plain-${o.id}`, o);
                    byTransport.set(o.id, { room, plain: carried });
                    if (o.appData.recording) recordings.push(carried);
                    else if (o.appData.restream) restreams.set(o.id, carried);
                    else if (o.appData.capture) captures.set(o.id, carried);
                    else stills.push(carried);
                    continue;
                }
                if (room && o.appData.broadcast) {
                    const peerId = this._holdForClaim(room, o);
                    byTransport.set(o.id, { room, peerId, held: this._held.get(o.id) });
                    continue;
                }
                if (!room || !(o.appData.whip || o.appData.whep)) { o.close(); continue; }
                room.transports.set(`${o.appData.peerId}-${o.id}`, o);
                byTransport.set(o.id, { room, peerId: o.appData.peerId });
            } else {
                const at = byTransport.get(o._parent);
                if (!at) continue;
                if (at.plain) {
                    if (o._t !== 'consumer' || at.plain.consumer) { o.close(); continue; }
                    at.plain.consumer = o;
                    at.plain.info = this._trackPlainConsumer(at.room, at.plain.roomId, at.plain.transport, o,
                        { keyframeEverySec: at.plain.keyframeEverySec });
                    continue;
                }
                const list = o._t === 'producer' ? at.room.producers : at.room.consumers;
                list.set(o.id, { [o._t]: o, peerId: at.peerId, transportId: o._parent });
                if (o._t === 'producer' && at.held) at.held.producers.push(o);
                o.on('transportclose', () => list.delete(o.id));
                if (o._t === 'consumer') o.on('producerclose', () => list.delete(o.id));
            }
        }
        for (const still of stills) this._keepStill(still);
        for (const [roomId, room] of this.rooms) {
            if (!room.local && !room.transports.size) { room.router.close(); this.rooms.delete(roomId); }
        }
        require('../ai/stream-audio').adoptPlaneCaptures(captureRuns, captures);
        const onPlane = new Map([...this.rooms].filter(([, r]) => !r.local));
        await require('./whip-handler').adoptPlaneSessions(onPlane);
        require('./whep-handler').adoptPlaneSessions(onPlane);
        await require('./recorder').adoptPlaneRecordings(recordings);
        await require('./restream-manager').adoptPlaneRestreams(processes, restreams);
        await require('../integrations/rs-passthrough-relay').adoptPlaneRelays(relays);
    }

    /**
     * The site's player and the browser studio (/ws/broadcast) on a media plane that knows them (`can: ['broadcast']`):
     * a transport made for one carries `appData.broadcast` (who it is for, and the hash of a random key given to that
     * page alone). → { appData, key }, or null with the switch off or on an older plane (then nothing is tagged).
     */
    holdTag(role, roomId) {
        if (!mediaPlane.enabled() || !this.worker || !Array.isArray(this.worker.can) || !this.worker.can.includes('broadcast') || this.onLocal(roomId)) return null;
        const key = crypto.randomBytes(24).toString('base64url');
        return { key, appData: { broadcast: { role, keyHash: crypto.createHash('sha256').update(key).digest('hex') } } };
    }

    /**
     * At the attach: a tagged /ws/broadcast transport waits for its page under a peer id of its own. Unclaimed in
     * LIVE_MEDIA_PLANE_CLAIM_MS, or gone in the plane meanwhile, it is let go with all that was kept for it (_releaseHeld).
     */
    _holdForClaim(room, transport) {
        const peerId = `${transport.appData.broadcast.role === 'studio' ? 'sfu-' : ''}held-${transport.id}`;
        room.transports.set(`${peerId}-${transport.id}`, transport);
        const limitMs = Math.max(1, Number(process.env.LIVE_MEDIA_PLANE_CLAIM_MS) || 30000);
        const held = { room, roomId: room.router.appData.roomId, transport, peerId, producers: [], limitMs };
        held.timer = setTimeout(() => this._releaseHeld(held), limitMs);
        if (held.timer.unref) held.timer.unref();
        // A held transport the plane closes on its own (its DTLS died during the restart): let go of it now, not later.
        if (transport.observer) transport.observer.once('close', () => this._releaseHeld(held));
        this._held.set(transport.id, held);
        return peerId;
    }

    /**
     * A held transport nobody took back: it closes, and so does everything kept for it here. Its producers and
     * consumers leave the room (a studio's viewers learn the source is gone: broadcast-server 'producer-removed'), and
     * a room left with no transport closes its router, as at the attach.
     */
    _releaseHeld(held) {
        if (!this._held || this._held.get(held.transport.id) !== held) return;   // taken back, or a later attach
        clearTimeout(held.timer);
        this._held.delete(held.transport.id);
        const { room, roomId, transport, peerId } = held;
        const key = `${peerId}-${transport.id}`;
        if (room.transports.get(key) === transport) room.transports.delete(key);
        if (!transport.closed) {
            console.log(`[WebRTC] media plane: ${transport.appData.broadcast.role} transport ${transport.id} not taken back in ${held.limitMs} ms, closed`);
            transport.close();
        }
        for (const list of [room.producers, room.consumers]) {
            for (const [id, entry] of list) if (entry.transportId === transport.id) list.delete(id);
        }
        for (const p of held.producers) this.emit('producer-removed', { roomId, producerId: p.id, kind: p.kind });
        this.emit('held-released', { roomId, role: transport.appData.broadcast.role });   // a viewer nobody took back leaves the count
        if (this.rooms.get(roomId) === room && !room.transports.size) {
            room.router.close();
            this.rooms.delete(roomId);
            console.log(`[WebRTC] media plane: room ${roomId} closed (nothing left in it after the restart)`);
        }
    }

    _dropHeld() {
        for (const { timer } of (this._held || new Map()).values()) clearTimeout(timer);
        this._held = new Map();
    }

    /**
     * The site's players of a room still watching across a restart while their pages come back: a held viewer
     * transport, not closed, with a consumer on it. Its page takes it back within a second or two, or it is let go.
     */
    heldViewers(roomId) {
        let n = 0;
        for (const held of (this._held || new Map()).values()) {
            if (held.roomId !== roomId || held.transport.closed || held.transport.appData.broadcast.role !== 'viewer') continue;
            for (const e of held.room.consumers.values()) if (e.transportId === held.transport.id) { n++; break; }
        }
        return n;
    }

    /**
     * Does this stream's source send into the media plane on a transport the next Live takes back (a WHIP ingest, or a
     * browser studio's tagged send transport)? Then a restart of Live now does not cut it. Off, draining onto Live's
     * own worker, or anything else (RTMP, JSMPEG, an older plane's studio): it is cut.
     */
    carriedThroughRestart(streamId) {
        const room = mediaPlane.enabled() && this.worker && this.worker.attached ? this.rooms.get(`stream-${streamId}`) : null;
        if (!room || room.local) return false;
        for (const { peerId, transportId } of room.producers.values()) {
            const t = room.transports.get(`${peerId}-${transportId}`);
            if (t && !t.closed && t.appData && (t.appData.whip || t.appData.broadcast)) return true;
        }
        return false;
    }

    /**
     * The page that made a held transport takes it back after its socket reconnects: the same room, the same role and
     * its key (never the id alone). It moves to the page's new peer id, with its producers or consumers.
     * → { transport, producers, consumers }, or null (not held, already taken, closed, or not this page's).
     */
    claimTransport(roomId, transportId, key, role, peerId) {
        const held = this._held && this._held.get(String(transportId || ''));
        const tag = held && held.transport.appData.broadcast;
        if (!held || held.roomId !== roomId || held.transport.closed || !tag || tag.role !== role || typeof key !== 'string' || !key) return null;
        const want = Buffer.from(String(tag.keyHash || ''), 'hex');
        const got = crypto.createHash('sha256').update(key).digest();
        if (want.length !== got.length || !crypto.timingSafeEqual(want, got)) return null;
        clearTimeout(held.timer);
        this._held.delete(held.transport.id);
        const { room, transport } = held;
        room.transports.delete(`${held.peerId}-${transport.id}`);
        room.transports.set(`${peerId}-${transport.id}`, transport);
        const on = (list) => [...list.values()].filter((e) => e.transportId === transport.id);
        for (const e of [...on(room.producers), ...on(room.consumers)]) e.peerId = peerId;
        // The next Live finds it under this page's peer id (a second restart).
        if (typeof transport.tag === 'function') transport.tag({ peerId }).catch(() => { /* the plane went: nothing to carry on */ });
        this._watchClaimed(room, roomId, transport, peerId);
        return { transport, producers: on(room.producers).map((e) => e.producer), consumers: on(room.consumers).map((e) => e.consumer) };
    }

    /** What createTransport and consume watch on a transport they made, for one taken back. */
    _watchClaimed(room, roomId, transport, peerId) {
        transport.on('dtlsstatechange', (state) => { if (state === 'closed' || state === 'failed') transport.close(); });
        if (peerId.startsWith('sfu-')) {
            for (const entry of room.producers.values()) {
                if (entry.transportId !== transport.id) continue;
                entry.producer.on('transportclose', () => this.emit('producer-removed', { roomId, producerId: entry.producer.id, kind: entry.producer.kind }));
            }
            transport.on('icestatechange', (iceState) => {
                if (iceState === 'connected' || iceState === 'completed') this.emit('sfu-ice-connected', { roomId, peerId, transportId: transport.id });
                else if (iceState === 'disconnected' || iceState === 'failed') this.emit('sfu-ice-down', { roomId, peerId, transportId: transport.id, iceState });
            });
            return;
        }
        for (const entry of room.consumers.values()) {
            if (entry.transportId !== transport.id) continue;
            entry.consumer.on('producerclose', () => this.emit('consumer-closed', { roomId, consumerId: entry.consumer.id, peerId: entry.peerId, kind: entry.consumer.kind, reason: 'producerclose' }));
        }
    }

    /** The media plane is attached and says it carries `what` (`can` in its hello). Off, or Live's own worker: false. */
    planeCan(what, roomId) {
        const w = this.worker;
        return !!(mediaPlane.enabled() && w && w.attached && Array.isArray(w.can) && w.can.includes(what)) && !this.onLocal(roomId);
    }

    /**
     * Thumbnails and AI frames on a media plane that says `stills` (docs/media-plane.md, step 5): one paused plain video
     * consumer per stream, tagged `appData.still`, which each grab borrows in turn and the next Live takes back, instead
     * of one more consumer per grab. → { info (as createPlainConsumer's), rtpPort, rtcpPort, start(), release(ok) }, or
     * null (switch off, an older plane, no room: the caller makes its own consumer, as today). start() resumes it (a
     * video consumer that resumes asks for a keyframe); release() pauses it again, and closes it after a failed grab.
     */
    async borrowStill(roomId, producerId) {
        const room = this.rooms.get(roomId);
        if (!room || !producerId || !this.planeCan('stills', roomId)) return null;
        let done;
        const mine = new Promise((resolve) => { done = resolve; });
        const before = room.stillTurn || Promise.resolve();
        room.stillTurn = before.then(() => mine);
        await before;
        const guard = setTimeout(() => done(), 30000);   // a grab that never says it is done
        if (guard.unref) guard.unref();
        let still = room.still;
        try {
            if (still && (still.consumer.closed || still.transport.closed || still.consumer.producerId !== producerId)) {
                this.closePlainConsumer(roomId, still.transport.id);
                if (room.still === still) room.still = null;   // gone now, not once its transport's close is heard
                still = null;
            }
            if (!still) {
                const { rtpPort, rtcpPort } = await allocateRtpPair(27100);
                const info = await this.createPlainConsumer(roomId, producerId, '127.0.0.1', rtpPort, rtcpPort,
                    { paused: true, appData: { still: { rtpPort, rtcpPort } } });
                const transport = room.transports.get(`plain-${info.transportId}`);
                still = this._keepStill({ roomId, transport, consumer: room.consumers.get(info.consumerId)?.consumer, info });
                if (!still) throw new Error(`room ${roomId} closed while its still was made`);
            }
        } catch (err) { clearTimeout(guard); done(); throw err; }
        let out = false;
        const { consumer, transport } = still;
        return {
            info: still.info, rtpPort: still.rtpPort, rtcpPort: still.rtcpPort,
            start: async () => {
                if (out) return;
                out = true;
                await this.setPlainConsumerPaused(roomId, transport.id, false);
                // As a fresh consumer's ladder (_trackPlainConsumer): the resume's keyframe may come before ffmpeg listens.
                for (const ms of [500, 1500, 3000]) {
                    const t = setTimeout(() => { if (out && !consumer.closed && !consumer.paused) consumer.requestKeyFrame().catch(() => {}); }, ms);
                    if (t.unref) t.unref();
                }
            },
            release: async (ok) => {
                out = false;
                clearTimeout(guard);
                try {
                    if (!ok) this.closePlainConsumer(roomId, transport.id);
                    else if (!consumer.closed) await consumer.pause();
                } catch { /* gone: the next grab makes another */ }
                done();
            },
        };
    }

    /**
     * A plane room this Live lets go of without closing anything there (the plane died, or an attach lists what it holds
     * now). Its still's port pair is given back here: the stand-ins of a lost connection never hear their close, so the
     * pair stayed held for the life of this Live, and each plane that died took one more of the stills' 150 pairs.
     * At an attach the still the plane still holds is taken back and held again (_keepStill).
     */
    _forgetPlaneRoom(roomId, room) {
        if (this.rooms.get(roomId) === room) this.rooms.delete(roomId);
        const still = room.still;
        room.still = null;
        if (still && still.rtpPort) holdRtpPair(still.rtpPort, false);
    }

    /** A still consumer, made or taken back from the plane: kept in its room, its port pair held while it lives. */
    _keepStill({ roomId, transport, consumer, info }) {
        const room = this.rooms.get(roomId);
        const other = room && room.still && room.still.transport !== transport && !room.still.transport.closed && !room.still.consumer.closed;
        if (!room || !consumer || transport.closed || other) {
            this.closePlainConsumer(roomId, transport.id);   // nothing reads it, or the room has its still already
            return null;
        }
        // One before it whose close is not heard yet (its consumer went first): closed now, the fresh one is the room's.
        if (room.still && room.still.transport !== transport) this.closePlainConsumer(roomId, room.still.transport.id);
        const { rtpPort, rtcpPort } = transport.appData.still;
        const still = room.still = { transport, consumer, info, rtpPort, rtcpPort };
        holdRtpPair(rtpPort, true);
        transport.observer.once('close', () => { if (room.still === still) room.still = null; holdRtpPair(rtpPort, false); });
        if (!consumer.paused) consumer.pause().catch(() => {});   // the Live before stopped in the middle of a grab
        return still;
    }

    _newRoom(router) {
        return {
            router,
            producers: new Map(),
            consumers: new Map(),
            transports: new Map(),
            plainRecordingTimers: new Map(),
            plainRecordingTransportConsumers: new Map(),
        };
    }

    /**
     * Create or get a room for a stream
     */
    async getOrCreateRoom(roomId) {
        if (this.rooms.has(roomId)) return this.rooms.get(roomId);

        if (!this.worker || !this.ready) {
            throw new Error('WebRTC SFU not initialized');
        }

        // One room per id, whoever asks first (12-14): two asks at once (the broadcaster's capabilities and transport, now
        // sent together; a viewer joining as the stream starts) each made a router, and the later one replaced the first
        // in the map, a router left running with nobody in it.
        if (!this._roomsOpening) this._roomsOpening = new Map();
        if (this._roomsOpening.has(roomId)) return this._roomsOpening.get(roomId);
        const opening = (async () => {
            // Draining (LIVE_MEDIA_PLANE=drain): a new stream goes to Live's own worker even with the plane attached,
            // started again if it died; the plane only when it cannot start.
            const worker = (mediaPlane.draining() && (this.local || await this._startLocal())) || this.worker;
            const own = !!worker && worker === this.local;
            if (own) this._localOpening = (this._localOpening || 0) + 1;   // _retireLocal waits for it
            try {
                const router = await worker.createRouter({
                    mediaCodecs: config.mediasoup.mediaCodecs,
                    appData: { roomId },   // a media plane names the room to the next Live (docs/media-plane.md)
                });

                const room = this._newRoom(router);
                if (own) room.local = true;   // made on Live's own worker: it stays there until it ends

                this.rooms.set(roomId, room);
                console.log(`[WebRTC] Room created: ${roomId}`);
                return room;
            } finally {
                if (own) { this._localOpening--; this._retireLocal(); }
            }
        })();
        this._roomsOpening.set(roomId, opening);
        try { return await opening; } finally { this._roomsOpening.delete(roomId); }
    }

    /**
     * Get router RTP capabilities for a room
     */
    async getRouterCapabilities(roomId) {
        const room = await this.getOrCreateRoom(roomId);
        return room.router.rtpCapabilities;
    }

    /**
     * Create a WebRTC transport (for producer or consumer)
     */
    async createTransport(roomId, peerId, options = {}) {
        const viewerCurrent = options.viewerCurrent;
        const room = viewerCurrent ? this.rooms.get(roomId) : await this.getOrCreateRoom(roomId);
        if (viewerCurrent && (!room || !viewerCurrent())) return null;

        const transportOptions = {
            listenIps: [{
                ip: config.mediasoup.listenIp,
                announcedIp: config.mediasoup.announcedIp,
            }],
            enableUdp: true,
            enableTcp: true,
            preferUdp: true,
            // Higher starting estimate → the bandwidth estimator lets viewers pull full-quality
            // video within the first second instead of climbing from 1 Mbps. It still adapts
            // down under real congestion; this only raises the initial ceiling.
            initialAvailableOutgoingBitrate: 3000000,
            // Who it is for: a media plane hands it back to the next Live with this (WHIP and WHEP add their session).
            appData: { peerId, ...(options.appData || {}) },
        };

        // Allow callers (e.g. WHIP ingest) to override transport settings.
        // iceConsentTimeout: 0 disables RFC 7675 consent checks — needed for
        // OBS/libdatachannel WHIP clients that don't respond to consent requests.
        if (typeof options.iceConsentTimeout === 'number') {
            transportOptions.iceConsentTimeout = options.iceConsentTimeout;
        }

        const transport = await room.router.createWebRtcTransport(transportOptions);
        const key = `${peerId}-${transport.id}`;
        const release = () => {
            if (room.transports.get(key) === transport) room.transports.delete(key);
            try { if (!transport.closed) transport.close(); } catch { /* already closing */ }
        };
        if (viewerCurrent && (!viewerCurrent() || this.rooms.get(roomId) !== room)) {
            release();
            return null;
        }
        if (viewerCurrent && transport.closed) throw new Error('Transport closed during setup');
        // Its age tells a producer still connecting from a dead one (broadcast-server: viewers wait for a new one).
        try { transport.appData.createdAt = Date.now(); } catch { /* appData is mediasoup's own object */ }

        console.log(`[WebRTC] Transport ${transport.id} (${peerId}) listenIp=${config.mediasoup.listenIp}, announcedIp=${config.mediasoup.announcedIp}`);

        transport.on('dtlsstatechange', (dtlsState) => {
            if (dtlsState !== 'connected') this._invalidateRecorderTransport(transport);
            const localRole = transport.dtlsParameters?.role || 'unknown';
            console.log(`[WebRTC] Transport ${transport.id} (${peerId}) DTLS: ${dtlsState} local_role=${localRole}`);
            if (dtlsState === 'closed' || dtlsState === 'failed') {
                console.log(`[WebRTC] Closing transport ${transport.id} (${peerId}) due to DTLS ${dtlsState}`);
                transport.close();
            }
            // A viewer's picture starts on a keyframe, which mediasoup waits for before it sends any video (12-15, a phone
            // viewer's first frame: 11-15 s at 150 ms and a 4x CPU). The consumer's own requests (0, 0.4, 1.2 s after it
            // is made) came before this connection could carry anything: the first two were lost and the picture waited
            // for the third. Asked again the moment the connection is up, for every picture it carries.
            if (dtlsState === 'connected') this._keyframesFor(room, transport.id, peerId);
        });

        transport.on('icestatechange', (iceState) => {
            if (iceState !== 'connected' && iceState !== 'completed') this._invalidateRecorderTransport(transport);
            console.log(`[WebRTC] Transport ${transport.id} (${peerId}) ICE: ${iceState}`);
            if (!String(peerId).startsWith('sfu-')) return;
            // A studio's send transport (sfu-peer-N) is up: viewers queued while it connected can watch now.
            if (iceState === 'connected' || iceState === 'completed') {
                this.emit('sfu-ice-connected', { roomId, peerId, transportId: transport.id });
            // …and down. In the week to 2026-12-17 none of the 23 such spells ever came back by itself (a median of
            // 134 s; stream 3408: four viewers sat on its dead picture for 3 min 27 s while the server said nothing).
            // The broadcast server acts on this (broadcast-server.js `_onStudioSendTransportDown`).
            } else if (iceState === 'disconnected' || iceState === 'failed') {
                this.emit('sfu-ice-down', { roomId, peerId, transportId: transport.id, iceState });
            }
        });

        room.transports.set(key, transport);

        const candidates = transport.iceCandidates;
        console.log(`[WebRTC] Transport ${transport.id} (${peerId}) created — ICE candidates:`, candidates.map(c => `${c.protocol}://${c.ip}:${c.port}`).join(', '));

        return {
            id: transport.id,
            iceParameters: transport.iceParameters,
            iceCandidates: transport.iceCandidates,
            dtlsParameters: transport.dtlsParameters,
            ...(viewerCurrent ? { release, isUsable: () => room.transports.get(key) === transport && !transport.closed } : {}),
        };
    }

    /**
     * Connect a transport (complete DTLS handshake)
     */
    async connectTransport(roomId, peerId, transportId, dtlsParameters) {
        const room = this.rooms.get(roomId);
        if (!room) throw new Error('Room not found');

        const transport = room.transports.get(`${peerId}-${transportId}`);
        if (!transport) throw new Error('Transport not found');

        console.log(`[WebRTC] connectTransport called for transport ${transport.id} (${peerId}) remote DTLS role=${dtlsParameters.role} fingerprints=${Array.isArray(dtlsParameters.fingerprints) ? dtlsParameters.fingerprints.map(f => f.algorithm).join(',') : 'none'}`);
        await transport.connect({ dtlsParameters });
        console.log(`[WebRTC] connectTransport request accepted for transport ${transport.id} (${peerId}); local DTLS role=${transport.dtlsParameters.role}`);
    }

    /**
     * Create a producer (streamer sending media)
     */
    async produce(roomId, peerId, transportId, kind, rtpParameters) {
        const room = this.rooms.get(roomId);
        if (!room) throw new Error('Room not found');

        const transport = room.transports.get(`${peerId}-${transportId}`);
        if (!transport) throw new Error('Transport not found');

        // At most one keyframe request every 2 s reaches the broadcaster (mediasoup's default passes every one): each new
        // viewer, recorder, restream and relay asked at once, 8 to 12 keyframes in 10 s from a phone (12-11), and a
        // phone's hardware H.264 encoder is the one that suffers.
        const producer = await transport.produce({ kind, rtpParameters, ...(kind === 'video' ? { keyFrameRequestDelay: 2000 } : {}) });

        room.producers.set(producer.id, { producer, peerId, transportId });
        producer.observer?.on('pause', () => {
            this._recorderProducerEpoch.set(producer, (this._recorderProducerEpoch.get(producer) || 0) + 1);
        });
        console.log(`[WebRTC] Producer created: ${producer.id} (${kind}) in room ${roomId} on transport ${transportId}`);

        producer.on('transportclose', () => {
            console.log(`[WebRTC] Producer ${producer.id} (${kind}) transport closed in room ${roomId}`);
            room.producers.delete(producer.id);
            this.emit('producer-removed', { roomId, producerId: producer.id, kind });
        });

        this.emit('producer-added', { roomId, producerId: producer.id, kind, peerId });

        return { id: producer.id };
    }

    /**
     * Create a consumer (viewer receiving media)
     */
    /** A keyframe for every video consumer a just-connected transport carries (its picture starts on one). */
    _keyframesFor(room, transportId, peerId) {
        for (const { consumer, transportId: t } of room.consumers.values()) {
            if (t !== transportId || consumer.closed || consumer.kind !== 'video') continue;
            consumer.requestKeyFrame()
                .then(() => console.log(`[WebRTC] Keyframe requested on connect for video consumer ${consumer.id} (${peerId})`))
                .catch((err) => console.warn(`[WebRTC] Keyframe request on connect failed for consumer ${consumer.id}:`, err.message));
        }
    }

    async consume(roomId, peerId, transportId, producerId, rtpCapabilities, { viewerCurrent } = {}) {
        if (viewerCurrent && !viewerCurrent()) return null;
        const room = this.rooms.get(roomId);
        if (!room) throw new Error('Room not found');

        if (!room.router.canConsume({ producerId, rtpCapabilities })) {
            throw new Error('Cannot consume this producer');
        }

        const key = `${peerId}-${transportId}`;
        const transport = room.transports.get(key);
        if (!transport) throw new Error('Transport not found');
        const producer = room.producers.get(producerId)?.producer;

        const consumer = await transport.consume({
            producerId,
            rtpCapabilities,
            paused: false,
        });

        const release = () => {
            if (room.consumers.get(consumer.id)?.consumer === consumer) room.consumers.delete(consumer.id);
            try { if (!consumer.closed) consumer.close(); } catch { /* already closing */ }
        };
        if (viewerCurrent && (!viewerCurrent() || this.rooms.get(roomId) !== room ||
            room.transports.get(key) !== transport || transport.closed)) {
            release();
            return null;
        }
        if (viewerCurrent && (consumer.closed || (producer &&
            (producer.closed || room.producers.get(producerId)?.producer !== producer)))) {
            release();
            throw new Error('Producer closed during viewer setup');
        }
        room.consumers.set(consumer.id, { consumer, peerId, transportId: transport.id });

        consumer.on('transportclose', () => {
            console.log(`[WebRTC] Consumer ${consumer.id} (${consumer.kind}) transport closed`);
            if (room.consumers.get(consumer.id)?.consumer === consumer) room.consumers.delete(consumer.id);
        });

        consumer.on('producerclose', () => {
            const registered = room.consumers.get(consumer.id)?.consumer === consumer;
            console.log(`[WebRTC] Consumer ${consumer.id} (${consumer.kind}) producer closed — closing consumer`);
            release();
            if (!registered || this.rooms.get(roomId) !== room) return;
            // The viewer is now consuming nothing of this kind: its picture is frozen and a keyframe ask has nothing to
            // ask (asked=0). The broadcast server moves it to the current producer, or says the source is gone, at once
            // (streams 3400 and 3407, 2026-12-17: 20-24 s frozen waiting for a ladder that could not help).
            this.emit('consumer-closed', { roomId, consumerId: consumer.id, peerId, kind: consumer.kind, reason: 'producerclose' });
        });

        // Log the producer state and consumer startup state
        const producerEntry = room.producers.get(producerId);
        const producerTransportKey = producerEntry ? `${producerEntry.peerId}-${producerEntry.transportId}` : null;
        const producerTransport = producerTransportKey ? room.transports.get(producerTransportKey) : null;
        console.log(`[WebRTC] Consumer ${consumer.id} (${consumer.kind}) for ${peerId} in room ${roomId} — paused=${consumer.paused} producer transport state: ${producerTransport?.connectionState || 'unknown'}`);

        // For video consumers, request a keyframe multiple times so late-joining viewers
        // do not have to wait for an OBS GOP boundary or missed single keyframe request.
        if (consumer.kind === 'video') {
            const scheduleKeyframe = (delayMs, attempt) => {
                setTimeout(async () => {
                    if (consumer.closed || transport.closed || this.rooms.get(roomId) !== room ||
                        room.consumers.get(consumer.id)?.consumer !== consumer) return;
                    try {
                        await consumer.requestKeyFrame();
                        console.log(`[WebRTC] Keyframe request #${attempt} sent for video consumer ${consumer.id} (${peerId})`);
                    } catch (err) {
                        console.warn(`[WebRTC] Keyframe request #${attempt} failed for consumer ${consumer.id} (${peerId}):`, err.message);
                    }
                }, delayMs);
            };
            scheduleKeyframe(0, 1);
            scheduleKeyframe(400, 2);
            scheduleKeyframe(1200, 3);
        }

        return {
            id: consumer.id,
            producerId: consumer.producerId,
            kind: consumer.kind,
            rtpParameters: consumer.rtpParameters,
            ...(viewerCurrent ? {
                release,
                isUsable: () => room.consumers.get(consumer.id)?.consumer === consumer && !consumer.closed &&
                    (!producer || (!producer.closed && room.producers.get(producerId)?.producer === producer)),
            } : {}),
        };
    }

    /**
     * Create a Plain RTP transport (for FFmpeg-based streaming)
     */
    async createPlainTransport(roomId) {
        const room = await this.getOrCreateRoom(roomId);

        const transport = await room.router.createPlainTransport({
            listenIp: { ip: config.mediasoup.listenIp, announcedIp: config.mediasoup.announcedIp },
            rtcpMux: false,
            comedia: true,
        });

        return {
            id: transport.id,
            ip: transport.tuple.localIp,
            port: transport.tuple.localPort,
            rtcpPort: transport.rtcpTuple ? transport.rtcpTuple.localPort : undefined,
        };
    }

    /**
     * Create a PlainRtpTransport consumer for piping media to FFmpeg.
     * Used for WebRTC → RTMP restreaming.
     * 
     * @param {string} roomId - SFU room ID (e.g., 'stream-42')
     * @param {string} producerId - The producer to consume
     * @param {string} remoteIp - Where to send RTP (FFmpeg listen address)
     * @param {number} remoteRtpPort - FFmpeg RTP listen port
     * @param {number} remoteRtcpPort - FFmpeg RTCP listen port
     * @param {{ keyframeEverySec?: number, paused?: boolean, appData?: object }} [opts] - keyframeEverySec: keep asking the source for a keyframe this often
     *   (a recording: see RECORDING_KEYFRAME_SEC in recorder.js); appData: the transport's tag, which a media plane hands
     *   to the next Live (the recorder's `recording`, docs/media-plane.md)
     * @returns {{ transportId, consumerId, kind, rtpParameters, payloadType, ssrc, clockRate }}
     */
    async createPlainConsumer(roomId, producerId, remoteIp, remoteRtpPort, remoteRtcpPort, opts = {}) {
        const room = this.rooms.get(roomId);
        if (!room) throw new Error(`Room ${roomId} not found`);

        // Every rtcpMux:false plain transport burns TWO ports out of the worker's
        // rtcMinPort..rtcMaxPort range, which the .env.example sizes at just 101 ports
        // (10000-10100) and which WebRtcTransports draw from as well. Exhaustion shows up
        // here as an opaque mediasoup error, and for the RS passthrough relay that means
        // _run() throws -> _scheduleRestart() -> a brand new producer (new SSRC) on
        // RobotStreamer. Name the failure so it is diagnosable instead of looking like a
        // random relay restart.
        let transport;
        try {
            transport = await room.router.createPlainTransport({
                listenIp: { ip: '127.0.0.1' },
                rtcpMux: false,
                comedia: false,
                ...(opts.appData ? { appData: { peerId: '__restream__', ...opts.appData } } : {}),
            });
        } catch (err) {
            console.error(`[WebRTC] createPlainTransport failed in room ${roomId} ` +
                `(RTC port range ${config.mediasoup.minPort}-${config.mediasoup.maxPort}, ` +
                `${room.transports.size} transports open in this room): ${err.message}`);
            throw err;
        }

        let consumer;
        try {
            await transport.connect({ ip: remoteIp, port: remoteRtpPort, rtcpPort: remoteRtcpPort });
            consumer = await transport.consume({
                producerId,
                rtpCapabilities: room.router.rtpCapabilities,
                paused: opts.paused === true,
            });
        } catch (err) {
            try { transport.close(); } catch { /* gone */ }
            throw err;
        }

        return this._trackPlainConsumer(room, roomId, transport, consumer, opts);
    }

    /** A plain consumer and its transport, kept in the room with their cleanup and keyframe timers (made, or carried on by a media plane). */
    _trackPlainConsumer(room, roomId, transport, consumer, opts = {}) {
        const key = `plain-${transport.id}`;
        room.transports.set(key, transport);
        room.consumers.set(consumer.id, { consumer, peerId: '__restream__' });
        room.plainRecordingTransportConsumers.set(transport.id, consumer.id);

        const clearPlainRecordingTimers = () => {
            const timers = room.plainRecordingTimers.get(consumer.id) || [];
            for (const timer of timers) {
                try { clearTimeout(timer); } catch {}
            }
            room.plainRecordingTimers.delete(consumer.id);
            room.plainRecordingTransportConsumers.delete(transport.id);
        };

        consumer.on('transportclose', () => {
            room.consumers.delete(consumer.id);
            clearPlainRecordingTimers();
        });

        consumer.on('producerclose', () => {
            // Producer died (broadcaster disconnected) — close transport to free the RTP port
            room.consumers.delete(consumer.id);
            clearPlainRecordingTimers();
            room.transports.delete(key);
            try { transport.close(); } catch {}
        });

        const codec = consumer.rtpParameters.codecs[0];
        const encoding = consumer.rtpParameters.encodings?.[0];

        if (consumer.kind === 'video' && typeof consumer.requestKeyFrame === 'function') {
            const scheduleKeyframe = (delayMs, attempt) => {
                const timer = setTimeout(async () => {
                    try {
                        if (consumer.closed || consumer.paused) return;
                        await consumer.requestKeyFrame();
                        if (DEBUG_MEDIA) console.log(`[WebRTC] Recording keyframe request #${attempt} sent for consumer ${consumer.id} in room ${roomId}`);
                    } catch (err) {
                        console.warn(`[WebRTC] Recording keyframe request #${attempt} failed for consumer ${consumer.id} in room ${roomId}:`, err.message);
                    }
                }, delayMs);
                const timers = room.plainRecordingTimers.get(consumer.id) || [];
                timers.push(timer);
                room.plainRecordingTimers.set(consumer.id, timers);
            };

            scheduleKeyframe(0, 1);
            scheduleKeyframe(500, 2);
            scheduleKeyframe(1500, 3);
            scheduleKeyframe(3000, 4);
            // A browser encoder sends a keyframe only when asked (a viewer joining, a loss), so a recording went 100 s
            // without one (stream 2795, 2026-10-26). The recorder writes a fragment per keyframe: until the next one,
            // the newest footage is not in the file, so a clip of the last 30 s was cut 80 s short of the moment, and
            // the live rewind moved in steps as long as the gaps. Asking every few seconds keeps the file seconds
            // behind live, like an OBS keyframe interval. Cleared with the other timers (clearTimeout clears an
            // interval too).
            const every = Number(opts.keyframeEverySec) || 0;
            if (every > 0) {
                const steady = setInterval(() => {
                    if (consumer.closed || consumer.paused) return;
                    consumer.requestKeyFrame().catch(() => {});
                }, every * 1000);
                if (steady.unref) steady.unref();
                const timers = room.plainRecordingTimers.get(consumer.id) || [];
                timers.push(steady);
                room.plainRecordingTimers.set(consumer.id, timers);
            }
        }

        return {
            transportId: transport.id,
            consumerId: consumer.id,
            kind: consumer.kind,
            rtpParameters: consumer.rtpParameters,
            payloadType: codec?.payloadType,
            clockRate: codec?.clockRate,
            mimeType: codec?.mimeType,
            channels: codec?.channels,
            ssrc: encoding?.ssrc,
            codecParameters: codec?.parameters,
            rtcpFeedback: codec?.rtcpFeedback || [],
            headerExtensions: consumer.rtpParameters.headerExtensions || [],
        };
    }

    /** Write down on a plain transport what the next Live needs to carry it on (a media plane's tag; nothing in-process). */
    async tagPlainTransport(roomId, transportId, appData) {
        const transport = this.rooms.get(roomId)?.transports.get(`plain-${transportId}`);
        if (transport && typeof transport.tag === 'function') await transport.tag(appData);
    }

    /** Pause the old RTP output before any prepared replacement can send to Media. */
    async setPlainConsumerPaused(roomId, transportId, paused) {
        const room = this.rooms.get(roomId);
        const id = room?.plainRecordingTransportConsumers.get(transportId);
        const consumer = room?.consumers.get(id)?.consumer;
        if (!consumer || consumer.closed) {
            if (paused) return;   // a closed consumer is already silent
            throw new Error('Plain RTP consumer disappeared before activation');
        }
        if (paused) await consumer.pause();
        else await consumer.resume();   // mediasoup requests a keyframe when a video consumer resumes
    }

    /**
     * Close a PlainRtpTransport and its consumer.
     * @param {string} roomId
     * @param {string} transportId
     */
    closePlainConsumer(roomId, transportId) {
        const room = this.rooms.get(roomId);
        if (!room) return;

        const key = `plain-${transportId}`;
        const transport = room.transports.get(key);
        if (transport) {
            const consumerId = room.plainRecordingTransportConsumers.get(transportId);
            const timers = room.plainRecordingTimers.get(consumerId) || [];
            for (const timer of timers) {
                try { clearTimeout(timer); } catch {}
            }
            room.plainRecordingTimers.delete(consumerId);
            room.plainRecordingTransportConsumers.delete(transportId);
            // Drop the consumer entry here rather than waiting on the 'transportclose'
            // event, so a concurrent requestConsumerKeyFrame() can never reach a consumer
            // whose transport is already gone.
            if (consumerId) room.consumers.delete(consumerId);
            try { transport.close(); } catch {}
            room.transports.delete(key);
        }
    }

    /**
     * Direct (in-process) RTP passthrough consumer for the RobotStreamer raw relay.
     * A DirectTransport delivers the producer's ENCODED RTP to a callback in-process —
     * lossless (no UDP socket, no packet drop) and with zero decode/re-encode. The relay
     * forwards these packets straight into a werift PeerConnection that produces to RS,
     * so RobotStreamer receives goosely's bit-exact original video (no second encode).
     *
     * Uses this router's own capabilities so canConsume always succeeds; the caller reads
     * the returned consumer's payload type and mirrors it downstream. Subscribe to
     * consumer.on('rtp', buf) for packets and call consumer.requestKeyFrame() on RS PLI.
     * @returns {Promise<{ consumer, transport, transportKey, rtpParameters }>}
     */
    async createDirectPassthroughConsumer(roomId, producerId, rtpCapabilities = null) {
        const room = this.rooms.get(roomId);
        if (!room) throw new Error('Room not found');
        const caps = rtpCapabilities || room.router.rtpCapabilities;
        if (!room.router.canConsume({ producerId, rtpCapabilities: caps })) {
            throw new Error('Cannot consume this producer for passthrough');
        }

        const transport = await room.router.createDirectTransport();
        const consumer = await transport.consume({ producerId, rtpCapabilities: caps, paused: false });

        const transportKey = `direct-${transport.id}`;
        room.transports.set(transportKey, transport);
        room.consumers.set(consumer.id, { consumer, peerId: '__rs_passthrough__' });

        consumer.on('transportclose', () => {
            room.consumers.delete(consumer.id);
            room.transports.delete(transportKey);
        });
        consumer.on('producerclose', () => {
            try { transport.close(); } catch {}
            room.consumers.delete(consumer.id);
            room.transports.delete(transportKey);
        });

        // Nudge the source for early keyframes so RS gets a decodable picture fast.
        if (consumer.kind === 'video') {
            for (const d of [0, 400, 1200]) setTimeout(() => { consumer.requestKeyFrame().catch(() => {}); }, d);
        }

        return { consumer, transport, transportKey, rtpParameters: consumer.rtpParameters };
    }

    closeDirectPassthroughConsumer(roomId, transportKey) {
        const room = this.rooms.get(roomId);
        if (!room) return;
        const transport = room.transports.get(transportKey);
        if (transport) {
            try { transport.close(); } catch {}
            room.transports.delete(transportKey);
        }
    }

    /**
     * Snapshot a plain consumer's liveness. When a downstream forwarder (the RS passthrough
     * relay) stops seeing RTP, this says whether the fault is here — consumer closed by some
     * other subsystem, paused, producer gone, or score collapsed — or further downstream.
     * Never throws; returns a flat object safe to drop straight into a log line.
     * @param {string} roomId
     * @param {string} consumerId
     */
    plainConsumerState(roomId, consumerId) {
        const room = this.rooms.get(roomId);
        if (!room) return { found: false, reason: 'room-gone' };
        const entry = room.consumers.get(consumerId);
        if (!entry?.consumer) return { found: false, reason: 'consumer-gone' };
        const c = entry.consumer;
        let producerAlive = false;
        try { producerAlive = !!room.producers.get(c.producerId) || !c.producerPaused; } catch { /* */ }
        return {
            found: true,
            closed: !!c.closed,
            paused: !!c.paused,
            producerPaused: !!c.producerPaused,
            producerAlive,
            score: c.score?.score ?? null,
            producerScore: c.score?.producerScore ?? null,
        };
    }

    /** Ask a consumer's source to emit a keyframe (relays a downstream PLI to the encoder). */
    async requestConsumerKeyFrame(roomId, consumerId) {
        const room = this.rooms.get(roomId);
        const entry = room?.consumers.get(consumerId);
        if (entry?.consumer && !entry.consumer.closed && entry.consumer.kind === 'video') {
            try { await entry.consumer.requestKeyFrame(); } catch { /* transient */ }
        }
    }

    /**
     * Check if a room has producers.
     * @param {string} roomId
     * @returns {boolean}
     */
    hasProducers(roomId) {
        const room = this.rooms.get(roomId);
        return room ? room.producers.size > 0 : false;
    }

    /**
     * Find a producer by kind (audio/video) in a room: the first one on the newest transport whose ICE is up, else the
     * first one on the newest transport.
     *
     * A broadcaster whose network changes (a phone moving between cell towers and Wi-Fi) produces again on a new
     * transport while the old producers stay open on the dead one until its transport closes. Picking the first open
     * producer, as this did until 2026-10-22, handed the recorder's next part, speech capture, restreams and live
     * thumbnails that dead producer: stream 2697 lost three recording parts (16 minutes) and its transcript that way.
     * Within one transport the first producer still wins, so a screen share next to the camera does not replace it.
     * Only the stream's broadcaster produces in its room (broadcast-server.js, whip-handler.js).
     * @param {string} roomId
     * @param {string} kind - 'audio' or 'video'
     * @returns {{ id: string, peerId: string }|null}
     */
    findProducerByKind(roomId, kind) {
        const room = this.rooms.get(roomId);
        if (!room) return null;
        const seen = new Set();
        let newest = null, healthy = null;
        for (const [id, { producer, peerId, transportId }] of room.producers) {
            if (producer.kind !== kind || producer.closed) continue;
            const key = `${peerId}-${transportId}`;
            if (seen.has(key)) continue;
            seen.add(key);
            newest = { id, peerId };
            const transport = room.transports.get(key);
            if (transport && (transport.iceState === 'connected' || transport.iceState === 'completed')) healthy = { id, peerId };
        }
        return healthy || newest;
    }

    _invalidateRecorderTransport(transport) {
        this._recorderTransportEpoch.set(transport, (this._recorderTransportEpoch.get(transport) || 0) + 1);
    }

    _recorderTransportUp(transport) {
        return transport && !transport.closed && transport.dtlsState === 'connected'
            && (transport.iceState === 'connected' || transport.iceState === 'completed');
    }

    _recorderTransportDead(transport) {
        return !transport || transport.closed || ['failed', 'closed'].includes(transport.dtlsState)
            || ['failed', 'closed'].includes(transport.iceState);
    }

    /** Before dropping an incumbent, distinguish a stale observation from a terminal producer/transport. */
    producerMayRecover(roomId, candidate) {
        const evidence = candidate && this._recorderEvidence.get(candidate);
        const room = this.rooms.get(roomId);
        const entry = evidence && room?.producers.get(candidate.id);
        return !!entry && entry.producer === evidence.producer && !entry.producer.closed &&
            !this._recorderTransportDead(room.transports.get(`${entry.peerId}-${entry.transportId}`));
    }

    /**
     * A recording's source that a media plane carried through Live's restart (recorder.adoptPlaneRecordings): the plane
     * was sending its RTP to Media all along, so it gets the evidence a fresh payload would give, bound to the producer
     * and transport as they are now. A transport that is not up gets none.
     */
    adoptSourceEvidence(roomId, candidate) {
        const room = this.rooms.get(roomId);
        const entry = candidate && room?.producers.get(candidate.id);
        const transport = entry && room.transports.get(`${entry.peerId}-${entry.transportId}`);
        if (!entry || entry.producer.closed || entry.producer.paused || !this._recorderTransportUp(transport)) return false;
        this._recorderEvidence.set(candidate, { producer: entry.producer, transport,
            epoch: this._recorderTransportEpoch.get(transport), producerEpoch: this._recorderProducerEpoch.get(entry.producer) });
        return true;
    }

    /** A selection remains usable only while this exact producer and its observed transport epoch are healthy. */
    producerEvidenceCurrent(roomId, candidate) {
        const evidence = candidate && this._recorderEvidence.get(candidate);
        if (!evidence) return false;
        const { producer, transport, epoch, producerEpoch } = evidence;
        const room = this.rooms.get(roomId);
        return room?.producers.get(candidate.id)?.producer === producer && !producer.closed && !producer.paused
            && room.transports.get(`${candidate.peerId}-${candidate.transportId}`) === transport
            && this._recorderTransportUp(transport) && this._recorderTransportEpoch.get(transport) === epoch
            && this._recorderProducerEpoch.get(producer) === producerEpoch;
    }

    /** Bound this recorder's observation; the Producer can also be watched by Live's first-media timer. */
    observeInboundMediaPayload(producer, onPayload, timeoutMs = RTP_PROBE_MS) {
        if (!producer || producer.closed || typeof producer.on !== 'function' || typeof producer.enableTraceEvent !== 'function') return () => {};
        let release;
        const timer = setTimeout(() => release?.(), timeoutMs).unref();
        release = subscribeInboundMediaPayload(producer, onPayload, { onStop: () => clearTimeout(timer) });
        return () => { clearTimeout(timer); release(); };
    }

    closeProducerProbes(samples) {
        if (!samples) return;
        for (const sample of samples.values()) sample.stop?.();
        samples.clear();
    }

    /**
     * What a room's producers of one kind are doing, newest first, for a caller that must not start anything on a
     * producer that sends nothing (the recorder):
     *   - 'sending': its transport is up (DTLS connected, ICE connected or completed) and a fresh nonempty media RTP payload arrived in this healthy wait;
     *   - 'dead': it has no transport, or one that is closed or has failed;
     *   - 'waiting': anything else — connecting, a connection that dropped and may come back, paused, or a transport
     *     that is up but has not shown fresh RTP yet.
     * findProducerByKind answers the newest producer open when none is up, which is right for "does this room have a
     * producer" and wrong for "record this": a part started on a producer whose transport is dead, or that never
     * connected, records nothing and ends as a zero-byte VOD (8 streams in the week to 2026-12-17).
     * @param {string} roomId
     * @param {string} kind - 'audio' or 'video'
     * @param {Map} samples - private to one wait; progress from earlier polls in that wait also counts.
     * @param {{deadline?: number, targetId?: string}} options - continuous until a finite deadline; otherwise short probes.
     * @returns {Promise<Array<{ id: string, peerId: string, transportId: string, state: 'sending'|'waiting'|'dead' }>>}
     */
    async producerLiveness(roomId, kind, samples, { deadline = null, targetId = null } = {}) {
        const room = this.rooms.get(roomId);
        if (!room) { this.closeProducerProbes(samples); return []; }
        const list = [];
        const present = new Set();
        for (const [id, { producer, peerId, transportId }] of room.producers) {
            if ((targetId && id !== targetId) || !producer || producer.kind !== kind || producer.closed) continue;
            present.add(producer);
            const transport = room.transports.get(`${peerId}-${transportId}`);
            const dead = this._recorderTransportDead(transport);
            const candidate = { id, peerId, transportId, state: dead ? 'dead' : 'waiting' };
            let sample = samples.get(producer);
            const epoch = transport && this._recorderTransportEpoch.get(transport);
            const producerEpoch = this._recorderProducerEpoch.get(producer);
            const up = !producer.paused && this._recorderTransportUp(transport);
            if (sample && (!up || sample.transport !== transport || sample.epoch !== epoch || sample.producerEpoch !== producerEpoch)) {
                sample.stop?.();
                samples.delete(producer);
                sample = null;
            }
            if (up) {
                if (!sample) {
                    sample = { producer, transport, epoch, producerEpoch, since: 0, received: false, stop: null };
                    samples.set(producer, sample);
                }
                const now = Date.now();
                if (deadline === null && !sample.received && sample.stop && now - sample.since >= RTP_PROBE_MS) {
                    sample.stop();
                    sample.stop = null;
                }
                const probeMs = deadline === null ? RTP_PROBE_MS : deadline - now;
                const mayProbe = deadline !== null || !sample.since || now - sample.since >= RTP_PROBE_MS + RTP_PROBE_REST_MS;
                if (probeMs > 0 && mayProbe && !sample.received && !sample.stop) {
                    sample.since = now;
                    sample.stop = this.observeInboundMediaPayload(producer, () => {
                        if (!this._recorderTransportUp(transport) || producer.paused
                            || this._recorderTransportEpoch.get(transport) !== epoch
                            || this._recorderProducerEpoch.get(producer) !== producerEpoch) return;
                        sample.received = true;
                        sample.stop?.();
                        sample.stop = null;
                    }, probeMs);
                }
                if (sample.received) {
                    candidate.state = 'sending';
                    this._recorderEvidence.set(candidate, sample);
                }
            }
            list.push(candidate);
        }
        for (const [producer, sample] of samples) {
            if (producer.kind !== kind || present.has(producer)) continue;
            sample.stop?.();
            samples.delete(producer);
        }
        return list.reverse();   // newest first (a Map keeps insertion order)
    }

    /**
     * Wait for a producer of a given kind to appear in a room.
     * Resolves with the producer info, or rejects on timeout.
     * @param {string} roomId
     * @param {string} kind - 'audio' or 'video'
     * @param {number} [timeoutMs=30000]
     * @returns {Promise<{ id: string, peerId: string }>}
     */
    waitForProducer(roomId, kind, timeoutMs = 30000) {
        const existing = this.findProducerByKind(roomId, kind);
        if (existing) return Promise.resolve(existing);

        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                this.removeListener('producer-added', handler);
                reject(new Error(`Timeout waiting for ${kind} producer in ${roomId}`));
            }, timeoutMs);

            const handler = (ev) => {
                if (ev.roomId === roomId && ev.kind === kind) {
                    clearTimeout(timer);
                    this.removeListener('producer-added', handler);
                    resolve({ id: ev.producerId, peerId: ev.peerId });
                }
            };

            this.on('producer-added', handler);
        });
    }

    /**
     * Get all producer IDs in a room
     */
    getProducers(roomId) {
        const room = this.rooms.get(roomId);
        if (!room) return [];
        return Array.from(room.producers.entries())
            .filter(([, { producer }]) => !producer.closed)
            .map(([id, { producer, peerId, transportId }]) => {
                // Check if the producer's backing transport is actually connected
                const tKey = `${peerId}-${transportId}`;
                const transport = room.transports.get(tKey);
                const dtlsState = transport ? transport.dtlsState : 'no-transport';
                const iceState = transport ? transport.iceState : 'no-transport';
                const createdAt = transport && transport.appData && transport.appData.createdAt;
                const ageMs = createdAt ? Date.now() - createdAt : null;
                return { id, peerId, kind: producer.kind, paused: producer.paused, dtlsState, iceState, ageMs, transportId,
                    codecs: (producer.rtpParameters?.codecs || []).map((c) => c.mimeType).filter(Boolean) };
            });
    }

    /**
     * Bytes every open producer in a room has received (mediasoup Producer.getStats byteCount, summed). A new producer
     * starts from 0, so a caller compares for a change, not a rise. 0 for a room that does not exist.
     */
    async producerBytes(roomId) {
        const room = this.rooms.get(roomId);
        if (!room) return 0;
        let total = 0;
        for (const { producer } of room.producers.values()) {
            if (producer.closed) continue;
            try { for (const st of await producer.getStats()) total += Number(st.byteCount) || 0; } catch { /* closed meanwhile */ }
        }
        return total;
    }

    /**
     * Bytes each open producer of one kind has received, oldest producer first (Map id → { kind, bytes, paused,
     * iceState, dtlsState }). Two readings a moment apart tell which producer is really sending: a broadcaster that
     * reconnects leaves its old producers open on a dead transport for a while, so "the newest one open" is then the
     * wrong answer (stream 3400, 2026-12-16: a restream sat on a producer that sent nothing). A producer that closes
     * while its stats are read is left out. Empty for a room that does not exist.
     */
    async producerBytesById(roomId, kind) {
        const out = new Map();
        const room = this.rooms.get(roomId);
        if (!room) return out;
        for (const [id, { producer, peerId, transportId }] of room.producers) {
            if (!producer || producer.closed || producer.kind !== kind) continue;
            let bytes = 0;
            try { for (const st of await producer.getStats()) bytes += Number(st.byteCount) || 0; } catch { continue; }
            const transport = room.transports.get(`${peerId}-${transportId}`);
            out.set(id, {
                kind: producer.kind,
                bytes,
                paused: !!producer.paused,
                iceState: transport ? transport.iceState : 'no-transport',
                dtlsState: transport ? transport.dtlsState : 'no-transport',
            });
        }
        return out;
    }

    /**
     * What the SFU really receives from a room's broadcaster, per kind (plan L23 R2): whether a producer exists, the
     * bytes it has received so far (mediasoup Producer.getStats byteCount, summed over its streams; the caller turns
     * two readings into a bitrate) and its score (0-10, the lowest of its streams). The studio trusts this over the
     * browser's own sender stats: a sender can look healthy while nothing reaches the server (stream 2827, 2026-10-30).
     */
    async ingestHealth(roomId) {
        const out = { video: { present: false, bytes: 0, score: null }, audio: { present: false, bytes: 0, score: null } };
        const room = this.rooms.get(roomId);
        if (!room) return out;
        for (const { producer } of room.producers.values()) {
            if (!producer || producer.closed || !out[producer.kind]) continue;
            const k = out[producer.kind];
            k.present = true;
            try { for (const st of await producer.getStats()) k.bytes += Number(st.byteCount) || 0; } catch { /* closed meanwhile */ }
            const scores = Array.isArray(producer.score) ? producer.score.map((x) => Number(x && x.score)).filter(Number.isFinite) : [];
            if (scores.length) k.score = Math.min(k.score == null ? 10 : k.score, ...scores);
        }
        return out;
    }

    /**
     * Get viewer count for a room
     */
    getViewerCount(roomId) {
        const room = this.rooms.get(roomId);
        if (!room) return 0;
        // Count unique consumer peers
        const peers = new Set();
        room.consumers.forEach(({ peerId }) => peers.add(peerId));
        return peers.size;
    }

    /** One WebRTC transport's state, or null when the room or the transport is gone. */
    transportState(roomId, peerId, transportId) {
        const transport = this.rooms.get(roomId)?.transports.get(`${peerId}-${transportId}`);
        if (!transport) return null;
        return { closed: !!transport.closed, iceState: transport.iceState, dtlsState: transport.dtlsState };
    }

    /**
     * Close one WebRTC transport and forget it. Its producers and consumers close with it (their 'transportclose'
     * handlers remove them and tell the broadcast server). Returns how many producers it carried, or -1 when there is
     * no such open transport.
     */
    closeTransport(roomId, peerId, transportId) {
        const room = this.rooms.get(roomId);
        const key = `${peerId}-${transportId}`;
        const transport = room && room.transports.get(key);
        if (!transport || transport.closed) return -1;
        let producers = 0;
        for (const entry of room.producers.values()) {
            if (entry.peerId === peerId && entry.transportId === transportId) producers++;
        }
        try { transport.close(); } catch { /* already closing */ }
        room.transports.delete(key);
        return producers;
    }

    /**
     * Close a room and all its transports
     */
    closeRoom(roomId) {
        const room = this.rooms.get(roomId);
        if (!room) return;

        room.transports.forEach(t => t.close());
        room.router.close();
        this.rooms.delete(roomId);
        console.log(`[WebRTC] Room closed: ${roomId}`);
        if (room.local) this._retireLocal();
    }

    /**
     * Close all rooms
     */
    closeAll() {
        // A media plane keeps every connection for the next Live: let go of it, close nothing there.
        if (mediaPlane.enabled()) {
            this._closed = true;
            // Rooms on Live's own worker end with Live, as with the switch off.
            for (const [roomId, room] of [...this.rooms]) if (room.local) this.closeRoom(roomId);
            if (this.local) { this.local.close(); this.local = null; }
            if (this.worker instanceof mediaPlane.Plane) this.worker.close();
            this.worker = null;
            this.rooms.clear();
            this.ready = false;
            return;
        }
        for (const roomId of this.rooms.keys()) {
            this.closeRoom(roomId);
        }
        if (this.worker) {
            this.worker.close();
        }
    }
}

module.exports = new WebRTCSFU();
