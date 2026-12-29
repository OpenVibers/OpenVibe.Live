'use strict';
// An agent stream's session read by its number (GET /api/streams/<id>, /pips, /health, /history), on the real schema and
// the real routes. A private or unlisted one opens to its streamer and staff only (streaming/routes.js
// unlistedStreamClosed, #1928); its own page (/agent/ags_…) is where a link secret, a share or a view ticket opens it:
//   - private: 404 with nothing of it, signed out and to another account; its owner and staff still get it;
//   - unlisted: the number opens it to nobody else, its link's secret (?k=) neither; public: everybody;
//   - an agent slot without its agent_streams row is its owner's only;
//   - made private while the answer was being put together: checked again, 404;
//   - its gate cannot be read: 503, never the stream;
//   - the same for its analytics (GET /api/analytics/stream/<id>, which told anybody the title);
//   - a normal stream is unchanged;
//   - setVisibility forgets the kept hidden-streams answer and sends Search the channel's document at once.
//   node test/agent-stream-by-number.test.js
const assert = require('assert');
const http = require('http');
const express = require('express');

process.env.NODE_ENV = 'test';
console.warn = () => {};
console.error = () => {};
const quiet = console.log;
console.log = (...a) => { if (!/^\[/.test(String(a[0]))) quiet(...a); };

const db = require('../server/db/database');
let failures = 0;
async function check(name, fn) {
    try { await fn(); quiet('  ✓', name); } catch (e) { failures++; quiet('  ✗', name, '\n     ', (e.stack || String(e)).split('\n').slice(0, 6).join('\n      ')); }
}

(async () => {
    await db.initDb();
    const auth = require('../server/auth/auth');
    const signIn = async (req) => { const u = await db.getUserById(Number(req.headers['x-test-user'] || 0)); if (u) req.user = u; return u; };
    auth.requireAuth = async (req, res, next) => ((await signIn(req)) ? next() : res.status(401).json({ error: 'Authentication required' }));
    auth.optionalAuth = async (req, res, next) => { await signIn(req); next(); };

    const run = Date.now().toString(36).slice(-6);
    const mk = async (username) => {
        await db.createUser({ username, email: `${username}@x`, password_hash: 'x', display_name: username, stream_key: username.padEnd(32, '0') });
        const id = (await db.getUserByUsername(username)).id; await db.ensureChannel(id); return id;
    };
    const ann = await mk(`gann${run}`), bob = await mk(`gbob${run}`), staff = await mk(`gmod${run}`);
    await db.run("UPDATE users SET role = 'global_mod' WHERE id = ?", [staff]);
    const ulid = require('openvibe-contracts').ids.ulid;
    for (const uid of [ann, bob, staff]) {
        await db.run("INSERT INTO linked_accounts (user_id, service, service_user_id, subject_id) VALUES (?, 'network', ?, ?)", [uid, `n${uid}${run}`, `usr_${ulid()}`]);
    }
    const session = async (uid, ms, title) => Number((await db.run(`INSERT INTO streams (user_id, managed_stream_id, title, protocol, is_live, started_at, ended_at, created_at)
        VALUES (?, ?, ?, 'webrtc', 0, datetime('now', '-30 minutes'), datetime('now', '-5 minutes'), ov_now()) RETURNING id`, [uid, ms, title])).lastInsertRowid);

    const media = require('../server/media-client');
    media.listVods = async () => ({ vods: [], total: 0 }); media.viewCounts = async () => ({});
    const forgot = [], told = [];
    require('../server/media-proxy/hidden-streams').forget = (uid) => forgot.push(Number(uid));
    require('../server/events/search-documents').publish = async (uid) => { told.push(Number(uid)); return 'sent'; };

    const service = require('../server/agent-streams/service');
    const owner = await db.getUserById(ann);
    const agent = await service.create({ user: owner, title: 'Agent slot', visibility: 'private',
        task: { source: 'codes', ref: 'tsk_1', title: 'Fix it', url: 'https://openvibe.codes/tasks/1' } });
    const TITLE = `Rotating the payment keys ${run}`;
    const sid = await session(ann, agent.managed_stream_id, TITLE);

    const app = express();
    app.use(express.json());
    app.use('/api/streams', require('../server/streaming/routes'));
    app.use('/api/analytics', require('../server/streaming/analytics-routes'));
    const server = await new Promise((r) => { const s = http.createServer(app).listen(0, '127.0.0.1', () => r(s)); });
    const call = async (p, as = null) => {
        const r = await fetch(`http://127.0.0.1:${server.address().port}/api${p}`, { headers: as ? { 'x-test-user': String(as) } : {} });
        return { status: r.status, text: await r.text() };
    };
    // The stream's analytics (GET /api/analytics/stream/:id: its title, times and viewer chart) is a read by its number too.
    const reads = (id, q = '') => [`/streams/${id}${q}`, `/streams/${id}/pips${q}`, `/streams/${id}/health${q}`, `/streams/${id}/history${q}`,
        `/analytics/stream/${id}${q}`];
    const refused = async (id, as, q = '') => {
        for (const p of reads(id, q)) {
            const r = await call(p, as);
            assert.strictEqual(r.status, 404, `${p} as ${as || 'nobody'}: ${r.status}`);
            assert.ok(!r.text.includes(TITLE) && !r.text.includes('payment'), `${p} tells the title`);
        }
    };
    const answered = async (id, as, q = '') => {
        for (const p of reads(id, q)) assert.strictEqual((await call(p, as)).status, 200, `${p} as ${as || 'nobody'}`);
        const r = JSON.parse((await call(`/streams/${id}${q}`, as)).text);
        assert.strictEqual(r.stream.title, TITLE);
        assert.strictEqual(r.stream.managed_stream_kind, undefined, 'the answer is the same shape as before');
    };

    try {
        quiet('agent stream by its number');
        await check('private: signed out and another account get 404 with no title', async () => {
            await refused(sid, null);
            await refused(sid, bob);
        });
        await check('private: its owner and staff still get it', async () => { await answered(sid, ann); await answered(sid, staff); });

        let secret;
        await check('unlisted: its number opens it to its streamer and staff only, its link\'s secret to nobody', async () => {
            const next = await service.setVisibility(await service.getByPublicId(agent.public_id), 'unlisted');
            secret = next.unlisted_secret;
            assert.ok(secret);
            await refused(sid, null);
            await refused(sid, bob, '?k=wrong');
            await refused(sid, null, `?k=${encodeURIComponent(secret)}`);
            await refused(sid, bob, `?k=${encodeURIComponent(secret)}`);
            await answered(sid, ann);
            await answered(sid, staff);
        });
        await check('public: everybody, and its PIPs are cached privately only', async () => {
            await service.setVisibility(await service.getByPublicId(agent.public_id), 'public');
            await answered(sid, null);
            const r = await fetch(`http://127.0.0.1:${server.address().port}/api/streams/${sid}/pips`);
            assert.strictEqual(r.status, 200);
            assert.strictEqual(r.headers.get('cache-control'), 'private, max-age=15');
        });
        await check('made private while the answer was put together: 404, no title', async () => {
            media.viewCounts = async () => { await service.setVisibility(await service.getByPublicId(agent.public_id), 'private'); return {}; };
            const r = await call(`/streams/${sid}`);
            media.viewCounts = async () => ({});
            assert.strictEqual(r.status, 404);
            assert.ok(!r.text.includes(TITLE));
            await refused(sid, null);
        });
        await check('its analytics, made private while they were read: 404, no title', async () => {
            await service.setVisibility(await service.getByPublicId(agent.public_id), 'public');
            const snapshots = db.getViewerSnapshots;
            db.getViewerSnapshots = async (id) => { await service.setVisibility(await service.getByPublicId(agent.public_id), 'private'); return snapshots(id); };
            let r;
            try { r = await call(`/analytics/stream/${sid}`); } finally { db.getViewerSnapshots = snapshots; }
            assert.strictEqual(r.status, 404);
            assert.ok(!r.text.includes(TITLE));
        });
        await check('setVisibility forgets the kept hidden streams and tells Search at once, once', async () => {
            forgot.length = 0; told.length = 0;
            await service.setVisibility(await service.getByPublicId(agent.public_id), 'unlisted');
            assert.deepStrictEqual(forgot, [ann]);
            assert.deepStrictEqual(told, [ann]);
            await service.setVisibility(await service.getByPublicId(agent.public_id), 'private');
        });
        await check('its gate cannot be read: 503, never the stream', async () => {
            await service.setVisibility(await service.getByPublicId(agent.public_id), 'public');
            const get = db.get;
            // The routes' gate read (STREAM_GATE_SQL): /pips and /health read it first, GET /:id again before it answers.
            db.get = async (sql, params) => { if (/AS agent_hidden, ms\.kind AS managed_stream_kind/.test(sql)) throw new Error('database away'); return get(sql, params); };
            try {
                for (const p of [`/streams/${sid}`, `/streams/${sid}/pips`, `/streams/${sid}/health`]) {
                    const r = await call(p);
                    assert.strictEqual(r.status, 503, p);
                    assert.ok(!r.text.includes(TITLE), p);
                }
            } finally { db.get = get; }
            await service.setVisibility(await service.getByPublicId(agent.public_id), 'private');
        });
        await check('an agent slot without its agent_streams row is its owner\'s only', async () => {
            const ms = Number((await db.run(`INSERT INTO managed_streams (user_id, slug, title, protocol, kind, created_at, updated_at)
                VALUES (?, NULL, 'Bare agent', 'webrtc', 'agent', ov_now(), ov_now()) RETURNING id`, [ann])).lastInsertRowid);
            const bare = await session(ann, ms, TITLE);
            await refused(bare, null);
            await refused(bare, bob);
            await answered(bare, ann);
        });
        await check('a normal stream is read by its number as before', async () => {
            const ms = Number((await db.run(`INSERT INTO managed_streams (user_id, slug, title, protocol, stream_key, created_at, updated_at)
                VALUES (?, 'main', 'Main', 'webrtc', ?, ov_now(), ov_now()) RETURNING id`, [bob, `${bob}main`.padEnd(40, 'a')])).lastInsertRowid);
            const normal = await session(bob, ms, 'Bob plays');
            for (const p of reads(normal)) assert.strictEqual((await call(p)).status, 200, p);
        });
    } finally {
        server.close();
    }
    quiet(failures ? `\n${failures} failed` : '\nall passed');
    process.exit(failures ? 1 : 0);
})().catch((e) => { quiet(e); process.exit(1); });
