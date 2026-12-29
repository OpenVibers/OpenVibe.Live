'use strict';
// A broadcaster whose send transport is lost produces again (2026-12-17, stream 3407: a phone moving from mobile data
// to Wi-Fi at 03:57 sent "stop producing", kept its signaling socket, never produced again, and its viewers saw
// "source unavailable" until the streamer reloaded the studio). What this proves:
//   - the server closes the broadcaster's producers on sfu-stop-produce and, while that broadcaster is still connected,
//     asks it to produce again: 3 s, then 6 s, … at most 30 s apart, and a produce resets the backoff;
//   - it asks nothing when the broadcaster has left or was replaced, or already produces again (a producer whose
//     transport is up; dead ones from an earlier socket do not count);
//   - a viewer that finds only dead producers makes the server ask the connected broadcaster, once a backoff step;
//   - the server answers a page's ping (its socket check after a network change);
//   - the media plane dying with the stream tells the studio at once that its send transport is gone (`gone`);
//   - the page produces again itself: a failed transport, or one disconnected for 12 s, goes through _sfuProduceLost,
//     which schedules _ensureSfuBroadcastReady, and only the stream's current transport can trigger it;
//   - after a network change the page pings an open socket and replaces it if no pong comes in 5 s, gives the send
//     transport 5 s to be connected again, and a replaced socket's late close schedules no reconnect.
//   node test/sfu-produce-again.test.js

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const sfu = require('../server/streaming/webrtc-sfu');
const server = require('../server/streaming/broadcast-server');

(async () => {
    const ws = () => { const sent = []; return { readyState: WebSocket.OPEN, bufferedAmount: 0, send: (m) => sent.push(JSON.parse(m)), sent }; };
    const timers = [];
    const realSetTimeout = global.setTimeout;
    const realClearTimeout = global.clearTimeout;
    global.setTimeout = (fn, ms) => { const t = { fn, ms, cleared: false, unref() {} }; timers.push(t); return t; };
    global.clearTimeout = (t) => { if (t) t.cleared = true; };
    const fire = () => { const t = timers.filter((x) => !x.cleared).pop(); assert.ok(t, 'a timer is waiting'); t.cleared = true; t.fn(); return t.ms; };
    const log = console.log;
    console.log = () => {};
    try {
        const streamId = 3407;
        const broadcaster = ws();
        const client = { role: 'broadcaster', streamId, peerId: 'peer-6' };
        server.rooms.set(streamId, { broadcaster, viewers: new Map() });
        const closed = [];
        const producer = (id) => ({ id, closed: false, close() { this.closed = true; closed.push(id); } });
        const transport = (dtlsState, iceState) => ({ dtlsState, iceState });
        const sfuRoom = { producers: new Map([
            ['v6', { producer: producer('v6'), peerId: 'sfu-peer-6', transportId: 't6' }],
            ['a6', { producer: producer('a6'), peerId: 'sfu-peer-6', transportId: 't6' }],
            ['v1', { producer: producer('v1'), peerId: 'sfu-peer-1', transportId: 't1' }],
        ]), transports: new Map([
            ['sfu-peer-6-t6', transport('connected', 'completed')],
            ['sfu-peer-1-t1', transport('connected', 'disconnected')],   // left from the socket before (stream 3407)
        ]) };
        if (!sfu.rooms) sfu.rooms = new Map();
        sfu.rooms.set(`stream-${streamId}`, sfuRoom);

        // The page stops producing (its transport failed) and keeps its socket.
        server._handleSfuStopProduce(broadcaster, client);
        assert.deepStrictEqual(closed, ['v6', 'a6'], "only this broadcaster's producers close");
        assert.deepStrictEqual([...sfuRoom.producers.keys()], ['v1']);
        assert.strictEqual(fire(), 3000, 'asked again after 3 s');
        assert.deepStrictEqual(broadcaster.sent.filter((m) => m.type === 'sfu-produce-request'), [{ type: 'sfu-produce-request' }],
            'a still-connected broadcaster that stopped producing is asked to produce again');

        // Each further loss waits longer, up to 30 s.
        const delays = [];
        for (let i = 0; i < 5; i++) { server._handleSfuStopProduce(broadcaster, client); delays.push(fire()); }
        assert.deepStrictEqual(delays, [6000, 12000, 24000, 30000, 30000]);

        // A produce resets the backoff.
        const realProduce = sfu.produce;
        sfu.produce = async () => ({ id: 'v6b' });
        try { await server._handleSfuProduce(broadcaster, client, { transportId: 't', kind: 'video', rtpParameters: {} }); }
        finally { sfu.produce = realProduce; }
        server._handleSfuStopProduce(broadcaster, client);
        assert.strictEqual(fire(), 3000, 'the backoff starts again from 3 s after a produce');

        // Producing again already (the page's own restart): nothing to ask.
        const asked = () => broadcaster.sent.filter((m) => m.type === 'sfu-produce-request').length;
        let before = asked();
        server._handleSfuStopProduce(broadcaster, client);
        sfuRoom.producers.set('v6c', { producer: producer('v6c'), peerId: 'sfu-peer-6', transportId: 't6' });
        fire();
        assert.strictEqual(asked(), before, 'no request while the broadcaster produces');

        // Its producer's transport dies without a "stop producing" (or the message is lost): a viewer finding only dead
        // producers makes the server ask, once a step, not on each viewer retry.
        sfuRoom.transports.set('sfu-peer-6-t6', transport('connected', 'disconnected'));
        server.clients.set(broadcaster, client);
        client._sfuReproduceTries = 0;
        before = asked();
        server._askStaleBroadcaster(streamId);
        server._askStaleBroadcaster(streamId);
        assert.strictEqual(timers.filter((x) => !x.cleared).length, 1, 'one request waiting, whatever the number of viewers');
        assert.strictEqual(fire(), 3000);
        assert.strictEqual(asked(), before + 1, 'the connected broadcaster with only dead producers is asked');
        sfuRoom.transports.set('sfu-peer-6-t6', transport('connected', 'connected'));
        server._askStaleBroadcaster(streamId);
        assert.strictEqual(timers.filter((x) => !x.cleared).length, 0, 'nothing to ask while one of its producers works');

        // The page's socket check after a network change.
        server.handleMessage(broadcaster, { type: 'ping', t: 42 });
        assert.deepStrictEqual(broadcaster.sent.filter((m) => m.type === 'pong'), [{ type: 'pong', t: 42 }]);
        server.clients.delete(broadcaster);

        // The media plane died with the stream (docs/media-plane.md): the studio is told at once that its send transport
        // is gone, so it produces again now instead of answering "already producing" until its connection times out.
        server._bindSfuEvents();
        server.clients.set(broadcaster, client);
        broadcaster.sent.length = 0;
        sfu.emit('plane-lost', { roomIds: [`stream-${streamId}`, 'stream-9999'] });
        assert.deepStrictEqual(broadcaster.sent, [{ type: 'sfu-produce-request', gone: true }], 'the plane lost: the studio is told its transport is gone, at once');
        server.clients.delete(broadcaster);

        // Replaced by a new socket, or gone: nothing to ask on the old one.
        sfuRoom.producers.delete('v6c');
        before = asked();
        server._handleSfuStopProduce(broadcaster, client);
        server.rooms.set(streamId, { broadcaster: ws(), viewers: new Map() });
        fire();
        assert.strictEqual(asked(), before, 'a replaced broadcaster is not asked');
        server.rooms.set(streamId, { broadcaster, viewers: new Map() });
        server._handleSfuStopProduce(broadcaster, client);
        broadcaster.readyState = WebSocket.CLOSED;
        fire();
        assert.strictEqual(asked(), before, 'a closed socket is not asked');
        server.rooms.delete(streamId);
        sfu.rooms.delete(`stream-${streamId}`);
    } finally {
        global.setTimeout = realSetTimeout;
        global.clearTimeout = realClearTimeout;
        console.log = log;
    }

    // The page's side (browser code, read as text).
    const page = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'broadcast.js'), 'utf8');
    const lost = page.slice(page.indexOf('function _sfuProduceLost('), page.indexOf('function _sfuProduceLost(') + 900);
    assert.ok(/_cleanupSfuProduce\(streamId\);/.test(lost) && /_ensureSfuBroadcastReady\(streamId, 'transport-lost'\)/.test(lost),
        'a lost transport is cleaned up and produced again');
    assert.ok(/Math\.min\(1000 \* 2 \*\* r\.n, 15000\)/.test(lost), 'retries back off from 1 s to 15 s');
    assert.ok(/case 'sfu-produce-request':[^]*?_sfuProduceRequested\(streamId, msg\)/.test(page)
        && /if \(msg\.gone && _sfuProduceStates\.has\(streamId\)\) return _sfuProduceLost\(streamId, 'gone on the server'\)/.test(page),
        'told its transport is gone, the page lets it go and produces again');
    assert.ok(/if \(!getStreamState\(streamId\)\)/.test(lost), 'no retry after the stream ended');
    const handler = page.slice(page.indexOf("transport.on('connectionstatechange', (connState) => {"), page.indexOf("transport.on('connectionstatechange', (connState) => {") + 4200);
    assert.ok(/s\.transport === transport/.test(handler), "only the stream's current transport counts");
    assert.ok(/\(connState === 'failed' \|\| connState === 'closed'\) && current\(\)/.test(handler), 'a failed current transport is lost');
    assert.ok(/_sfuProduceLost\(streamId, connState\)/.test(handler) && !/_cleanupSfuProduce\(streamId\);\s*\}\s*\}\);/.test(handler),
        'a failed transport produces again rather than only cleaning up');
    assert.ok(/_sfuProduceLost\(streamId, 'disconnected 12 s'\)/.test(handler) && /SFU_DISCONNECTED_MS = 12000/.test(page),
        'a transport disconnected for 12 s is lost too');
    assert.ok(/_sfuProduceRetries\.delete\(streamId\)/.test(handler), 'a connected transport resets the retries');
    const net = page.slice(page.indexOf('function _bcCheckAfterNetworkChange('), page.indexOf('function _bcCheckAfterNetworkChange(') + 1500);
    assert.ok(/type: 'ping', t/.test(net) && /BC_NET_CHECK_MS = 5000/.test(page), 'an open socket is pinged after a network change');
    assert.ok(/!\(\(ss\._pongAt \|\| 0\) >= t\)/.test(net) && /connectSignaling\(streamId\)/.test(net), 'no pong in 5 s: the socket is replaced');
    assert.ok(/connectionState !== 'connected'\) \{\s*_sfuProduceLost/.test(net), 'a transport not connected 5 s after the change is produced again');
    assert.ok(/case 'pong':\s*ss\._pongAt = Date\.now\(\)/.test(page), 'the page notes the pong');
    assert.ok(/readyState === WebSocket\.OPEN\) \{ _bcCheckAfterNetworkChange\(/.test(page), 'a network change checks an open socket rather than trusting it');
    assert.ok(/if \(ss\.signalingWs !== ws\) return;\s*\/\/ Only reconnect if this was NOT an intentional close/.test(page),
        "a replaced socket's late close schedules no reconnect");

    console.log('sfu-produce-again: ok');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
