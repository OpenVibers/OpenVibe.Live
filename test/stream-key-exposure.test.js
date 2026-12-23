/**
 * Stream keys exposed until 2026-09-17 (SECURITY_AUDIT.md §2): the owner can see which slots have not had a new key
 * since. The database stamps every key write (migration 0076), so a slot made before that record began stays listed
 * until its key changes, a stamp cannot be set without changing the key, and a failed read is never "all clear".
 * The real migrated database and the real admin router; only sign-in is stubbed (`x-test-user` header).
 *
 *   node test/stream-key-exposure.test.js
 */
'use strict';
const assert = require('assert');
const http = require('http');

process.env.NODE_ENV = 'test';
const quiet = console.log;
console.log = (...a) => { if (!/^\[/.test(String(a[0]))) quiet(...a); };
console.warn = () => {};
console.error = () => {};

(async () => {
    const db = require('../server/db/database');
    await db.initDb();
    const raw = db.getDb();

    const auth = require('../server/auth/auth');
    const signIn = async (req) => {
        const id = Number(req.headers['x-test-user'] || 0);
        const u = id ? await db.getUserById(id) : null;
        if (u) { req.user = u; req.authSource = 'network'; }
        return u;
    };
    auth.requireAuth = async (req, res, next) => ((await signIn(req)) ? next() : res.status(401).json({ error: 'Authentication required' }));
    auth.optionalAuth = async (req, res, next) => { await signIn(req); next(); };

    const addUser = (id, username, role, owner) => raw.prepare(
        `INSERT INTO users (id, username, display_name, email, password_hash, role, is_owner) OVERRIDING SYSTEM VALUE VALUES (?, ?, ?, ?, 'x', ?, ?)`)
        .run(id, username, username, `${username}@x`, role, owner);
    await addUser(9101, 'skx_owner', 'admin', 1);
    await addUser(9102, 'skx_admin', 'admin', 0);
    await addUser(9103, 'skx_streamer', 'streamer', 0);

    const KEYS = ['a'.repeat(40), 'b'.repeat(40), 'c'.repeat(40)];
    const slot = async (key, slug) => (await db.createManagedStream({ user_id: 9103, slug, title: slug, protocol: 'rtmp', stream_key: key })).lastInsertRowid
        || (await db.get('SELECT id FROM managed_streams WHERE slug = ? AND user_id = 9103', [slug])).id;
    const stampOf = async (id) => (await db.get('SELECT stream_key_set_at FROM managed_streams WHERE id = ?', [id])).stream_key_set_at;

    // Two slots as the running release left them: no record of their key, one made before the fix, one after.
    const old = await slot(KEYS[0], 'skx-old');
    const later = await slot(KEYS[1], 'skx-later');
    // A slot on OpenRe.Stream: the switch wrote Live a new key before any record was kept, so it is unrecorded too.
    const onre = await slot('9'.repeat(40), 'skx-openre');
    const ddl = globalThis.__ovLiveDdl || ((sql) => db.run(sql));
    await ddl(`ALTER TABLE managed_streams DISABLE TRIGGER managed_streams_key_stamp;
        UPDATE managed_streams SET stream_key_set_at = NULL, created_at = '2026-08-01 10:00:00' WHERE id = ${Number(old)};
        UPDATE managed_streams SET stream_key_set_at = NULL, created_at = '2026-10-02 10:00:00' WHERE id = ${Number(later)};
        UPDATE managed_streams SET stream_key_set_at = NULL, ingest_authority = 'openre', openre_stream_id = 'std_01J0SKX0000000000000000000' WHERE id = ${Number(onre)};
        ALTER TABLE managed_streams ENABLE TRIGGER managed_streams_key_stamp;`);
    // A slot made now: its key is new, the database says so.
    const fresh = await slot(KEYS[2], 'skx-fresh');
    assert.match(String(await stampOf(fresh)), /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/, 'a new slot\'s key is stamped');
    // In public the stamp would point at the slots still holding an old key: the channel page's shape drops it.
    const serializers = require('../server/web/serializers');
    const shown = serializers.publicManagedStream(await db.getManagedStreamById(fresh));
    assert.ok(!('stream_key_set_at' in shown) && !('stream_key' in shown), 'no key and no key date on a channel page');
    assert.deepStrictEqual(serializers.findSecrets({ managed_streams: [{ stream_key_set_at: '2026-12-23 10:00:00' }] }), ['$.managed_streams[0].stream_key_set_at']);
    // An agent stream has no key: not a slot to check.
    await db.run(`INSERT INTO managed_streams (user_id, title, stream_key, kind, public_id) VALUES (9103, 'agent', NULL, 'agent', 'ags_skxtest')`);

    // Nobody marks an old key as replaced without replacing it.
    await db.run('UPDATE managed_streams SET stream_key_set_at = ov_now() WHERE id = ?', [old]);
    await db.run("UPDATE managed_streams SET title = 'renamed', updated_at = ov_now() WHERE id = ?", [old]);
    assert.strictEqual(await stampOf(old), null, 'a stamp without a new key is refused');

    const express = require('express');
    const app = express();
    app.use(express.json());
    app.use('/api/admin', require('../server/admin/routes'));
    const server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}/api/admin/security/stream-key-exposure`;
    const get = async (user) => {
        const r = await fetch(base, { headers: { 'x-test-user': String(user) } });
        return { status: r.status, text: await r.text(), cache: r.headers.get('cache-control') };
    };

    // Only the owner; an admin who is not the owner, or a streamer, is turned away.
    assert.strictEqual((await get(9102)).status, 403, 'an admin who is not the owner');
    assert.strictEqual((await get(9103)).status, 403, 'a streamer');

    let r = await get(9101);
    assert.strictEqual(r.status, 200, r.text);
    assert.strictEqual(r.cache, 'no-store');
    for (const k of KEYS) assert.ok(!r.text.includes(k), 'no key in the answer');
    let body = JSON.parse(r.text);
    const mine = (b) => b.needs_new_key.filter((s) => s.username === 'skx_streamer').map((s) => s.id).sort((x, y) => x - y);
    assert.deepStrictEqual(mine(body), [old, later, onre].sort((x, y) => x - y), 'the unrecorded slots are listed, the new one is not');
    assert.strictEqual(body.verified, false, 'not verified while a key may still be the exposed one');
    assert.ok(body.may_still_be_exposed >= 2 && body.key_replaced_since_fix >= 1);
    assert.ok(body.no_record_but_made_after_fix >= 1, 'the slot made after the fix is counted apart, and still listed');
    assert.ok(!body.needs_new_key.some((s) => s.slug === null && s.username === 'skx_streamer'), 'the keyless agent stream is not a slot to check');

    // "New key" on the Go Live page (the same write as POST /api/streams/managed/:id/regenerate-key), twice at once,
    // and the move to OpenRe.Stream (server/openre/authority.js): both are recorded by the database itself.
    await Promise.all(['d', 'e'].map((c) => db.run('UPDATE managed_streams SET stream_key = ?, updated_at = ov_now() WHERE id = ?', [c.repeat(40), old])));
    await db.run("UPDATE managed_streams SET ingest_authority = 'openre', openre_stream_id = 'ors_x', stream_key = ?, updated_at = ov_now() WHERE id = ?", ['f'.repeat(40), later]);
    assert.ok(await stampOf(old) && await stampOf(later), 'every key write is stamped');

    // "New key" on a slot OpenRe.Stream ingests (POST /api/streams/managed/:id/regenerate-key, the real route): OpenRe
    // rotates its key, and Live's own key for the slot (refused while on OpenRe, usable again after a move back) is
    // replaced too, so the slot leaves the list like any other once its streamer has pressed it.
    const openreClient = require('../server/openre/openre-client');
    const realOpenre = { enabled: openreClient.enabled, rotateKey: openreClient.rotateKey };
    let rotations = 0;
    openreClient.enabled = () => true;
    openreClient.rotateKey = async () => { rotations += 1; return { key: { key: 'z'.repeat(40) }, ingest: {} }; };
    require('../server/auth/identity-sync').subjectOf = async () => 'usr_01J0SKX0000000000000000000';
    const streamsApp = express();
    streamsApp.use(express.json());
    streamsApp.use('/api/streams', require('../server/streaming/routes'));
    const streamsServer = http.createServer(streamsApp);
    await new Promise((r) => streamsServer.listen(0, '127.0.0.1', r));
    const pressNewKey = async (id) => {
        const res = await fetch(`http://127.0.0.1:${streamsServer.address().port}/api/streams/managed/${id}/regenerate-key`, { method: 'POST', headers: { 'x-test-user': '9103' } });
        return { status: res.status, body: await res.json() };
    };
    const pressed = await pressNewKey(onre);
    assert.strictEqual(pressed.status, 200, JSON.stringify(pressed.body));
    assert.strictEqual(pressed.body.stream_key, 'z'.repeat(40), 'the streamer is shown OpenRe.Stream\'s new key');
    assert.strictEqual(rotations, 1);
    const liveKey = (await db.get('SELECT stream_key FROM managed_streams WHERE id = ?', [onre])).stream_key;
    assert.ok(liveKey && liveKey !== '9'.repeat(40) && liveKey !== 'z'.repeat(40), 'Live\'s own key for the slot is new and not the one shown');
    assert.ok(await stampOf(onre), 'and the database recorded it');
    // OpenRe.Stream down: the press fails, Live's own key is still replaced (it is never shown, so nothing is lost).
    openreClient.rotateKey = async () => { throw new openreClient.OpenReError('upstream 503', 503); };
    const failed = await pressNewKey(onre);
    assert.strictEqual(failed.status, 502);
    assert.notStrictEqual((await db.get('SELECT stream_key FROM managed_streams WHERE id = ?', [onre])).stream_key, liveKey);
    Object.assign(openreClient, realOpenre);
    streamsServer.close();

    body = JSON.parse((await get(9101)).text);
    assert.deepStrictEqual(mine(body), [], 'once each streamer has a new key, none of theirs is listed');

    // A failed read is an error, never "verified".
    const realAll = db.all;
    db.all = async () => { throw new Error('connection reset'); };
    r = await get(9101);
    assert.strictEqual(r.status, 503);
    assert.strictEqual(JSON.parse(r.text).verified, null, 'a failed read verifies nothing');
    db.all = async () => undefined;
    assert.strictEqual((await get(9101)).status, 503, 'a read that gave no rows is not "no exposed keys"');
    db.all = realAll;

    server.close();
    quiet('stream-key-exposure: the owner sees which slots still need a new key; the database records every key write; no key is shown');
    process.exit(0);
})().catch((err) => { console.log = (...a) => process.stdout.write(a.join(' ') + '\n'); console.log(err && err.stack || err); process.exit(1); });
