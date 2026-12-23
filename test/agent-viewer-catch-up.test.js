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
    constructor(url) { super(); this.url = url; this.readyState = 1; this.log = []; Socket.peers.push(this); }
    message(msg) { this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(msg) })); }
    send(raw) {
        const m = JSON.parse(raw);
        this.log.push(m.type);
        const reply = {
            watch: Socket.gap ? {type: 'watch-queued'} : {type: 'sfu-viewer-ready', rtpCapabilities: {}, producers: [{ id: 'desk-camera' }]},
            'sfu-viewer-create-transport': {type: 'sfu-viewer-transport-created', id: 'this-peer'},
            'sfu-viewer-consume': {type: 'sfu-viewer-consumed', id: 'video', producerId: 'desk-camera', kind: this.audioOnly ? 'audio' : 'video'},
            'sfu-viewer-restart': {type: 'sfu-viewer-ready', rtpCapabilities: {}, producers: [{ id: 'desk-camera' }]},
        }[m.type];
        const actual = m.type === 'sfu-viewer-restart' && 'restartReply' in this ? this.restartReply : reply;
        if (actual) queueMicrotask(() => this.message(actual));
    }
    close() { this.readyState = 3; this.dispatchEvent(new Event('close')); }
    get restarts() { return this.log.filter(t => t === 'sfu-viewer-restart').length; }
}
class Device {
    async load() {}
    createRecvTransport() {
        const recv = { id: 'this-peer', on() {}, close() { this.closed = true; },
            consume: async ({kind}) => ({ track: Object.assign(new EventTarget(), {kind}) }) };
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
    readyState = 0;
    videoWidth = 0;
    plays = [];
    play() {
        if (!this.deferPlay) return Promise.resolve();
        return new Promise((resolve, reject) => this.plays.push({resolve, reject}));
    }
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
// Only advance timers explicitly: timeouts, negative acknowledgements and identity are deterministic.
const timers = new Map();
let time = 0, timerId = 0;
function later(f, ms) { const id = ++timerId; timers.set(id, { at: time + ms, f }); return id; }
async function advance(ms) {
    const end = time + ms;
    for (;;) {
        const first = [...timers.entries()].sort((a,b) => a[1].at-b[1].at)[0];
        if (!first || first[1].at > end) break;
        timers.delete(first[0]); time = first[1].at; first[1].f(); await tick();
    }
    time = end; await tick();
}
vm.runInNewContext(source.replace(loader, 'Promise.resolve({Device})'), {
    window, document, Device, WebSocket: Socket, MediaStream: Stream, console, Date: {now: () => time}, setTimeout: later, clearTimeout: id => timers.delete(id),
});
async function open(video = new Video()) {
    const curtain = { hidden: true };
    const state = {};
    const player = window.AgentPlayer.create({ streamId: 42, viewTicket: 'fixture-only', video, curtain, state });
    const socket = Socket.peers.at(-1);
    socket.dispatchEvent(new Event('open'));
    await tick();
    assert.ok(video.srcObject, 'the viewer played the authorized stream');
    return { video, socket, player, curtain, state };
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
    for (const reply of [null, {type:'sfu-source-unavailable'}, {type:'sfu-viewer-error', error:'fixture'}]) {
        const {video, socket, player} = await open();
        socket.restartReply = reply;
        video.show(9000, 7000); video.show(9040, 7040);
        await tick();
        const count = Socket.peers.length;
        const delay = reply ? 1000 : 12000;
        await advance(delay - 1);
        assert.equal(socket.readyState, Socket.OPEN, 'no immediate retry loop');
        await advance(1);
        assert.equal(socket.readyState, 3, 'failure or no acknowledgement closes only the affected socket');
        await advance(999);
        assert.equal(Socket.peers.length, count, 'backoff before reconnect');
        await advance(1);
        const next = Socket.peers.at(-1);
        assert.notEqual(next, socket); assert.equal(next.url, socket.url, 'same authorized viewer and ticket');
        next.dispatchEvent(new Event('open')); await tick();
        assert.ok(video.srcObject, 'replacement recovers media');
        const fresh = video.srcObject;
        video.show(9300); // A picture, not just a consumed track, completes recovery.
        socket.message({type:'sfu-viewer-error', error:'stale'}); // ignores messages from the earlier connection
        await advance(30000);
        assert.equal(Socket.peers.length, count + 1, 'success cancels recovery');
        assert.equal(video.srcObject, fresh);
        player.close();
    }
    for (const event of ['closed', 'stream-ended', 'new-media']) {
        const {video, socket, player} = await open();
        socket.restartReply = null;
        video.show(9000, 7000); video.show(9040, 7040);
        const count = Socket.peers.length;
        if (event === 'closed') player.close();
        else if (event === 'stream-ended') socket.message({type:event});
        else socket.message({type:'sfu-viewer-ready', rtpCapabilities:{}, producers:[{id:'desk-camera'}]});
        await tick();
        if (event === 'new-media') {
            assert.ok(video.srcObject);
            video.show(9300, NaN); // presentation still proves recovery without an RTP receive clock
        }
        await advance(100000);
        assert.equal(Socket.peers.length, count, event + ' cancelled pending recovery');
        player.close();
    }
    const audio = await open();
    audio.socket.audioOnly = true;
    audio.video.show(9000,7000); audio.video.show(9040,7040);
    await tick(); await advance(12000);
    assert.equal(audio.socket.readyState, 3, 'an audio-only reply must not cancel picture recovery');
    audio.player.close();
    const silent = await open();
    const oldFrame = silent.video.cb;
    silent.video.show(9000, 7000); silent.video.show(9040, 7040);
    await tick();
    assert.equal(silent.video.srcObject.getVideoTracks().length, 1, 'replacement signaling attaches a video track');
    oldFrame(9100, {receiveTime: 9090, presentationTime: 9100});
    silent.video.readyState = 2;
    silent.video.videoWidth = 640;
    silent.video.dispatchEvent(new Event('loadeddata')); // use real frame callback when available
    await advance(11999);
    assert.equal(silent.socket.readyState, Socket.OPEN, 'waits for a frame until its existing deadline');
    await advance(1);
    assert.equal(silent.socket.readyState, 3, 'a video track with no presented frame cannot clear the deadline');
    silent.player.close();

    for (const signal of ['loadeddata', 'playing', null]) {
        const legacy = await open();
        legacy.video.show(9000, 7000); legacy.video.show(9040, 7040);
        legacy.video.requestVideoFrameCallback = undefined;
        await tick();
        assert.equal(legacy.video.srcObject.getVideoTracks().length, 1);
        assert.equal(legacy.state.textContent, 'Starting playback…');
        legacy.video.videoWidth = 640;
        legacy.video.readyState = 1; // HAVE_METADATA, not a decoded picture
        legacy.video.dispatchEvent(new Event('loadeddata'));
        assert.equal(legacy.state.textContent, 'Starting playback…', 'metadata is not a recovery signal');
        if (signal) {
            legacy.video.readyState = 2; // HAVE_CURRENT_DATA
            legacy.video.dispatchEvent(new Event(signal));
            assert.equal(legacy.state.textContent, '', 'older browser can confirm current video data');
        }
        await advance(12000);
        assert.equal(legacy.socket.readyState, signal ? Socket.OPEN : 3,
            'fallback stays on the same bounded watchdog without a picture');
        legacy.player.close();
    }
    const unsupported = new Video();
    unsupported.requestVideoFrameCallback = undefined;
    const oldBrowser = await open(unsupported);
    assert.ok(oldBrowser.video.srcObject, 'initial playback does not depend on frame callback support');
    assert.equal(oldBrowser.state.textContent, '');
    oldBrowser.player.close();

    for (const finish of ['resolve', 'reject']) {
        const video = new Video();
        video.deferPlay = true;
        const dying = await open(video);
        const connectionCount = Socket.peers.length;
        const staleTrack = video.srcObject.getVideoTracks()[0];
        const staleFrame = video.cb;
        dying.socket.message({type:'stream-ended'});
        video.plays[0][finish](new Error('old play result'));
        staleFrame?.(1000, {receiveTime: 990, presentationTime: 1000});
        video.paused = true;
        staleTrack.dispatchEvent(new Event('unmute'));
        dying.socket.message({type:'sfu-viewer-error', error:'late fixture'});
        await advance(100000);
        assert.equal(dying.state.textContent, 'Stream ended', 'a late play result must not overwrite a terminal state');
        assert.equal(video.plays.length, 1, 'a terminal track cannot start another play request');
        assert.equal(Socket.peers.length, connectionCount, 'a terminal player never reconnects');
        dying.player.close();
    }

    const replacementVideo = new Video();
    replacementVideo.deferPlay = true;
    const replacing = await open(replacementVideo);
    const firstMedia = replacementVideo.srcObject;
    const firstTrack = firstMedia.getVideoTracks()[0];
    replacing.socket.message({type:'sfu-viewer-ready', rtpCapabilities:{}, producers:[{id:'desk-camera'}]});
    await tick();
    assert.notEqual(replacementVideo.srcObject, firstMedia, 'second transport uses the same socket and a new stream');
    replacementVideo.plays[0].reject(new Error('discarded transport'));
    replacementVideo.paused = true;
    firstTrack.dispatchEvent(new Event('unmute'));
    await tick();
    assert.equal(replacing.state.textContent, 'Starting playback…', 'old transport cannot overwrite current status');
    assert.equal(replacementVideo.plays.length, 2, 'old track cannot play its replacement');
    replacementVideo.plays[1].resolve();
    await tick();
    assert.equal(replacing.state.textContent, '', 'current play result still updates its own status');
    replacing.player.close();

    const concurrent = await open();
    const knownReady = {type:'sfu-viewer-ready', rtpCapabilities:{}, producers:[{id:'desk-camera'}]};
    const ordinarySend = concurrent.socket.send.bind(concurrent.socket);
    let transportRequests = 0;
    concurrent.socket.send = raw => {
        if (JSON.parse(raw).type !== 'sfu-viewer-create-transport') return ordinarySend(raw);
        transportRequests++;
    };
    concurrent.socket.restartReply = null;
    concurrent.video.show(9000, 7000); concurrent.video.show(9040, 7040);
    concurrent.socket.message(knownReady);
    await tick();
    concurrent.socket.message(knownReady);
    await tick();
    assert.equal(transportRequests, 1, 'duplicate READY cannot create two transports on the same socket');
    concurrent.socket.message({type:'sfu-viewer-transport-created', id:'this-peer'});
    await tick();
    assert.ok(concurrent.video.srcObject, 'the pending setup receives its own response and presents the replacement');
    concurrent.video.show(9300);
    await advance(12000);
    assert.equal(concurrent.socket.readyState, Socket.OPEN, 'viable same-socket recovery does not fall back to reconnect');
    concurrent.player.close();

    const timedVideo = new Video(), timedState = {};
    const timed = window.AgentPlayer.create({streamId:42, viewTicket:'fixture-only', video:timedVideo, state:timedState});
    const expired = Socket.peers.at(-1);
    expired.send = raw => {
        if (JSON.parse(raw).type === 'watch') queueMicrotask(() => expired.message(knownReady));
    };
    expired.dispatchEvent(new Event('open'));
    await tick();
    const expiredCount = Socket.peers.length;
    await advance(12000);
    assert.equal(expired.readyState, 3, 'an unacknowledged ordinary setup closes rather than reusing its reply queue');
    await advance(1000);
    const replacement = Socket.peers.at(-1);
    assert.equal(Socket.peers.length, expiredCount + 1);
    assert.equal(replacement.url, expired.url);
    replacement.dispatchEvent(new Event('open'));
    expired.message({type:'sfu-viewer-transport-created', id:'old-transport-ack'});
    await tick();
    assert.ok(timedVideo.srcObject, 'late ACK on a discarded socket cannot alter the replacement');
    assert.equal(timedState.textContent, '');
    timed.close();

    const ordinaryState = {};
    const ordinary = window.AgentPlayer.create({streamId:42, viewTicket:'fixture-only', video:new Video(), state:ordinaryState});
    const firstOrdinary = Socket.peers.length;
    for (let attempt = 0; attempt <= 8; attempt++) {
        const active = Socket.peers.at(-1);
        active.send = raw => {
            if (JSON.parse(raw).type === 'watch') queueMicrotask(() => active.message(knownReady));
        };
        active.dispatchEvent(new Event('open'));
        await tick();
        await advance(12000);
        assert.equal(active.readyState, 3);
        if (attempt < 8) await advance((attempt + 1) * 1000);
    }
    await advance(20000);
    assert.equal(Socket.peers.length, firstOrdinary + 8, 'READY without playback cannot reset ordinary retry limit');
    assert.equal(ordinaryState.textContent, 'Stream not available');
    ordinary.close();

    const stuck = await open(), firstCount = Socket.peers.length;
    stuck.socket.restartReply = null;
    stuck.video.show(9000,7000); stuck.video.show(9040,7040);
    await advance(240000); // its replacement connections do not even open
    assert.equal(Socket.peers.length, firstCount + 4, 'three replacement connections, then the ordinary reconnect');
    assert.equal(stuck.state.textContent, 'Reconnecting…', 'a failed catch-up does not end the player');
    stuck.player.close();

    // The source drops for half a minute while this viewer catches up (the desk reconnects). A viewer
    // without a catch-up waits on "Waiting for video…" and plays again; this one must too.
    const gap = await open(), gapStart = Socket.peers.length;
    gap.socket.restartReply = {type: 'sfu-source-unavailable'};
    Socket.gap = true;
    gap.video.show(9000, 7000); gap.video.show(9040, 7040);
    for (let waited = 0; waited < 90000; waited += 500) {
        if (waited === 30000) Socket.gap = false;
        const latest = Socket.peers.at(-1);
        if (latest !== gap.socket && !latest.opened && latest.readyState === Socket.OPEN) {
            latest.opened = true;
            latest.dispatchEvent(new Event('open'));
        }
        await advance(500);
    }
    assert.ok(Socket.peers.length > gapStart, 'it reconnected');
    assert.ok(gap.video.srcObject, 'the picture comes back once the source does');
    gap.video.show(100000);
    assert.equal(gap.state.textContent, '', 'not left on "Stream not available"');
    gap.player.close();

    // A private desk stream's ticket lasts ten minutes; the page renews it. A catch-up that fails
    // and the ordinary reconnect after it must join with the page's current ticket: the first one is
    // refused by then (4003), and the viewer would end on "Stream not available".
    let pageTicket = 'wvt_first';
    const renewedVideo = new Video(), renewedState = {};
    const renewed = window.AgentPlayer.create({streamId:42, viewTicket: () => pageTicket, video: renewedVideo, state: renewedState});
    const renewedFirst = Socket.peers.at(-1), renewedStart = Socket.peers.length;
    assert.match(renewedFirst.url, /&vt=wvt_first$/, 'the first join carries the page ticket');
    renewedFirst.dispatchEvent(new Event('open'));
    await tick();
    renewedFirst.restartReply = null;
    pageTicket = 'wvt_renewed';
    renewedVideo.show(200000, 198000); renewedVideo.show(200040, 198040);
    await advance(240000);
    const rejoined = Socket.peers.slice(renewedStart);
    assert.equal(rejoined.length, 4, 'three catch-up connections and the ordinary reconnect');
    for (const peer of rejoined) assert.match(peer.url, /&vt=wvt_renewed$/, 'every new connection joins with the renewed ticket');
    renewed.close();
    for (const page of ['agent-stream.js', 'agent-embed.js']) {
        const code = fs.readFileSync(path.join(__dirname, '../public/js', page), 'utf8');
        assert.match(code, /AgentPlayer\.create\(\{[\s\S]{0,200}viewTicket: \(\) => ticket/, `${page} hands the player its current ticket, not a copy`);
    }

    // The desk reconnects while an ordinary viewer watches: the server says the source is gone, then
    // that it moved to new producers. The viewer must watch again and play the new ones.
    const moved = await open(), movedFirst = moved.video.srcObject;
    moved.socket.message({type: 'sfu-source-unavailable', reason: 'producer_removed'});
    assert.equal(moved.state.textContent, 'Waiting for video…');
    moved.socket.message({type: 'sfu-source-moved'});
    await tick(); await tick();
    assert.equal(moved.socket.log.filter(t => t === 'watch').length, 2, 'it watches again when told the source moved');
    assert.notEqual(moved.video.srcObject, movedFirst, 'the new producers are attached');
    assert.equal(moved.state.textContent, '', 'not left on "Waiting for video…"');
    moved.player.close();

    // Told while it is still setting up the old producers: it watches again once that setup is done.
    const busyVideo = new Video(), busyState = {};
    const busy = window.AgentPlayer.create({streamId:42, viewTicket:'fixture-only', video: busyVideo, state: busyState});
    const busySocket = Socket.peers.at(-1);
    const busySend = busySocket.send.bind(busySocket);
    let held = null;
    busySocket.send = raw => {
        if (!held && JSON.parse(raw).type === 'sfu-viewer-create-transport') { busySocket.log.push('sfu-viewer-create-transport'); held = true; return; }
        busySend(raw);
    };
    busySocket.dispatchEvent(new Event('open'));
    await tick();
    busySocket.message({type: 'sfu-source-moved'});
    assert.equal(busySocket.log.filter(t => t === 'watch').length, 1, 'no watch in the middle of a setup');
    busySocket.message({type: 'sfu-viewer-transport-created', id: 'this-peer'});
    await tick(); await tick();
    assert.equal(busySocket.log.filter(t => t === 'watch').length, 2, 'it watches again after the setup');
    assert.ok(busyVideo.srcObject);
    busy.close();
    console.log('agent-viewer-catch-up: renewed ticket on every reconnect, and a moved source is watched again passed');
    console.log('catch-up: unavailable, error, silence, cancellation, and retry exhaustion passed');
    console.log('agent-viewer-catch-up: two viewers, verified two-second backlog, pause/curtain, cooldown, and teardown passed');
})().catch(e => { console.error(e); process.exitCode = 1; });
