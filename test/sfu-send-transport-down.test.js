'use strict';
// A studio's send transport goes down and the server acts on it (the week to 2026-12-17: 23 such spells on 20 streams
// and none ever came back by itself; stream 3408: two transports down 4 s apart, four viewers sat on the dead picture
// for 3 min 27 s while the server said nothing). What this proves:
//   - the SFU tells the broadcast server when a studio send transport (sfu-peer-N) is ICE disconnected or failed, and
//     when it is back up — and nothing for a viewer's own transport;
//   - still down after a short grace: the viewers on that transport's producers are told (the source is gone, or they
//     are asked to watch a healthy producer), the studio is asked to produce again, and nobody else is told;
//   - still down after 30 s: the transport is closed, with its producers;
//   - back up within the grace: nobody is told, nothing is asked, nothing is closed;
//   - the studio reports what it did about a lost send transport (send-lost, then send-lost-ok or send-lost-failed);
//   - a viewer told the source dropped out reads that it dropped out, not that there is none yet.
//   node test/sfu-send-transport-down.test.js

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');
const sfu = require('../server/streaming/webrtc-sfu');
const server = require('../server/streaming/broadcast-server');

(async () => {
    const ws = () => { const sent = []; return { readyState: WebSocket.OPEN, bufferedAmount: 0, send: (m) => sent.push(JSON.parse(m)), sent }; };
    const timers = [];
    const realSetTimeout = global.setTimeout;
    const realClearTimeout = global.clearTimeout;
    global.setTimeout = (fn, ms) => { const t = { fn, ms, cleared: false, unref() {} }; timers.push(t); return t; };
    global.clearTimeout = (t) => { if (t) t.cleared = true; };
    const waiting = () => timers.filter((x) => !x.cleared);
    const waitingMs = () => waiting().map((t) => t.ms).sort((x, y) => x - y);
    const fire = (ms) => {
        const t = waiting().find((x) => x.ms === ms);
        assert.ok(t, `a timer of ${ms} ms is waiting`);
        t.cleared = true;
        t.fn();
    };
    const log = console.log;
    console.log = () => {};
    try {
        // ── The SFU's events ──
        const roomId = 'stream-3408';
        const made = [];
        sfu.rooms.set(roomId, {
            router: { createWebRtcTransport: async () => made.shift() },
            producers: new Map(), consumers: new Map(), transports: new Map(),
        });
        const fakeTransport = (id) => Object.assign(new EventEmitter(), {
            id, appData: {}, iceParameters: {}, iceCandidates: [], dtlsParameters: {}, iceState: 'new', dtlsState: 'new',
            closed: false, close() { this.closed = true; },
        });
        const send = fakeTransport('t6');
        const receive = fakeTransport('tv');
        made.push(send, receive);
        const events = [];
        const onDown = (e) => events.push(['down', e]);
        const onUp = (e) => events.push(['up', e]);
        sfu.on('sfu-ice-down', onDown);
        sfu.on('sfu-ice-connected', onUp);
        await sfu.createTransport(roomId, 'sfu-peer-6');
        await sfu.createTransport(roomId, 'peer-9');   // a viewer's own transport
        send.emit('icestatechange', 'connected');
        send.emit('icestatechange', 'disconnected');
        send.emit('icestatechange', 'failed');
        send.emit('icestatechange', 'closed');
        send.emit('icestatechange', 'completed');
        receive.emit('icestatechange', 'disconnected');
        assert.deepStrictEqual(events, [
            ['up', { roomId, peerId: 'sfu-peer-6', transportId: 't6' }],
            ['down', { roomId, peerId: 'sfu-peer-6', transportId: 't6', iceState: 'disconnected' }],
            ['down', { roomId, peerId: 'sfu-peer-6', transportId: 't6', iceState: 'failed' }],
            ['up', { roomId, peerId: 'sfu-peer-6', transportId: 't6' }],
        ], 'a studio send transport is reported up and down; a viewer transport and a closed one are not');
        sfu.removeListener('sfu-ice-down', onDown);
        sfu.removeListener('sfu-ice-connected', onUp);
        sfu.rooms.delete(roomId);

        // ── The server's reaction ──
        const streamId = 3408;
        const broadcaster = ws();
        const bclient = { role: 'broadcaster', streamId, peerId: 'peer-6' };
        server.rooms.set(streamId, { broadcaster, viewers: new Map() });
        server.clients.set(broadcaster, bclient);
        const prod = (id, kind) => ({ id, kind, closed: false, paused: false, close() { this.closed = true; } });
        const tr = (dtlsState, iceState) => ({ dtlsState, iceState, closed: false, close() { this.closed = true; } });
        const cons = (id, kind, producerId) => ({ id, kind, producerId, closed: false, close() { this.closed = true; } });
        const sfuRoom = {
            producers: new Map([
                ['v6', { producer: prod('v6', 'video'), peerId: 'sfu-peer-6', transportId: 't6' }],
                ['a6', { producer: prod('a6', 'audio'), peerId: 'sfu-peer-6', transportId: 't6' }],
                ['a6b', { producer: prod('a6b', 'audio'), peerId: 'sfu-peer-6', transportId: 't6b' }],
            ]),
            consumers: new Map(),
            transports: new Map([
                ['sfu-peer-6-t6', tr('connected', 'disconnected')],
                ['sfu-peer-6-t6b', tr('connected', 'disconnected')],
            ]),
        };
        sfu.rooms.set(roomId, sfuRoom);
        const viewer = (peerId, consumerIds) => {
            const w = ws();
            server.clients.set(w, { role: 'viewer', streamId, peerId, _sfuViewerTransportId: 'vt-' + peerId, _sfuViewerRoomId: roomId, _sfuViewerConsumerIds: consumerIds });
            return w;
        };
        const a = viewer('peer-1', ['c1', 'c2', 'c2b']);   // picture and sound from the transports that went down
        const b = viewer('peer-2', ['c3']);                // only its sound is on one of them
        const d = viewer('peer-4', null);                  // queued, no transport
        sfuRoom.consumers.set('c1', { consumer: cons('c1', 'video', 'v6'), peerId: 'peer-1', transportId: 'vt-peer-1' });
        sfuRoom.consumers.set('c2', { consumer: cons('c2', 'audio', 'a6'), peerId: 'peer-1', transportId: 'vt-peer-1' });
        sfuRoom.consumers.set('c2b', { consumer: cons('c2b', 'audio', 'a6b'), peerId: 'peer-1', transportId: 'vt-peer-1' });
        sfuRoom.consumers.set('c3', { consumer: cons('c3', 'audio', 'a6'), peerId: 'peer-2', transportId: 'vt-peer-2' });

        // Two transports of one studio go down seconds apart (stream 3408): one tell and one close each, and the
        // viewer hears about it once.
        server._onStudioSendTransportDown(streamId, 'sfu-peer-6', 't6', 'disconnected');
        server._onStudioSendTransportDown(streamId, 'sfu-peer-6', 't6', 'disconnected');
        server._onStudioSendTransportDown(streamId, 'sfu-peer-6', 't6b', 'disconnected');
        assert.deepStrictEqual(waitingMs(), [2000, 2000, 30000, 30000], 'one tell and one close per transport, however many times it is reported');
        assert.strictEqual(a.sent.length + b.sent.length + d.sent.length, 0, 'nothing is said in the first seconds');
        fire(2000);
        fire(2000);
        assert.deepStrictEqual(a.sent, [{ type: 'sfu-source-unavailable', reason: 'ingest_down' }], 'the viewer on its picture is told once that the source is gone');
        assert.deepStrictEqual(b.sent, [], 'a viewer that lost only its sound, with no sound to move to, is not told');
        assert.deepStrictEqual(d.sent, [], 'a queued viewer is not told');
        assert.deepStrictEqual(waitingMs(), [3000, 30000, 30000], 'the studio is asked to produce again, and the closes are still to come');
        fire(3000);
        assert.deepStrictEqual(broadcaster.sent.filter((m) => m.type === 'sfu-produce-request'), [{ type: 'sfu-produce-request' }], 'the connected studio is asked to produce again, once');
        fire(30000);
        fire(30000);
        assert.ok(!sfuRoom.transports.has('sfu-peer-6-t6') && !sfuRoom.transports.has('sfu-peer-6-t6b'), 'the transports that stayed down are closed and forgotten');
        assert.strictEqual(waiting().length, 0, 'nothing is left waiting');

        // A viewer whose lost kind has a healthy producer elsewhere is asked to watch again; a viewer on a healthy
        // transport is not told; a studio that already produces on a healthy transport is not asked; a failed transport
        // is acted on at once.
        sfuRoom.producers.set('v7', { producer: prod('v7', 'video'), peerId: 'sfu-peer-6', transportId: 't7' });
        sfuRoom.transports.set('sfu-peer-6-t7', tr('connected', 'connected'));
        const c = viewer('peer-3', ['c4']);
        sfuRoom.consumers.set('c4', { consumer: cons('c4', 'video', 'v7'), peerId: 'peer-3', transportId: 'vt-peer-3' });
        sfuRoom.producers.set('v8', { producer: prod('v8', 'video'), peerId: 'sfu-peer-6', transportId: 't8' });
        sfuRoom.transports.set('sfu-peer-6-t8', tr('connected', 'connected'));
        sfuRoom.producers.set('v9', { producer: prod('v9', 'video'), peerId: 'sfu-peer-6', transportId: 't9' });
        sfuRoom.transports.set('sfu-peer-6-t9', tr('connected', 'failed'));
        const e = viewer('peer-5', ['c5']);
        sfuRoom.consumers.set('c5', { consumer: cons('c5', 'video', 'v9'), peerId: 'peer-5', transportId: 'vt-peer-5' });
        server._onStudioSendTransportDown(streamId, 'sfu-peer-6', 't9', 'failed');
        fire(0);
        assert.deepStrictEqual(e.sent, [{ type: 'sfu-source-moved' }], 'a viewer with a healthy producer to move to is asked to watch again');
        assert.deepStrictEqual(c.sent, [], 'a viewer on a healthy transport is not told');
        assert.strictEqual(broadcaster.sent.filter((m) => m.type === 'sfu-produce-request').length, 1, 'a studio that already produces on a healthy transport is not asked');
        fire(30000);
        assert.ok(!sfuRoom.transports.has('sfu-peer-6-t9'), 'the failed transport is closed');

        // Back up within the grace: nobody is told, nothing is asked, nothing is closed.
        sfuRoom.producers.set('va', { producer: prod('va', 'video'), peerId: 'sfu-peer-6', transportId: 'ta' });
        sfuRoom.transports.set('sfu-peer-6-ta', tr('connected', 'disconnected'));
        const f = viewer('peer-6', ['c6']);
        sfuRoom.consumers.set('c6', { consumer: cons('c6', 'video', 'va'), peerId: 'peer-6', transportId: 'vt-peer-6' });
        const askedBefore = broadcaster.sent.length;
        server._onStudioSendTransportDown(streamId, 'sfu-peer-6', 'ta', 'disconnected');
        server._cancelStudioSendTransportDown(streamId, 'sfu-peer-6', 'ta');   // sfu-ice-connected for the same transport
        assert.strictEqual(waiting().length, 0, 'coming back up cancels the tell and the close');
        assert.deepStrictEqual(f.sent, [], 'and tells nobody');
        // …and so does finding it up when the grace ends (the event never came).
        sfuRoom.producers.set('vb', { producer: prod('vb', 'video'), peerId: 'sfu-peer-6', transportId: 'tb' });
        sfuRoom.transports.set('sfu-peer-6-tb', tr('connected', 'disconnected'));
        const g = viewer('peer-7', ['c7']);
        sfuRoom.consumers.set('c7', { consumer: cons('c7', 'video', 'vb'), peerId: 'peer-7', transportId: 'vt-peer-7' });
        server._onStudioSendTransportDown(streamId, 'sfu-peer-6', 'tb', 'disconnected');
        sfuRoom.transports.get('sfu-peer-6-tb').iceState = 'connected';
        fire(2000);
        assert.deepStrictEqual(g.sent, [], 'a transport that is up again when the grace ends tells nobody');
        assert.strictEqual(waiting().length, 0, 'and is not closed');
        assert.strictEqual(broadcaster.sent.length, askedBefore, 'the studio is not asked');
        assert.ok(sfuRoom.transports.has('sfu-peer-6-ta') && sfuRoom.transports.has('sfu-peer-6-tb'), 'both are left open');

        server.rooms.delete(streamId);
        sfu.rooms.delete(roomId);
        server.clients.clear();
    } finally {
        global.setTimeout = realSetTimeout;
        global.clearTimeout = realClearTimeout;
        console.log = log;
    }

    // The wiring, and the two pages (browser code, read as text).
    const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
    const serverSrc = read('server/streaming/broadcast-server.js');
    assert.ok(serverSrc.includes("webrtcSFU.on('sfu-ice-down', ({ roomId, peerId, transportId, iceState }) => {")
        && serverSrc.includes('this._onStudioSendTransportDown(parseInt(m[1], 10), peerId, transportId, iceState)'),
        'the server acts on the SFU telling it a studio send transport went down');
    assert.ok(serverSrc.includes("webrtcSFU.on('sfu-ice-connected', ({ roomId, peerId, transportId }) => {")
        && serverSrc.includes('this._cancelStudioSendTransportDown(streamId, peerId, transportId)'),
        'and stops acting when it is back up');

    const page = read('public/js/broadcast.js');
    const lost = page.slice(page.indexOf('function _sfuProduceLost('), page.indexOf('function _sfuProduceLost(') + 1500);
    assert.ok(lost.includes("_bcCamDiag(getStreamState(streamId), 'send-lost', { why: String(why || '').slice(0, 80), attempt })"),
        'the studio reports a lost send transport with its reason and attempt');
    assert.ok(lost.includes("_bcCamDiag(getStreamState(streamId), ok ? 'send-lost-ok' : 'send-lost-failed'"),
        'and what came of producing again');
    const ready = page.slice(page.indexOf('function _ensureSfuBroadcastReady('), page.indexOf('function _ensureSfuBroadcastReady(') + 800);
    assert.ok(ready.includes('return _handleSfuProduceRequest(streamId).then(() => true)') && ready.includes('return Promise.resolve(false)'),
        'producing again answers true or false');

    const player = read('public/js/stream-player.js');
    const unavailable = player.slice(player.indexOf("case 'sfu-source-unavailable':"), player.indexOf("case 'sfu-source-unavailable':") + 1500);
    assert.ok(unavailable.includes("detail: msg.reason === 'ingest_stale'"), 'a viewer told the source dropped out reads that it dropped out');

    console.log('sfu-send-transport-down: ok');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
