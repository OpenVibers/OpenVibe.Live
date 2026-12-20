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
    assert.ok(/chainIdOf\(stream\)/.test(routes) && /event\.broadcast_id = chainId/.test(routes), 'the broadcast-event route stamps the chain key onto the forwarded frame');
    console.log('broadcast-device-state: device state is keyed per show (stream id), never shared across shows on one slot');
    try { await db.close(); } catch { /* */ }
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
