'use strict';
/**
 * One RobotStreamer passthrough in a process of its own, under the media plane (docs/media-plane.md, step 3b). The
 * plane forks it (server.js startRelay) and talks to it over IPC only. It runs Live's relay code
 * (server/integrations/rs-passthrough-relay.js) unchanged: the werift peer connection, the socket to RobotStreamer's
 * SFU and today's reconnect rules are here, so they go on while Live restarts, and a crash here ends this relay alone.
 * Its SFU is the plane: the plain consumers are made there and their RTP comes to this process's UDP sockets, and the
 * room's producers are sent here whenever they change, so it picks and follows its source as Live's SFU would.
 *
 * The token comes in an IPC message, never in argv or the env. It is masked out of every line this process prints
 * and out of every status it sends.
 */
const EventEmitter = require('events');

const tokens = new Set();
const mask = (text) => { let s = String(text); for (const t of tokens) s = s.split(t).join('[token]'); return s; };
for (const level of ['log', 'warn', 'error']) {
    const write = console[level].bind(console);
    console[level] = (...args) => write(mask(require('util').format(...args)));
}
// As server/index.js: werift leaves rejected promises behind, and one must not end the relay.
process.on('unhandledRejection', (reason) => console.error('[RS relay] unhandled rejection (kept alive):', (reason && reason.stack) || reason));

const relay = require('../integrations/rs-passthrough-relay');
const { findProducerByKind, waitForProducer } = Object.getPrototypeOf(require('../streaming/webrtc-sfu'));

const asks = new Map();
let seq = 0;
const ask = (m, a) => new Promise((resolve, reject) => {
    const n = ++seq;
    asks.set(n, { resolve, reject });
    process.send({ n, m, a });
});
const consumers = new Map();   // consumer id → closed

// What the relay uses of webrtc-sfu.js, on the plane's mediasoup.
const sfu = Object.assign(new EventEmitter(), {
    ready: true, rooms: new Map(), findProducerByKind, waitForProducer,
    async createPlainConsumer(roomId, producerId, ip, port) {
        const info = await ask('consume', { producerId, port });
        consumers.set(info.consumerId, false);
        return info;
    },
    closePlainConsumer(roomId, transportId) { ask('close', { transportId }).catch(() => {}); },
    requestConsumerKeyFrame(roomId, consumerId) { return ask('key', { consumerId }).catch(() => {}); },
    plainConsumerState(roomId, consumerId) {
        return consumers.has(consumerId) ? { found: true, closed: consumers.get(consumerId), via: 'media plane' } : { found: false, reason: 'consumer-gone' };
    },
});
relay._sfu = sfu;
relay.checksSignOff = false;   // Live owns the look after an end (rs-signoff.js), also for the plane's relays
// The stream's row is Live's: Live checks it and stops this relay when the stream ends (and at its attach).
relay._sourceLiveOverride = async () => true;

let streamId = null;
let stopping = false;
const stop = () => {
    if (stopping) return;
    stopping = true;
    try { relay.stopAll(); } catch { /* gone */ }
    setTimeout(() => process.exit(0), 700);   // the line's close goes out first, then the video connection (≤ 500 ms)
};

process.on('message', (msg) => {
    if (!msg || typeof msg !== 'object') return;
    if (msg.start) {
        const s = msg.start;
        tokens.add(s.token);
        streamId = Number(s.streamId);
        relay.start({ id: streamId }, { robot_id: s.robotId, token: s.token });   // its room is stream-<id>, as in Live
    } else if (msg.token) {
        // Handed again after Live's attach: the running session goes on; its next connect, or a retry of one that
        // gave up, uses it.
        tokens.add(msg.token);
        const session = relay.sessions.get(streamId);
        if (session) {
            const renewed = session.token !== msg.token;
            session.token = msg.token;
            if (session.state === 'failed' && (renewed || msg.retry)) relay.start({ id: streamId }, { robot_id: session.robotId, token: msg.token });
        }
    } else if (msg.stop) {
        stop();
    } else if (msg.room) {
        const room = { producers: new Map(), transports: new Map() };
        for (const p of msg.room) {
            room.producers.set(p.id, { producer: { kind: p.kind, closed: false }, peerId: p.peerId, transportId: p.transportId });
            room.transports.set(`${p.peerId}-${p.transportId}`, { iceState: p.iceState });
        }
        sfu.rooms.set(msg.roomId, room);
    } else if (msg.ev) {
        if (msg.ev.ev === 'consumer-closed') consumers.set(msg.ev.consumerId, true);
        else sfu.emit(msg.ev.ev, msg.ev);
    } else if (msg.n) {
        const waiting = asks.get(msg.n);
        asks.delete(msg.n);
        if (waiting && msg.e) waiting.reject(new Error(msg.e)); else if (waiting) waiting.resolve(msg.r);
    }
});
// The plane went away (its IPC channel closed): RobotStreamer is told now, not at its ICE timeout.
process.on('disconnect', stop);

setInterval(() => {
    if (streamId === null || !process.connected) return;
    const status = relay.status(streamId);
    process.send({ status: status && JSON.parse(mask(JSON.stringify(status))) });
}, 1000).unref();
