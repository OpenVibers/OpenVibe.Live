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
const EventEmitter = require('events');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const mediasoup = require('mediasoup');
const config = require('../config');
const { PROTOCOL, planeSocket, planeSecret, SDP_ARG } = require('./client');
const { redactUrl } = require('../utils/redact');

const FIELDS = ['kind', 'type', 'paused', 'producerId', 'rtpParameters', 'rtpCapabilities',
    'iceParameters', 'iceCandidates', 'iceState', 'dtlsParameters', 'dtlsState', 'tuple', 'rtcpTuple', 'appData'];
// What this plane carries beyond WHIP and WHEP (step 2: the recorder's plain RTP transports; step 3: the restreams'
// ffmpeg; step 4: the site's player and the browser studio, whose transports Live tags and takes back after its start;
// step 5: `stills`, one held video consumer per stream for thumbnails and AI frames, and `capture`, the speech
// capture's ffmpeg). Live asks for no more.
const CAN = ['plain', 'restream', 'broadcast', 'stills', 'capture'];
// A restream's ffmpeg, as the plane lists it. Its arguments hold the destination's address and key: never listed,
// tagged or logged here (docs/media-plane.md, step 3).
const PROCESS_FIELDS = ['pid', 'state', 'startedAt', 'sendingAt', 'exitCode', 'signalCode', 'appData'];
const SIGNALS = ['SIGTERM', 'SIGKILL', 'SIGINT'];
// What Live may ask of each kind of object (nothing else is reachable from the socket).
const CALLS = {
    router: ['close'],
    transport: ['connect', 'getStats', 'close'],
    producer: ['getStats', 'pause', 'resume', 'enableTraceEvent', 'close'],
    consumer: ['getStats', 'pause', 'resume', 'requestKeyFrame', 'close'],
    process: ['kill', 'close'],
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
    for (const k of t === 'process' ? PROCESS_FIELDS : FIELDS) if (o[k] !== undefined) d[k] = o[k];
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

/**
 * Step 3: run a restream's ffmpeg for Live, which outlives Live like the plain consumers it reads from. The SDP is
 * written here (the plane has a /tmp of its own) and its path takes the place of SDP_ARG. The plane notes 'sending'
 * at ffmpeg's first progress with a frame or output time, and 'ended' with its exit code or signal; an ended one is
 * kept until Live closes it, so a Live that was down hears how it ended.
 */
function spawnProcess({ id, bin, args, sdp, appData }) {
    if (!/^[0-9a-f-]{36}$/.test(String(id)) || objects.has(id)) throw new Error('a process needs a new id');
    if (path.basename(String(bin)) !== 'ffmpeg' || !Array.isArray(args) || !args.every((a) => typeof a === 'string')) {
        throw new Error('the media plane runs ffmpeg only');
    }
    const file = typeof sdp === 'string' ? path.join(os.tmpdir(), `openvibe-plane-${id}.sdp`) : null;
    if (file) fs.writeFileSync(file, sdp, { mode: 0o600 });
    const child = spawn(bin, args.map((a) => (a === SDP_ARG && file ? file : a)), { stdio: ['pipe', 'pipe', 'pipe'] });
    const o = Object.assign(new EventEmitter(), {
        id, child, pid: child.pid || null, state: 'started', startedAt: Date.now(), sendingAt: null, exitCode: null, signalCode: null,
        appData: appData && typeof appData === 'object' ? { ...appData } : {},
    });
    objects.set(id, { o, t: 'process', parent: null });
    const what = o.appData.restream ? `stream ${o.appData.restream.streamId} to destination ${o.appData.restream.destId}`
        : o.appData.capture ? `speech capture of stream ${o.appData.capture.streamId}` : 'a process';
    console.log(`[MediaPlane] ffmpeg ${o.pid} started (${what})`);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (d) => {
        if (!o.sendingAt && /^(frame=[1-9]|out_time_us=[1-9])/m.test(d)) {
            o.sendingAt = Date.now();
            o.state = 'sending';
            emit({ ev: 'state', id, k: 'state', v: 'sending' });
        }
        emit({ ev: 'out', id, s: 'stdout', d });
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (d) => emit({ ev: 'out', id, s: 'stderr', d: redactUrl(d) }));
    let ended = false;
    const end = (code, signal, error) => {
        if (ended) return;
        ended = true;
        if (file) fs.unlink(file, () => {});
        Object.assign(o, { state: 'ended', exitCode: code === undefined ? null : code, signalCode: signal || null });
        console.log(`[MediaPlane] ffmpeg ${o.pid} ended (${error ? 'could not start' : signal || `code ${code}`})`);
        emit({ ev: 'exit', id, code: o.exitCode, signal: o.signalCode, error: error || null });
        if (o.closing) objects.delete(id);
    };
    child.on('error', (err) => end(null, null, err.code || 'spawn failed'));
    child.on('close', (code, signal) => end(code, signal));
    o.kill = (signal) => { if (!ended) child.kill(SIGNALS.includes(signal) ? signal : 'SIGTERM'); return null; };
    // Live is done with it: an ended one is forgotten now, a running one once it has exited (SIGKILL after 5 s).
    o.close = () => {
        if (ended) return void objects.delete(id);
        o.closing = true;
        child.kill('SIGTERM');
        setTimeout(() => { if (!ended) child.kill('SIGKILL'); }, 5000).unref();
    };
    return describe(o, 'process', null);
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
    spawn: spawnProcess,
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
                console.log(`[MediaPlane] Live attached (protocol ${q.a.protocol}, can: ${CAN.join(', ')}); holding ${objects.size} object(s)`);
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
        for (const { o, t } of objects.values()) if (t === 'process') o.kill('SIGTERM');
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
