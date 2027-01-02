'use strict';
// Raid (server/raid/routes.js): a streamer who is live takes everybody to the next stream on OpenVibe. Off unless
// LIVE_RAID=1; the streamer starts and stops it in their own name while live; never an agent stream, an unlisted one,
// their own, nor somebody who blocked them (Chat's block state faked; when Chat cannot say, nobody raids); a target that
// ended before the countdown's end is "gone". Events live.raid.counting / stopped / go through the outbox (faked).
const assert = require('assert');
const http = require('http');

process.env.NODE_ENV = 'test';
delete process.env.LIVE_RAID;
console.log = () => {};
console.warn = () => {};
console.error = () => {};

const db = require('../server/db/database');
const auth = require('../server/auth/auth');
const who = async (req) => (req.headers['x-test-user'] ? db.getUserById(Number(req.headers['x-test-user'])) : null);
auth.requireAuth = async (req, res, next) => {
    req.user = await who(req);
    if (!req.user) return res.status(401).json({ error: 'Authentication required' });
    if (req.headers['x-test-token']) req.authSource = 'api_token';
    next();
};
auth.optionalAuth = async (req, _res, next) => { req.user = await who(req); next(); };
const chatReads = require('../server/chat/chat-reads');
const events = require('../server/events/stream-events');
const raid = require('../server/raid/routes');

const sent = [];
let outboxDown = false;
let outboxOff = false;   // EVENTS_PUBLISH=off: enqueue answers null
events.enqueue = async (env) => { if (outboxDown) throw new Error('outbox down'); if (outboxOff) return null; sent.push(env); return env; };
let blockState = 'ok';   // 'ok' | 'down'; user 905 blocked the raider
chatReads.dmBlocked = async (a, b) => (blockState === 'down' ? null : [a, b].map(Number).includes(905));

let server;
(async () => {
    await db.initDb();
    const d = db.getDb();
    await d.prepare(`INSERT INTO users (id, username, display_name, password_hash, role) OVERRIDING SYSTEM VALUE VALUES
        (901, 'alex', 'Alex', 'x', 'streamer'), (902, 'bea', 'Bea', 'x', 'streamer'), (903, 'bot', 'Bot', 'x', 'streamer'),
        (904, 'hid', 'Hid', 'x', 'streamer'), (905, 'nope', 'Nope', 'x', 'streamer'), (906, 'cam', 'Cam', 'x', 'streamer'), (907, 'sam', 'Sam', 'x', 'user')`).run();
    const slot = async (uid, extra = '') => {
        await db.ensureChannel(uid);
        const ch = await db.getChannelByUserId(uid);
        const id = Number((await db.createManagedStream({ user_id: uid, channel_id: ch.id, title: 'Studio', slug: `s${uid}`, protocol: 'webrtc', streaming_method: 'browser', stream_key: `k${uid}` })).lastInsertRowid);
        if (extra) await db.run(`UPDATE managed_streams SET ${extra} WHERE id = ?`, [id]);
        return id;
    };
    const live = async (uid, slotId, viewers = 0) => Number((await db.run("INSERT INTO streams (user_id, managed_stream_id, title, protocol, is_live, viewer_count, started_at) VALUES (?, ?, 'on air', 'webrtc', 1, ?, ov_now()) RETURNING id", [uid, slotId, viewers])).lastInsertRowid);
    const alexStream = await live(901, await slot(901), 12);
    const beaStream = await live(902, await slot(902), 40);
    await live(903, await slot(903, "kind = 'agent'"));
    await live(904, await slot(904, 'unlisted = true'));
    const nopeStream = await live(905, await slot(905), 3);
    const camStream = await live(906, await slot(906), 90);
    await db.run('INSERT INTO follows (follower_id, streamer_id) VALUES (901, 906)');

    const express = require('express');
    const app = express();
    app.use(express.json());
    app.use('/api/raid', raid.router);
    app.use('/api/streams', require('../server/streaming/routes'));
    server = http.createServer(app).listen(0);
    await new Promise((r) => server.once('listening', r));
    const call = async (method, path, { user, body, token } = {}) => {
        const r = await fetch(`http://127.0.0.1:${server.address().port}/api${path}`, { method,
            headers: { 'content-type': 'application/json', ...(user ? { 'x-test-user': String(user) } : {}), ...(token ? { 'x-test-token': '1' } : {}) },
            body: body && method !== 'GET' ? JSON.stringify(body) : undefined });
        return { status: r.status, body: await r.json().catch(() => null) };
    };
    const start = (to, opts = {}) => call('POST', `/raid/stream/${opts.stream || alexStream}`, { user: 901, body: { to }, ...opts });

    // ── Off: every route is 404, Go live does not offer it, the channel poll carries nothing ───────
    for (const [m, p] of [['GET', '/raid/targets'], ['GET', '/raid/incoming'], ['GET', `/raid/stream/${alexStream}`], ['POST', `/raid/stream/${alexStream}`], ['DELETE', `/raid/stream/${alexStream}`]]) {
        assert.strictEqual((await call(m, p, { user: 901, body: { to: 'bea' } })).status, 404, `${m} ${p}: off`);
    }
    assert.strictEqual((await call('GET', '/streams/managed', { user: 901 })).body.raid_offered, false, 'not offered while off');

    process.env.LIVE_RAID = '1';
    raid.settings.countdownMs = 60000;   // the test ends each countdown itself (raid._go), so a slow machine changes nothing
    const end = () => raid._go(raid._raids.get(alexStream));
    assert.strictEqual((await call('GET', '/streams/managed', { user: 901 })).body.raid_offered, true, 'offered once on');

    // ── Who may be raided: live and listed people, followed first, then small streams first ──────
    const t = await call('GET', '/raid/targets', { user: 901 });
    assert.strictEqual(t.status, 200);
    assert.deepStrictEqual(t.body.live.map((p) => p.username), ['cam', 'nope', 'bea'], 'followed first, then the smallest; never self, an agent or an unlisted stream');
    assert.strictEqual(t.body.live[0].followed, true);
    assert.ok(!('stream_key' in t.body.live[0]) && !('user_id' in t.body.live[0]), 'only public facts');

    assert.strictEqual((await start('alex')).status, 400, 'not your own channel');
    assert.strictEqual((await start('nobody-here')).status, 404);
    assert.strictEqual((await start('bot')).status, 409, 'an agent stream is never a target');
    assert.strictEqual((await start('hid')).status, 409, 'an unlisted stream is never a target');
    assert.strictEqual((await start('sam')).status, 409, 'not live');
    const blocked = await start('nope');
    assert.strictEqual(blocked.status, 403, 'a person who blocked you cannot be raided');
    assert.match(blocked.body.error, /Nope does not take raids from you/);
    blockState = 'down';
    assert.strictEqual((await start('bea')).status, 503, 'Chat cannot say: nobody raids');
    blockState = 'ok';
    await db.run('INSERT INTO bans (user_id, stream_id, reason) VALUES (901, ?, ?)', [camStream, 'test']);
    assert.strictEqual((await start('cam')).status, 403, 'banned on the target: no raid');
    assert.strictEqual((await start('bea', { token: true })).status, 403, 'an API token does not raid');
    assert.strictEqual((await start('alex', { user: 902, stream: alexStream })).status, 404, 'only the streamer raids');
    outboxDown = true;
    assert.strictEqual((await start('bea')).status, 503, 'no event queued: no countdown');
    outboxDown = false;
    outboxOff = true;
    assert.strictEqual((await start('bea')).status, 503, 'events are not sent at all: no countdown either');
    outboxOff = false;
    assert.strictEqual((await call('GET', `/raid/stream/${alexStream}`)).body.raid, null, 'and nothing counts');
    assert.strictEqual(sent.length, 0);

    // ── Start, a second start refused, the channel poll and viewers see it, stop: nobody goes ─────
    const s1 = await start('bea');
    assert.strictEqual(s1.status, 201, JSON.stringify(s1.body));
    assert.strictEqual(s1.body.raid.state, 'counting');
    assert.deepStrictEqual(s1.body.raid.to, { username: 'bea', display_name: 'Bea', stream_id: beaStream });
    assert.strictEqual((await start('bea')).status, 409, 'one raid at a time');
    const poll = await call('GET', '/streams/channel/alex?pollOnly=1');
    assert.deepStrictEqual(poll.body.raids, { [alexStream]: { id: s1.body.raid.id } }, 'the channel poll names the raid');
    const seen = await call('GET', `/raid/stream/${alexStream}`);
    assert.strictEqual(seen.body.raid.id, s1.body.raid.id);
    assert.ok(seen.body.raid.left_ms > 0 && seen.body.raid.left_ms <= 60000);
    assert.strictEqual(sent[0].event_type, 'live.raid.counting');
    assert.deepStrictEqual([sent[0].payload.from.username, sent[0].payload.to.username, sent[0].payload.viewers], ['alex', 'bea', 12]);
    const stopped = await call('DELETE', `/raid/stream/${alexStream}`, { user: 901 });
    assert.strictEqual(stopped.body.raid.state, 'stopped');
    await end();
    assert.strictEqual((await call('GET', `/raid/stream/${alexStream}`)).body.raid.state, 'stopped', 'a stopped raid never goes');
    assert.deepStrictEqual(sent.map((e) => e.event_type), ['live.raid.counting', 'live.raid.stopped']);
    assert.strictEqual((await call('GET', '/streams/channel/alex?pollOnly=1')).body.raids, undefined, 'nothing counts now');

    // ── A raid that goes ─────────────────────────────────────────────────────────────────────────
    const s2 = await start('bea');
    assert.strictEqual(s2.status, 201);
    await end();
    const went = await call('GET', `/raid/stream/${alexStream}`);
    assert.strictEqual(went.body.raid.state, 'go');
    assert.strictEqual(went.body.raid.id, s2.body.raid.id);
    assert.strictEqual(sent[sent.length - 1].event_type, 'live.raid.go');

    // ── The target ends before the countdown does: gone, nobody moves ────────────────────────────
    assert.strictEqual((await start('bea')).status, 201);
    await db.run('UPDATE streams SET is_live = 0, ended_at = ov_now() WHERE id = ?', [beaStream]);
    await end();
    assert.strictEqual((await call('GET', `/raid/stream/${alexStream}`)).body.raid.state, 'gone');
    assert.strictEqual(sent[sent.length - 1].event_type, 'live.raid.stopped');
    assert.strictEqual(sent[sent.length - 1].payload.state, 'gone');

    // ── The target has a say (channels.raids_from): everyone, people they follow, or nobody ───────
    const lines = [];
    require('../server/chat/chat-delivery').message = async (b) => { lines.push(b); return 1; };
    const bea2 = await live(902, (await db.get('SELECT id FROM managed_streams WHERE user_id = 902')).id, 5);
    const choose = (raidsFrom) => call('PUT', '/streams/channel', { user: 902, body: { raids_from: raidsFrom } });
    const offered = async () => (await call('GET', '/raid/targets', { user: 901 })).body.live.some((p) => p.username === 'bea');
    assert.strictEqual((await db.getChannelByUserId(902)).raids_from, 'everyone', 'everyone by default');
    assert.strictEqual((await choose('friends')).status, 400, 'only the three choices');
    assert.strictEqual((await choose('nobody')).status, 200);
    assert.strictEqual((await db.getChannelByUserId(902)).raids_from, 'nobody');
    assert.ok(!('raids_from' in require('../server/web/serializers').publicChannel(await db.getChannelByUserId(902))), 'nobody else sees the setting');
    assert.strictEqual(await offered(), false, 'nobody: not in the sheet');
    let no = await start('bea');
    assert.strictEqual(no.status, 403);
    assert.strictEqual(no.body.error, 'Bea does not take raids.');
    assert.strictEqual((await choose('follows')).status, 200);
    assert.strictEqual(await offered(), false, 'people she follows: Alex is not one');
    no = await start('bea');
    assert.strictEqual(no.status, 403);
    assert.strictEqual(no.body.error, 'Bea takes raids only from people they follow.');
    await db.run('INSERT INTO follows (follower_id, streamer_id) VALUES (902, 901)');
    assert.strictEqual(await offered(), true, 'she follows Alex: in the sheet');

    // ── The target sees who comes, and their chat is told when the raid goes ─────────────────────
    const s3 = await start('bea');
    assert.strictEqual(s3.status, 201, JSON.stringify(s3.body));
    const inc = (await call('GET', '/raid/incoming', { user: 902 })).body.incoming;
    assert.strictEqual(inc.length, 1);
    assert.deepStrictEqual([inc[0].id, inc[0].state, inc[0].from.display_name, inc[0].viewers], [s3.body.raid.id, 'counting', 'Alex', 12], 'Alex is coming with 12 people');
    assert.ok(inc[0].left_ms > 0);
    assert.deepStrictEqual((await call('GET', '/raid/incoming', { user: 906 })).body.incoming, [], 'only the target sees it');
    assert.strictEqual((await call('GET', '/raid/incoming', { user: 902, token: true })).status, 403, 'not through an API token');
    assert.strictEqual(lines.length, 0, 'no chat line while it counts');
    await end();
    assert.strictEqual((await call('GET', `/raid/stream/${alexStream}`)).body.raid.state, 'go');
    assert.strictEqual(lines.length, 1);
    assert.deepStrictEqual([lines[0].stream_id, lines[0].channel_user_id, lines[0].user_id, lines[0].message_type, lines[0].key, lines[0].message],
        [bea2, 902, null, 'system', `raid:${s3.body.raid.id}`, 'Alex is raiding with 12 people. Say hello!'], 'one line in the target\'s chat');
    assert.strictEqual((await call('GET', '/raid/incoming', { user: 902 })).body.incoming[0].state, 'go', 'the panel says they came');

    // ── She switches raids off during a countdown: it stops, nobody moves, no line ───────────────
    assert.strictEqual((await start('bea')).status, 201);
    assert.strictEqual((await choose('nobody')).status, 200);
    await end();
    assert.strictEqual((await call('GET', `/raid/stream/${alexStream}`)).body.raid.state, 'stopped');
    assert.strictEqual(sent[sent.length - 1].event_type, 'live.raid.stopped');
    assert.strictEqual(lines.length, 1, 'no second line');
    assert.deepStrictEqual((await call('GET', '/raid/incoming', { user: 902 })).body.incoming, [], 'nothing comes now');

    // ── Who may read a raid is who may see the stream ────────────────────────────────────────────
    const hidStream = (await db.get('SELECT id FROM streams WHERE user_id = 904')).id;
    assert.strictEqual((await call('GET', `/raid/stream/${hidStream}`)).status, 404, 'an unlisted stream by its number opens nothing');
    assert.strictEqual((await call('GET', `/raid/stream/${nopeStream}`)).body.raid, null);

    raid._reset();
    server.close();
    console.info('raid: off, targets, guards, start, stop, go, gone and the target\'s say passed');
    process.exit(0);
})().catch((err) => { console.info(err); process.exit(1); });
