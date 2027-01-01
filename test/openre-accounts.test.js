'use strict';
// Your accounts, connected once (the Go live panel's Restreams part): GET /api/restream/accounts reads the person's
// Twitch, Kick and YouTube on OpenRestream (its GET /api/v1/accounts) in the person's name, answers nothing while
// OpenRestream has them switched off or is away, never asks somebody Live already has connected, and keeps only an
// OpenRestream connect address. A destination there says where its key came from and what the account could not do.
const assert = require('assert');
const http = require('http');

process.env.NODE_ENV = 'test';
process.env.OPENRE_URL = 'http://127.0.0.1:9';
process.env.OV_OAUTH_CLIENT_SECRET = 'test-secret';
process.env.LIVE_RESTREAM_BY = 'person';
const quiet = console.log;
console.log = () => {};
console.warn = () => {};

const db = require('../server/db/database');
const auth = require('../server/auth/auth');
auth.requireAuth = async (req, res, next) => {
    const u = await db.getUserById(Number(req.headers['x-test-user'] || 0));
    if (!u) return res.status(401).json({ error: 'Authentication required' });
    req.user = u;
    if (req.headers['x-test-token']) req.authSource = 'api_token';
    next();
};
const fake = require('./helpers/openre-destinations-fake');
const client = require('../server/openre/openre-client');

let server;
(async () => {
    await db.initDb();
    const ore = fake.install();
    const { userId, slotId } = await fake.person();   // Live has their YouTube connected (platform-oauth.js)
    await db.run("UPDATE users SET restream_by = 'openre' WHERE id = ?", [userId]);
    await ore.move(slotId);

    const asked = [];
    let there = null;   // what OpenRestream answers: a body, or an error to throw
    client.request = async (method, path, opts) => {
        asked.push({ method, path, subject: opts && opts.subject });
        if (there instanceof Error) throw there;
        return typeof there === 'function' ? there(method, path) : there;
    };

    const express = require('express');
    const app = express();
    app.use(express.json());
    app.use('/api/restream', require('../server/streaming/restream-routes'));
    server = http.createServer(app).listen(0);
    await new Promise((r) => server.once('listening', r));
    const get = async (path, headers = {}) => {
        const r = await fetch(`http://127.0.0.1:${server.address().port}/api/restream${path}`, { headers: { 'x-test-user': String(userId), ...headers } });
        return { status: r.status, body: await r.json().catch(() => null), cache: r.headers.get('cache-control') };
    };
    const off = (status, code) => Object.assign(new Error(code), { status, code });

    // ── OpenRestream has connected accounts switched off (OPENRE_ACCOUNTS): nothing to draw ─────────
    there = off(404, 'openre.not_found');
    let r = await get('/accounts');
    assert.deepStrictEqual([r.status, r.body], [200, { accounts: null }], 'switched off there: no part');
    assert.deepStrictEqual(asked.pop(), { method: 'GET', path: '/api/v1/accounts', subject: fake.SUBJECT }, 'asked in the person\'s name');
    assert.match(r.cache, /no-store/);

    // ── OpenRestream away: nothing either, and the tab is not broken ─────────────────────────────────
    there = off(0, null);
    r = await get('/accounts');
    assert.deepStrictEqual([r.status, r.body], [200, { accounts: null }], 'away: no part');

    // ── On: one row a platform, in OpenRestream's order of Live's three ──────────────────────────────
    there = { accounts: [
        { platform: 'twitch', state: 'connected', login: 'moved', name: 'Moved', can: ['chat', 'video', 'sudo'], message: null,
            connect_url: 'https://openre.stream/accounts/twitch/connect', access_token: 'never-this' },
        { platform: 'kick', state: 'connect_again', login: 'moved', can: ['chat'], message: 'Kick stopped taking this connection. Connect Kick again.',
            connect_url: 'https://openre.stream/accounts/kick/connect?x=1#y' },
        { platform: 'youtube', state: 'not_connected', login: null, can: [], message: null, connect_url: 'https://openre.stream/accounts/youtube/connect' },
    ] };
    r = await get('/accounts');
    assert.deepStrictEqual(r.body.accounts, [
        { platform: 'twitch', name: 'Twitch', state: 'connected', login: 'moved', message: null, can: ['chat', 'video'], connect_url: 'https://openre.stream/accounts/twitch/connect' },
        { platform: 'kick', name: 'Kick', state: 'connect_again', login: 'moved', message: 'Kick stopped taking this connection. Connect Kick again.', can: ['chat'],
            connect_url: 'https://openre.stream/accounts/kick/connect' },
        // Live already has their YouTube: they are not asked again; OpenRestream gets it from Live's connections.
        { platform: 'youtube', name: 'YouTube', state: 'connected', login: 'Moved on YouTube', message: null, can: [],
            connect_url: 'https://openre.stream/accounts/youtube/connect', from: 'live' },
    ], 'each platform: connected, connect again with why, never a token');

    // ── A connect address that is not OpenRestream's connect page is not a link ──────────────────────
    there = { accounts: [
        { platform: 'twitch', state: 'not_connected', connect_url: 'javascript:alert(1)' },
        { platform: 'kick', state: 'not_connected', connect_url: 'https://openre.stream/accounts/twitch/connect' },
        { platform: 'youtube', state: 'odd', connect_url: 'https://u:p@openre.stream/accounts/youtube/connect' },
    ] };
    await db.run("DELETE FROM platform_connections WHERE user_id = ? AND platform = 'youtube'", [userId]);
    r = await get('/accounts');
    assert.strictEqual(r.body.accounts, null, 'only OpenRestream\'s own connect page: no row that cannot be connected, and no empty part');
    there.accounts[0] = { platform: 'twitch', state: 'connect_again', login: 'moved', message: 'Connect Twitch again.', connect_url: 'javascript:alert(1)' };
    r = await get('/accounts');
    assert.deepStrictEqual(r.body.accounts.map((a) => [a.platform, a.state, a.connect_url]), [['twitch', 'connect_again', null]], 'a connection that needs them is always said');

    // ── Disconnect: OpenRestream forgets it in the person's name, then the rows as they are now ──────
    const del = async (platform, headers = {}) => {
        const x = await fetch(`http://127.0.0.1:${server.address().port}/api/restream/accounts/${platform}`, { method: 'DELETE', headers: { 'x-test-user': String(userId), ...headers } });
        return { status: x.status, body: await x.json().catch(() => null) };
    };
    there = { accounts: [{ platform: 'kick', state: 'connected', login: 'moved', can: ['video'], connect_url: 'https://openre.stream/accounts/kick/connect' }] };
    asked.length = 0;
    r = await del('twitch');
    assert.deepStrictEqual(asked.map((a) => [a.method, a.path, a.subject]), [['DELETE', '/api/v1/accounts/twitch', fake.SUBJECT], ['GET', '/api/v1/accounts', fake.SUBJECT]]);
    assert.deepStrictEqual([r.status, r.body.removed, r.body.accounts.map((a) => a.platform)], [200, true, ['kick']], 'gone, and the rows as they are now');
    there = (method) => { if (method === 'GET') throw off(0, null); return { platform: 'kick', removed: true }; };
    r = await del('kick');
    assert.deepStrictEqual([r.status, r.body], [200, { accounts: null, removed: true }], 'the read after it failed: gone all the same, never "Nothing changed"');
    there = off(503, 'x');
    r = await del('kick');
    assert.deepStrictEqual([r.status, r.body.code], [502, 'accounts.away']);
    assert.match(r.body.error, /Nothing changed/);
    there = off(404, 'openre.not_found');
    r = await del('kick');
    assert.deepStrictEqual([r.status, r.body.code], [404, 'accounts.off'], 'off there');
    asked.length = 0;
    for (const [platform, headers, status] of [['discord', {}, 404], ['kick', { 'x-test-token': '1' }, 403]]) {
        r = await del(platform, headers);
        assert.strictEqual(r.status, status, `${platform} ${JSON.stringify(headers)}`);
    }
    assert.deepStrictEqual(asked, [], 'no such platform, or an API token: OpenRestream is not asked');
    // Pressed as one account, sent as another (accounts switched in another tab while the question was open): the
    // account signed in now keeps its connection, and OpenRestream is not asked.
    there = { accounts: [] };
    r = await del('kick', { 'x-ov-expected-account': String(userId + 1) });
    assert.deepStrictEqual([r.status, r.body.code, asked], [409, 'account_changed', []], 'another account: nothing disconnected');
    assert.match(r.body.error, /nothing was changed/);
    r = await del('kick', { 'x-ov-expected-account': String(userId) });
    assert.deepStrictEqual([r.status, asked.map((a) => a.method)], [200, ['DELETE', 'GET']], 'the same account: disconnected');
    asked.length = 0;

    // ── An API token, and OpenRestream not set up here: nothing, and OpenRestream is not asked ───────
    const n = asked.length;
    r = await get('/accounts', { 'x-test-token': '1' });
    assert.deepStrictEqual(r.body, { accounts: null }, 'an API token reads no accounts');
    delete process.env.OPENRE_URL;
    r = await get('/accounts');
    assert.deepStrictEqual(r.body, { accounts: null }, 'not set up here');
    assert.strictEqual(asked.length, n, 'OpenRestream was not asked');
    process.env.OPENRE_URL = 'http://127.0.0.1:9';
    r = await get('/accounts', { 'x-test-user': '0' });
    assert.strictEqual(r.status, 401);

    // ── The key came by itself, or the account could not give it; a typed key wins ──────────────────
    const [twitch, kick] = ['twitch', 'kick'].map((p) => [...ore.dests.values()].find((d) => d.platform === p));
    Object.assign(twitch, { from: 'account' });
    Object.assign(kick, { from: 'account', note: 'Your Kick connection may not read the stream key. Connect Kick again in Go live and allow it, or paste the key here.' });
    const list = async () => (await get(`/destinations?managed_stream_id=${slotId}`)).body.destinations;
    const of = (rows, platform, name) => rows.find((d) => d.platform === platform && d.name === name);
    let rows = await list();
    assert.deepStrictEqual([of(rows, 'twitch', 'Twitch').stream_key_from, of(rows, 'twitch', 'Twitch').stream_key_note], ['account', undefined]);
    assert.deepStrictEqual([of(rows, 'kick', 'Kick').stream_key_from, of(rows, 'kick', 'Kick').stream_key_note], ['account', kick.note]);
    assert.ok(!('stream_key_from' in of(rows, 'custom', 'My server')), 'a typed key: nothing to say');
    assert.ok(rows.every((d) => !JSON.stringify(d).includes(twitch.key)), 'never the key');
    const put = await fetch(`http://127.0.0.1:${server.address().port}/api/restream/destinations/${of(rows, 'twitch', 'Twitch').id}`, {
        method: 'PUT', headers: { 'content-type': 'application/json', 'x-test-user': String(userId) }, body: JSON.stringify({ stream_key: 'typed-by-hand-1234' }) });
    assert.strictEqual(put.status, 200);
    rows = await list();
    assert.deepStrictEqual([of(rows, 'twitch', 'Twitch').stream_key_from, of(rows, 'twitch', 'Twitch').stream_key], [undefined, '****1234'], 'a typed key wins');

    // ── Live's own rows have neither field: nothing changes for a person not on OpenRestream ─────────
    await db.run("UPDATE users SET restream_by = 'live' WHERE id = ?", [userId]);
    const before = asked.length;
    r = await get('/accounts');
    assert.deepStrictEqual([r.body, asked.length], [{ accounts: null }, before], 'their restreams run on Live: no part, and OpenRestream is not asked');
    rows = await list();
    assert.ok(rows.length && rows.every((d) => !('stream_key_from' in d) && !('stream_key_note' in d)), 'Live\'s rows as before');

    quiet('openre-accounts: ok');
    server.close();
    process.exit(0);
})().catch((err) => { console.error(err); if (server) server.close(); process.exit(1); });
