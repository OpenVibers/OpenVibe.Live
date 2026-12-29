'use strict';
/**
 * OpenVibe.Live media plane (docs/media-plane.md): the mediasoup worker in a process of its own, so a Live deploy,
 * which restarts Live, leaves the WHIP ingests and WHEP viewers it carries alone. Live drives it over a unix socket
 * (server/media-plane/client.js). Nothing here listens on the network except mediasoup's own RTP ports.
 *
 *   node server/media-plane/server.js   env: LIVE_MEDIA_PLANE_SECRET (32+ chars), LIVE_MEDIA_PLANE_SOCKET, MEDIASOUP_*
 *
 * The wire is one JSON object per line. A client first says {id: 0, m: 'hello', a: {secret, protocol}}; a wrong
 * secret closes the connection. Then {id, m, a} is answered {id, r} or {id, e}, and the plane's events
 * {ev, id, ...} go to the one attached Live. A new hello takes over from the connection before it (the next Live).
 */
const crypto = require('crypto');
const fs = require('fs');
const net = require('net');
const mediasoup = require('mediasoup');
const config = require('../config');
const { PROTOCOL, planeSocket, planeSecret } = require('./client');

const FIELDS = ['kind', 'type', 'paused', 'producerId', 'rtpParameters', 'rtpCapabilities',
    'iceParameters', 'iceCandidates', 'iceState', 'dtlsParameters', 'dtlsState', 'tuple', 'rtcpTuple', 'appData'];
// What this plane carries beyond WHIP and WHEP (step 2: the recorder's plain RTP transports; step 4: the site's player
// and the browser studio, whose transports Live tags and takes back after its start). Live asks for no more.
const CAN = ['plain', 'broadcast'];
// What Live may ask of each kind of object (nothing else is reachable from the socket).
const CALLS = {
    router: ['close'],
    transport: ['connect', 'getStats', 'close'],
    producer: ['getStats', 'pause', 'resume', 'enableTraceEvent', 'close'],
    consumer: ['getStats', 'pause', 'resume', 'requestKeyFrame', 'close'],
};
const MAKES = {
    createRouter: [null, 'router'], createWebRtcTransport: ['router', 'transport'], createPlainTransport: ['router', 'transport'],
    produce: ['transport', 'producer'], consume: ['transport', 'consumer'],
};

const objects = new Map();   // id → { o, t, parent }, in the order they were made (parents first)
let worker = null;
let live = null;             // the attached Live's socket

const send = (socket, msg) => { if (socket && !socket.destroyed) socket.write(JSON.stringify(msg) + '\n'); };
const emit = (msg) => send(live, msg);

function describe(o, t, parent) {
    const d = { t, parent, id: o.id };
    for (const k of FIELDS) if (o[k] !== undefined) d[k] = o[k];
    return d;
}

function track(o, t, parent) {
    objects.set(o.id, { o, t, parent });
    o.observer.once('close', () => { objects.delete(o.id); emit({ ev: 'close', id: o.id }); });
    if (t === 'transport') {
        o.on('icestatechange', (v) => emit({ ev: 'state', id: o.id, k: 'iceState', v }));
        o.on('dtlsstatechange', (v) => {
            emit({ ev: 'state', id: o.id, k: 'dtlsState', v });
            if (v === 'failed' || v === 'closed') o.close();   // as webrtc-sfu.js does, with or without a Live attached
        });
        o.on('routerclose', () => emit({ ev: 'routerclose', id: o.id }));
    }
    if (t === 'producer' || t === 'consumer') o.on('transportclose', () => emit({ ev: 'transportclose', id: o.id }));
    if (t === 'consumer') o.on('producerclose', () => emit({ ev: 'producerclose', id: o.id }));
    if (t === 'producer') {
        o.on('trace', (e) => {
            const p = e.info && e.info.rtpPacket;
            // mediasoup gives sizes as BigInt, which JSON cannot carry: without Number() no trace ever left the plane.
            emit({ ev: 'trace', id: o.id, e: { type: e.type, direction: e.direction, info: { rtpPacket: p ? { payloadSize: Number(p.payloadSize), payloadType: p.payloadType } : null } } });
        });
    }
    return describe(o, t, parent);
}

function held(id, t) {
    const entry = objects.get(id);
    if (!entry || entry.t !== t) throw new Error(`the media plane holds no ${t} ${id}`);
    return entry;
}

const METHODS = {
    async make({ parent, fn, options }) {
        const [from, t] = MAKES[fn] || [];
        if (!t) throw new Error(`cannot make ${fn}`);
        const owner = from ? held(parent, from).o : worker;
        return track(await owner[fn](options || {}), t, from ? parent : null);
    },
    async call({ id, fn, args }) {
        const entry = objects.get(id);
        if (!entry) throw new Error(`the media plane holds no object ${id}`);
        const { o, t, parent } = entry;
        if (!CALLS[t].includes(fn)) throw new Error(`cannot ${fn} a ${t}`);
        const result = await o[fn](...(Array.isArray(args) ? args : []));
        return { result: result === undefined ? null : result, self: describe(o, t, parent) };
    },
    // Live writes down what the next Live needs to carry an object on (a recording's start time) after making it.
    tag({ id, appData }) {
        const entry = objects.get(id);
        if (!entry) throw new Error(`the media plane holds no object ${id}`);
        if (appData && typeof appData === 'object') Object.assign(entry.o.appData, appData);
        return describe(entry.o, entry.t, entry.parent);
    },
    state() { return [...objects.values()].map(({ o, t, parent }) => describe(o, t, parent)); },
};

function sameSecret(given, secret) {
    const hash = (s) => crypto.createHash('sha256').update(String(s || '')).digest();
    return crypto.timingSafeEqual(hash(given), hash(secret));
}

function serve(socket, secret, startedAt) {
    let hello = false;
    let buffer = '';
    socket.setEncoding('utf8');
    socket.on('error', () => { /* a Live that went away */ });
    socket.on('close', () => { if (live === socket) live = null; });
    socket.on('data', (chunk) => {
        buffer += chunk;
        if (!hello && buffer.length > 4096) return socket.destroy();
        for (let at = buffer.indexOf('\n'); at >= 0; at = buffer.indexOf('\n')) {
            const line = buffer.slice(0, at);
            buffer = buffer.slice(at + 1);
            let q;
            try { q = JSON.parse(line); } catch { return socket.destroy(); }
            if (!hello) {
                if (q.m !== 'hello' || !sameSecret(q.a && q.a.secret, secret)) {
                    console.warn('[MediaPlane] refused a connection without the secret');
                    return socket.destroy();
                }
                hello = true;
                if (live && live !== socket) live.destroy();
                live = socket;
                console.log(`[MediaPlane] Live attached (protocol ${q.a.protocol}); holding ${objects.size} object(s)`);
                send(socket, { id: q.id, r: { protocol: PROTOCOL, pid: process.pid, workerPid: worker.pid, startedAt, can: CAN } });
                continue;
            }
            const method = METHODS[q.m];
            Promise.resolve()
                .then(() => { if (!method) throw new Error(`unknown method ${q.m}`); return method(q.a || {}); })
                .then((r) => send(socket, { id: q.id, r }), (err) => send(socket, { id: q.id, e: String((err && err.message) || err) }));
        }
    });
}

async function main() {
    const secret = planeSecret();
    const file = planeSocket();
    worker = await mediasoup.createWorker({ logLevel: 'warn', rtcMinPort: config.mediasoup.minPort, rtcMaxPort: config.mediasoup.maxPort });
    // Every connection it held is gone with it: exit, and systemd starts a fresh plane that Live attaches to.
    worker.on('died', () => { console.error('[MediaPlane] mediasoup worker died'); process.exit(1); });
    const startedAt = new Date().toISOString();
    try { fs.unlinkSync(file); } catch { /* none left over */ }
    const server = net.createServer((socket) => serve(socket, secret, startedAt));
    const umask = process.umask(0o177);   // the socket is the service user's alone (0600)
    await new Promise((resolve, reject) => server.once('error', reject).listen(file, resolve));
    process.umask(umask);
    console.log(`[MediaPlane] mediasoup worker ${worker.pid} ready on ${file} (RTP ${config.mediasoup.minPort}-${config.mediasoup.maxPort})`);
    const stop = (signal) => {
        console.log(`[MediaPlane] ${signal}: closing ${objects.size} object(s)`);
        server.close();
        try { fs.unlinkSync(file); } catch { /* gone */ }
        worker.close();
        process.exit(0);
    };
    process.once('SIGTERM', () => stop('SIGTERM'));
    process.once('SIGINT', () => stop('SIGINT'));
}

if (require.main === module) {
    main().catch((err) => { console.error(`[MediaPlane] cannot start: ${err.message}`); process.exit(1); });
}

module.exports = { _METHODS: METHODS, _sameSecret: sameSecret };
