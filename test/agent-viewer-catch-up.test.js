'use strict';
// Drive the page/embed's actual player, signaling and track setup. Only the browser and mediasoup
// peer are fixtures; two viewers share a producer but have independent receive transports.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const file = path.join(__dirname, '../public/js/agent-player.js');
const source = fs.readFileSync(file, 'utf8');
const tick = () => new Promise(resolve => setImmediate(resolve));

class Socket extends EventTarget {
    static OPEN = 1;
    static peers = [];
    constructor() { super(); this.readyState = 1; this.log = []; Socket.peers.push(this); }
    message(msg) { this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(msg) })); }
    send(raw) {
        const m = JSON.parse(raw);
        this.log.push(m.type);
        const reply = {
            watch: {type: 'sfu-viewer-ready', rtpCapabilities: {}, producers: [{ id: 'desk-camera' }]},
            'sfu-viewer-create-transport': {type: 'sfu-viewer-transport-created', id: 'this-peer'},
            'sfu-viewer-consume': {type: 'sfu-viewer-consumed', id: 'video', producerId: 'desk-camera', kind: 'video'},
            'sfu-viewer-restart': {type: 'sfu-viewer-ready', rtpCapabilities: {}, producers: [{ id: 'desk-camera' }]},
        }[m.type];
        if (reply) queueMicrotask(() => this.message(reply));
    }
    close() { this.readyState = 3; this.dispatchEvent(new Event('close')); }
    get restarts() { return this.log.filter(t => t === 'sfu-viewer-restart').length; }
}
class Device {
    async load() {}
    createRecvTransport() {
        const recv = { id: 'this-peer', on() {}, close() { this.closed = true; },
            consume: async () => ({ track: Object.assign(new EventTarget(), { kind: 'video' }) }) };
        return recv;
    }
}
class Stream {
    tracks = [];
    addTrack(t) { this.tracks.push(t); }
    getVideoTracks() { return this.tracks.filter(t => t.kind === 'video'); }
}
class Video extends EventTarget {
    paused = false;
    cb = null;
    next = 0;
    play() { return Promise.resolve(); }
    requestVideoFrameCallback(f) { this.cb = f; return ++this.next; }
    cancelVideoFrameCallback() { this.cb = null; }
    show(now, received = now - 10, presented = now) {
        const cb = this.cb;
        this.cb = null;
        cb?.(now, { receiveTime: received, presentationTime: presented });
    }
}
const window = { location: { protocol: 'https:', host: 'test.invalid' } };
const document = { hidden: false };
const loader = "import('/js/vendor/mediasoup-client-3.18.7.min.js')";
assert.ok(source.includes(loader), 'mock the one vendor import only');
vm.runInNewContext(source.replace(loader, 'Promise.resolve({Device})'), {
    window, document, Device, WebSocket: Socket, MediaStream: Stream, console, setTimeout, clearTimeout,
});
async function open() {
    const video = new Video();
    const curtain = { hidden: true };
    const player = window.AgentPlayer.create({ streamId: 42, video, curtain });
    const socket = Socket.peers.at(-1);
    socket.dispatchEvent(new Event('open'));
    await tick();
    assert.ok(video.srcObject, 'the viewer played the authorized stream');
    return { video, socket, player, curtain };
}
(async () => {
    const a = await open(), b = await open();
    const v = a.video, s = a.socket;
    // A late JS callback, a frame just under 2 s, and an unsupported clock are not backlog.
    v.show(7000, 1000, 1010); v.show(7010, 1005, 1015);
    v.show(7200, 5201); v.show(7250, 5251); v.show(7280, NaN); v.show(7290, NaN);
    v.paused = true; v.show(8000, 1000); v.show(8040, 1040); v.paused = false;
    document.hidden = true; v.show(8100, 1000); v.show(8140, 1040); document.hidden = false;
    s.message({type: 'curtain', up: true});
    v.show(8200, 1000); v.show(8240, 1040);
    s.message({type: 'curtain', up: false});
    assert.equal(s.restarts, 0, 'hidden, private and paused screens never initiate recovery');
    v.show(9000, 7000);
    assert.equal(s.restarts, 0, 'one delayed frame is insufficient');
    v.show(9040, 7040);
    assert.equal(s.restarts, 1, 'repeated two-second backlog drops this viewer’s old queue');
    assert.equal(v.srcObject, null, 'the stale track is detached');
    assert.equal(b.socket.restarts, 0);
    const otherStream = b.video.srcObject;
    await tick();
    assert.ok(v.srcObject, 'fresh transport is attached without a page reload');
    v.show(9200, 2000); v.show(9250, 2050);
    assert.equal(s.restarts, 1, 'a replacement transport shares the same cooldown');
    b.video.show(9300); b.video.show(9400);
    assert.equal(b.video.srcObject, otherStream, 'the other viewer kept its original track');
    const old = v.cb;
    a.player.close();
    old?.(140000, { receiveTime: 131000, presentationTime: 140000 });
    assert.equal(s.restarts, 1, 'late callback after close is inert');
    b.player.close();
    console.log('agent-viewer-catch-up: two viewers, verified two-second backlog, pause/curtain, cooldown, and teardown passed');
})().catch(e => { console.error(e); process.exitCode = 1; });
