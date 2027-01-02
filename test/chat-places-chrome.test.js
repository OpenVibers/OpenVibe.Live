'use strict';
// "Also in" under One chat everywhere, in Chrome, drawn by the Go live panel's own code from the real /api/restream
// routes (OpenRestream's chat places and accounts stood in for on openre-client.js) and a stand-in of Chat's one-chat.
// While OpenRestream's route answers 404 nothing is drawn. Then one quiet row for Discord and one for Telegram: Set up
// shows three short steps and a password field; Save sends the secret once, the field is emptied and the row shows the
// name and the last 4 characters only; a switch; "Send a test line" and what came back in plain words; Remove after one
// question. At 390 and 1280 px, light and dark, by keyboard, 44 px rows, no sideways scroll. OV_SHOTS=<dir> keeps pictures.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const h = require('openvibe-shared/browser-harness');

if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) { console.log('chat-places-chrome: skipped (no Chrome)'); process.exit(0); }
process.env.NODE_ENV = 'test';
process.env.OPENRE_URL = 'http://127.0.0.1:9';
process.env.OV_OAUTH_CLIENT_SECRET = 'test-secret';
process.env.LIVE_RESTREAM_BY = 'person';
const say = console.log;
console.log = () => {};
console.warn = () => {};

const shared = path.dirname(require.resolve('openvibe-shared/package.json'));
const { BUILTIN_THEMES } = require(path.join(shared, 'builtin-themes.js'));
const { gotoReady } = require('./helpers/chrome-ready');
const db = require('../server/db/database');
const auth = require('../server/auth/auth');
auth.requireAuth = async (req, res, next) => { req.user = await db.getUserById(901); next(); };
const fake = require('./helpers/openre-destinations-fake');
const client = require('../server/openre/openre-client');

const root = path.join(__dirname, '..', 'public');
const read = (name) => fs.readFileSync(path.join(root, name), 'utf8');
function section(src, startMarker, endMarker) {
    const start = src.indexOf(startMarker), end = endMarker ? src.indexOf(endMarker, start + 1) : src.length;
    assert.ok(start >= 0 && end > start, startMarker);
    return src.slice(start, end);
}
const workspace = read('js/broadcast-workspace.js');
const sheet = section(workspace, 'const _wsRestreamPlatforms', '// ── Per-platform OAuth');
const part = section(workspace, '/* ── One chat everywhere, and your accounts connected once', null);
const HOOK = 'https://discord.com/api/webhooks/123456789012345678/secret-webhook-token-Xy9Q';
const TOKEN = '123456789:secret-bot-token-AAHk7z';

(async () => {
    await db.initDb();
    const ore = fake.install();
    const { slotId } = await fake.person();
    await db.run("DELETE FROM platform_connections WHERE user_id = 901");
    await ore.move(slotId);
    await db.run("UPDATE users SET restream_by = 'openre' WHERE id = 901");
    const stream = ore.defs.get(slotId);

    // OpenRestream: accounts on, One title off, chat places off (404) until the test switches them on.
    let placesOn = false;
    const places = [];
    const sent = [];
    let n = 0;
    const accounts = [{ platform: 'twitch', state: 'connected', login: 'moved', can: ['chat', 'video'], connect_url: 'https://openre.stream/accounts/twitch/connect' }];
    const pub = (p) => ({ ...p, stream_id: stream, has_secret: true });
    client.request = async (method, p, opts = {}) => {
        const at = `${method} ${p}`;
        if (at === 'GET /api/v1/accounts') return { accounts };
        if (!placesOn || !/chat-places/.test(p)) throw Object.assign(new Error('off'), { status: 404, code: 'openre.not_found' });
        sent.push({ at, body: opts.body, subject: opts.subject });
        if (at === `GET /api/v1/streams/${stream}/chat-places`) return { places: places.map(pub) };
        if (at === `POST /api/v1/streams/${stream}/chat-places`) {
            const b = opts.body;
            const place = { id: `chp_01J0000000000000000000000${n++}`, platform: b.platform, name: b.platform === 'discord' ? 'Discord' : 'Telegram', on: false,
                room: b.room || null, hint: b.secret.slice(-4), state: 'ready', writes: b.platform === 'discord',
                message: b.platform === 'discord' ? null : 'OpenVibe does not write in Telegram chats yet: the place is kept, and its test works now.' };
            places.push(place);
            return { place: pub(place) };
        }
        const m = /^(PATCH|DELETE|POST) \/api\/v1\/chat-places\/(chp_\w+)(\/test)?$/.exec(at);
        const place = m && places.find((x) => x.id === m[2]);
        if (!place) throw Object.assign(new Error('no such chat place'), { status: 404, code: 'openre.chat_place_not_found' });
        if (m[1] === 'DELETE') { places.splice(places.indexOf(place), 1); return null; }
        if (m[3]) return place.platform === 'discord' ? { ok: true, said: 'Discord posted the line in the channel.', place: pub(place) }
            : { ok: true, said: 'Telegram posted the line as @my_bot. The bot\'s privacy mode is on, so in a group it sees only commands, not what people write.', reads: false, place: pub(place) };
        if (opts.body.on !== undefined) place.on = opts.body.on;
        return { place: pub(place) };
    };
    const chat = { available: true, on: true, anons: true };

    const express = require('express');
    const app = express();
    app.use(express.json());
    app.use('/api/restream', require('../server/streaming/restream-routes'));
    app.get('/api/chat/one-chat', (_req, res) => res.json({ ...chat }));

    const stubs = `
const _wsState = { selectedId: ${slotId} };
const broadcastState = { activeStreamId: null, streams: new Map() };
const currentUser = { id: 901, username: 'moved' };
window.toasts = [];
function toast(m, t) { window.toasts.push([m, t]); }
function _glSyncRestreams() {}
function _wsConnectPlatform() {}
function _wsConfirmAction(message, o) { window.asked = [o.title, message, o.okLabel]; return Promise.resolve(window.answer === true); }
function _glOpenFold(id) { const d = document.getElementById(id); if (d) d.open = true; }
async function _wsLoadOAuthStatus() { return {}; }
function esc(s) { return String(s).replace(/[&<>"']/g, (c) => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c])); }
async function api(url, opts = {}) {
    if (url === '/restream/places') return null;
    const r = await fetch('/api' + url, { method: opts.method || 'GET', headers: { 'content-type': 'application/json' }, body: opts.body ? JSON.stringify(opts.body) : undefined });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) throw { status: r.status, message: data.error || 'Request failed', data };
    return data;
}`;
    const tab = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<link rel="stylesheet" href="/style.css"><link rel="stylesheet" href="/kit.css"><link rel="stylesheet" href="/broadcast.css"></head><body>
<details class="gl-fold" id="bc-ws-restream-details" open><summary>Restreams</summary><div class="bc-ws-slot-settings-inner">
<div id="bc-ws-restream-list" class="bc-ws-restream-list"></div>
<button id="ws-add-restream-destination" class="btn btn-small btn-outline" style="margin-top:8px">Add Destination</button>
</div></details>
<script>${stubs}</script><script>
${sheet}
${part}
const _glOneFirst = _glOneDraw; _glOneDraw = function () { return (window.oneDone = _glOneFirst.apply(this, arguments)); };
window.drawn = (async () => { await _wsLoadRestreamDests(${slotId}); await window.oneDone; document.getElementById('gl-one').open = true; return true; })();
</script></body></html>`;

    const files = { '/style.css': 'css/style.css', '/broadcast.css': 'css/features/broadcast.css' };
    const server = http.createServer((req, res) => {
        if (files[req.url] || req.url === '/kit.css') {
            res.writeHead(200, { 'content-type': 'text/css' });
            return res.end(req.url === '/kit.css' ? fs.readFileSync(path.join(shared, 'kit.css')) : read(files[req.url]));
        }
        const url = new URL(req.url, 'http://localhost');
        if (url.pathname.startsWith('/api/')) return app(req, res);
        const theme = BUILTIN_THEMES.find((t) => t.id === url.searchParams.get('ov-try'));
        if (url.pathname !== '/' || !theme) { res.writeHead(404); return res.end(); }
        const vars = Object.entries(theme.variables).map(([k, v]) => `${k}:${v}`).join(';');
        res.writeHead(200, { 'content-type': 'text/html; charset=UTF-8' }).end(tab.replace('<html>', `<html data-theme="${theme.id}" data-theme-mode="${theme.mode}">`)
            .replace('</head>', `<style>:root{${vars}}</style></head>`));
    });
    const sink = http.createServer((_req, res) => { res.writeHead(404); res.end(); });
    sink.on('connect', (_req, socket) => socket.destroy());
    const listen = (s) => new Promise((r) => s.listen(0, '127.0.0.1', r));
    await Promise.all([listen(server), listen(sink)]);
    const origin = `http://127.0.0.1:${server.address().port}`;
    const browser = await h.launch({ args: ['--proxy-server=http://127.0.0.1:' + sink.address().port] });
    const shots = process.env.OV_SHOTS || null;

    async function visit(width, theme, look, { touch = false } = {}) {
        const ctx = await browser.newContext();
        const p = await h.openPage(browser, ctx, { width, height: 1800 });
        try {
            await p.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
            if (touch) await p.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
            await gotoReady(p, `${origin}/?ov-try=${theme}`, { timeout: 45000 });
            await h.eventually(async () => assert.equal(await p.evaluate('window.drawn'), true), { timeout: 30000 })
                .catch(async (err) => { throw new Error(`${err.message}; page: ${JSON.stringify(p.state.errors)} ${await p.evaluate('document.body.innerText')}`); });
            const picture = async (name) => {
                await p.evaluate('document.fonts.ready.then(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))))');
                if (shots) fs.writeFileSync(path.join(shots, `places-${name}-${width}-${theme}.png`), Buffer.from((await p.send('Page.captureScreenshot', { format: 'png' })).data, 'base64'));
                return { words: await p.evaluate('document.body.innerText'), sideways: await p.evaluate('document.documentElement.scrollWidth > innerWidth') };
            };
            return await look(p, picture);
        } finally { await p.close(); await ctx.dispose(); }
    }
    const key = async (p, k) => {
        const codes = { Enter: ['Enter', 13, '\r'], ' ': ['Space', 32, ' '] };
        const [code, vk, text] = codes[k];
        for (const type of ['keyDown', 'keyUp']) await p.send('Input.dispatchKeyEvent', { type, key: k, code, windowsVirtualKeyCode: vk, ...(type === 'keyDown' ? { text } : {}) });
    };
    const row = (platform) => `document.querySelector('.gl-one-place[data-platform="${platform}"]')`;
    const rowsFit = (p) => p.evaluate(`[...document.querySelectorAll('.gl-one-place')].map((n) => { const r = n.getBoundingClientRect(); return [n.dataset.platform, Math.round(r.height), r.right <= innerWidth]; })`);

    try {
        // ── OpenRestream's route answers 404: nothing drawn, One chat as it was ──────────────────────
        await visit(390, 'paper', async (p, pic) => {
            const off = await pic('off');
            assert.match(off.words, /It writes to Twitch now\./);
            assert.equal(await p.evaluate('!!document.querySelector(".gl-one-also")'), false, 'absent, not greyed');
            assert.doesNotMatch(off.words, /Also in|Discord|Telegram/);
        });

        placesOn = true;
        const views = [[390, 'paper'], [390, 'vibe'], [1280, 'paper'], [1280, 'vibe']];
        for (const [width, theme] of views) {
            await visit(width, theme, async (p, pic) => {
                const quiet = await pic('quiet');
                assert.match(quiet.words, /Also in\s*Discord\s*Not added\s*Set up\s*Telegram\s*Not added\s*Set up/, `${width} px, ${theme}: two quiet rows`);
                assert.equal(quiet.sideways, false);
                for (const [what, tall, inside] of await rowsFit(p)) assert.ok(tall >= 44 && inside, `${width} px: ${what} is ${tall} px and on screen`);
                await p.evaluate(`${row('discord')}.querySelector('button').click(); ${row('telegram')}.querySelector('button').click()`);
                const open = await pic('setup');
                assert.equal(open.sideways, false, `${width} px, ${theme}: no sideways scroll with both open`);
                for (const words of ['In Discord, open the channel\'s settings, then Integrations.', 'Press New Webhook.', 'Press Copy Webhook URL and paste it here.',
                    'Webhook address', 'In Telegram, open @BotFather, send /newbot and copy the token it gives you.', 'Add your new bot to the group.',
                    'In @BotFather send /mybots, pick the bot, then Bot Settings, Group Privacy, Turn off.', 'Bot token', 'Group']) {
                    assert.ok(open.words.includes(words), `${width} px, ${theme}: "${words}"`);
                }
                assert.deepEqual(await p.evaluate('[...document.querySelectorAll(".gl-one-place input[name=secret]")].map((i) => i.type)'), ['password', 'password']);
                assert.doesNotMatch(open.words, /guest/i);
            });
        }

        // ── Discord by keyboard: Set up, paste, Enter; the switch; a test line; Remove ──────────────────
        await visit(390, 'vibe', async (p, pic) => {
            await p.evaluate(`${row('discord')}.querySelector('button').focus()`);
            await key(p, 'Enter');
            await h.eventually(async () => assert.equal(await p.evaluate('document.activeElement && document.activeElement.id'), 'gl-one-place-add-discord'), { timeout: 5000 });
            assert.equal(await p.evaluate('document.activeElement.getAttribute("aria-expanded")'), 'true');
            await p.evaluate('document.getElementById("gl-one-place-secret-discord").focus()');
            await p.send('Input.insertText', { text: HOOK });
            await key(p, 'Enter');
            await h.eventually(async () => assert.match(await p.evaluate(`${row('discord')}.innerText`), /Discord\s+ends in Xy9Q/));
            assert.deepEqual(sent.filter((s) => s.at.startsWith('POST')).map((s) => [s.body, s.subject]), [[{ platform: 'discord', secret: HOOK }, fake.SUBJECT]], 'sent once, in their name');
            assert.equal(await p.evaluate(`document.documentElement.outerHTML.includes(${JSON.stringify(HOOK)}) || [...document.querySelectorAll('input')].some((i) => i.value.includes('secret-webhook'))`),
                false, 'not on the page any more');
            assert.deepEqual(await p.evaluate('window.toasts.pop()'), ['Discord is saved. Switch it on to write there.', 'success']);
            assert.equal(await p.evaluate('document.activeElement && document.activeElement.id'), 'gl-one-place-test-discord', 'the focus on the row');
            // The switch, by Space.
            await p.evaluate('document.getElementById("gl-one-place-on-discord").focus()');
            await key(p, ' ');
            await h.eventually(async () => assert.equal(places[0].on, true));
            assert.deepEqual(sent.pop().body, { on: true });
            await h.eventually(async () => assert.equal(await p.evaluate('document.getElementById("gl-one-place-on-discord").checked'), true));
            assert.equal(await p.evaluate('document.activeElement && document.activeElement.id'), 'gl-one-place-on-discord', 'focus stays on the switch');
            // A test line: what came back, in plain words.
            await p.evaluate('document.getElementById("gl-one-place-test-discord").focus()');
            await key(p, 'Enter');
            await h.eventually(async () => assert.equal(await p.evaluate(`${row('discord')}.querySelector('.gl-one-place-said').textContent`), 'Discord posted the line in the channel.'));
            const done = await pic('discord');
            assert.equal(done.sideways, false);
            for (const [what, tall, inside] of await rowsFit(p)) assert.ok(tall >= 44 && inside, `${what} is ${tall} px and on screen`);
            // Remove: one question; No changes nothing, Yes removes it.
            await p.evaluate(`window.answer = false; ${row('discord')}.querySelector('[aria-label="Remove Discord"]').click()`);
            await h.eventually(async () => assert.deepEqual(await p.evaluate('window.asked'), ['Remove Discord?', 'Your chat stops writing in Discord. You can set it up again later.', 'Remove']));
            await p.evaluate('new Promise((r) => setTimeout(r, 50))');
            assert.equal(places.length, 1, 'No: nothing removed');
            await p.evaluate(`window.answer = true; ${row('discord')}.querySelector('[aria-label="Remove Discord"]').click()`);
            await h.eventually(async () => assert.equal(places.length, 0));
            await h.eventually(async () => assert.match(await p.evaluate(`${row('discord')}.innerText`), /Not added/));
            assert.equal(await p.evaluate('document.activeElement && document.activeElement.id'), 'gl-one-place-add-discord');
        });

        // ── Telegram: the token and the group; the test says the bot's privacy mode, in plain words ─────
        await visit(1280, 'paper', async (p, pic) => {
            await p.evaluate(`${row('telegram')}.querySelector('button').click()`);
            await p.evaluate(`{ const f = ${row('telegram')}.querySelector('form'); f.elements.secret.value = ${JSON.stringify(TOKEN)}; f.elements.room.value = '@mygroup';
                f.querySelector('button[type=submit]').click(); }`);
            await h.eventually(async () => assert.match(await p.evaluate(`${row('telegram')}.innerText`), /Telegram\s+ends in Hk7z/));
            assert.deepEqual(sent.filter((s) => s.at.startsWith('POST')).pop().body, { platform: 'telegram', secret: TOKEN, room: '@mygroup' });
            assert.match(await p.evaluate(`${row('telegram')}.innerText`), /OpenVibe does not write in Telegram chats yet/);
            await p.evaluate('document.getElementById("gl-one-place-test-telegram").click()');
            await h.eventually(async () => assert.match(await p.evaluate(`${row('telegram')}.querySelector('.gl-one-place-said').textContent`), /privacy mode is on/));
            const t = await pic('telegram');
            assert.equal(t.sideways, false);
            assert.ok(!t.words.includes(TOKEN));
        });

        // ── On a touch screen: every button and field in the rows is a 44 px target ──────────────────
        await visit(390, 'vibe', async (p) => {
            await p.evaluate(`${row('discord')}.querySelector('button').click()`);
            const small = await p.evaluate(`[...document.querySelectorAll('.gl-one-place button, .gl-one-place input:not([type=checkbox])')]
                .map((n) => [n.textContent || n.name, Math.round(n.getBoundingClientRect().height)]).filter(([, tall]) => tall < 44)`);
            assert.deepEqual(small, [], 'no target under 44 px');
        }, { touch: true });

        // ── One chat switched off: no "Also in" ───────────────────────────────────────────────────────
        chat.on = false;
        await visit(390, 'paper', async (p) => assert.equal(await p.evaluate('!!document.querySelector(".gl-one-also")'), false));
        say('chat-places-chrome: ok (390 and 1280, light and dark, by keyboard)');
    } finally {
        await browser.close();
        server.close();
        sink.close();
    }
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
