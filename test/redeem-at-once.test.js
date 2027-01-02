/**
 * Two POST /api/coins/redeem requests for the same reward sent at the same moment (a double click, a resend) are
 * counted one after the other: for a reward with a one-per-stream limit one succeeds and the other is told
 * 'Max redemptions reached for this stream', for a reward with a cooldown the other is told to wait, and the points
 * are taken once. A reward disabled while a request waits its turn is refused.
 *
 * On PostgreSQL (LIVE_TEST_STORE=pg) the requests run in real, separate transactions. PGlite is one connection and
 * runs transactions one at a time, which would hide the race, so there the test's own stand-in for db.tx lets the two
 * requests' statements interleave the way two connections do, and keeps pg_advisory_xact_lock's meaning: the first
 * caller of a key holds it until its transaction ends, a second caller waits. The read of earlier redemptions is
 * slowed a little in the same stand-in, so both requests have read before either writes unless something makes
 * them take turns.
 *
 *   node test/redeem-at-once.test.js
 */
'use strict';
const assert = require('assert');
const http = require('http');
const { AsyncLocalStorage } = require('async_hooks');

process.env.NODE_ENV = 'test';
const quiet = console.log;
console.log = () => {};
console.warn = () => {};

const db = require('../server/db/database');

(async () => {
    await db.initDb();
    const raw = db.getDb();
    const realStore = process.env.LIVE_TEST_STORE === 'pg';

    if (!realStore) {
        const als = new AsyncLocalStorage();
        const locks = new Map();   // key → promise that settles when the holder's transaction ends
        raw.tx = async (fn, opts) => {
            if (als.getStore()) return await fn(raw);   // nested: part of the running "transaction"
            const held = [];
            try {
                return await als.run({ held }, () => fn(raw));
            } finally {
                for (const release of held) release();
            }
        };
        const realGet = db.get;
        db.get = async (sql, params) => {
            const store = als.getStore();
            if (store && /pg_advisory_xact_lock/.test(sql)) {
                const key = String(params[0]);
                while (locks.has(key)) await locks.get(key);
                let release;
                locks.set(key, new Promise((r) => { release = r; }));
                store.held.push(() => { locks.delete(key); release(); });
                return { pg_advisory_xact_lock: '' };
            }
            const row = await realGet(sql, params);
            if (store && /FROM coin_redemptions/.test(sql)) await new Promise((r) => setTimeout(r, 30));
            return row;
        };
    }

    const auth = require('../server/auth/auth');
    const signIn = async (req) => {
        const id = Number(req.headers['x-test-user'] || 0);
        const u = id ? await db.getUserById(id) : null;
        if (u) req.user = u;
        return u;
    };
    auth.requireAuth = (req, res, next) => { signIn(req).then((u) => u ? next() : res.status(401).json({ error: 'Authentication required' })).catch(next); };
    // The redemption is announced in chat after it succeeds: nothing to deliver it to here.
    require('../server/chat/chat-delivery').event = async () => {};

    const addUser = async (id, name) => await raw.prepare(`INSERT INTO users (id, username, display_name, email, password_hash, role) OVERRIDING SYSTEM VALUE VALUES (?, ?, ?, ?, 'x', 'streamer')`).run(id, name, name, `${name}@x`);
    await addUser(41, 'redeemviewer');
    await addUser(42, 'redeemstreamer');
    await db.ensureChannel(42);
    const chan = await db.getChannelByUserId(42);
    const streamId = Number((await db.createStream({ user_id: 42, channel_id: chan.id, title: 'live', protocol: 'webrtc' })).lastInsertRowid);
    await db.addChannelPoints(41, 42, 1000, 'live:cp:test:redeem-at-once:topup');
    const points = () => db.getChannelPoints(41, 42);
    const rows = async (rewardId) => Number((await raw.prepare('SELECT COUNT(*) AS n FROM coin_redemptions WHERE reward_id = ?').get(rewardId)).n);
    const reward = async (cols, vals) => Number((await db.run(`INSERT INTO coin_rewards (streamer_id, title, cost, ${cols}) VALUES (42, 'Hydrate', 50, ${vals}) RETURNING id`)).lastInsertRowid);

    const express = require('express');
    const app = express();
    app.use(express.json());
    app.use('/api/coins', require('../server/monetization/coins-routes'));
    const server = http.createServer(app).listen(0);
    const redeem = (rewardId) => new Promise((resolve, reject) => {
        const req = http.request({ port: server.address().port, path: '/api/coins/redeem', method: 'POST', headers: { 'content-type': 'application/json', 'x-test-user': '41' } }, (res) => {
            let text = '';
            res.on('data', (c) => { text += c; });
            res.on('end', () => { let json = null; try { json = JSON.parse(text); } catch { /* */ } resolve({ status: res.statusCode, json }); });
        });
        req.on('error', reject);
        req.end(JSON.stringify({ rewardId, streamId, userInput: 'now' }));
    });
    const sorted = (pair) => pair.slice().sort((a, b) => a.status - b.status);

    try {
        // ── 1. One per stream, two requests at once ──────────────────────────────────────
        const once = await reward('max_per_stream', '1');
        const before = await points();
        const [ok, refused] = sorted(await Promise.all([redeem(once), redeem(once)]));
        assert.strictEqual(ok.status, 200, `one redemption goes through: ${JSON.stringify(ok.json)}`);
        assert.strictEqual(refused.status, 400, `the other is refused: ${JSON.stringify(refused.json)}`);
        assert.strictEqual(refused.json.error, 'Max redemptions reached for this stream');
        assert.strictEqual(await rows(once), 1, 'one redemption row');
        assert.strictEqual(await points(), before - 50, 'the cost is taken once');
        assert.strictEqual(ok.json.remaining, before - 50);
        quiet('  ✓ one-per-stream reward, two requests at once: one redeemed, one refused, points taken once');

        // ── 2. A cooldown, two requests at once ───────────────────────────────────────────
        const cooled = await reward('cooldown_seconds', '3600');
        const before2 = await points();
        const [ok2, refused2] = sorted(await Promise.all([redeem(cooled), redeem(cooled)]));
        assert.strictEqual(ok2.status, 200, `one redemption goes through: ${JSON.stringify(ok2.json)}`);
        assert.strictEqual(refused2.status, 400, `the other is refused: ${JSON.stringify(refused2.json)}`);
        assert.match(refused2.json.error, /^Cooldown: wait \d+s$/);
        assert.strictEqual(await rows(cooled), 1, 'one redemption row');
        assert.strictEqual(await points(), before2 - 50, 'the cost is taken once');
        quiet('  ✓ cooldown reward, two requests at once: one redeemed, one told to wait, points taken once');

        // ── 3. A reward turned off while a request waits its turn is refused ─────────────
        const open = await reward('max_per_stream', '5');
        const before3 = await points();
        const first = redeem(open);
        const second = redeem(open);
        // Let the first request take its turn, then switch the reward off before the second gets one.
        await new Promise((r) => setTimeout(r, realStore ? 5 : 15));
        await db.run('UPDATE coin_rewards SET is_enabled = 0 WHERE id = ?', [open]);
        const results = await Promise.all([first, second]);
        const statuses = results.map((r) => r.status).sort();
        const taken = results.filter((r) => r.status === 200).length;
        assert.ok(taken <= 2 && results.every((r) => r.status === 200 || r.json.error === 'Reward is disabled'), `answers: ${JSON.stringify(results.map((r) => r.json))}`);
        assert.strictEqual(await rows(open), taken, 'a row only for each redemption that went through');
        assert.strictEqual(await points(), before3 - 50 * taken, 'points only for each redemption that went through');
        if (!realStore) assert.deepStrictEqual(statuses, [200, 400], 'the second request reads the reward after its wait and finds it off');
        quiet('  ✓ a reward switched off while a request waits: that request is refused and takes nothing');
    } finally {
        server.close();
    }
    quiet('redeem-at-once: ok');
    process.exit(0);
})().catch((err) => { quiet(err && err.stack || err); process.exit(1); });
