'use strict';
// Who may see a stream's recording, also when it was not recorded (OpenVibe.Community#851), on the real schema and routes:
// GET /internal/lineage/streams/:id/recording-visibility (server/lineage/recording-visibility.js).
//   - the slot's own setting over the channel's default, and each of public, unlisted and private;
//   - a stream that ended answers too; a private agent stream records private;
//   - an unknown stream, a malformed id or a read that fails answers 'unknown', never 'public';
//   - only a service token with live.lineage.resolve gets it: none (a signed-out person), another grant, or through nginx is refused;
//   - the public stream answer (GET /api/streams/:id) carries no such field.
//   node test/stream-recording-visibility.test.js
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const express = require('express');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-recvis-'));
const keys = crypto.generateKeyPairSync('rsa', { modulusLength: 2048, publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
fs.writeFileSync(path.join(tmp, 'network.pem'), keys.publicKey);
process.env.OV_NETWORK_PUBLIC_KEY = path.join(tmp, 'network.pem');
process.env.OV_NETWORK_URL = 'https://openvibe.network';
process.env.NODE_ENV = 'test';
const quiet = console.log;
console.log = () => {};
console.warn = () => {};
console.error = () => {};

const db = require('../server/db/database');
let failures = 0;
async function check(name, fn) {
    try { await fn(); quiet('  ✓', name); } catch (e) { failures++; quiet('  ✗', name, '\n     ', (e.stack || String(e)).split('\n').slice(0, 6).join('\n      ')); }
}

(async () => {
    await db.initDb();
    const auth = require('../server/auth/auth');
    auth.optionalAuth = async (req, res, next) => next();
    const media = require('../server/media-client');
    media.listVods = async () => ({ vods: [], total: 0 }); media.viewCounts = async () => ({});

    const run = Date.now().toString(36).slice(-6);
    const mk = async (username) => {
        await db.createUser({ username, email: `${username}@x`, password_hash: 'x', display_name: username, stream_key: username.padEnd(32, '0') });
        const id = (await db.getUserByUsername(username)).id; await db.ensureChannel(id); return id;
    };
    const slot = async (uid, vis, kind = 'normal') => Number((await db.run(`INSERT INTO managed_streams (user_id, slug, title, protocol, stream_key, kind, default_vod_visibility, created_at, updated_at)
        VALUES (?, ?, 'Slot', 'webrtc', ?, ?, ?, ov_now(), ov_now()) RETURNING id`, [uid, `s${crypto.randomBytes(4).toString('hex')}`, crypto.randomBytes(20).toString('hex'), kind, vis])).lastInsertRowid);
    const stream = async (uid, ms, { live = true } = {}) => Number((await db.run(`INSERT INTO streams (user_id, managed_stream_id, title, protocol, is_live, started_at, ended_at, created_at)
        VALUES (?, ?, 'Live now', 'webrtc', ?, datetime('now', '-30 minutes'), ${live ? 'NULL' : "datetime('now', '-5 minutes')"}, ov_now()) RETURNING id`, [uid, ms, live ? 1 : 0])).lastInsertRowid);

    const { serviceAuth } = require('openvibe-contracts');
    const now = () => Math.floor(Date.now() / 1000);
    let jti = 0;
    const token = (cap) => serviceAuth.signServiceToken({ iss: 'https://openvibe.network', sub: 'svc:community', actor_type: 'service', aud: ['openvibe.live'], cap, iat: now(), exp: now() + 300, jti: `tok_rv_${++jti}` }, keys.privateKey);
    const app = express();
    app.use('/internal/lineage', require('../server/lineage/routes'));
    app.use('/api/streams', require('../server/streaming/routes'));
    const server = await new Promise((r) => { const s = http.createServer(app).listen(0, '127.0.0.1', () => r(s)); });
    const base = `http://127.0.0.1:${server.address().port}`;
    const ask = async (id, { cap = ['live.lineage.resolve'], headers = {}, signed = true } = {}) => {
        const r = await fetch(`${base}/internal/lineage/streams/${id}/recording-visibility`, { headers: { ...(signed ? { Authorization: `Bearer ${token(cap)}` } : {}), ...headers } });
        return { status: r.status, body: await r.json().catch(() => null), cache: r.headers.get('cache-control') };
    };
    const vis = async (id) => { const r = await ask(id); assert.strictEqual(r.status, 200, JSON.stringify(r.body)); assert.strictEqual(r.cache, 'no-store'); return r.body.recording_visibility; };

    const ann = await mk(`rvann${run}`), bob = await mk(`rvbob${run}`);
    try {
        quiet('stream recording visibility');
        await check('the channel default when the slot has none: public, unlisted and private', async () => {
            const sid = await stream(ann, await slot(ann, null));
            for (const v of ['public', 'unlisted', 'private']) {
                await db.run('UPDATE channels SET default_vod_visibility = ? WHERE user_id = ?', [v, ann]);
                assert.strictEqual(await vis(sid), v);
            }
            const r = await ask(sid);
            assert.deepStrictEqual(r.body, { stream_id: sid, recording_visibility: 'private' });
        });
        await check('the slot\'s own setting over the channel default, each of the three', async () => {
            await db.run("UPDATE channels SET default_vod_visibility = 'public' WHERE user_id = ?", [bob]);
            for (const v of ['private', 'unlisted']) assert.strictEqual(await vis(await stream(bob, await slot(bob, v))), v);
            await db.run("UPDATE channels SET default_vod_visibility = 'private' WHERE user_id = ?", [bob]);
            assert.strictEqual(await vis(await stream(bob, await slot(bob, 'public'))), 'public');
        });
        await check('a stream that ended answers its setting too', async () => {
            const ended = await stream(bob, await slot(bob, 'unlisted'), { live: false });
            assert.strictEqual(await vis(ended), 'unlisted');
        });
        await check('a private agent stream records private, whatever the channel says', async () => {
            await db.run("UPDATE channels SET default_vod_visibility = 'public' WHERE user_id = ?", [ann]);
            assert.strictEqual(await vis(await stream(ann, await slot(ann, 'public', 'agent'))), 'private');
        });
        await check('an unknown stream, a malformed id, a failed read: unknown, never public', async () => {
            const r = await ask(2147480000);
            assert.deepStrictEqual(r.body, { stream_id: 2147480000, recording_visibility: 'unknown', reason: 'not_found' });
            const bad = await ask('12abc');
            assert.strictEqual(bad.status, 400);
            assert.strictEqual(bad.body.recording_visibility, 'unknown');
            const sid = await stream(ann, await slot(ann, null));
            const get = db.get;
            db.get = async () => { throw new Error('database away'); };
            try { assert.deepStrictEqual((await ask(sid)).body, { stream_id: sid, recording_visibility: 'unknown', reason: 'read_failed' }); } finally { db.get = get; }
            const resolve = db.resolveStreamVodVisibility;
            db.resolveStreamVodVisibility = async () => { throw new Error('slot away'); };
            try { assert.strictEqual(await vis(sid), 'unknown'); } finally { db.resolveStreamVodVisibility = resolve; }
        });
        await check('only a service with the grant: no token, another grant or a request through nginx is refused', async () => {
            const sid = await stream(ann, await slot(ann, 'private'));
            const none = await ask(sid, { signed: false });
            assert.strictEqual(none.status, 401);
            assert.ok(!JSON.stringify(none.body).includes('private'), 'no answer without a token');
            assert.strictEqual((await ask(sid, { cap: ['live.chat_context.read'] })).status, 403);
            assert.strictEqual((await ask(sid, { headers: { 'X-Forwarded-For': '203.0.113.9' } })).status, 403);
        });
        await check('the public stream answer has no such field', async () => {
            const sid = await stream(bob, await slot(bob, 'unlisted'));
            const r = await fetch(`${base}/api/streams/${sid}`);
            assert.strictEqual(r.status, 200);
            const text = await r.text();
            assert.ok(JSON.parse(text).stream, 'the public answer');
            assert.ok(!/recording_visibility/.test(text), 'never in the public stream object');
        });
    } finally {
        server.close();
    }
    quiet(failures ? `\n${failures} failed` : '\nall passed');
    process.exit(failures ? 1 : 0);
})().catch((e) => { quiet(e); process.exit(1); });
