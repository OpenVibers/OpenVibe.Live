'use strict';
// Task AA — the last device is persisted server-side by logical broadcast id, so a studio on another
// device (or another part of the same slot) can see the desktop's last device.
const assert = require('assert');
process.env.NODE_ENV = 'test';
const quiet = console.log;
console.log = (...a) => { if (!/^\[/.test(String(a[0]))) quiet(...a); };
console.warn = () => {};
(async () => {
    const db = require('../server/db/database');
    const events = require('../server/streaming/broadcast-events');
    await db.initDb();
    const raw = db.getDb();
    const uniq = require('crypto').randomBytes(4).toString('hex');
    const userId = Number((await db.createUser({ username: `devicestreamer${uniq}`, display_name: 'Device', email: `d-${uniq}@x`, password_hash: 'x', stream_key: `dev${uniq}`.padEnd(32, '0') })).lastInsertRowid);
    await raw.prepare('UPDATE users SET role = ? WHERE id = ?').run('streamer', userId);
    await db.ensureChannel(userId);
    const ch = await db.getChannelByUserId(userId);
    const ms = Number((await db.createManagedStream({ user_id: userId, channel_id: ch.id, slug: `device-slot-${uniq}`, title: 'Device slot', description: '', category: 'irl', protocol: 'webrtc', streaming_method: 'browser', stream_key: `slot${uniq}`.padEnd(32, '0'), is_nsfw: 0 })).lastInsertRowid);
    const a = Number((await db.createStream({ user_id: userId, channel_id: ch.id, managed_stream_id: ms, title: 'Show one', protocol: 'webrtc' })).lastInsertRowid);
    const b = Number((await db.createStream({ user_id: userId, channel_id: ch.id, managed_stream_id: ms, title: 'Show two', protocol: 'webrtc' })).lastInsertRowid);
    const showOne = await db.getStreamById(a);
    const showTwo = await db.getStreamById(b);
    assert.strictEqual(events.broadcastKey(showOne), `s:${a}`, 'the live stream id is the logical broadcast key');
    assert.strictEqual(events.broadcastKey(showTwo), `s:${b}`, 'a new show on the same slot has its own logical broadcast key');
    assert.notStrictEqual(events.broadcastKey(showOne), events.broadcastKey(showTwo));
    assert.strictEqual(await db.getBroadcastDevice(events.broadcastKey(showOne)), null);
    assert.strictEqual(await db.setBroadcastDevice(events.broadcastKey(showOne), 'desktop'), true);
    assert.strictEqual(await db.getBroadcastDevice(events.broadcastKey(showOne)), 'desktop');
    assert.strictEqual(await db.getBroadcastDevice(events.broadcastKey(showTwo)), null, 'a new show on the same slot does not inherit the last show device');
    assert.strictEqual(await db.setBroadcastDevice(events.broadcastKey(showTwo), 'phone'), true);
    assert.strictEqual(await db.getBroadcastDevice(events.broadcastKey(showOne)), 'desktop', 'show one device is untouched by show two');
    const c = Number((await db.createStream({ user_id: userId, channel_id: ch.id, title: 'Legacy no slot', protocol: 'webrtc' })).lastInsertRowid);
    const legacy = await db.getStreamById(c);
    assert.strictEqual(events.broadcastKey(legacy), `s:${c}`, 'without a slot the live stream id is the logical broadcast key');
    assert.strictEqual(await db.getBroadcastDevice(events.broadcastKey(legacy)), null);
    assert.strictEqual(await db.setBroadcastDevice(events.broadcastKey(legacy), 'tablet'), true);
    assert.strictEqual(await db.getBroadcastDevice(events.broadcastKey(legacy)), 'tablet');
    assert.strictEqual(await db.setBroadcastDevice(events.broadcastKey(legacy), 'toaster'), false, 'only the closed device vocabulary is stored');
    const routes = require('fs').readFileSync(require('path').join(__dirname, '../server/streaming/routes.js'), 'utf8');
    assert.ok(/router\.post\('\/:id\/broadcast-device'/.test(routes) && /db\.setBroadcastDevice\(broadcastEvents\.broadcastKey\(stream\), device\)/.test(routes), 'the broadcast-device route persists by logical broadcast key');
    assert.ok(/attachBroadcastDevice\(stream\)/.test(routes), 'stream responses attach the remembered device for the owner');
    // The forwarded Chat event carries the durable chain key when the stream row has one resolved.
    assert.strictEqual(events.chainIdOf({ broadcast_id: a }), a, 'the chain key is the durable broadcast_id');
    assert.strictEqual(events.chainIdOf({ broadcast_id: null, id: b }), null, 'an unresolved stream stamps nothing');
    assert.strictEqual(events.chainIdOf({}), null);
    // Route level: the frame POST /:id/broadcast-event hands to chat-client.event. Chat (server/chat/stream-events.js
    // FRAME_FIELDS) drops a frame with any other field, so the chain key goes on only behind LIVE_CHAT_EVENT_CHAIN=1.
    const CHAT_FRAME_FIELDS = ['type', 'kind', 'name', 'device', 'from_device', 'to_device', 'orientation', 'from_source', 'to_source', 'gap_s', 'timestamp'];
    const auth = require('../server/auth/auth');
    auth.requireAuth = async (req, res, next) => { const u = await db.getUserById(Number(req.headers['x-test-user'] || 0)); if (!u) return res.status(401).json({ error: 'Authentication required' }); req.user = u; next(); };
    const chat = require('../server/chat/chat-client');
    const sentEvents = [];
    chat.event = async (body) => { sentEvents.push(body); return { ok: true }; };
    await raw.prepare('UPDATE streams SET is_live = 1, broadcast_id = ? WHERE id = ?').run(a, a);
    const express = require('express');
    const app = express();
    app.use(express.json());
    app.use('/api/streams', require('../server/streaming/routes'));
    const server = require('http').createServer(app).listen(0, '127.0.0.1');
    await new Promise((r) => server.once('listening', r));
    const post = (body) => fetch(`http://127.0.0.1:${server.address().port}/api/streams/${a}/broadcast-event`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-test-user': String(userId) }, body: JSON.stringify(body) })
        .then(async (r) => ({ status: r.status, body: await r.json() }));
    const prior = process.env.LIVE_CHAT_EVENT_CHAIN;
    try {
        delete process.env.LIVE_CHAT_EVENT_CHAIN;
        events._reset();
        let r = await post({ kind: 'device', device: 'phone', from_device: 'desktop', orientation: 'portrait' });
        assert.deepStrictEqual([r.status, r.body.sent], [200, true], JSON.stringify(r.body));
        let frame = sentEvents.at(-1).frame;
        assert.deepStrictEqual(Object.keys(frame).filter((k) => !CHAT_FRAME_FIELDS.includes(k)), [], 'switch off (the default): every frame field is one Chat accepts');
        assert.strictEqual(frame.broadcast_id, undefined, 'switch off: a stream with a resolved chain key still forwards no broadcast_id');
        assert.deepStrictEqual([frame.type, frame.kind, frame.device], ['stream-event', 'device', 'phone']);
        process.env.LIVE_CHAT_EVENT_CHAIN = '1';
        r = await post({ kind: 'source', from_source: 'camera', to_source: 'screen' });
        assert.strictEqual(r.status, 200, JSON.stringify(r.body));
        frame = sentEvents.at(-1).frame;
        assert.strictEqual(frame.broadcast_id, a, 'switch on: the forwarded frame carries the durable chain key');
        await raw.prepare('UPDATE streams SET broadcast_id = NULL WHERE id = ?').run(a);
        r = await post({ kind: 'orientation', orientation: 'landscape' });
        assert.strictEqual(r.status, 200, JSON.stringify(r.body));
        assert.strictEqual(sentEvents.at(-1).frame.broadcast_id, undefined, 'switch on, unresolved stream: nothing is stamped');
        assert.strictEqual(sentEvents.length, 3);
    } finally {
        if (prior === undefined) delete process.env.LIVE_CHAT_EVENT_CHAIN; else process.env.LIVE_CHAT_EVENT_CHAIN = prior;
        server.close();
    }
    console.log('broadcast-device-state: device state is keyed per show (stream id), never shared across shows on one slot');
    try { await db.close(); } catch { /* */ }
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
