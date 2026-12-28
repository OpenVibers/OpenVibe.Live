'use strict';
// A stream's supporters board (GET /api/funds/leaderboard/:streamId, server/monetization/routes.js) opens as the
// stream does by its number (server/streaming/stream-gate.js, the rule of GET /api/streams/:id). On the real schema and
// the real router:
//   - a listed stream's board is anyone's, as before;
//   - a named unlisted slot's stream answers 404 by its number alone, signed out and as another account; its
//     streamer, staff and a read naming its slot (?slot=<name>) get the board;
//   - a stream kept unlisted after its slot went answers 404 to all but its streamer and staff;
//   - no such stream is the same 404, and a gate that cannot be read is a 503, never the board.
//   node test/leaderboard-unlisted.test.js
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
    auth.optionalAuth = async (req, res, next) => { await signIn(req); next(); };

    const mk = async (username) => {
        await db.createUser({ username, email: `${username}@x`, password_hash: 'x', display_name: username, stream_key: username.padEnd(32, '0') });
        const id = (await db.getUserByUsername(username)).id; await db.ensureChannel(id); return id;
    };
    const run = Date.now().toString(36).slice(-6);
    const ann = await mk(`lann${run}`), bob = await mk(`lbob${run}`), staff = await mk(`lmod${run}`), fan = await mk(`lfan${run}`);
    await db.run("UPDATE users SET role = 'global_mod' WHERE id = ?", [staff]);
    const slot = async (slug, unlisted) => Number((await db.run('INSERT INTO managed_streams (user_id, slug, title, protocol, stream_key, unlisted, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ov_now(), ov_now()) RETURNING id',
        [ann, slug, slug, 'webrtc', `${ann}${slug}`.padEnd(40, 'a'), unlisted])).lastInsertRowid);
    const stream = async (ms, { kept = false } = {}) => Number((await db.run(`INSERT INTO streams (user_id, managed_stream_id, title, protocol, is_live, kept_unlisted, started_at)
        VALUES (?, ?, 'show', 'webrtc', 1, ?, ov_now()) RETURNING id`, [ann, ms, kept])).lastInsertRowid);
    const name = `l${run}backroom`;
    const listedSid = await stream(await slot(`main${run}`, false));
    const hiddenSid = await stream(await slot(name, true));
    const keptSid = await stream(null, { kept: true });
    const tips = require('../server/monetization/channel-tips');
    for (const [sid, n] of [[listedSid, 1], [hiddenSid, 2], [keptSid, 3]]) {
        assert.strictEqual(await tips.record({ toUserId: ann, fromUserId: fan, streamId: sid, amount: 100 * n, source: 'vibes', ref: `test:${run}:${n}` }), true);
    }

    const app = express();
    app.use(express.json());
    app.use('/api/funds', require('../server/monetization/routes'));
    const server = await new Promise((r) => { const s = http.createServer(app).listen(0, '127.0.0.1', () => r(s)); });
    const call = async (p, as = null) => {
        const r = await fetch(`http://127.0.0.1:${server.address().port}/api/funds${p}`, { headers: as ? { 'x-test-user': String(as) } : {} });
        const text = await r.text();
        return { status: r.status, text, body: text ? JSON.parse(text) : null, cache: r.headers.get('cache-control') || '' };
    };
    const fanName = `lfan${run}`;
    const opens = async (p, as, amount) => {
        const r = await call(p, as);
        assert.strictEqual(r.status, 200, `${p} as ${as}: ${r.text}`);
        assert.deepStrictEqual(r.body.leaderboard.map((x) => [x.username, Number(x.total_donated)]), [[fanName, amount]]);
        return r;
    };
    const closed = async (p, as) => {
        const r = await call(p, as);
        assert.strictEqual(r.status, 404, `${p} as ${as}: ${r.text}`);
        assert.ok(!r.text.includes(fanName), 'no supporter is named');
        assert.match(r.cache, /no-store/);
    };

    let failures = 0;
    const check = async (label, fn) => { try { await fn(); quiet('  ✓', label); } catch (e) { failures++; quiet('  ✗', label, '\n     ', e.message); } };
    try {
        await check('a listed stream\'s board is anyone\'s', async () => {
            await opens(`/leaderboard/${listedSid}`, null, 100);
            await opens(`/leaderboard/${listedSid}`, bob, 100);
        });
        await check('a named unlisted slot\'s board is closed to its number alone', async () => {
            await closed(`/leaderboard/${hiddenSid}`, null);
            await closed(`/leaderboard/${hiddenSid}`, bob);
            await closed(`/leaderboard/${hiddenSid}?slot=${encodeURIComponent('main' + run)}`, bob);
        });
        await check('its streamer, staff and a read naming its slot get it, kept from shared caches', async () => {
            const own = await opens(`/leaderboard/${hiddenSid}`, ann, 200);
            assert.match(own.cache, /private/);
            await opens(`/leaderboard/${hiddenSid}`, staff, 200);
            await opens(`/leaderboard/${hiddenSid}?slot=${encodeURIComponent(name.toUpperCase())}`, null, 200);
        });
        await check('a stream kept unlisted is its streamer\'s and staff\'s only', async () => {
            await closed(`/leaderboard/${keptSid}`, null);
            await closed(`/leaderboard/${keptSid}`, bob);
            await opens(`/leaderboard/${keptSid}`, ann, 300);
            await opens(`/leaderboard/${keptSid}`, staff, 300);
        });
        await check('no such stream is the same 404', async () => {
            await closed('/leaderboard/99999999', null);
            await closed('/leaderboard/abc', null);
        });
        await check('a gate that cannot be read is a 503, never the board', async () => {
            const get = db.get;
            db.get = async (sql, params) => { if (/AS agent_hidden, ms\.kind AS managed_stream_kind/.test(sql)) throw new Error('database away'); return get(sql, params); };
            try {
                for (const sid of [listedSid, hiddenSid]) {
                    const r = await call(`/leaderboard/${sid}`, null);
                    assert.strictEqual(r.status, 503);
                    assert.ok(!r.text.includes(fanName));
                }
            } finally { db.get = get; }
        });
    } finally {
        server.close();
    }
    quiet(failures ? `\n${failures} failed` : '\nleaderboard unlisted: the board opens as the stream does');
    process.exit(failures ? 1 : 0);
})().catch((e) => { quiet(e); process.exit(1); });
