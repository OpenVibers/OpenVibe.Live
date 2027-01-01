'use strict';
// "Also in" under One chat everywhere: a Discord channel and a Telegram group of the person's own slot, on OpenRestream
// (its /api/v1/streams/:id/chat-places, /api/v1/chat-places/:id). Live's /api/restream/chat-places asks there in the
// person's name, answers nothing while the route is not there (404) or One chat is off there (503), never for another
// person's slot, never with an API token; the pasted secret goes on once and is in no answer and no log line. The chat's
// lines from Discord and Telegram carry their mark and name, as Twitch's do.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const http = require('http');

process.env.NODE_ENV = 'test';
process.env.OPENRE_URL = 'http://127.0.0.1:9';
process.env.OV_OAUTH_CLIENT_SECRET = 'test-secret';
process.env.LIVE_RESTREAM_BY = 'person';
const quiet = console.log;
const logged = [];
for (const k of ['log', 'warn', 'error', 'info']) console[k] = (...a) => { logged.push(a.map(String).join(' ')); };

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

const HOOK = 'https://discord.com/api/webhooks/123456789012345678/never-this-webhook-token-Xy9Q';
const TOKEN = '123456789:never-this-bot-token-AAHk7z';
let server;
(async () => {
    await db.initDb();
    const ore = fake.install();
    const { userId, slotId } = await fake.person();
    await db.run("UPDATE users SET restream_by = 'openre' WHERE id = ?", [userId]);
    await ore.move(slotId);
    const stream = ore.defs.get(slotId);
    const d = db.getDb();
    await d.prepare("INSERT INTO users (id, username, display_name, password_hash, role) OVERRIDING SYSTEM VALUE VALUES (902, 'other', 'Other', 'x', 'streamer')").run();
    await db.ensureChannel(902);
    const theirs = Number((await db.createManagedStream({ user_id: 902, channel_id: (await db.getChannelByUserId(902)).id, title: 'Theirs', slug: 'theirs',
        protocol: 'webrtc', streaming_method: 'browser', stream_key: 'slotkey902' })).lastInsertRowid);

    const asked = [];
    const there = {};   // 'METHOD path' → a body, a function of the body, or an error to throw
    client.request = async (method, p, opts = {}) => {
        asked.push({ method, path: p, subject: opts.subject, body: opts.body });
        const a = there[`${method} ${p}`];
        if (a instanceof Error) throw a;
        if (a === undefined) throw Object.assign(new Error('not found'), { status: 404, code: 'openre.not_found' });
        return typeof a === 'function' ? a(opts.body) : a;
    };
    const problem = (status, code, message) => Object.assign(new Error(message || code), { status, code });

    const express = require('express');
    const app = express();
    app.use(express.json());
    app.use('/api/restream', require('../server/streaming/restream-routes'));
    server = http.createServer(app).listen(0);
    await new Promise((r) => server.once('listening', r));
    const call = async (method, p, body, headers = {}) => {
        const r = await fetch(`http://127.0.0.1:${server.address().port}/api/restream${p}`, { method,
            headers: { 'content-type': 'application/json', 'x-test-user': String(userId), ...headers }, body: body ? JSON.stringify(body) : undefined });
        return { status: r.status, body: await r.json().catch(() => null), cache: r.headers.get('cache-control') };
    };
    const list = `/api/v1/streams/${stream}/chat-places`;

    // ── The route not there yet (404), One chat off there (503): nothing to draw ────────────────────
    let r = await call('GET', `/chat-places?managed_stream_id=${slotId}`);
    assert.deepStrictEqual([r.status, r.body], [200, { chat_places: null }], 'not there: nothing to draw');
    assert.deepStrictEqual(asked.pop(), { method: 'GET', path: list, subject: fake.SUBJECT, body: undefined }, 'asked in the person\'s name');
    assert.match(r.cache, /no-store/);
    there[`GET ${list}`] = problem(503, 'openre.chat_places_off', 'One chat everywhere is not switched on here yet.');
    r = await call('GET', `/chat-places?managed_stream_id=${slotId}`);
    assert.deepStrictEqual(r.body, { chat_places: null }, 'off there: nothing to draw');
    there[`GET ${list}`] = problem(0, null);
    r = await call('GET', `/chat-places?managed_stream_id=${slotId}`);
    assert.deepStrictEqual([r.status, r.body], [200, { chat_places: null }], 'away: nothing, and the tab is not broken');

    // ── On: only what the page needs; another person's slot is never asked ─────────────────────────
    const places = [];
    let n = 0;
    const pub = (p) => ({ ...p, stream_id: stream, secret: 'never-this', secret_enc: 'never-this', created_at: 'x', updated_at: 'x' });
    there[`GET ${list}`] = () => ({ places: places.map(pub) });
    r = await call('GET', `/chat-places?managed_stream_id=${slotId}`);
    assert.deepStrictEqual(r.body, { chat_places: { places: [] } }, 'on, nothing added yet: the rows are drawn');
    asked.length = 0;
    r = await call('GET', `/chat-places?managed_stream_id=${theirs}`);
    assert.deepStrictEqual([r.body, asked.length], [{ chat_places: null }, 0], 'another person\'s slot: nothing, not even asked');
    r = await call('POST', '/chat-places', { managed_stream_id: theirs, platform: 'discord', secret: HOOK });
    assert.deepStrictEqual([r.status, r.body.code, asked.length], [404, 'chat_places.off', 0]);

    // ── Add Discord: the secret goes on once, as pasted; the answer holds its last 4 only ───────────
    there[`POST ${list}`] = (b) => {
        const p = { id: `chp_01J00000000000000000000${n++}`, platform: b.platform, name: b.platform === 'discord' ? 'Discord' : 'Telegram', on: false,
            room: b.room || null, has_secret: true, hint: b.secret.slice(-4), state: 'ready', writes: b.platform === 'discord',
            message: b.platform === 'discord' ? null : 'OpenVibe does not write in Telegram chats yet: the place is kept, and its test works now.' };
        places.push(p);
        return { place: pub(p) };
    };
    r = await call('POST', '/chat-places', { managed_stream_id: slotId, platform: 'discord', secret: `  ${HOOK} `, name: 'x', on: true, extra: 1 });
    assert.strictEqual(r.status, 201);
    assert.deepStrictEqual(asked.pop(), { method: 'POST', path: list, subject: fake.SUBJECT, body: { platform: 'discord', secret: HOOK } }, 'only the platform and the secret');
    const discord = places[0].id;
    assert.deepStrictEqual(r.body, { place: { id: discord, platform: 'discord', name: 'Discord', on: false, room: null, hint: 'Xy9Q', state: 'ready', writes: true, message: null } });
    r = await call('POST', '/chat-places', { managed_stream_id: slotId, platform: 'telegram', secret: TOKEN, room: ' @mygroup ' });
    assert.deepStrictEqual(asked.pop().body, { platform: 'telegram', secret: TOKEN, room: '@mygroup' });
    assert.deepStrictEqual([r.body.place.room, r.body.place.hint, r.body.place.writes], ['@mygroup', 'Hk7z', false]);
    const telegram = places[1].id;
    r = await call('POST', '/chat-places', { managed_stream_id: slotId, platform: 'slack', secret: 'x' });
    assert.deepStrictEqual([r.status, r.body.code], [400, 'chat_places.invalid']);
    there[`POST ${list}`] = problem(400, 'openre.invalid_field', 'secret is the webhook address from the channel\'s settings in Discord (Integrations, Webhooks, Copy Webhook URL)');
    r = await call('POST', '/chat-places', { managed_stream_id: slotId, platform: 'discord', secret: 'https://example.test/not-a-hook' });
    assert.deepStrictEqual([r.status, r.body.error], [400, 'secret is the webhook address from the channel\'s settings in Discord (Integrations, Webhooks, Copy Webhook URL)'], 'OpenRestream\'s plain words');

    // ── Switch, test, a new secret, remove ─────────────────────────────────────────────────────────
    const one = (id) => places.find((p) => p.id === id);
    there[`PATCH /api/v1/chat-places/${discord}`] = (b) => { if (b.on !== undefined) one(discord).on = b.on; if (b.secret) Object.assign(one(discord), { hint: b.secret.slice(-4), state: 'ready' }); return { place: pub(one(discord)) }; };
    r = await call('PATCH', `/chat-places/${discord}`, { on: true, platform: 'telegram', name: 'y' });
    assert.deepStrictEqual(asked.pop(), { method: 'PATCH', path: `/api/v1/chat-places/${discord}`, subject: fake.SUBJECT, body: { on: true } }, 'only the switch');
    assert.strictEqual(r.body.place.on, true);
    r = await call('PATCH', `/chat-places/${discord}`, { on: 'yes' });
    assert.deepStrictEqual([r.status, r.body.code], [400, 'chat_places.invalid']);
    r = await call('PATCH', `/chat-places/${discord}`, { secret: `${HOOK}NEW1` });
    assert.deepStrictEqual([asked.pop().body, r.body.place.hint], [{ secret: `${HOOK}NEW1` }, 'NEW1']);
    there[`POST /api/v1/chat-places/${telegram}/test`] = () => ({ ok: true, said: 'Telegram posted the line as @my_bot. The bot\'s privacy mode is on, so in a group it sees only commands.', reads: false, place: pub(one(telegram)) });
    r = await call('POST', `/chat-places/${telegram}/test`);
    assert.deepStrictEqual([r.body.ok, r.body.said, r.body.place.id], [true, 'Telegram posted the line as @my_bot. The bot\'s privacy mode is on, so in a group it sees only commands.', telegram]);
    there[`POST /api/v1/chat-places/${discord}/test`] = () => ({ ok: false, said: 'Discord says the webhook is gone.', place: pub({ ...one(discord), state: 'connect_again', message: 'Make a new one.' }) });
    r = await call('POST', `/chat-places/${discord}/test`);
    assert.deepStrictEqual([r.body.ok, r.body.said, r.body.place.state, r.body.place.message], [false, 'Discord says the webhook is gone.', 'connect_again', 'Make a new one.']);
    there[`DELETE /api/v1/chat-places/${telegram}`] = () => null;
    r = await call('DELETE', `/chat-places/${telegram}`);
    assert.deepStrictEqual([r.status, r.body, asked.pop().path], [200, { removed: true }, `/api/v1/chat-places/${telegram}`]);
    there[`DELETE /api/v1/chat-places/${discord}`] = problem(404, 'openre.chat_place_not_found', 'no such chat place');
    r = await call('DELETE', `/chat-places/${discord}`);
    assert.deepStrictEqual([r.status, r.body.code], [404, 'chat_places.gone'], 'not theirs there, or gone: gone');
    asked.length = 0;
    r = await call('PATCH', '/chat-places/..%2Fstreams', { on: true });
    assert.deepStrictEqual([r.status, asked.length], [404, 0], 'a made-up id is not asked');
    there[`DELETE /api/v1/chat-places/${discord}`] = problem(500, 'boom', 'boom');
    r = await call('DELETE', `/chat-places/${discord}`);
    assert.deepStrictEqual([r.status, r.body.code], [502, 'chat_places.away']);
    assert.match(r.body.error, /Nothing changed/);

    // ── No API token, on any of them ───────────────────────────────────────────────────────────────
    asked.length = 0;
    for (const [method, p, body] of [['GET', `/chat-places?managed_stream_id=${slotId}`], ['POST', '/chat-places', { managed_stream_id: slotId, platform: 'discord', secret: HOOK }],
        ['PATCH', `/chat-places/${discord}`, { on: false }], ['DELETE', `/chat-places/${discord}`], ['POST', `/chat-places/${discord}/test`]]) {
        r = await call(method, p, body, { 'x-test-token': '1' });
        assert.strictEqual(r.status, 403, `${method} ${p} with a token`);
    }
    assert.strictEqual(asked.length, 0, 'a token asks nothing of OpenRestream');

    // ── Restreams still on Live: nothing to draw ───────────────────────────────────────────────────
    await db.run("UPDATE users SET restream_by = 'live' WHERE id = ?", [userId]);
    r = await call('GET', `/chat-places?managed_stream_id=${slotId}`);
    assert.deepStrictEqual(r.body, { chat_places: null });
    await db.run("UPDATE users SET restream_by = 'openre' WHERE id = ?", [userId]);

    // ── Nothing of a secret in any log line ────────────────────────────────────────────────────────
    assert.ok(!logged.some((l) => /never-this/.test(l)), 'no secret is logged (both hold these words)');

    // ── In the chat: Discord's and Telegram's lines carry their mark and name, as Twitch's do ───────
    const chat = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'chat.js'), 'utf8');
    const cut = (a, b) => chat.slice(chat.indexOf(a), chat.indexOf(b, chat.indexOf(a)));
    const badge = new Function(`${cut('const RELAY_BADGE', '// ── the chat settings moved')}${cut('function isRelayPlatform', 'function parseRelayUsername')}
        return { relayBadgeHTML, isRelayPlatform };`)();
    for (const [p, name] of [['discord', 'Discord'], ['telegram', 'Telegram'], ['twitch', 'Twitch']]) {
        assert.match(badge.relayBadgeHTML(p), new RegExp(`aria-label="from ${name}".*fa-brands fa-${p}"`), `${name}: its mark and name`);
        assert.ok(badge.isRelayPlatform(p), `${name}: a line from elsewhere`);
    }
    const shared = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'chat-shared.js'), 'utf8');
    assert.match(shared, /discord: 'Discord', telegram: 'Telegram'/);
    assert.match(shared, /discord: '<i class="fa-brands fa-discord"><\/i>'/);

    quiet('openre-chat-places: ok');
    server.close();
    process.exit(0);
})().catch((err) => { quiet(err); if (server) server.close(); process.exit(1); });
