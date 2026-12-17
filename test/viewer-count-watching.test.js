'use strict';
/**
 * Who counts as a viewer (server/streaming/broadcast-server.js _watchingViewers), and what a set-up that never got a
 * picture leaves behind.
 *
 * Production, the week to 2026-12-17: 77 of 482 viewer set-ups (16 %) never got a consumer — 75 of them in groups of
 * four that left 7 to 12 s after being set up, without connecting a transport or consuming — and every open socket was
 * counted, so each group looked like four viewers for the 8 s it stayed. The player's own account of a failed set-up
 * left no trace on the server either.
 *
 * What this proves:
 *   - a socket that never went through SFU setup is counted, as before;
 *   - a socket sent sfu-viewer-ready is counted only while its SFU transport is connected; the studio is told when it
 *     connects, and — if it has not connected a moment later — without it;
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
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const fakeSocket = () => {
    const sent = [];
    return { readyState: OPEN, bufferedAmount: 0, sent, send: (m) => sent.push(JSON.parse(m)), ping() {}, close() { this.readyState = 3; } };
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
        const transport = (id) => Object.assign(new EventEmitter(), {
            id, appData: {}, iceParameters: {}, iceCandidates: [], dtlsParameters: { role: 'auto' },
            iceState: 'new', dtlsState: 'new', closed: false,
            close() { this.closed = true; },
            async connect() { this.dtlsState = 'connected'; },
            async consume() {
                return Object.assign(new EventEmitter(), {
                    id: 'c-' + id, producerId: 'v1', kind: 'video', rtpParameters: { codecs: [] }, closed: false, paused: false,
                    close() { this.closed = true; }, async requestKeyFrame() {},
                });
            },
        });
        const studio = transport('t1');
        studio.dtlsState = 'connected';
        studio.iceState = 'connected';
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
        const leftWithout = () => logs.filter((l) => l.includes('left without a picture'));

        // ── 1. A socket that never went through SFU setup is counted, as before ──
        const plain = join('peer-2');
        assert.strictEqual(count(), 1);
        assert.strictEqual(server.getViewerCount(4242), 0, 'a stream with no room');
        console.log('✅ a socket that never went through SFU setup is counted, as before');

        // ── 2. Sent sfu-viewer-ready: counted only while its transport is connected ──
        const viewer = join('peer-3');
        const vclient = server.clients.get(viewer);
        assert.strictEqual(count(), 2, 'a socket that has not asked yet is not known either way');
        assert.strictEqual(await server._tryCreateSfuViewer(viewer, vclient), true);
        assert.ok(viewer.sent.some((m) => m.type === 'sfu-viewer-ready'));
        assert.strictEqual(count(), 1, 'sent sfu-viewer-ready, nothing connected: not a viewer yet');
        made.push(transport('vt-3'));
        await server._handleSfuViewerCreateTransport(viewer, vclient);
        assert.ok(viewer.sent.some((m) => m.type === 'sfu-viewer-transport-created'));
        assert.strictEqual(count(), 1, 'a transport that is not connected carries no picture');
        await server._handleSfuViewerConnectTransport(viewer, vclient, { transportId: 'vt-3', dtlsParameters: {} });
        assert.strictEqual(count(), 2, 'connected: watching');
        assert.deepStrictEqual(told().slice(-1), [2], 'and the studio is told at once');
        sfuRoom.transports.get('peer-3-vt-3').closed = true;
        assert.strictEqual(count(), 1, 'a transport that is gone is not a picture');
        console.log('✅ sent sfu-viewer-ready: counted only while its transport is connected');

        // ── 3. A socket sent sfu-viewer-ready that never connects: the count is told again without it ──
        const ghost = join('peer-4');
        await server._tryCreateSfuViewer(ghost, server.clients.get(ghost));
        assert.strictEqual(count(), 1);
        const beforeGhost = told().length;
        await wait(3300);
        assert.strictEqual(told().length, beforeGhost + 1, 'the count is told again after the grace');
        assert.deepStrictEqual(told().slice(-1), [1], 'without the socket that never connected');
        assert.strictEqual(server.rooms.get(streamId).viewers.size, 3, 'though the socket is still open');
        console.log('✅ a socket that never connects: the count is told again without it');

        // ── 4. A viewer that connects inside the grace: no later count without it ──
        const quick = join('peer-5');
        const qclient = server.clients.get(quick);
        await server._tryCreateSfuViewer(quick, qclient);
        made.push(transport('vt-5'));
        await server._handleSfuViewerCreateTransport(quick, qclient);
        await server._handleSfuViewerConnectTransport(quick, qclient, { transportId: 'vt-5', dtlsParameters: {} });
        assert.strictEqual(count(), 2);
        const beforeQuick = told().length;
        await wait(3300);
        assert.strictEqual(told().length, beforeQuick, 'nothing is said when the grace passes: it is connected');
        assert.deepStrictEqual(told().slice(-1), [2]);
        console.log('✅ a viewer that connects inside the grace: nothing is said when the grace passes');

        // ── 5. A socket that was sent sfu-viewer-ready and never consumed leaves one line; one that consumed leaves none ──
        await server._handleSfuViewerConsume(viewer, vclient, { transportId: 'vt-3', producerId: 'v1', rtpCapabilities: {} });
        server.handleDisconnect(viewer);
        server.handleDisconnect(ghost);
        server.handleDisconnect(plain);
        assert.deepStrictEqual(leftWithout().map((l) => l.includes('(peer-4)')), [true], 'only the one that never got a picture');
        assert.match(leftWithout()[0], /ready sent [\d.]+ s ago, transport not created, never connected, nothing consumed/);
        assert.strictEqual(count(), 1, 'the one that is still connected');
        console.log('✅ a socket that never got a picture leaves one line; one that consumed leaves none');

        // ── 6. The player's report of a failed set-up ──
        const reporter = join('peer-6');
        const NUL = String.fromCharCode(0);
        const ESC = String.fromCharCode(27);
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
        assert.ok(player.includes("sendPlayerSignal({ type: 'sfu-viewer-setup', outcome: 'failed', step: setupStep"), 'the player says why its set-up threw');
        assert.ok(player.includes("sendPlayerSignal({ type: 'sfu-viewer-setup', outcome: 'timeout', step: 'connect'"), 'and when its transport does not connect in 15 s');
        const source = fs.readFileSync(path.join(__dirname, '..', 'server/streaming/broadcast-server.js'), 'utf8');
        assert.ok(source.includes('viewerCount: this._watchingViewers(room),'), 'the welcome says the same number');
        console.log('✅ the player report is logged: short, one line, at most three per socket');

        server.handleDisconnect(quick);
        server.handleDisconnect(reporter);
    } finally {
        console.log = quiet.log;
        console.warn = quiet.warn;
        server.rooms.delete(streamId);
        sfu.rooms.delete(roomId);
    }
    console.log('\nviewer count watching: a socket sent sfu-viewer-ready counts only while its transport is connected');
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
