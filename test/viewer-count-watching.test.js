'use strict';
/**
 * Who counts as a viewer (server/streaming/broadcast-server.js _watchingViewers), what the studio is told and when,
 * and what a set-up that never got a picture leaves behind.
 *
 * Production, the week to 2026-12-17: 77 of 482 viewer set-ups (16 %) never got a consumer — 75 of them in groups of
 * four that left 7 to 12 s after being set up, without connecting a transport or consuming — and every open socket was
 * counted, so each group looked like four viewers for the 8 s it stayed. The player's own account of a failed set-up
 * left no trace on the server either.
 *
 * A transport's connect() answering is not the end of the handshake: mediasoup takes the DTLS parameters, and ICE and
 * DTLS go on after the answer. The fake transport here does what the real one does — connect() changes nothing — and
 * the test plays the worker by moving ICE and DTLS when it says so.
 *
 * What this proves:
 *   - a socket that never went through SFU setup is counted, as before;
 *   - a socket sent sfu-viewer-ready is counted only while its SFU transport is really up (not closed, DTLS connected,
 *     ICE connected or completed) and carries an open consumer: not at the connect answer, not when the handshake has
 *     finished with nothing consumed, not when the consumer closes, not when ICE drops, not when the transport closes;
 *   - the studio is told at once when a viewer starts or stops watching, nothing while its set-up grace runs, and — if
 *     it has not started watching a moment later — without it;
 *   - a socket that was sent sfu-viewer-ready and never consumed leaves one line saying how far it got; one that
 *     consumed leaves none;
 *   - the player's report of a failed set-up is logged (short, one line, at most three per socket), and the player
 *     sends it when its set-up throws and when its transport does not connect in 15 s.
 *
 *   node test/viewer-count-watching.test.js
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');

const sfu = require('../server/streaming/webrtc-sfu');
const server = require('../server/streaming/broadcast-server');

const OPEN = 1;   // ws.OPEN
const streamId = 9100;
const roomId = 'stream-' + streamId;
const NEWLINE = String.fromCharCode(10);
const NUL = String.fromCharCode(0);
const ESC = String.fromCharCode(27);
const SQ = String.fromCharCode(39);
const nextTurn = () => new Promise((done) => setImmediate(done));
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const fakeSocket = () => {
    const sent = [];
    return { readyState: OPEN, bufferedAmount: 0, sent, send: (m) => sent.push(JSON.parse(m)), ping() {}, close() { this.readyState = 3; } };
};

// A consumer as mediasoup gives it: its closing is told on its observer, and it goes when its producer or transport does.
const fakeConsumer = (id) => Object.assign(new EventEmitter(), {
    id, producerId: 'v1', kind: 'video', rtpParameters: { codecs: [] }, closed: false, paused: false, observer: new EventEmitter(),
    close() { if (this.closed) return; this.closed = true; this.observer.emit('close'); },
    async requestKeyFrame() {},
});

// A transport as mediasoup gives it. connect() only takes the DTLS parameters; the test moves ICE and DTLS itself.
const fakeTransport = (id) => {
    const t = Object.assign(new EventEmitter(), {
        id, appData: {}, iceParameters: {}, iceCandidates: [], dtlsParameters: { role: 'auto' },
        iceState: 'new', dtlsState: 'new', closed: false, observer: new EventEmitter(), consumers: [],
        async connect() {},
        async consume() { const c = fakeConsumer('c-' + id + '-' + t.consumers.length); t.consumers.push(c); return c; },
        close() {
            if (t.closed) return;
            t.closed = true;
            for (const c of t.consumers) c.close();
            t.observer.emit('close');
        },
        // What the worker really reports when the handshake finishes, and when the connection drops.
        ice(state) { t.iceState = state; t.emit('icestatechange', state); },
        dtls(state) { t.dtlsState = state; t.emit('dtlsstatechange', state); },
        up() { t.ice('connected'); t.dtls('connected'); },
    });
    return t;
};

(async () => {
    const logs = [];
    const quiet = { log: console.log, warn: console.warn };
    const keep = (line) => { if (line.startsWith('✅')) quiet.log(line); else logs.push(line); };
    console.log = (...a) => { keep(a.map(String).join(' ')); };
    console.warn = (...a) => { keep(a.map(String).join(' ')); };
    try {
        // ── An SFU room with a studio's producer, and the transports the SFU hands out to viewers ──
        const made = [];
        const producer = { id: 'v1', kind: 'video', closed: false, paused: false, close() { this.closed = true; } };
        const studio = fakeTransport('t1');
        studio.iceState = 'connected';
        studio.dtlsState = 'connected';
        const sfuRoom = {
            router: { rtpCapabilities: { codecs: [] }, canConsume: () => true, createWebRtcTransport: async () => made.shift() },
            producers: new Map([['v1', { producer, peerId: 'sfu-peer-1', transportId: 't1' }]]),
            consumers: new Map(),
            transports: new Map([['sfu-peer-1-t1', studio]]),
        };
        sfu.rooms.set(roomId, sfuRoom);

        const broadcaster = fakeSocket();
        server.rooms.set(streamId, { broadcaster, viewers: new Map() });
        server.clients.set(broadcaster, { role: 'broadcaster', streamId, peerId: 'peer-1' });
        const join = (peerId) => {
            const ws = fakeSocket();
            server.clients.set(ws, { role: 'viewer', streamId, peerId, ws });
            server.rooms.get(streamId).viewers.set(peerId, ws);
            return ws;
        };
        const count = () => server.getViewerCount(streamId);
        const told = () => broadcaster.sent.filter((m) => m.type === 'viewer-count').map((m) => m.count);
        const last = () => told().slice(-1)[0];
        const leftWithout = () => logs.filter((l) => l.includes('left without a picture'));

        // ── 1. A socket that never went through SFU setup is counted, as before ──
        const plain = join('peer-2');
        assert.strictEqual(count(), 1);
        assert.strictEqual(server.getViewerCount(4242), 0, 'a stream with no room');
        console.log('✅ a socket that never went through SFU setup is counted, as before');

        // ── 2. Sent sfu-viewer-ready: counted only while its transport is really up and carries an open consumer ──
        const viewer = join('peer-3');
        const vclient = server.clients.get(viewer);
        assert.strictEqual(count(), 2, 'a socket that has not asked yet is not known either way');
        assert.strictEqual(await server._tryCreateSfuViewer(viewer, vclient), true);
        assert.ok(viewer.sent.some((m) => m.type === 'sfu-viewer-ready'));
        assert.strictEqual(count(), 1, 'sent sfu-viewer-ready, nothing connected: not a viewer yet');
        made.push(fakeTransport('vt-3'));
        await server._handleSfuViewerCreateTransport(viewer, vclient);
        assert.ok(viewer.sent.some((m) => m.type === 'sfu-viewer-transport-created'));
        assert.strictEqual(count(), 1, 'a transport that is not connected carries no picture');
        const vtransport = sfuRoom.transports.get('peer-3-vt-3');
        const before = told().length;

        // The connect is answered: that only says the SFU took the DTLS parameters. The viewer consumes at once, as a
        // real one does, while the handshake is still going.
        await server._handleSfuViewerConnectTransport(viewer, vclient, { transportId: 'vt-3', dtlsParameters: {} });
        assert.ok(viewer.sent.some((m) => m.type === 'sfu-viewer-transport-connected'));
        assert.strictEqual(count(), 1, 'the connect answer is not the end of the handshake: not watching yet');
        assert.strictEqual(told().length, before, 'and the studio is told nothing at the answer');
        assert.ok(logs.some((l) => l.includes('connect accepted for stream 9100') && l.includes('handshake pending')), 'the log says the connect was only accepted');
        await server._handleSfuViewerConsume(viewer, vclient, { transportId: 'vt-3', producerId: 'v1', rtpCapabilities: {} });
        assert.strictEqual(count(), 1, 'an open consumer on a transport that is not up yet carries no picture');
        assert.strictEqual(told().length, before, 'and the studio is told nothing while the set-up grace runs');

        // The handshake really finishes: now it is watching, and the studio is told at once.
        vtransport.ice('connected');
        assert.strictEqual(count(), 1, 'ICE alone is not a finished handshake');
        assert.strictEqual(told().length, before);
        vtransport.dtls('connected');
        await nextTurn();
        assert.strictEqual(count(), 2, 'transport up and an open consumer: watching');
        assert.strictEqual(told().length, before + 1, 'the studio is told at once');
        assert.strictEqual(last(), 2);
        assert.ok(logs.some((l) => l.includes('(ICE connected, DTLS connected') && l.includes('ms after the connect was accepted')), 'the log says when the transport really came up');

        // After a rewatch an old transport's consume can finish late. Count only this viewer's
        // tracked IDs on its current transport, never an unrelated consumer or the whole room.
        const currentIds = vclient._sfuViewerConsumerIds;
        const realConsumers = sfuRoom.consumers;
        const crowded = new Map(realConsumers);
        for (let i = 0; i < 1000; i++) crowded.set('other-' + i, { peerId: 'other-' + i, transportId: 'vt-3', consumer: { closed: false } });
        crowded.set('old-transport', { peerId: vclient.peerId, transportId: 'previous-vt', consumer: { closed: false } });
        crowded.set('closed', { peerId: vclient.peerId, transportId: 'vt-3', consumer: { closed: true } });
        const lookedUp = [];
        // Expose only keyed lookups, so any full collection walk fails deterministically.
        sfuRoom.consumers = { get(id) { lookedUp.push(id); return crowded.get(id); } };
        try {
            assert.strictEqual(count(), 2, 'the connected viewer still counts in a crowded SFU room');
            assert.deepStrictEqual(lookedUp, [vtransport.consumers[0].id], 'only its own consumer was looked up');
            lookedUp.length = 0;
            vclient._sfuViewerConsumerIds = ['old-transport', 'other-3', 'closed', 'missing'];
            assert.strictEqual(count(), 1, 'old transport, wrong peer, closed and missing consumers do not count');
            assert.deepStrictEqual(lookedUp, vclient._sfuViewerConsumerIds);
        } finally {
            vclient._sfuViewerConsumerIds = currentIds;
            sfuRoom.consumers = realConsumers;
        }

        // The consumer goes (its producer closed): a connected transport with no consumer is not a picture.
        vtransport.consumers[0].emit('producerclose');
        await nextTurn();
        assert.strictEqual(count(), 1, 'the consumer closed: not watching');
        assert.strictEqual(last(), 1, 'and the studio is told at once');

        // It consumes again; then its connection really drops, and comes back.
        await server._handleSfuViewerConsume(viewer, vclient, { transportId: 'vt-3', producerId: 'v1', rtpCapabilities: {} });
        await nextTurn();
        assert.strictEqual(count(), 2);
        assert.strictEqual(last(), 2);
        vtransport.ice('disconnected');
        await nextTurn();
        assert.strictEqual(count(), 1, 'ICE dropped: not watching');
        assert.strictEqual(last(), 1, 'and the studio is told at once');
        vtransport.ice('connected');
        await nextTurn();
        assert.strictEqual(count(), 2, 'ICE back: watching again');
        assert.strictEqual(last(), 2);

        // The transport closes (the viewer asked for a fresh one, or the server cleaned up).
        vtransport.close();
        await nextTurn();
        assert.strictEqual(count(), 1, 'the transport closed: not watching');
        assert.strictEqual(last(), 1, 'and the studio is told at once');
        assert.strictEqual(vtransport.listenerCount('icestatechange') + vtransport.listenerCount('dtlsstatechange'), 2, 'a closed transport is followed no more (the SFU keeps its own two listeners)');
        console.log('✅ sent sfu-viewer-ready: counted only while its transport is really up and carries an open consumer');

        // ── 3. A transport that is up but whose consume fails carries no picture either ──
        const flop = join('peer-8');
        const fclient = server.clients.get(flop);
        await server._tryCreateSfuViewer(flop, fclient);
        made.push(fakeTransport('vt-8'));
        await server._handleSfuViewerCreateTransport(flop, fclient);
        await server._handleSfuViewerConnectTransport(flop, fclient, { transportId: 'vt-8', dtlsParameters: {} });
        sfuRoom.transports.get('peer-8-vt-8').up();
        sfuRoom.router.canConsume = () => false;
        await assert.rejects(server._handleSfuViewerConsume(flop, fclient, { transportId: 'vt-8', producerId: 'v1', rtpCapabilities: {} }), /Cannot consume/);
        sfuRoom.router.canConsume = () => true;
        assert.strictEqual(count(), 1, 'connected, but nothing consumed: not watching');
        server.handleDisconnect(flop);
        assert.match(leftWithout()[0], /\(peer-8\) — ready sent [0-9.]+ s ago, transport created, connected, nothing consumed/);
        console.log('✅ a connected transport whose consume failed is not a viewer');

        // ── 4. A socket sent sfu-viewer-ready that never connects: the count is told again without it ──
        const ghost = join('peer-4');
        server.broadcastViewerCount(streamId); // the provisional count was sent with its welcome
        await server._tryCreateSfuViewer(ghost, server.clients.get(ghost));
        assert.strictEqual(count(), 1);
        const beforeGhost = told().length;
        await wait(3300);
        assert.strictEqual(told().length, beforeGhost + 1, 'the count is told again after the grace');
        assert.strictEqual(last(), 1, 'without the socket that never connected');
        assert.strictEqual(server.rooms.get(streamId).viewers.size, 3, 'though the socket is still open');
        console.log('✅ a socket that never connects: the count is told again without it');

        // ── 5. A viewer that starts watching inside the grace: no later count without it ──
        const quick = join('peer-5');
        const qclient = server.clients.get(quick);
        await server._tryCreateSfuViewer(quick, qclient);
        made.push(fakeTransport('vt-5'));
        await server._handleSfuViewerCreateTransport(quick, qclient);
        await server._handleSfuViewerConnectTransport(quick, qclient, { transportId: 'vt-5', dtlsParameters: {} });
        const qtransport = sfuRoom.transports.get('peer-5-vt-5');
        const beforeQuick = told().length;
        qtransport.up();
        assert.strictEqual(told().length, beforeQuick, 'the handshake finishing is not watching yet: nothing is told');
        await server._handleSfuViewerConsume(quick, qclient, { transportId: 'vt-5', producerId: 'v1', rtpCapabilities: {} });
        assert.strictEqual(count(), 2);
        await nextTurn();
        assert.strictEqual(told().length, beforeQuick + 1, 'and the studio is told once it consumes');
        await wait(3300);
        assert.strictEqual(told().length, beforeQuick + 1, 'nothing more is said when the grace passes: it is watching');
        assert.strictEqual(last(), 2);
        console.log('✅ a viewer that starts watching inside the grace: nothing is said when the grace passes');

        // ── 6. A socket sent sfu-viewer-ready that never consumed leaves one line saying how far it got ──
        const stalled = join('peer-7');     // its connect was answered; the handshake never finished
        const sclient = server.clients.get(stalled);
        await server._tryCreateSfuViewer(stalled, sclient);
        made.push(fakeTransport('vt-7'));
        await server._handleSfuViewerCreateTransport(stalled, sclient);
        await server._handleSfuViewerConnectTransport(stalled, sclient, { transportId: 'vt-7', dtlsParameters: {} });
        server.handleDisconnect(ghost);
        server.handleDisconnect(stalled);
        server.handleDisconnect(viewer);
        server.handleDisconnect(plain);
        const left = leftWithout();
        assert.strictEqual(left.length, 3, 'three sockets never got a picture, and no others');
        assert.match(left[1], /\(peer-4\) — ready sent [0-9.]+ s ago, transport not created, never connected, nothing consumed/);
        assert.match(left[2], /\(peer-7\) — ready sent [0-9.]+ s ago, transport created, connect accepted, never finished, nothing consumed/);
        assert.strictEqual(count(), 1, 'the one that is still watching');
        // A viewer that leaves is one count, not one for its consumer, one for its transport and one for the socket.
        const beforeLeave = told().length;
        server.handleDisconnect(quick);
        assert.strictEqual(told().length, beforeLeave + 1, 'a viewer leaving tells the studio once');
        assert.strictEqual(count(), 0);
        console.log('✅ a socket that never got a picture leaves one line saying how far it got; one that consumed leaves none');

        // ── 7. The player's report of a failed set-up ──
        const reporter = join('peer-6');
        server.handleMessage(reporter, { type: 'sfu-viewer-setup', outcome: 'failed', step: 'device', detail: 'boom' + NUL + ESC + NEWLINE + ' tail ' + 'x'.repeat(400) });
        const line = logs.find((l) => l.includes('set-up failed on stream 9100 at device'));
        assert.ok(line, 'the report is logged');
        const detail = line.slice(line.indexOf('— ') + 2);
        assert.ok(!line.includes(NUL) && !line.includes(ESC) && !line.includes(NEWLINE), 'the detail is one line with no control characters');
        assert.ok(detail.startsWith('boom tail '), 'and its words kept');
        assert.strictEqual(detail.length, 160, 'and cut short');
        for (let i = 0; i < 4; i++) server.handleMessage(reporter, { type: 'sfu-viewer-setup', outcome: 'timeout', step: 'connect', detail: 'transport connecting after 15 s' });
        assert.strictEqual(logs.filter((l) => l.includes('peer-6 set-up')).length, 3, 'at most three reports per socket');
        const player = fs.readFileSync(path.join(__dirname, '..', 'public/js/stream-player.js'), 'utf8');
        assert.ok(player.includes('sendPlayerSignal({ type: ' + SQ + 'sfu-viewer-setup' + SQ + ', outcome: ' + SQ + 'failed' + SQ + ', step: setupStep'), 'the player says why its set-up threw');
        assert.ok(player.includes('sendPlayerSignal({ type: ' + SQ + 'sfu-viewer-setup' + SQ + ', outcome: ' + SQ + 'timeout' + SQ + ', step: ' + SQ + 'connect' + SQ), 'and when its transport does not connect in 15 s');
        console.log('✅ the player report is logged: short, one line, at most three per socket');

        server.handleDisconnect(reporter);
    } finally {
        console.log = quiet.log;
        console.warn = quiet.warn;
        server.rooms.delete(streamId);
        sfu.rooms.delete(roomId);
    }
    console.log('viewer count watching: a socket sent sfu-viewer-ready counts only while its transport is really up and carries an open consumer');
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
