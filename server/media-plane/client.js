'use strict';
/**
 * Live's side of the media plane (docs/media-plane.md). With LIVE_MEDIA_PLANE on, the mediasoup worker runs in its own
 * process (server/media-plane/server.js) and a Live restart leaves it, and every WHIP and WHEP connection it carries,
 * alone. This file gives server/streaming/webrtc-sfu.js stand-ins shaped like mediasoup's own objects (a worker,
 * routers, WebRTC transports, producers, consumers) that forward each call over the plane's unix socket, so the SFU,
 * the WHIP and the WHEP code run unchanged on top of it. Off (the default), nothing here is used.
 *
 * Nothing starts at module load: a connection is made only by webrtcSFU.init() (never under LIVE_DRILL).
 */
const crypto = require('crypto');
const EventEmitter = require('events');
const fs = require('fs');
const net = require('net');
const path = require('path');
const paths = require('../paths');

const PROTOCOL = 1;   // the wire's version: a plane and a Live that differ refuse each other (docs/media-plane.md)
const SDP_ARG = '{sdp}';   // in a restream's ffmpeg arguments: the plane puts the path of the SDP it wrote there

/**
 * The OpenSSL FFmpeg for RTMPS (GnuTLS drops long TLS sessions at a rekey): RESTREAM_OPENSSL_FFMPEG, else
 * <data dir>/bin/ffmpeg (shared across releases), else the checkout's bin/ffmpeg. Null when there is none.
 */
function opensslFfmpegPath() {
    for (const p of [paths.dir('RESTREAM_OPENSSL_FFMPEG', 'bin', 'ffmpeg'), path.join(__dirname, '../../bin/ffmpeg')]) {
        try { if (fs.statSync(p).isFile()) return p; } catch { /* next */ }
    }
    return null;
}
// The programs a restream may ask the plane for, by name: the plane finds the path in its own settings.
const PROGRAMS = { ffmpeg: () => 'ffmpeg', 'ffmpeg-openssl': () => opensslFfmpegPath() || 'ffmpeg' };

const enabled = () => /^(1|true|on|yes|drain)$/i.test(String(process.env.LIVE_MEDIA_PLANE || '').trim());
// The way back while streams run: the plane's streams stay on it until they end, new ones start on Live's own worker.
const draining = () => /^drain$/i.test(String(process.env.LIVE_MEDIA_PLANE || '').trim());
const planeSocket = () => paths.dir('LIVE_MEDIA_PLANE_SOCKET', 'media-plane.sock');
function planeSecret() {
    const secret = String(process.env.LIVE_MEDIA_PLANE_SECRET || '');
    if (secret.length < 32) throw new Error('LIVE_MEDIA_PLANE_SECRET must be set, at least 32 characters');
    return secret;
}

const STATE_EVENTS = { iceState: 'icestatechange', dtlsState: 'dtlsstatechange' };
const notYet = (what) => Promise.reject(new Error(`the media plane carries no ${what} yet (docs/media-plane.md)`));

/** One object that lives in the plane. Its fields are the plane's last word on them. */
class Remote extends EventEmitter {
    constructor(plane, d) {
        super();
        this._plane = plane;
        this._t = d.t;
        this._parent = d.parent || null;
        this.observer = new EventEmitter();
        this.closed = false;
        this.appData = d.appData || {};
        this._set(d);
        plane.objects.set(this.id, this);
    }
    _set(d) { for (const [k, v] of Object.entries(d)) if (!['t', 'parent', 'appData'].includes(k)) this[k] = v; }
    async _call(fn, ...args) {
        const { result, self } = await this._plane.request('call', { id: this.id, fn, args });
        if (self) this._set(self);
        return result;
    }
    _gone(event) {
        if (this.closed) return;
        this.closed = true;
        this._plane.objects.delete(this.id);
        if (event) this.emit(event);
        this.observer.emit('close');
    }
    close() {
        if (this.closed) return;
        this._gone(null);
        if (this._plane.attached) this._plane.request('call', { id: this.id, fn: 'close' }).catch(() => { /* already gone there */ });
    }
    getStats() { return this._call('getStats'); }
    pause() { return this._call('pause'); }
    resume() { return this._call('resume'); }
    enableTraceEvent(types) { return this._call('enableTraceEvent', types); }
    /** Add to the object's appData, here and in the plane (where the next Live reads it). */
    async tag(appData) {
        const self = await this._plane.request('tag', { id: this.id, appData });
        this.appData = (self && self.appData) || { ...this.appData, ...appData };
    }
}

const make = (o, fn, options) => o._plane.request('make', { parent: o.id, fn, options }).then((d) => build(o._plane, d));

class RemoteRouter extends Remote {
    // The plane's consume answers the real question; a producer it does not hold cannot be consumed.
    canConsume({ producerId }) { return this._plane.objects.has(producerId); }
    createWebRtcTransport(options) { return make(this, 'createWebRtcTransport', options); }
    // A plane from before step 2 answers no 'plain' in its hello: the recorder then records nothing, as in step 1.
    createPlainTransport(options) { return this._plane.can.includes('plain') ? make(this, 'createPlainTransport', options) : notYet('plain RTP transport (recorder, restreams)'); }
    createDirectTransport() { return notYet('direct transport'); }
}

class RemoteTransport extends Remote {
    connect(params) { return this._call('connect', params); }
    produce(options) { return make(this, 'produce', options); }
    consume(options) { return make(this, 'consume', options); }
}

class RemoteConsumer extends Remote {
    requestKeyFrame() { return this._call('requestKeyFrame'); }
}

/**
 * A restream's ffmpeg that the plane runs (step 3), shaped like a ChildProcess for restream-manager.js: pid, stdout
 * and stderr 'data', 'error', 'exit' and 'close', kill(), exitCode and signalCode. No stdin (a WebRTC restream reads
 * its SDP and RTP). close() tells the plane Live is done with it: a running one is stopped there.
 */
class RemoteProcess extends Remote {
    constructor(plane, d) {
        super(plane, d);
        const stream = () => Object.assign(new EventEmitter(), { destroy() {} });
        Object.assign(this, { stdin: null, stdout: stream(), stderr: stream() });
        if (this.exitCode === undefined) this.exitCode = null;
        if (this.signalCode === undefined) this.signalCode = null;
    }
    kill(signal = 'SIGTERM') {
        if (this.closed || this.exitCode !== null || this.signalCode !== null) return false;
        this._call('kill', signal).catch(() => { /* gone there */ });
        return true;
    }
    /** It ended (in the plane, or the plane lost it): 'exit' and 'close' as a child process, then the plane forgets it. */
    _exit(code, signal, error) {
        if (this._ended) return;
        if (this._held) {
            // Taken from a snapshot and not watched yet (the next Live is inside _adoptPlane): kept for release().
            this._queued = [code, signal, error];
            Object.assign(this, { state: 'ended', exitCode: code === undefined ? null : code, signalCode: signal || null });
            return;
        }
        this._ended = true;
        this.state = 'ended';
        this.exitCode = code === undefined ? null : code;
        this.signalCode = signal || (code === null || code === undefined ? 'SIGKILL' : null);
        if (error) this.emit('error', Object.assign(new Error(`ffmpeg could not start in the media plane (${error})`), { code: error }));
        this.emit('exit', this.exitCode, this.signalCode);
        this.emit('close', this.exitCode, this.signalCode);
        this.close();
    }
    /** Watched now: an end heard while it was held, or one the snapshot already listed, reaches the listeners. */
    release() {
        const queued = this._queued || (this.state === 'ended' ? [this.exitCode, this.signalCode] : null);
        this._held = false;
        this._queued = null;
        if (queued) this._exit(...queued);
    }
}

/**
 * The RobotStreamer passthrough the plane runs (step 3b), in a process of its own: its status (rs-passthrough-relay.js
 * status(), never the token) as 'status', its end as 'exit'. token() hands it the token again, close() stops it.
 */
class RemoteRelay extends RemoteProcess {
    token(token, retry = false) { return this._call('token', token, retry); }
}

/**
 * A look at the plane that does not take it over from the attached Live (the health check, the deploy's idle wait):
 * → { protocol, release, pid, workerPid, startedAt, can, attached, rooms, held: { router, transport, producer,
 * consumer, process, relay }, sending, idle }, numbers only. Rejects when nothing answers on the socket, or the plane
 * closes it (a wrong secret).
 */
function look({ file = planeSocket(), secret = planeSecret(), timeoutMs = 3000 } = {}) {
    return new Promise((resolve, reject) => {
        const socket = net.createConnection(file);
        const timer = setTimeout(() => { socket.destroy(); reject(new Error(`no answer from the media plane at ${file}`)); }, timeoutMs);
        let buffer = '';
        socket.setEncoding('utf8');
        socket.on('connect', () => socket.write(JSON.stringify({ id: 0, m: 'look', a: { secret } }) + '\n'));
        socket.on('data', (chunk) => { buffer += chunk; });
        socket.on('error', (err) => { clearTimeout(timer); reject(err); });
        socket.on('close', () => {
            clearTimeout(timer);
            let answer = null;
            try { answer = JSON.parse(buffer.split('\n')[0]); } catch { /* nothing */ }
            if (answer && answer.r && typeof answer.r === 'object') resolve(answer.r);
            else reject(new Error('the media plane closed the connection without an answer (a wrong secret, or an older plane)'));
        });
    });
}

const KINDS = { router: RemoteRouter, transport: RemoteTransport, consumer: RemoteConsumer, process: RemoteProcess, relay: RemoteRelay };
const build = (plane, d) => new (KINDS[d.t] || Remote)(plane, d);

/**
 * The connection to the plane, shaped like a mediasoup worker: createRouter(), pid, 'died' (the connection was lost),
 * close() (let go: the plane keeps everything; Live's shutdown calls it).
 */
class Plane extends EventEmitter {
    constructor({ file = planeSocket(), secret = planeSecret() } = {}) {
        super();
        Object.assign(this, { file, secret, objects: new Map(), pending: new Map(), seq: 0, attached: false, socket: null, pid: null, can: [] });
    }

    attach(timeoutMs = 3000) {
        return new Promise((resolve, reject) => {
            const socket = net.createConnection(this.file);
            const fail = (err) => { socket.destroy(); reject(err); };
            const timer = setTimeout(() => fail(new Error(`no answer from the media plane at ${this.file}`)), timeoutMs);
            let buffer = '';
            socket.setEncoding('utf8');
            socket.on('data', (chunk) => {
                buffer += chunk;
                for (let at = buffer.indexOf('\n'); at >= 0; at = buffer.indexOf('\n')) {
                    const line = buffer.slice(0, at);
                    buffer = buffer.slice(at + 1);
                    this._line(line);
                }
            });
            socket.on('error', (err) => { clearTimeout(timer); if (!this.attached) reject(err); });
            socket.on('close', () => this._lost(socket));
            socket.on('connect', () => {
                this.socket = socket;
                this._send(0, 'hello', { secret: this.secret, protocol: PROTOCOL });
                this.pending.set(0, {
                    resolve: (hello) => {
                        clearTimeout(timer);
                        if (hello.protocol !== PROTOCOL) return fail(new Error(`media plane speaks protocol ${hello.protocol}, this Live ${PROTOCOL}`));
                        this.attached = true;
                        this.pid = hello.workerPid;
                        this.release = hello.release || null;
                        this.can = Array.isArray(hello.can) ? hello.can : [];
                        resolve(hello);
                    },
                    reject: (err) => { clearTimeout(timer); fail(err); },
                });
            });
        });
    }

    // `map` runs on the answer as it arrives, before any event after it on the wire.
    request(m, a, map = null) {
        if (!this.attached) return Promise.reject(new Error('the media plane is not attached'));
        const id = ++this.seq;
        return new Promise((resolve, reject) => {
            this.pending.set(id, { resolve: (r) => { try { resolve(map ? map(r) : r); } catch (err) { reject(err); } }, reject });
            this._send(id, m, a);
        });
    }

    _send(id, m, a) { this.socket.write(JSON.stringify({ id, m, a }) + '\n'); }

    _line(line) {
        let msg;
        try { msg = JSON.parse(line); } catch { return; }
        if (msg.ev) return this._event(msg);
        const waiting = this.pending.get(msg.id);
        if (!waiting) return;
        this.pending.delete(msg.id);
        if (msg.e) waiting.reject(new Error(msg.e)); else waiting.resolve(msg.r);
    }

    _event({ ev, id, k, v, e, s, d, code, signal, error }) {
        const o = this.objects.get(id);
        if (!o) return;
        if (ev === 'state' && STATE_EVENTS[k]) { o[k] = v; o.emit(STATE_EVENTS[k], v); }
        else if (ev === 'state' && k === 'state') o.state = v;
        else if (ev === 'state' && k === 'relay') { o.status = v; o.emit('status', v); }
        else if (ev === 'out' && o instanceof RemoteProcess) (s === 'stderr' ? o.stderr : o.stdout).emit('data', String(d));
        else if (ev === 'exit' && o instanceof RemoteProcess) o._exit(code, signal, error);
        else if (ev === 'trace') o.emit('trace', e);
        else if (ev === 'transportclose' || ev === 'producerclose' || ev === 'routerclose') o._gone(ev);
        else if (ev === 'close') o._gone(null);
    }

    _lost(socket) {
        if (socket !== this.socket) return;
        const was = this.attached;
        this.attached = false;
        this.socket = null;
        for (const { reject } of this.pending.values()) reject(new Error('the media plane connection closed'));
        this.pending.clear();
        // What Live held is unknown until it attaches again: nothing here may be used meanwhile.
        const objects = [...this.objects.values()];
        for (const o of objects) o.closed = true;
        this.objects.clear();
        if (!was || this._detached) return;
        this.emit('died');
        // A plane that died took its FFmpeg and relays with it: each ends now, so its restart rules run on Live's own
        // worker at once instead of waiting for a plane that may not come back.
        // `lost`: it ended with the plane, not by itself (stream-audio.js starts a speech capture again without a pause).
        for (const o of objects) if (o instanceof RemoteProcess) { o.lost = true; o._exit(null, 'SIGKILL'); }
    }

    /**
     * Everything the plane holds, as stand-ins, parents before children (routers, transports, producers, consumers).
     * They are built as the answer arrives, so no event after it is lost. A process or relay is held: its end waits
     * for release(), once Live watches it.
     */
    snapshot() {
        return this.request('state', {}, (list) => list.map((d) => Object.assign(build(this, d), d.t === 'process' || d.t === 'relay' ? { _held: true } : {})));
    }

    createRouter(options) { return this.request('make', { fn: 'createRouter', options }).then((d) => build(this, d)); }

    /**
     * Start a restream's ffmpeg in the plane (`can` has 'restream'). Answers its stand-in at once, as spawn() does;
     * 'error' follows when the plane cannot start it. `sdp` is written by the plane, at SDP_ARG in `args`.
     */
    spawn({ program, bin, args, sdp, appData }) {
        const proc = new RemoteProcess(this, { t: 'process', id: crypto.randomUUID(), pid: null, state: 'starting', appData });
        this.request('spawn', { id: proc.id, program, bin, args, sdp, appData })
            .then((d) => proc._set(d), (err) => proc._exit(null, null, err.message));
        return proc;
    }

    /**
     * Start a RobotStreamer passthrough in the plane (`can` has 'rs-relay'). The token goes over this socket only, and
     * the plane keeps it out of the relay's tag, its list, its log lines and its errors.
     */
    relay({ streamId, robotId, roomId, token }) {
        const relay = new RemoteRelay(this, { t: 'relay', id: crypto.randomUUID(), pid: null, state: 'starting', appData: { rsRelay: { streamId, robotId } } });
        this.request('relay', { id: relay.id, streamId, robotId, roomId, token })
            .then((d) => relay._set(d), (err) => relay._exit(null, null, err.message));
        return relay;
    }

    /** Let go without closing anything there: the plane keeps every connection for the next Live. */
    close() {
        this._detached = true;
        if (this.socket) this.socket.end();
    }
}

/** Why an attach failed, in one word for /api/ready and the log: the plane is not running, refused us, or is a version apart. */
function awayReason(err) {
    const m = String((err && err.message) || '');
    if (err && (err.code === 'ENOENT' || err.code === 'ECONNREFUSED')) return 'not_running';
    if (/speaks protocol/.test(m)) return 'version';
    if (/no answer/.test(m)) return 'no_answer';
    if (/connection closed/.test(m)) return 'refused';
    return 'error';
}

module.exports = { awayReason, PROTOCOL, SDP_ARG, PROGRAMS, opensslFfmpegPath, enabled, draining, planeSocket, planeSecret, look, Plane, RemoteProcess, RemoteRelay };
