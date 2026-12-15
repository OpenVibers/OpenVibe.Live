'use strict';
/**
 * A viewer's first word is never lost (12-15). The signaling server checked a new socket (sign-in, the stream, an agent
 * stream's view rule) before it listened to it, so anything said at once was dropped: the player waited a fixed 250 ms
 * before asking to watch (a quarter second for every viewer of an OBS/WHIP stream, and a lost ask, then a 6 s retry,
 * whenever the checks took longer), and the picture-in-picture, agent and camera-overlay clients, which speak the moment
 * the socket opens, waited for answers that never came. Now the server keeps what arrives during its checks and handles
 * it, in order, after its welcome; a socket that closed meanwhile is not registered; and the player asks as soon as the
 * welcome says the server is listening.
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');
const WebSocket = require('ws');

const db = require('../server/db/database');
const server = require('../server/streaming/broadcast-server');

function fakeSocket(log) {
    const ws = new EventEmitter();
    ws.readyState = WebSocket.OPEN;
    ws.bufferedAmount = 0;
    ws.sent = [];
    ws.send = (m) => { const msg = JSON.parse(m); ws.sent.push(msg); log.push(`sent:${msg.type}`); };
    ws.close = () => { ws.readyState = WebSocket.CLOSED; ws.emit('close'); };
    ws.ping = () => {};
    return ws;
}
const request = (streamId) => ({ url: `/ws/broadcast?streamId=${streamId}&role=viewer`, headers: {}, socket: { remoteAddress: '203.0.113.9' } });

(async () => {
    const realGet = db.getStreamById;
    const realHandle = server.handleMessage;
    const quiet = { log: console.log, warn: console.warn };
    console.log = () => {};
    console.warn = () => {};
    try {
        // 1. A viewer that asks to watch while the server is still looking the stream up.
        let release;
        db.getStreamById = (id) => new Promise((resolve) => { release = () => resolve({ id, is_live: 1, user_id: 1, managed_stream_id: null }); });
        const log = [];
        server.handleMessage = (ws, msg) => { log.push(`handled:${msg.type}`); };
        const viewer = fakeSocket(log);
        const setup = server.handleConnection(viewer, request(9101));
        await new Promise((r) => setImmediate(r));
        viewer.emit('message', Buffer.from(JSON.stringify({ type: 'watch' })), false);
        viewer.emit('message', Buffer.from(JSON.stringify({ type: 'stats' })), false);
        assert.ok(release, 'the check is still running when the viewer speaks');
        release();
        await setup;
        assert.deepStrictEqual(log.filter((x) => x.startsWith('handled:')), ['handled:watch', 'handled:stats'], 'both kept, in order');
        assert.ok(log.indexOf('sent:welcome') < log.indexOf('handled:watch'), 'after the welcome');
        // And the listener that kept them is gone: a later word is handled once.
        viewer.emit('message', Buffer.from(JSON.stringify({ type: 'watch' })), false);
        assert.strictEqual(log.filter((x) => x === 'handled:watch').length, 2);
        assert.ok(server.rooms.get(9101).viewers.size === 1);
        viewer.close();
        assert.ok(!server.rooms.get(9101) || server.rooms.get(9101).viewers.size === 0, 'its close removes it');

        // 2. A viewer that leaves while the server is still checking it is never registered.
        release = null;
        const gone = fakeSocket([]);
        const setup2 = server.handleConnection(gone, request(9102));
        await new Promise((r) => setImmediate(r));
        gone.close();
        release();
        await setup2;
        assert.ok(!server.clients.has(gone), 'not a client');
        assert.ok(!server.rooms.get(9102) || server.rooms.get(9102).viewers.size === 0, 'not a viewer nothing removes');
    } finally {
        db.getStreamById = realGet;
        server.handleMessage = realHandle;
        console.log = quiet.log;
        console.warn = quiet.warn;
    }

    // 3. The player asks when the server welcomes it, never twice when a studio said 'broadcaster-ready' first.
    const player = fs.readFileSync(path.join(__dirname, '..', 'public/js/stream-player.js'), 'utf8');
    assert.ok(!/scheduleViewerRewatch\(250\)/.test(player), 'no fixed quarter second before the first ask');
    assert.ok(/_watchOnWelcome = true;\s*scheduleViewerRewatch\(1500\);/.test(player), 'the open handler keeps a fallback');
    assert.ok(/case 'welcome':[\s\S]{0,1400}if \(_watchOnWelcome\) \{\s*_watchOnWelcome = false;\s*if \(_viewerRewatchTimer && !_watchedJustNow\(2000\)\) scheduleViewerRewatch\(0\);/.test(player),
        'the welcome sends the pending ask at once, unless one just went');

    console.log('broadcast-early-messages: ok');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
