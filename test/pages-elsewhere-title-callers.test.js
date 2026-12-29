'use strict';
/**
 * The three places a slot's title is set, and Keep title on Twitch, YouTube and Kick (server/profiles-elsewhere
 * keepTitle): what each one sends there, through its own production path, against a stub of Kick's API.
 *
 *  - PUT /api/streams/managed/:id (server/streaming/routes.js): the owner's own title goes to Kick; staff with
 *    staff.streams.manage may still edit the slot, but their title stays on OpenVibe (the page editor refuses them too);
 *  - Auto title v1 (server/streaming/auto-title.js runFor → apply): the title it puts on goes there;
 *  - Auto title v2 (server/streaming/auto-title-v2.js, its engine over the real store): the title its finish commits
 *    goes there too, after the commit.
 *
 * Fails on 946a1bda: staff's title reached Kick, and v2's title never did.
 *   ov test test/pages-elsewhere-title-callers.test.js
 */
process.env.NODE_ENV = 'test';
process.env.AI_SERVICE = 'off';
delete process.env.LIVE_AUTO_TITLE_V2;
const assert = require('assert');
const http = require('http');
const express = require('express');

const quiet = console.log;
for (const k of ['log', 'warn', 'info']) console[k] = () => {};

const KICK = 'kick-access-callers-1';
const kickTitles = [];
let kickTitle = 'Old kick';
global.fetch = async (url, opts = {}) => {
    const u = new URL(String(url));
    const method = String(opts.method || 'GET').toUpperCase();
    const res = (body, status = 200) => ({ ok: status < 300, status, statusText: String(status), text: async () => (body == null ? '' : JSON.stringify(body)), json: async () => body });
    if (u.host === 'api.kick.com' && u.pathname === '/public/v1/channels') {
        if (String(opts.headers?.Authorization) !== `Bearer ${KICK}`) return res({ message: 'Unauthorized' }, 401);
        if (method === 'GET') return res({ data: [{ slug: 'owner', stream_title: kickTitle, category: { id: 15, name: 'Just Chatting' } }] });
        if (method === 'PATCH') { const body = JSON.parse(opts.body); kickTitle = body.stream_title; kickTitles.push(body.stream_title); return res(null, 204); }
    }
    throw new Error(`unexpected fetch ${method} ${url}`);
};

const db = require('../server/db/database');
const auth = require('../server/auth/auth');
auth.requireAuth = async (req, res, next) => {
    const u = await db.getUserById(Number(req.headers['x-test-user'] || 0));
    if (!u) return res.status(401).json({ error: 'Authentication required' });
    req.user = u; next();
};

// Every keepTitle a caller starts (each caller starts it before it answers or returns, and does not wait for it).
const pages = require('../server/profiles-elsewhere');
const realKeep = pages.keepTitle;
const keeps = [];
pages.keepTitle = (...args) => { const run = realKeep(...args); keeps.push({ args, run }); return run; };
// The one keepTitle the step started: there must be exactly one more than before it.
const started = (n) => { assert.strictEqual(keeps.length, n + 1, `the title was ${keeps.length > n ? 'sent more than once' : 'never sent on'}`); return keeps[n]; };

(async () => {
    await db.initDb();
    const raw = db.getDb();
    await db.setSetting('kick_client_id', 'k-client'); await db.setSetting('kick_client_secret', 'k-secret');
    for (const [id, name, role] of [[1, 'owner', 'streamer'], [2, 'staffer', 'admin']]) {
        await raw.prepare("INSERT INTO users (id, username, display_name, email, password_hash, role) OVERRIDING SYSTEM VALUE VALUES (?, ?, ?, ?, 'x', ?)").run(id, name, name, `${name}@x`, role);
    }
    const msId = Number((await db.createManagedStream({ user_id: 1, slug: 'show', title: 'Old title', protocol: 'webrtc', stream_key: 'k'.repeat(32) })).lastInsertRowid);
    const kick = await db.upsertPlatformConnection(1, 'kick', { platform_user_id: '9', platform_username: 'owner', channel_url: null, access_token: KICK,
        refresh_token: null, token_expires_at: Date.now() + 3600e3, scope: 'user:read channel:read streamkey:read channel:write' });
    const destId = (await db.createRestreamDestination(1, { managed_stream_id: msId, platform: 'kick', name: 'kick', server_url: 'rtmps://x.example/app', stream_key: 'sk', connection_id: kick.id })).id;
    await db.updateRestreamDestination(destId, { keep_title: 1 });

    const app = express();
    app.use(express.json());
    app.use('/api/streams', require('../server/streaming/routes'));
    const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
    const put = (user, body) => new Promise((resolve, reject) => {
        const data = JSON.stringify(body);
        const req = http.request(`http://127.0.0.1:${server.address().port}/api/streams/managed/${msId}`, { method: 'PUT',
            headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data), 'x-test-user': String(user) } }, (r) => {
            let text = ''; r.on('data', (c) => { text += c; }); r.on('end', () => resolve({ status: r.statusCode, text }));
        });
        req.on('error', reject); req.end(data);
    });

    // ── The slot's own screen: the owner's title goes there, staff's does not ──────────────
    let n = keeps.length;
    let r = await put(1, { title: 'Owner title' });
    assert.strictEqual(r.status, 200, r.text);
    await started(n).run;
    assert.deepStrictEqual(kickTitles, ['Owner title'], "the owner's title is on Kick");

    n = keeps.length;
    r = await put(2, { title: 'Staff title' });
    assert.strictEqual(r.status, 200, `staff may edit the slot on OpenVibe: ${r.text}`);
    assert.strictEqual((await db.getManagedStreamById(msId)).title, 'Staff title');
    assert.deepStrictEqual(await started(n).run, [], "staff's title is sent to no site");
    assert.deepStrictEqual(kickTitles, ['Owner title'], "and Kick keeps the owner's");
    assert.strictEqual(kickTitle, 'Owner title');

    // ── Auto title v1: the title apply puts on ─────────────────────────────────────────────
    const auto = require('../server/streaming/auto-title');
    await auto.saveSettings(msId, 1, { enabled: true });
    // The edits above were the streamer's own, which Auto title leaves alone for two intervals: not what this is about.
    await db.run("DELETE FROM stream_title_history WHERE managed_stream_id = ? AND source = 'streamer'", [msId]);
    const liveSince = new Date(Date.now() - 20 * 60000).toISOString().replace('T', ' ').slice(0, 19);
    const sid = Number((await db.run('INSERT INTO streams (user_id, managed_stream_id, title, is_live, started_at) VALUES (1, ?, ?, 1, ?) RETURNING id', [msId, 'Staff title', liveSince])).lastInsertRowid);
    const stream = await db.get('SELECT id, user_id, managed_stream_id, title, category, started_at FROM streams WHERE id = ?', [sid]);
    n = keeps.length;
    assert.strictEqual(await auto.runFor(stream, { llm: { complete: async () => ({ json: { title: 'Fixing the garage door' } }) }, wordFilter: null, styles: [] }), 'start');
    await started(n).run;
    assert.deepStrictEqual(kickTitles.at(-1), 'Fixing the garage door', "v1's title is on Kick");

    // ── Auto title v2: the title its finish commits ────────────────────────────────────────
    process.env.LIVE_AUTO_TITLE_V2 = '1';
    const v2 = require('../server/streaming/auto-title-v2');
    const { createStore } = require('../server/streaming/auto-title-v2-store');
    const store = createStore({ db: raw, minMs: v2.MIN_MS, freshMs: v2.FRESH_MS });
    const time = Date.now();
    assert.ok(await store.saveSettings(msId, 1, { enabled: true, mode: 'auto' }, time));
    const engine = v2.createEngine({ store, now: () => time, complete: async (q) => ({ title: `Back to ${q.evidence[0].label}`, evidence: 0 }) });
    assert.strictEqual(await engine.noteSignal({ streamId: sid, kind: 'frame', sourceId: 'scene-1', atMs: time, fingerprint: 'scene-1',
        label: 'Forest trail', confidence: 'confirmed', category: 'scene' }), true);
    n = keeps.length;
    assert.deepStrictEqual(await engine.tick(), ['changed']);
    assert.strictEqual((await db.getManagedStreamById(msId)).title, 'Back to Forest trail', 'v2 committed its title');
    const { args, run } = started(n);
    assert.deepStrictEqual(args[2], { by: 1 }, "v2's title is the owner's own Auto title");
    await run;
    assert.strictEqual(kickTitles.at(-1), 'Back to Forest trail', "v2's title is on Kick too");
    assert.strictEqual((await db.getRestreamDestinationById(destId)).page_error, null);

    server.close();
    quiet('pages-elsewhere-title-callers: ok');
    process.exit(0);
})().catch((err) => { quiet(err); process.exit(1); });
