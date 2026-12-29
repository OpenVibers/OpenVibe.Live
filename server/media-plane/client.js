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
const EventEmitter = require('events');
const net = require('net');
const paths = require('../paths');

const PROTOCOL = 1;   // the wire's version: a plane and a Live that differ refuse each other (docs/media-plane.md)

const enabled = () => /^(1|true|on|yes)$/i.test(String(process.env.LIVE_MEDIA_PLANE || '').trim());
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

const KINDS = { router: RemoteRouter, transport: RemoteTransport, consumer: RemoteConsumer };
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
                        this.can = Array.isArray(hello.can) ? hello.can : [];
                        resolve(hello);
                    },
                    reject: (err) => { clearTimeout(timer); fail(err); },
                });
            });
        });
    }

    request(m, a) {
        if (!this.attached) return Promise.reject(new Error('the media plane is not attached'));
        const id = ++this.seq;
        return new Promise((resolve, reject) => {
            this.pending.set(id, { resolve, reject });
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

    _event({ ev, id, k, v, e }) {
        const o = this.objects.get(id);
        if (!o) return;
        if (ev === 'state' && STATE_EVENTS[k]) { o[k] = v; o.emit(STATE_EVENTS[k], v); }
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
        for (const o of this.objects.values()) o.closed = true;
        this.objects.clear();
        if (was && !this._detached) this.emit('died');
    }

    /** Everything the plane holds, as stand-ins, parents before children (routers, transports, producers, consumers). */
    async snapshot() { return (await this.request('state', {})).map((d) => build(this, d)); }

    createRouter(options) { return this.request('make', { fn: 'createRouter', options }).then((d) => build(this, d)); }

    /** Let go without closing anything there: the plane keeps every connection for the next Live. */
    close() {
        this._detached = true;
        if (this.socket) this.socket.end();
    }
}

module.exports = { PROTOCOL, enabled, planeSocket, planeSecret, Plane };
