/**
 * Chat's decor lookup reads everyone's Network subject in one query.
 *
 * POST /internal/chat-context/decor for 500 people (the real route on the test database, a stand-in Network and
 * Inventory): linked_accounts is read once per lookup, the first time and again when every level is cached, and
 * Inventory and the levels read are still batched. The answer is the same as before: levels and cosmetics for people
 * with a subject; nothing for someone with no subject or with two Network links. A failed subject read answers 503,
 * not "nobody has decor".
 *
 *   ov test test/decor-subjects-once.test.js
 */
'use strict';
const assert = require('assert');
const http = require('http');

process.env.NODE_ENV = 'test';
console.log = () => {};
console.warn = () => {};

const A = 'usr_01JZ0000000000000000000AAA';
const DEFS = [{ id: 'itd_01JZ00000000000000000001R1', kind: 'live.name_effect', aliases: ['fx_rainbow'] }];
const subjectOf = (g) => `usr_01JZ${String(g).padStart(22, '0')}`;
const calls = [];

const stub = http.createServer((req, res) => {
    const json = (status, obj) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
    const u = new URL(req.url, 'http://x');
    if (u.pathname === '/oauth/token') return json(200, { access_token: 'tok_live', token_type: 'Bearer', expires_in: 300 });
    const subjects = String(u.searchParams.get('subjects') || '').split(',').filter(Boolean);
    calls.push({ path: u.pathname, subjects: subjects.length });
    if (u.pathname === '/api/v1/definitions') return json(200, { definitions: DEFS });
    if (u.pathname === '/api/v1/equipped') {
        return json(200, { equipped: subjects.map((s) => ({ subject: s, slots: s === A ? { 'live.name_effect:name_effect': { instance_id: 'inv_01JZ0000000000000000000001', definition_id: DEFS[0].id } } : {}, updated_at: null })) });
    }
    if (u.pathname === '/api/v1/levels/batch') return json(200, { levels: Object.fromEntries(subjects.map((s) => [s, s === A ? 7 : 2])) });
    return json(404, { code: 'route.not_found' });
});

(async () => {
    assert.ok(globalThis.__ovLiveTestDb, 'use the isolated Live test database (ov test test/decor-subjects-once.test.js)');
    await new Promise((r) => stub.listen(0, '127.0.0.1', r));
    const url = `http://127.0.0.1:${stub.address().port}`;
    process.env.INVENTORY_URL = url;
    process.env.OV_NETWORK_INTERNAL_URL = url;
    process.env.OV_OAUTH_CLIENT_SECRET = 'live-secret';

    const db = require('../server/db/database');
    await db.initDb();
    const raw = db.getDb();
    // Count every statement run against linked_accounts from here on.
    let reads = 0;
    let failReads = false;
    const prepare = raw.prepare.bind(raw);
    raw.prepare = (sql) => {
        const st = prepare(sql);
        if (!/linked_accounts/.test(sql)) return st;
        const counted = Object.create(st);
        for (const m of ['run', 'get', 'all']) counted[m] = async (...args) => { reads++; if (failReads) throw new Error('connection lost'); return st[m](...args); };
        return counted;
    };
    await prepare("INSERT INTO users (id, username, display_name, password_hash) OVERRIDING SYSTEM VALUE VALUES (70, 'ana', 'Ana', '$sso$'), (71, 'nosub', 'No Sub', '$sso$'), (72, 'twice', 'Twice', '$sso$')").run();
    await prepare(`INSERT INTO linked_accounts (user_id, service, service_user_id, subject_id) VALUES (70, 'network', '9001', '${A}'), (71, 'network', '9002', NULL),
        (72, 'network', '9003', '${subjectOf(9003)}'), (72, 'network', '9004', NULL)`).run();
    await prepare("INSERT INTO users (id, username, display_name, password_hash) OVERRIDING SYSTEM VALUE SELECT g, 'p' || g, 'P' || g, '$sso$' FROM generate_series(1000, 1496) g").run();
    await prepare("INSERT INTO linked_accounts (user_id, service, service_user_id, subject_id) SELECT g, 'network', 'n' || g, 'usr_01JZ' || lpad(g::text, 22, '0') FROM generate_series(1000, 1496) g").run();

    require('../server/net/service-guard').guard = () => (req, res, next) => next();
    const { contextRouter } = require('../server/chat/live-context-routes');
    const express = require('express');
    const app = express();
    app.use(express.json());
    app.use('/internal/chat-context', contextRouter);
    const server = http.createServer(app).listen(0, '127.0.0.1');
    await new Promise((resolve) => server.once('listening', resolve));
    const decor = (ids) => new Promise((resolve, reject) => {
        const payload = JSON.stringify({ user_ids: ids });
        const req = http.request({ host: '127.0.0.1', port: server.address().port, path: '/internal/chat-context/decor', method: 'POST',
            headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) } }, (res) => {
            let text = '';
            res.on('data', (c) => { text += c; });
            res.on('end', () => { let body = null; try { body = JSON.parse(text); } catch { /* not json */ } resolve({ status: res.statusCode, body }); });
        });
        req.on('error', reject);
        req.end(payload);
    });

    const ids = [70, 71, 72, ...Array.from({ length: 497 }, (_, i) => 1000 + i)];
    try {
        // ── 500 people: one subject read ───────────────────────────────────────────
        reads = 0;
        calls.length = 0;
        let r = await decor(ids);
        assert.strictEqual(r.status, 200);
        assert.strictEqual(reads, 1, `one linked_accounts read for 500 people (was ${reads})`);
        assert.deepStrictEqual(calls.filter((c) => c.path === '/api/v1/equipped').map((c) => c.subjects), [100, 100, 100, 100, 98], 'Inventory still 100 per read');
        assert.deepStrictEqual(calls.filter((c) => c.path === '/api/v1/levels/batch').map((c) => c.subjects), [100, 100, 100, 100, 98], 'levels still 100 per read');
        assert.deepStrictEqual(r.body.decor[70], { cosmetic: { nameFX: { itemId: 'fx_rainbow', cssClass: 'name-fx-rainbow' } }, level: 7 });
        assert.deepStrictEqual(r.body.decor[71], { cosmetic: {} }, 'no subject: no decor');
        assert.deepStrictEqual(r.body.decor[72], { cosmetic: {} }, 'two Network links: no decor, as subjectOf answers');
        assert.deepStrictEqual(r.body.decor[1000], { cosmetic: {}, level: 2 });
        assert.strictEqual(Object.keys(r.body.decor).length, 500);

        // ── The same lookup again, every level cached: still one read ─────────────
        reads = 0;
        calls.length = 0;
        r = await decor(ids);
        assert.strictEqual(r.status, 200);
        assert.strictEqual(reads, 1, `one linked_accounts read with every level cached (was ${reads})`);
        assert.strictEqual(calls.filter((c) => c.path === '/api/v1/levels/batch').length, 0, 'cached levels are not asked again');
        assert.strictEqual(r.body.decor[70].level, 7);

        // ── The subject read fails: an error, not empty decor ─────────────────────
        failReads = true;
        r = await decor([70, 1000]);
        failReads = false;
        assert.strictEqual(r.status, 503, 'a failed read is not "nobody has decor"');
        assert.deepStrictEqual(r.body, { error: 'decor unavailable' });

        // ── Other callers keep working without a map ──────────────────────────────
        const levels = await require('../server/levels/client').batchForUsers([70, 71]);
        assert.deepStrictEqual(levels, { 70: 7 });
        console.error('decor-subjects-once: ok');
    } finally {
        server.close();
        stub.close();
    }
})().catch((e) => { console.error(e); process.exitCode = 1; });
