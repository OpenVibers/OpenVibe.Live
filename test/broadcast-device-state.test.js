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
    // A resumed part (unexpected end then a new stream row within the 30-minute grace) joins its predecessor's
    // broadcast, so the remembered device and the one-card-a-minute limit carry over instead of resetting.
    const resumedSlot = Number((await db.createManagedStream({ user_id: userId, channel_id: ch.id, slug: `device-resume-${uniq}`, title: 'Resume slot', description: '', category: 'irl', protocol: 'webrtc', streaming_method: 'browser', stream_key: `resm${uniq}`.padEnd(32, '0'), is_nsfw: 0 })).lastInsertRowid);
    const beforeDrop = Number((await db.createStream({ user_id: userId, channel_id: ch.id, managed_stream_id: resumedSlot, title: 'Before drop', protocol: 'webrtc' })).lastInsertRowid);
    await db.endStream(beforeDrop, 'heartbeat_lost');
    const afterDrop = Number((await db.createStream({ user_id: userId, channel_id: ch.id, managed_stream_id: resumedSlot, title: 'After drop', protocol: 'webrtc' })).lastInsertRowid);
    const resumed = await db.getStreamById(afterDrop);
    const durable = await db.resolveStreamBroadcastId(resumed);
    assert.strictEqual(durable, beforeDrop, 'the resumed part resolves to its predecessor broadcast');
    assert.strictEqual(events.broadcastKey({ ...resumed, broadcast_id: durable }), `s:${beforeDrop}`, 'device state is keyed by the durable broadcast chain, not the new stream row');
    assert.strictEqual(events.broadcastKey({ ...resumed, broadcast_id: beforeDrop }), events.broadcastKey(await db.getStreamById(beforeDrop)), 'the resumed part and its predecessor share one device key');
    assert.strictEqual(events.broadcastKey({ ...resumed, broadcast_id: null }), `s:${afterDrop}`, 'an unresolved stream still has its own row key');
    await db.setBroadcastDevice(`s:${beforeDrop}`, 'desktop');
    assert.strictEqual(await db.getBroadcastDevice(events.broadcastKey({ ...resumed, broadcast_id: durable })), 'desktop', 'the fresh studio on the resumed part sees the last device');
    events._reset();
    assert.strictEqual(events.allow(`s:${beforeDrop}`, 'source', 500000), true);
    assert.strictEqual(events.allow(`s:${afterDrop}`, 'source', 510000), true, 'another broadcast has its own bucket');
    assert.strictEqual(events.allow(`s:${beforeDrop}`, 'source', 530000), false, 'the durable broadcast key is rate-limited across parts');
    events._reset();
    // A legacy row stored under the stream row key stays visible beside the durable broadcast key, newest valid wins.
    await raw.prepare("UPDATE broadcast_device_state SET updated_at = '2026-12-19 01:00:00' WHERE broadcast_key = ?").run(`s:${beforeDrop}`);
    await db.setBroadcastDevice(`s:${afterDrop}`, 'phone');
    await raw.prepare("UPDATE broadcast_device_state SET updated_at = '2026-12-19 02:00:00' WHERE broadcast_key = ?").run(`s:${afterDrop}`);
    assert.strictEqual(await db.getBroadcastDevice(`s:${beforeDrop}`, `s:${afterDrop}`), 'phone', 'the latest valid legacy device is preserved');
    await raw.prepare("UPDATE broadcast_device_state SET updated_at = '2026-12-19 03:00:00' WHERE broadcast_key = ?").run(`s:${beforeDrop}`);
    assert.strictEqual(await db.getBroadcastDevice(`s:${beforeDrop}`, `s:${afterDrop}`), 'desktop', 'a newer broadcast-key device wins over an older legacy row');
    await raw.prepare('DELETE FROM broadcast_device_state WHERE broadcast_key = ?').run(`s:${beforeDrop}`);
    assert.strictEqual(await db.getBroadcastDevice(`s:${beforeDrop}`, `s:${afterDrop}`), 'phone', 'a missing broadcast-key row falls back to the stream-row legacy device');
    const routes = require('fs').readFileSync(require('path').join(__dirname, '../server/streaming/routes.js'), 'utf8');
    assert.ok(/router\.post\('\/:id\/broadcast-device'/.test(routes) && /db\.setBroadcastDevice\(broadcastKey, device\)/.test(routes), 'the broadcast-device route persists by the resolved broadcast key');
    assert.ok(/attachBroadcastDevice\(stream\)/.test(routes), 'stream responses attach the remembered device for the owner');
    assert.ok(/getBroadcastDevice\(key \|\| legacyKey, key \? legacyKey : null\)/.test(routes), 'device reads preserve the legacy stream-row device beside the broadcast key');
    assert.ok(/if \(!await activeBroadcastPart\(stream\)\) return res\.status\(409\)/.test(routes), 'writes check the active part before writing state or claiming a bucket');
    assert.ok(/resolveStreamBroadcastId\(stream\)/.test(routes) && !/fall back to the stream row/.test(routes), 'a transient identity lookup does not fall back to a row key for writes');
    assert.ok(/broadcastEvents\.allow\(broadcastKey, event\.kind\)/.test(routes), 'rate limits use the resolved broadcast key after the active check');
    console.log('broadcast-device-state: device state is keyed per broadcast (durable chain), never shared across shows on one slot');
    try { await db.close(); } catch { /* */ }
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
