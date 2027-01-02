'use strict';
// Viewers of an OBS stream watched through HLS, FLV or JSMPEG get its captions (server/ai/encoder-captions.js) on a
// captions socket, /ws/broadcast?role=captions (broadcast-server.js), on the migrated database, the real socket and the
// real channel route:
//  - the stream's answer says `captions: true` only with LIVE_CAPTIONS and the slot's switch on, and never the slot's
//    setting itself;
//  - the socket is refused (4006) while captions are off, and lets in a page while they are on: it is told welcome
//    without ICE servers, joins no room, is never counted as a viewer, answers ping and ignores the rest;
//  - a caption line relayed for the stream reaches it, with its language and times; a socket of another stream hears
//    nothing;
//  - the switch going off closes it at once (4006), the stream's end closes it (4020); a handful per address at most.
//   node test/encoder-captions-viewers.test.js
const assert = require('assert');
const http = require('http');
const { EventEmitter } = require('events');
const WebSocket = require('ws');

process.env.NODE_ENV = 'test';
process.env.OV_OAUTH_CLIENT_SECRET = 'test-secret';
const info = console.info;
console.log = () => {};
console.warn = () => {};
console.error = () => {};

const db = require('../server/db/database');
const auth = require('../server/auth/auth');
auth.authenticateWs = async () => null;   // an anon's page
auth.optionalAuth = async (req, _res, next) => { req.user = null; next(); };
const config = require('../server/config');
const captions = require('../server/ai/encoder-captions');

function fakeSocket() {
    const ws = new EventEmitter();
    Object.assign(ws, { readyState: WebSocket.OPEN, bufferedAmount: 0, closed: null, got: [], ping() {} });
    ws.send = (m) => { ws.got.push(JSON.parse(m)); };
    ws.close = (code, reason) => { if (ws.closed) return; ws.closed = { code, reason }; ws.readyState = WebSocket.CLOSED; ws.emit('close'); };
    return ws;
}

let server;
(async () => {
    await db.initDb();
    const d = db.getDb();
    await d.prepare("INSERT INTO users (id, username, display_name, password_hash, role) OVERRIDING SYSTEM VALUE VALUES (951, 'obsview', 'Obs', 'x', 'streamer')").run();
    await db.ensureChannel(951);
    const chan = await db.getChannelByUserId(951);
    const slotId = Number((await db.createManagedStream({ user_id: 951, channel_id: chan.id, title: 'OBS', slug: 'obsv', protocol: 'rtmp', streaming_method: 'rtmp', stream_key: 'k951obsview' })).lastInsertRowid);
    const sid = Number((await db.run("INSERT INTO streams (user_id, channel_id, managed_stream_id, title, protocol, is_live, started_at) VALUES (951, ?, ?, 'on air', 'rtmp', 1, ov_now()) RETURNING id", [chan.id, slotId])).lastInsertRowid);
    const other = Number((await db.run("INSERT INTO streams (user_id, channel_id, title, protocol, is_live, started_at) VALUES (951, ?, 'other', 'jsmpeg', 1, ov_now()) RETURNING id", [chan.id])).lastInsertRowid);
    const setSwitch = (on) => db.run('UPDATE managed_streams SET encoder_captions = ? WHERE id = ?', [on, slotId]);

    const broadcast = require('../server/streaming/broadcast-server');
    let ip = 20;
    const open = async (streamId, { role = 'captions', from = null } = {}) => {
        const ws = fakeSocket();
        await broadcast.handleConnection(ws, { url: `/ws/broadcast?streamId=${streamId}&role=${role}`, headers: {}, socket: { remoteAddress: from || `198.51.100.${ip++}` } });
        return ws;
    };

    const express = require('express');
    const app = express();
    app.use(express.json());
    app.use('/api/streams', require('../server/streaming/routes'));
    server = http.createServer(app).listen(0);
    await new Promise((r) => server.once('listening', r));
    const live = async () => {
        const r = await fetch(`http://127.0.0.1:${server.address().port}/api/streams/channel/obsview/live`);
        assert.strictEqual(r.status, 200);
        return (await r.json()).streams.find((s) => Number(s.id) === sid);
    };

    try {
        config.captions.enabled = true;

        // Off, as every slot starts: the answer says nothing, the socket is refused.
        let s = await live();
        assert.ok(s, 'the stream is in its channel\'s live answer');
        assert.strictEqual(s.captions, undefined, 'off: the answer does not offer captions');
        assert.ok(!('encoder_captions' in s), 'the slot\'s setting is never in a public answer');
        let ws = await open(sid);
        assert.deepStrictEqual(ws.closed, { code: 4006, reason: 'Captions off' }, 'off: the captions socket is refused');

        // On: the answer says so, and the page's captions socket opens.
        await setSwitch(true);
        s = await live();
        assert.strictEqual(s.captions, true, 'on: the stream\'s answer says captions');
        assert.ok(!('encoder_captions' in s), 'and still not the setting');
        config.captions.enabled = false;
        assert.strictEqual((await live()).captions, undefined, 'LIVE_CAPTIONS off: no captions in the answer');
        assert.strictEqual((await open(sid)).closed.code, 4006, 'nor a socket');
        config.captions.enabled = true;

        const viewer = await open(sid, { role: 'viewer' });
        assert.strictEqual(viewer.closed, null, 'a real viewer of the stream');
        const countBefore = broadcast.getViewerCount(sid);
        ws = await open(sid);
        assert.strictEqual(ws.closed, null, 'on: the captions socket opens');
        const welcome = ws.got.find((m) => m.type === 'welcome');
        assert.ok(welcome && welcome.role === 'captions' && welcome.streamId === sid, 'welcomed as a captions socket');
        assert.ok(!('iceServers' in welcome) && !('viewerCount' in welcome), 'no ICE servers, no count: it asks for no media');
        assert.strictEqual(broadcast.getViewerCount(sid), countBefore, 'never counted as a viewer');
        assert.ok(![...broadcast.rooms.get(sid).viewers.values()].includes(ws), 'not in the stream\'s room');
        assert.ok(!ws.got.some((m) => m.type === 'viewer-count' || m.type === 'broadcaster-ready'), 'told nothing a viewer is told');

        ws.emit('message', JSON.stringify({ type: 'ping', t: 7 }));
        ws.emit('message', JSON.stringify({ type: 'watch' }));
        ws.emit('message', JSON.stringify({ type: 'sfu-viewer-create-transport' }));
        assert.deepStrictEqual(ws.got.slice(1), [{ type: 'pong', t: 7 }], 'a ping is answered, the rest is ignored');

        // A line for the stream reaches it; a socket of another stream hears nothing.
        await setSwitch(false);
        const otherWs = await open(other);
        assert.strictEqual(otherWs.closed.code, 4006, 'a stream without a slot has no switch, so no captions');
        ws.got.length = 0;
        broadcast._relayCaption(sid, { text: 'hello there', final: true, engine: 'server', lang: 'en', t0_ms: 20500, t1_ms: 22000 }, { owner: 951, saidAtMs: Date.now() - 4000 });
        assert.deepStrictEqual(ws.got, [{ type: 'caption-cue', text: 'hello there', final: true, engine: 'server', lang: 'en', t0_ms: 20500, t1_ms: 22000 }], 'the line reaches the captions socket');
        assert.ok(viewer.got.some((m) => m.type === 'caption-cue'), 'and the WebRTC viewer, as before');

        // The switch going off closes it at once; the viewer socket stays.
        await captions.switchedOff(slotId);
        assert.deepStrictEqual(ws.closed, { code: 4006, reason: 'Captions off' }, 'off: the captions socket closes at once');
        assert.strictEqual(viewer.closed, null, 'the viewer keeps watching');
        assert.ok(![...broadcast.clients.values()].some((c) => c.role === 'captions' && c.streamId === sid), 'nothing of it is kept');

        // A handful per address, then refused.
        await setSwitch(true);
        const many = [];
        for (let i = 0; i < 17; i++) many.push(await open(sid, { from: '192.0.2.9' }));
        assert.strictEqual(many.filter((x) => !x.closed).length, 16, 'sixteen from one address');
        assert.strictEqual(many[16].closed.code, 4029, 'the next is refused');

        // The stream's end closes them all.
        broadcast.endStream(sid);
        assert.ok(many.slice(0, 16).every((x) => x.closed && x.closed.code === 4020), 'the stream ended: its captions sockets close');
        await db.run('UPDATE streams SET is_live = 0 WHERE id = ?', [sid]);
        assert.strictEqual((await open(sid)).closed.code, 4004, 'an ended stream takes no captions socket');
        viewer.close(1000);

        info('encoder-captions-viewers: ok');
    } finally {
        server.close();
    }
    process.exit(0);
})().catch((e) => { info(e); process.exit(1); });
