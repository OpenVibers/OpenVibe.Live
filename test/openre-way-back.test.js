'use strict';

// The way back to Live keeps what the person changed on OpenRestream (server/openre/way-back.js): after the move, the
// changes made through Live's tab (a quality, a name, on/off, a typed key, a place added or removed), one made on
// openre.stream itself and a key Live refreshed from the linked account are on Live's rows when the person goes back
// by themselves (move.js look()), and no key is ever in a log; the check after it sees the two sides the same. When
// LIVE_RESTREAM_BY is set back and OpenRestream cannot be read, the person still goes back with Live's rows as they
// are (Live's own fields put back), a stream of theirs waits for that, and the admin status names what may be old.

const assert = require('assert');
const http = require('http');

process.env.NODE_ENV = 'test';
process.env.OPENRE_URL = 'http://127.0.0.1:9';
process.env.OV_OAUTH_CLIENT_SECRET = 'test-secret';
process.env.LIVE_RESTREAM_BY = 'person';
const quiet = console.log;
const logged = [];
console.log = (...a) => { logged.push(a.join(' ')); };
console.warn = (...a) => { logged.push(a.join(' ')); };
console.error = (...a) => { logged.push(a.join(' ')); };

const db = require('../server/db/database');
const auth = require('../server/auth/auth');
auth.requireAuth = async (req, res, next) => { req.user = await db.getUserById(901); next(); };
const fake = require('./helpers/openre-destinations-fake');
const client = require('../server/openre/openre-client');
const move = require('../server/openre/move');
const wayBack = require('../server/openre/way-back');
const manager = require('../server/streaming/restream-manager');

let server;
(async () => {
    await db.initDb();
    const d = db.getDb();
    const ore = fake.install();
    const { userId, slotId, ids } = await fake.person();
    await ore.move(slotId);
    const moved = await move.check({ apply: true });
    assert.strictEqual(moved.moved, 1);

    const express = require('express');
    const app = express();
    app.use(express.json());
    app.use('/api/restream', require('../server/streaming/restream-routes'));
    server = http.createServer(app).listen(0);
    await new Promise((r) => server.once('listening', r));
    const api = async (method, path, body) => {
        const r = await fetch(`http://127.0.0.1:${server.address().port}${path}`, {
            method, headers: { 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
        return { status: r.status, body: await r.json().catch(() => null) };
    };
    const row = async (id) => (await db.get('SELECT * FROM restream_destinations WHERE id = ?', [id])) || null;
    const thereOf = (name) => [...ore.dests.values()].find((x) => x.stream_id === `str_${slotId}` && x.name === name);

    // ── After the move: changes through Live's tab, one on openre.stream, a key refreshed by Live ──
    const TYPED = 'fake-typed-fake-4242';
    assert.strictEqual((await api('PUT', `/api/restream/destinations/${ids.twitch}`, { quality_preset: 'ultra', name: 'Twitch main', stream_key: TYPED })).status, 200);
    assert.strictEqual((await api('PUT', `/api/restream/destinations/${ids.kick}`, { enabled: false, chat_relay: false })).status, 200);
    const ADDED = 'fake-added-fake-8080';
    const added = await api('POST', '/api/restream/destinations', { platform: 'custom', name: 'Backup server', server_url: 'rtmp://backup.example.test/live', stream_key: ADDED, managed_stream_id: slotId, auto_start: true });
    assert.strictEqual(added.status, 200);
    const addedId = added.body.destination.id;
    assert.strictEqual((await row(addedId)).stream_key, ADDED, 'a key typed in the tab is on Live\'s row at once');
    assert.strictEqual((await api('DELETE', `/api/restream/destinations/${ids.paused}`)).status, 200);
    assert.strictEqual(await row(ids.paused), null, 'a place removed in the tab goes from Live\'s rows too');
    assert.strictEqual((await row(ids.twitch)).stream_key, TYPED, 'a key changed in the tab is on Live\'s row at once');
    // On openre.stream itself: the custom server renamed and turned on to start by itself, the SRT box removed.
    Object.assign(thereOf('My server'), { name: 'My server (new)', enabled: true, auto_start: true });
    ore.dests.delete(thereOf('SRT box').id);
    // Live refreshes the linked YouTube place at go-live: a new key, sent there and kept on Live's row.
    const YT_NEW = 'fake-ytnew-fake-5151';
    require('../server/integrations/platform-oauth').resolveIngestForConnection = async () => ({ server_url: 'rtmp://b.rtmp.youtube.com/live2', stream_key: YT_NEW, broadcast_id: 'bc_9' });
    const streamId = Number((await d.prepare("INSERT INTO streams (user_id, managed_stream_id, title, protocol, is_live, started_at) VALUES (?, ?, 'On', 'webrtc', 1, now()) RETURNING id").get(userId, slotId)).id);
    await require('../server/openre/linked-ingest').beforeFeed({ id: streamId, user_id: userId, managed_stream_id: slotId, title: 'On' }, fake.SUBJECT);
    assert.strictEqual((await row(ids.youtube)).stream_key, YT_NEW);
    assert.strictEqual((await row(ids.twitch)).quality_preset, 'high', 'before the way back, OpenRestream\'s fields are only there');

    // ── The person's own way back: nothing reached, so look() sends them back ─────────────
    const byLive = [];
    manager.startRestream = async (sid, dest) => { byLive.push(dest.id); };
    assert.strictEqual(await move.look(streamId, userId), 'back');
    await new Promise((r) => setTimeout(r, 30));
    const twitch = await row(ids.twitch);
    assert.deepStrictEqual([twitch.quality_preset, twitch.name, twitch.stream_key, Number(twitch.chat_relay)], ['ultra', 'Twitch main', TYPED, 1]);
    const kick = await row(ids.kick);
    assert.deepStrictEqual([Number(kick.enabled), Number(kick.chat_relay), kick.stream_key], [0, 0, 'sk_us-west-2_kick42'], 'turned off there: off here, the key kept');
    const custom = await row(ids.custom);
    assert.deepStrictEqual([custom.name, Number(custom.enabled), custom.custom_video_bitrate], ['My server (new)', 1, 4500], 'a change made on openre.stream comes back too');
    const srt = await row(ids.srt);
    assert.ok(srt && Number(srt.enabled) === 0, 'removed on openre.stream: off here, still in the list');
    const backup = await row(addedId);
    assert.deepStrictEqual([backup.name, backup.stream_key, Number(backup.auto_start), Number(backup.managed_stream_id)], ['Backup server', ADDED, 1, slotId]);
    const yt = await row(ids.youtube);
    assert.deepStrictEqual([yt.server_url, yt.stream_key, Number(yt.keep_title)], ['rtmp://b.rtmp.youtube.com/live2', YT_NEW, 1], 'the refreshed address and key, and Live\'s own fields');
    assert.deepStrictEqual(byLive.sort(), [ids.youtube, ids.twitch, ids.custom, addedId].sort(), 'Live restreams from the rows as the person left them');
    assert.deepStrictEqual((await move.report()).back.map((b) => [b.user_id, b.may_be_old]), [[userId, []]], 'nothing may be old');
    assert.deepStrictEqual((await move.compare(userId)).sort(), ['count', 'destination'], 'the one place only Live still has is the only difference');
    await db.run('DELETE FROM restream_destinations WHERE id = ?', [ids.srt]);   // they remove it here as well
    assert.deepStrictEqual(await move.compare(userId), [], 'the check after it sees the two sides the same');
    for (const key of [TYPED, ADDED, YT_NEW]) assert.ok(!logged.some((l) => l.includes(key)), 'no key in a log');
    quiet('  ✓ going back by themselves: every change made after the move is on Live\'s rows first, no key in a log');

    // ── OpenRestream answers an empty list, or none, by mistake: nobody loses a place ──────
    await db.run("UPDATE users SET restream_by = 'openre' WHERE id = ?", [userId]);
    assert.strictEqual((await api('GET', `/api/restream/destinations?managed_stream_id=${slotId}`)).status, 200);
    const listOf = client.outputs.list;
    const had = await db.all('SELECT id, name, stream_key FROM restream_destinations WHERE user_id = ? ORDER BY id', [userId]);
    client.outputs.list = async () => null;
    assert.ok((await wayBack.pull(userId)).includes('places'), 'no list: not read');
    client.outputs.list = async () => [];
    await wayBack.pull(userId);
    assert.deepStrictEqual(await db.all('SELECT id, name, stream_key FROM restream_destinations WHERE user_id = ? ORDER BY id', [userId]), had, 'an empty list: every place is still here, with its key');
    client.outputs.list = listOf;
    await wayBack.pull(userId);   // and read again, as they are there
    quiet('  ✓ an empty or missing list deletes nothing');

    // ── LIVE_RESTREAM_BY set back while OpenRestream cannot be read ────────────────────────
    await db.run("UPDATE users SET restream_by = 'openre' WHERE id = ?", [userId]);
    await db.run("UPDATE restream_moves SET state = 'watched' WHERE user_id = ?", [userId]);
    assert.strictEqual((await api('GET', `/api/restream/destinations?managed_stream_id=${slotId}`)).status, 200);   // the tab again: its refs are made again
    assert.strictEqual(Number((await db.get('SELECT id FROM openre_destination_refs WHERE id = ?', [addedId])).id), addedId, 'with the same numbers');
    assert.strictEqual((await api('PUT', `/api/restream/destinations/${ids.twitch}`, { quality_preset: 'low', chat_relay: false })).status, 200);
    await db.setState(wayBack.MODE_KEY, 'person');
    process.env.LIVE_RESTREAM_BY = 'live';
    let letGo;
    const held = new Promise((r) => { letGo = r; });
    client.outputs.list = async () => { await held; throw new Error('connect ECONNREFUSED'); };
    await wayBack.sweep();
    byLive.length = 0;
    const starting = manager.autoStartForStream(streamId, userId, { protocol: 'webrtc' });
    await new Promise((r) => setTimeout(r, 30));
    assert.deepStrictEqual(byLive, [], 'no restream starts before the person\'s rows are put back');
    letGo();
    await starting;
    const kept = await row(ids.twitch);
    assert.deepStrictEqual([kept.quality_preset, Number(kept.chat_relay)], ['ultra', 0], 'not read: Live\'s rows as they were, Live\'s own fields put back');
    assert.ok(byLive.includes(ids.twitch));
    assert.strictEqual((await db.get('SELECT restream_by FROM users WHERE id = ?', [userId])).restream_by, 'live');
    const shown = (await move.report()).kept.find((k) => k.user_id === userId);
    assert.ok(shown && ['places', 'enabled', 'quality_preset', 'name'].every((f) => shown.differs.includes(f)), 'the admin status says which fields may be old');
    assert.strictEqual(await db.getState(wayBack.MODE_KEY), 'live');
    await wayBack.sweep();
    assert.strictEqual(wayBack._pending.size, 0, 'once per change of LIVE_RESTREAM_BY');
    quiet('  ✓ everybody back (LIVE_RESTREAM_BY=live), OpenRestream down: back all the same, the admin status names what may be old');

    // ── removed-slot: the slot's whole stream removed on openre.stream, or its lookup failing ─────────────
    client.outputs.list = listOf;
    const slotRefs = async () => (await db.all('SELECT id FROM openre_destination_refs WHERE user_id = ? AND managed_stream_id = ? ORDER BY id', [userId, slotId])).map((r) => Number(r.id));
    assert.ok((await slotRefs()).includes(ids.twitch), 'Twitch is still a place there');
    assert.strictEqual(Number((await row(ids.twitch)).enabled), 1);
    const ONLY = 'fake-only-fake-7070';
    const onlyHere = Number((await db.createRestreamDestination(userId, { managed_stream_id: slotId, enabled: 1, auto_start: 1, platform: 'custom',
        name: 'Only on Live', server_url: 'rtmp://only.example.test/live', stream_key: ONLY })).id);
    const lookup = client.streamForSlot;
    client.streamForSlot = async () => { throw new Error('OpenRe.Stream unreachable (stream lookup): connect ECONNREFUSED'); };
    assert.ok((await wayBack.pull(userId)).includes('places'), 'the lookup failing: not read, and said so');
    assert.strictEqual(Number((await row(ids.twitch)).enabled), 1, 'the lookup failing: Twitch kept as it was');
    assert.ok((await slotRefs()).includes(ids.twitch), 'and its ref kept for the next read');
    byLive.length = 0;
    await manager.autoStartForStream(streamId, userId, { protocol: 'webrtc' });
    assert.ok(byLive.includes(ids.twitch) && byLive.includes(onlyHere), 'the slot there still unknown: Live restreams the rows it kept');
    client.streamForSlot = lookup;
    ore.defs.delete(slotId);   // the whole slot removed there
    assert.deepStrictEqual(await wayBack.pull(userId), [], 'a slot OpenRestream says it does not have is read: nothing may be old');
    const gone = await row(ids.twitch);
    assert.ok(gone && Number(gone.enabled) === 0 && gone.stream_key === TYPED, 'the slot removed there: Twitch off here, still in the list with its key');
    assert.deepStrictEqual(await slotRefs(), [], 'its refs go');
    const only = await row(onlyHere);
    assert.deepStrictEqual([Number(only.enabled), only.stream_key], [1, ONLY], 'a row only Live has is left as it is');
    byLive.length = 0;
    await manager.autoStartForStream(streamId, userId, { protocol: 'webrtc' });
    assert.deepStrictEqual(byLive, [onlyHere], 'nothing is sent to a place removed with its slot; the row only Live has starts');
    assert.ok(!logged.some((l) => l.includes(ONLY)), 'no key in a log');
    quiet('  ✓ the slot removed on openre.stream: its places off here, Live-only rows kept; a failing lookup keeps all and says so');

    server.close();
    quiet('openre-way-back: ok');
    process.exit(0);
})().catch((err) => { quiet(err); if (server) server.close(); process.exit(1); });
