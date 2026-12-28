'use strict';
// The watch heartbeat (POST /api/coins/heartbeat, server/monetization/coins-routes.js → opencoins.awardWatch →
// db.upsertWatchTime) counts one minute of a live stream at most once a minute. On the real schema and the real router:
//   - the first heartbeat counts minute 1; another within the minute (a second tab, a retry) counts nothing;
//   - two sent at once count once;
//   - once a minute has passed (the stored last_heartbeat moved back), the next one counts minute 2;
//   - a stream that has ended counts nothing, nor does one that does not exist;
//   - so channel points come at the streamer's pace: 5 minutes take 5 counted minutes, not 5 calls;
//   - a row made before this change (old last_heartbeat, or none) counts on its next heartbeat.
//   node test/watch-minute-once.test.js
const assert = require('assert');
const http = require('http');
const express = require('express');

process.env.NODE_ENV = 'test';
console.warn = () => {};
const quiet = console.log;
console.log = () => {};
console.error = () => {};

const db = require('../server/db/database');
(async () => {
    await db.initDb();
    const auth = require('../server/auth/auth');
    const signIn = async (req) => { const u = await db.getUserById(Number(req.headers['x-test-user'] || 0)); if (u) req.user = u; return u; };
    auth.requireAuth = async (req, res, next) => ((await signIn(req)) ? next() : res.status(401).json({ error: 'Authentication required' }));
    // Channel points stay in Live's own log; nothing goes to PowerChat here.
    require('../server/integrations/powerchat-platform').queueCurrencyEarn = async () => {};

    const mk = async (username) => {
        await db.createUser({ username, email: `${username}@x`, password_hash: 'x', display_name: username, stream_key: username.padEnd(32, '0') });
        const id = (await db.getUserByUsername(username)).id; await db.ensureChannel(id); return id;
    };
    const run = Date.now().toString(36).slice(-6);
    const streamer = await mk(`wstr${run}`), viewer = await mk(`wvie${run}`);
    const chan = await db.getChannelByUserId(streamer);
    const live = Number((await db.createStream({ user_id: streamer, channel_id: chan.id, title: 'On now', protocol: 'webrtc' })).lastInsertRowid);
    const over = Number((await db.run(`INSERT INTO streams (user_id, channel_id, title, protocol, is_live, started_at, ended_at)
        VALUES (?, ?, 'Over', 'webrtc', 0, datetime('now', '-3 hours'), datetime('now', '-2 hours')) RETURNING id`, [streamer, chan.id])).lastInsertRowid);

    const app = express();
    app.use(express.json());
    app.use('/api/coins', require('../server/monetization/coins-routes'));
    const server = await new Promise((r) => { const s = http.createServer(app).listen(0, '127.0.0.1', () => r(s)); });
    const beat = async (streamId, as = viewer) => {
        const r = await fetch(`http://127.0.0.1:${server.address().port}/api/coins/heartbeat`, {
            method: 'POST', headers: { 'content-type': 'application/json', 'x-test-user': String(as) }, body: JSON.stringify({ streamId }) });
        return { status: r.status, body: await r.json() };
    };
    const minutes = async (streamId) => Number((await db.getWatchTime(viewer, streamId))?.minutes_watched || 0);
    // The clock moved on: the last counted minute was this many seconds ago.
    const ago = async (streamId, secs) => await db.run(`UPDATE watch_time SET last_heartbeat = to_char((statement_timestamp() AT TIME ZONE 'UTC') - make_interval(secs => ?), 'YYYY-MM-DD HH24:MI:SS')
        WHERE user_id = ? AND stream_id = ?`, [secs, viewer, streamId]);
    const points = async () => Number(await db.getChannelPoints(viewer, streamer));

    let failures = 0;
    const check = async (label, fn) => { try { await fn(); quiet('  ✓', label); } catch (e) { failures++; quiet('  ✗', label, '\n     ', e.message); } };
    try {
        await check('the first heartbeat counts minute 1, another within the minute counts nothing', async () => {
            assert.strictEqual((await beat(live)).status, 200);
            assert.strictEqual(await minutes(live), 1);
            for (let i = 0; i < 10; i++) assert.strictEqual((await beat(live)).status, 200);
            assert.strictEqual(await minutes(live), 1, 'ten more calls in the same minute');
        });
        await check('a minute later the next heartbeat counts minute 2; 40 s later it does not', async () => {
            await ago(live, 40);
            await beat(live);
            assert.strictEqual(await minutes(live), 1, '40 s is not a minute');
            await ago(live, 61);
            await beat(live);
            assert.strictEqual(await minutes(live), 2);
        });
        await check('two heartbeats sent at once (two tabs) count once', async () => {
            await ago(live, 61);
            const both = await Promise.all([beat(live), beat(live), beat(live)]);
            assert.deepStrictEqual(both.map((r) => r.status), [200, 200, 200]);
            assert.strictEqual(await minutes(live), 3);
        });
        await check('channel points come every 5 counted minutes, not every 5 calls', async () => {
            const before = await points();
            for (let i = 0; i < 20; i++) await beat(live);
            assert.strictEqual(await minutes(live), 3);
            assert.strictEqual(await points(), before, 'nothing earned by calling again');
            await ago(live, 61); await beat(live);   // minute 4
            await ago(live, 61);
            const fifth = await beat(live);          // minute 5: the default 5-minute interval
            assert.strictEqual(await minutes(live), 5);
            assert.ok(fifth.body.earned > 0, JSON.stringify(fifth.body));
            assert.strictEqual(await points(), before + fifth.body.earned);
            await beat(live);
            assert.strictEqual(await points(), before + fifth.body.earned, 'and once');
        });
        await check('a stream that has ended counts nothing, nor does one that does not exist', async () => {
            const r = await beat(over);
            assert.strictEqual(r.status, 200);
            assert.strictEqual(r.body.earned, 0);
            assert.strictEqual(await db.getWatchTime(viewer, over), undefined);
            await db.run('INSERT INTO watch_time (user_id, stream_id, minutes_watched, last_heartbeat) VALUES (?, ?, 4, ?)', [viewer, over, '2026-01-01 00:00:00']);
            await beat(over);
            assert.strictEqual(await minutes(over), 4, 'an ended stream\'s old row is not counted on');
            assert.strictEqual((await beat(99999999)).body.earned, 0);
            assert.strictEqual((await beat('x')).status, 400);
        });
        await check('a row made before this change counts on its next heartbeat', async () => {
            await db.run('DELETE FROM watch_time WHERE user_id = ? AND stream_id = ?', [viewer, live]);
            await db.run('INSERT INTO watch_time (user_id, stream_id, minutes_watched, last_heartbeat) VALUES (?, ?, 7, NULL)', [viewer, live]);
            await beat(live);
            assert.strictEqual(await minutes(live), 8);
            await beat(live);
            assert.strictEqual(await minutes(live), 8);
        });
        await check('a stream that ends while a heartbeat is on its way counts nothing more', async () => {
            await ago(live, 61);
            await db.run('UPDATE streams SET is_live = 0, ended_at = ov_now() WHERE id = ?', [live]);
            await beat(live);
            assert.strictEqual(await minutes(live), 8);
        });
    } finally {
        server.close();
    }
    quiet(failures ? `\n${failures} failed` : '\nwatch minute: counted once a minute, on live streams only');
    process.exit(failures ? 1 : 0);
})().catch((e) => { quiet(e); process.exit(1); });
