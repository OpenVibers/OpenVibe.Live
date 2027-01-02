'use strict';
// The public analytics routes (server/streaming/analytics-routes.js) keep to the unlisted rule of every other public
// read. On the real schema and the real router:
//   - GET /api/analytics/channel/:u and /channel/:u/streams leave out the streams of an unlisted slot and the ones kept
//     unlisted, in their rows, counts and totals, signed out and as another account; the streamer and staff see them;
//   - GET /api/analytics/stream/<n> of such a stream answers 404 by its number alone, named slot or not; the streamer,
//     staff and a read naming its slot (?slot=<name>) get it; an unlisted slot with no name opens by no number;
//   - a slot made unlisted while one stream's figures were being read answers 404, not the figures;
//   - with ANALYTICS_SOURCE=network, Network's figures reach a public read only when every stream in them is listed.
//   node test/analytics-unlisted.test.js
const assert = require('assert');
const http = require('http');
const express = require('express');

process.env.NODE_ENV = 'test';
delete process.env.ANALYTICS_SOURCE;
console.warn = () => {};
const quiet = console.log;
console.log = (...a) => { if (!/^\[/.test(String(a[0]))) quiet(...a); };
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
    const A = `aann${run}`;
    const ann = await mk(A), bob = await mk(`abob${run}`), staff = await mk(`amod${run}`);
    await db.run("UPDATE users SET role = 'global_mod' WHERE id = ?", [staff]);
    const slot = async (slug, title, unlisted) => Number((await db.run('INSERT INTO managed_streams (user_id, slug, title, protocol, stream_key, unlisted, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ov_now(), ov_now()) RETURNING id',
        [ann, slug, title, 'webrtc', `${ann}${slug || title}`.padEnd(40, 'a'), unlisted])).lastInsertRowid);
    const ended = async (ms, title, { kept = false, hoursAgo = 3 } = {}) => Number((await db.run(`INSERT INTO streams (user_id, managed_stream_id, title, protocol, is_live, viewer_count, peak_viewers, thumbnail_url, kept_unlisted,
            started_at, ended_at, duration_seconds, created_at)
        VALUES (?, ?, ?, 'webrtc', 0, 0, 7, ?, ?, datetime('now', ?), datetime('now', ?), 3600, ov_now()) RETURNING id`,
    [ann, ms, title, `/thumbs/${title.replace(/\W/g, '')}.jpg`, kept, `-${hoursAgo} hours`, `-${hoursAgo - 1} hours`])).lastInsertRowid);

    const name = `u${run}secretroom`;
    const listedSlot = await slot('main', 'Main', false);
    const hiddenSlot = await slot(name, 'Hidden', true);
    const unnamedSlot = await slot(null, 'Unnamed', true);
    const listedSid = await ended(listedSlot, 'Open show', { hoursAgo: 9 });
    const hiddenSid = await ended(hiddenSlot, 'Secret room show', { hoursAgo: 3 });
    const keptSid = await ended(listedSlot, 'Kept quiet show', { kept: true, hoursAgo: 5 });
    const unnamedSid = await ended(unnamedSlot, 'Unnamed room show', { hoursAgo: 7 });
    const all = [hiddenSid, keptSid, unnamedSid, listedSid];   // newest first

    const app = express();
    app.use('/api/analytics', require('../server/streaming/analytics-routes'));
    const server = await new Promise((r) => { const s = http.createServer(app).listen(0, '127.0.0.1', () => r(s)); });
    const call = async (p, as = null) => {
        const r = await fetch(`http://127.0.0.1:${server.address().port}/api/analytics${p}`, { headers: as ? { 'x-test-user': String(as) } : {} });
        const text = await r.text();
        return { status: r.status, text, body: text ? JSON.parse(text) : null };
    };
    const ids = (b) => (b.streams || []).map((s) => Number(s.id));
    const hiddenWords = ['Secret room', 'Kept quiet', 'Unnamed room', 'Secretroomshow', 'Keptquietshow', 'Unnamedroomshow', name];   // titles, thumbnails, the name

    let failures = 0;
    const check = async (label, fn) => { try { await fn(); quiet('  ✓', label); } catch (e) { failures++; quiet('  ✗', label, '\n     ', e.message); } };
    try {
        for (const [who, as] of [['signed out', null], ['another account', bob]]) {
            await check(`${who}: the channel summary leaves unlisted streams out of its rows and totals`, async () => {
                const r = await call(`/channel/${A}`, as);
                assert.strictEqual(r.status, 200);
                assert.deepStrictEqual(ids(r.body), [listedSid]);
                assert.strictEqual(r.body.summary.total_streams, 1, 'the period count');
                assert.strictEqual(r.body.all_time.total_streams, 1, 'the all-time count');
                assert.strictEqual(r.body.all_time.total_duration_seconds, 3600);
                for (const w of hiddenWords) assert.ok(!r.text.includes(w), `"${w}" is not told`);
            });
            await check(`${who}: the stream history leaves them out of its rows and its count`, async () => {
                const r = await call(`/channel/${A}/streams`, as);
                assert.strictEqual(r.status, 200);
                assert.deepStrictEqual(ids(r.body), [listedSid]);
                assert.deepStrictEqual([r.body.total, r.body.total_pages], [1, 1]);
                for (const w of hiddenWords) assert.ok(!r.text.includes(w), `"${w}" is not told`);
            });
            await check(`${who}: one unlisted stream's figures by its number alone are 404, named slot or not`, async () => {
                for (const sid of [hiddenSid, keptSid, unnamedSid]) {
                    const r = await call(`/stream/${sid}`, as);
                    assert.strictEqual(r.status, 404, `stream ${sid}`);
                    for (const w of hiddenWords) assert.ok(!r.text.includes(w), `"${w}" is not told`);
                }
                assert.strictEqual((await call(`/stream/${hiddenSid}?slot=${hiddenSlot}`, as)).status, 404, 'a named slot\'s number does not open it');
                assert.strictEqual((await call(`/stream/${listedSid}`, as)).status, 200, 'a listed stream reads as before');
            });
        }
        await check('a read naming the slot gets that stream\'s figures (a slot with no name: not by its number)', async () => {
            const r = await call(`/stream/${hiddenSid}?slot=${name}`);
            assert.strictEqual(r.status, 200);
            assert.strictEqual(r.body.stream.title, 'Secret room show');
            assert.ok(Array.isArray(r.body.viewer_chart));
            assert.strictEqual((await call(`/stream/${unnamedSid}?slot=${unnamedSlot}`)).status, 404, 'an unnamed unlisted slot\'s number opens nothing');
            assert.strictEqual((await call(`/stream/${keptSid}?slot=main`)).status, 200, 'kept unlisted: its slot\'s name');
        });
        for (const [who, as] of [['the streamer', ann], ['staff', staff]]) {
            await check(`${who} still gets every stream`, async () => {
                assert.deepStrictEqual(ids((await call(`/channel/${A}`, as)).body), all);
                assert.strictEqual((await call(`/channel/${A}`, as)).body.all_time.total_streams, 4);
                const list = await call(`/channel/${A}/streams`, as);
                assert.deepStrictEqual([ids(list.body), list.body.total], [all, 4]);
                for (const sid of all) assert.strictEqual((await call(`/stream/${sid}`, as)).status, 200, `stream ${sid}`);
            });
        }
        await check('a slot made unlisted while one stream\'s figures were read: 404', async () => {
            const realSnapshots = db.getViewerSnapshots;
            db.getViewerSnapshots = async (id) => { await db.run('UPDATE managed_streams SET unlisted = true WHERE id = ?', [listedSlot]); return realSnapshots(id); };
            try {
                assert.strictEqual((await call(`/stream/${listedSid}`)).status, 404);
            } finally {
                db.getViewerSnapshots = realSnapshots;
                await db.run('UPDATE managed_streams SET unlisted = false WHERE id = ?', [listedSlot]);
            }
            assert.strictEqual((await call(`/stream/${listedSid}`)).status, 200, 'listed again: there again');
        });
        await check('ANALYTICS_SOURCE=network: Network\'s figures reach a public read only when all their streams are listed', async () => {
            const SUBJ = `usr_${run.toUpperCase().replace(/[ILOU]/g, '0').padEnd(26, '0')}`;
            await db.run("INSERT INTO linked_accounts (user_id, service, service_user_id, subject_id) VALUES (?, 'network', ?, ?)", [ann, String(ann), SUBJ]);
            require('../server/net/network-principal').serviceHeaders = async () => ({ Authorization: 'Bearer svc' });
            const row = (sid, title) => ({ stream_id: sid, title, category: null, started_at: '2026-12-24T10:00:00.000Z', ended_at: '2026-12-24T11:00:00.000Z', duration_seconds: 3600, peak_viewers: 5, avg_viewers: 2, unique_chatters: 1, messages: 3, watch_minutes: 60 });
            let streams = [row(listedSid, 'Open show'), row(hiddenSid, 'Secret room show')];
            const realFetch = globalThis.fetch;
            globalThis.fetch = async (url, o) => (String(url).startsWith('http://127.0.0.1:4000/') || String(url).includes('/api/v1/creators/')
                ? { status: 200, json: async () => ({ full: true, totals: { streams: streams.length }, streams }) } : realFetch(url, o));
            process.env.ANALYTICS_SOURCE = 'network';
            try {
                const pub = await call(`/channel/${A}`);
                assert.deepStrictEqual([ids(pub.body), pub.body.summary.total_streams], [[listedSid], 1], 'one unlisted among them: Live\'s listed rows');
                assert.ok(!pub.text.includes('Secret room'));
                const own = await call(`/channel/${A}`, ann);
                assert.deepStrictEqual([ids(own.body), own.body.summary.total_streams], [[listedSid, hiddenSid], 2], 'the streamer: Network\'s figures');
                streams = [row(listedSid, 'Network title')];
                const listedOnly = await call(`/channel/${A}`);
                assert.deepStrictEqual([ids(listedOnly.body), listedOnly.body.streams[0].title, listedOnly.body.summary.total_streams], [[listedSid], 'Network title', 1], 'all listed: Network\'s figures');
            } finally {
                globalThis.fetch = realFetch;
                delete process.env.ANALYTICS_SOURCE;
            }
        });
    } finally {
        server.close();
    }
    if (failures) { quiet(`analytics unlisted: ${failures} failed`); process.exit(1); }
    quiet('analytics unlisted: all checks passed');
    process.exit(0);
})().catch((e) => { console.error = quiet; quiet(e); process.exit(1); });
