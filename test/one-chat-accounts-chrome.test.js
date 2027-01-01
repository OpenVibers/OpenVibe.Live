'use strict';
// One chat everywhere and your accounts, in the Go live panel's Restreams fold, in Chrome, drawn by their own code from
// the real /api/restream routes (OpenRestream: test/helpers/openre-destinations-fake.js) and a stand-in of Chat's
// /api/chat/one-chat. With every switch off on its server (Chat's one-chat, OpenRestream's accounts) the tab is the
// same picture, pixel for pixel, and the same words as without this part at all. With them on: one quiet line until it
// is opened, then the switch, whether anons count, where it writes, each account connected, "connect again" with why,
// or a Connect link that comes back to this tab; a place whose key came by itself says so. At 390 and 1280 px, light and
// dark, no sideways scroll, 44 px rows. In order: the accounts, One chat, Ban once (only when Chat's answer has the field,
// its own lane, by keyboard); each Connect asks for what is switched on and no more, a connected account without a right
// a switch needs says so with "Connect again", and Disconnect asks one question first.
// And Chat's settings: "Keep mine on OpenVibe" only while Chat has it on.
// OV_SHOTS=<dir> keeps the pictures. No request leaves this machine.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const h = require('openvibe-shared/browser-harness');

if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) { console.log('one-chat-accounts-chrome: skipped (no Chrome)'); process.exit(0); }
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
let signedIn = 901;   // who the browser's token is now: another account when switched in another tab
auth.requireAuth = async (req, res, next) => { req.user = await db.getUserById(signedIn); next(); };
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
const chatJs = read('js/chat.js');
const keepCode = section(chatJs, '/**\n * "Keep mine on OpenVibe"', 'function deleteMyChatMessagesNow');
const keepRows = section(chatJs, '<label class="csp-row" data-keep-mine', '<p class="csp-hint csp-self-delete-hint">');

(async () => {
    await db.initDb();
    const ore = fake.install();
    const { slotId } = await fake.person();
    await db.run("DELETE FROM platform_connections WHERE user_id = 901");   // this picture: nothing Live connected
    await ore.move(slotId);
    await db.run("UPDATE users SET restream_by = 'openre' WHERE id = 901");
    // A second account of the same person's browser, also on OpenRestream.
    await db.run("INSERT INTO users (id, username, display_name, password_hash, role, restream_by) OVERRIDING SYSTEM VALUE VALUES (902, 'other', 'Other', 'x', 'streamer', 'openre')");
    await db.run("INSERT INTO linked_accounts (user_id, service, service_user_id, subject_id) VALUES (902, 'network', '92', 'usr_01J0000000000000000000000U')");

    // OpenRestream's accounts (OPENRE_ACCOUNTS) and Chat's one-chat (CHAT_OPENRE_OUT), each switched by the test.
    let accounts = null;
    const deleted = [];
    let banOff = false;   // Chat's CHAT_OPENRE_LINES off: Ban once cannot be switched on
    client.request = async (method, p) => {
        // One title everywhere off there (OPENRE_CHANNEL_INFO): test/one-title-chrome.test.js draws it on.
        if (`${method} ${p}` === 'GET /api/v1/categories?q=') throw Object.assign(new Error('off'), { status: 404, code: 'openre.not_found' });
        if (!accounts) throw Object.assign(new Error('off'), { status: 404, code: 'openre.not_found' });
        const gone = /^DELETE \/api\/v1\/accounts\/(\w+)$/.exec(`${method} ${p}`);
        if (gone) {
            deleted.push(gone[1]);
            accounts = accounts.map((a) => (a.platform === gone[1] ? { ...a, state: 'not_connected', login: null, can: [] } : a));
            return { platform: gone[1], removed: true };
        }
        assert.equal(`${method} ${p}`, 'GET /api/v1/accounts');
        return { accounts };
    };
    const chat = { available: false, on: false, anons: true, keep_mine: false };
    const puts = [];

    const express = require('express');
    const app = express();
    app.use(express.json());
    app.use('/api/restream', require('../server/streaming/restream-routes'));
    app.get('/api/chat/one-chat', (_req, res) => res.json({ ...chat }));
    app.put('/api/chat/one-chat', (req, res) => {
        puts.push({ path: '/one-chat', body: req.body });
        if (req.body.on === true && !chat.available) return res.status(503).json({ error: 'One chat everywhere is not on for OpenVibe yet.', code: 'one_chat.off' });
        if (req.body.ban_once === true && banOff) return res.status(503).json({ error: 'Ban once is not on for OpenVibe yet.', code: 'one_chat.ban_once_off' });
        Object.assign(chat, req.body);
        res.json({ ...chat });
    });
    app.put('/api/chat/one-chat/keep-mine', (req, res) => { puts.push({ path: '/keep-mine', body: req.body }); chat.keep_mine = req.body.keep; res.json({ ...chat }); });

    const stubs = `
const _wsState = { selectedId: ${slotId} };
const broadcastState = { activeStreamId: null, streams: new Map() };
const currentUser = { id: 901, username: 'moved' };
window.toasts = [];
function toast(m, t) { window.toasts.push([m, t]); }
function _glSyncRestreams() {}
function _wsConnectPlatform() {}
function _wsConfirmAction(message, o) { window.asked = [o.title, message, o.okLabel]; return Promise.resolve(window.answer).then((a) => a === true); }
function _glOpenFold(id) { const d = document.getElementById(id); if (d) d.open = true; }
async function _wsLoadOAuthStatus() { return {}; }
function esc(s) { return String(s).replace(/[&<>"']/g, (c) => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c])); }
async function api(url, opts = {}) {
    if (url === '/restream/places') return null;   // Billing's offer: not part of this picture
    const r = await fetch('/api' + url, { method: opts.method || 'GET', headers: { 'content-type': 'application/json', ...(opts.headers || {}) }, body: opts.body ? JSON.stringify(opts.body) : undefined });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) throw { status: r.status, message: data.error || 'Request failed', data };
    return data;
}`;
    const tab = (withPart) => `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<link rel="stylesheet" href="/style.css"><link rel="stylesheet" href="/kit.css"><link rel="stylesheet" href="/broadcast.css"></head><body>
<details class="gl-fold" id="bc-ws-restream-details" open><summary>Restreams</summary><div class="bc-ws-slot-settings-inner">
<div id="bc-ws-restream-list" class="bc-ws-restream-list"></div>
<button id="ws-add-restream-destination" class="btn btn-small btn-outline" style="margin-top:8px">Add Destination</button>
</div></details>
<script>${stubs}</script><script>
${sheet}
${withPart ? part : ''}
${withPart ? 'const _glOneFirst = _glOneDraw; _glOneDraw = function () { return (window.oneDone = _glOneFirst.apply(this, arguments)); };' : ''}
window.drawn = (async () => { await _wsLoadRestreamDests(${slotId}); await window.oneDone; return true; })();
</script></body></html>`;
    const keepPage = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<link rel="stylesheet" href="/style.css"><link rel="stylesheet" href="/chat-shared.css"></head><body>
<div class="chat-settings-panel"><div class="csp-section">${keepRows}</div></div>
<script>${stubs}</script><script>${keepCode}
window.drawn = _keepMineRow(document.querySelector('.chat-settings-panel')).then(() => true);</script></body></html>`;

    const files = { '/style.css': 'css/style.css', '/broadcast.css': 'css/features/broadcast.css', '/chat-shared.css': 'css/chat-shared.css' };
    const server = http.createServer((req, res) => {
        if (files[req.url] || req.url === '/kit.css') {
            res.writeHead(200, { 'content-type': 'text/css' });
            return res.end(req.url === '/kit.css' ? fs.readFileSync(path.join(shared, 'kit.css')) : read(files[req.url]));
        }
        const url = new URL(req.url, 'http://localhost');
        if (url.pathname.startsWith('/api/')) return app(req, res);
        const theme = BUILTIN_THEMES.find((t) => t.id === url.searchParams.get('ov-try'));
        const html = url.pathname === '/' ? tab(url.searchParams.get('part') === '1') : (url.pathname === '/keep' ? keepPage : null);
        if (!html || !theme) { res.writeHead(404); return res.end(); }
        const vars = Object.entries(theme.variables).map(([k, v]) => `${k}:${v}`).join(';');
        res.writeHead(200, { 'content-type': 'text/html; charset=UTF-8' }).end(html.replace('<html>', `<html data-theme="${theme.id}" data-theme-mode="${theme.mode}">`)
            .replace('</head>', `<style>:root{${vars}}</style></head>`));
    });
    const sink = http.createServer((_req, res) => { res.writeHead(404); res.end(); });
    sink.on('connect', (_req, socket) => socket.destroy());
    const listen = (s) => new Promise((r) => s.listen(0, '127.0.0.1', r));
    await Promise.all([listen(server), listen(sink)]);
    const origin = `http://127.0.0.1:${server.address().port}`;
    const browser = await h.launch({ args: ['--proxy-server=http://127.0.0.1:' + sink.address().port] });
    const shots = process.env.OV_SHOTS || null;

    const views = [[390, 'paper'], [390, 'vibe'], [1280, 'paper'], [1280, 'vibe']];
    async function visit(url, width, theme, look) {
        const ctx = await browser.newContext();
        const p = await h.openPage(browser, ctx, { width, height: 1800 });
        try {
            await p.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
            await gotoReady(p, `${origin}${url}${url.includes('?') ? '&' : '?'}ov-try=${theme}`, { timeout: 45000 });
            await h.eventually(async () => assert.equal(await p.evaluate('window.drawn'), true), { timeout: 30000 })
                .catch(async (err) => { throw new Error(`${err.message}; page: ${JSON.stringify(p.state.errors)} ${await p.evaluate('document.body.innerText')}`); });
            const still = () => p.evaluate(`document.fonts.ready.then(() => { document.getAnimations().forEach((a) => { try { a.finish(); } catch { a.pause(); a.currentTime = 0; } }); document.activeElement && document.activeElement.blur(); })
                .then(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))))`);
            const picture = async (name) => {
                await still();
                const { data } = await p.send('Page.captureScreenshot', { format: 'png' });
                const png = Buffer.from(data, 'base64');
                if (shots) fs.writeFileSync(path.join(shots, `${name}-${width}-${theme}.png`), png);
                return { words: await p.evaluate('document.body.innerText'), sideways: await p.evaluate('document.documentElement.scrollWidth > innerWidth'), png };
            };
            return await look(p, picture);
        } finally { await p.close(); await ctx.dispose(); }
    }

    try {
        // ── Every switch off: the same tab as without this part ─────────────────────────────────────
        for (const [width, theme] of views) {
            const without = await visit('/', width, theme, (_p, pic) => pic('without'));
            const off = await visit('/?part=1', width, theme, async (p, pic) => {
                assert.equal(await p.evaluate('!!document.getElementById("gl-one")'), false, 'absent, not greyed');
                return pic('off');
            });
            assert.equal(off.words, without.words, `${width} px, ${theme}: the same words`);
            assert.equal(off.sideways, false);
            assert.ok(off.png.equals(without.png), `${width} px, ${theme}: the same picture`);
        }

        // ── Switched on, the key of one place came by itself, another's account could not give it ─────
        Object.assign(chat, { available: true, on: true, anons: true });
        accounts = [
            { platform: 'twitch', state: 'connected', login: 'moved', can: ['chat', 'video'], connect_url: 'https://openre.stream/accounts/twitch/connect' },
            { platform: 'kick', state: 'connect_again', login: 'moved', can: ['chat'], message: 'Kick stopped taking this connection, so your lines and the key cannot go there.',
                connect_url: 'https://openre.stream/accounts/kick/connect' },
            { platform: 'youtube', state: 'not_connected', can: [], connect_url: 'https://openre.stream/accounts/youtube/connect' },
        ];
        const twitch = [...ore.dests.values()].find((d) => d.platform === 'twitch' && d.name === 'Twitch');
        const kick = [...ore.dests.values()].find((d) => d.platform === 'kick');
        twitch.from = 'account';
        kick.note = 'Your Kick connection may not read the stream key. Connect Kick again in Go live and allow it, or paste the key here.';
        for (const [width, theme] of views) {
            await visit('/?part=1', width, theme, async (p, pic) => {
                const closed = await pic('closed');
                assert.match(closed.words, /One chat and your accounts\s*One chat on · 1 of 3 connected/, 'closed to one line');
                assert.doesNotMatch(closed.words, /Anons count too|Connect again/, 'nothing else while closed');
                assert.match(closed.words, /The key comes from your Twitch account by itself\. A key you type here is used instead\./);
                assert.match(closed.words, /Your Kick connection may not read the stream key\./);
                const sum = await p.evaluate('document.querySelector("#gl-one > summary").getBoundingClientRect().height');
                assert.ok(sum >= 44 && sum < 70, `${width} px: one line, a 44 px target (${sum})`);

                await p.evaluate('document.querySelector("#gl-one > summary").click()');
                const open = await pic('open');
                assert.equal(open.sideways, false, `${width} px, ${theme}: no sideways scroll`);
                for (const words of ['One chat everywhere', 'What people say in your chat here also shows in your Twitch, Kick and YouTube chats, with their name.',
                    'Anons count too', 'It writes to Twitch now.', 'Connected as moved', accounts[1].message, 'Connect again', 'Not connected']) {
                    assert.ok(open.words.includes(words), `${width} px, ${theme}: "${words}"`);
                }
                assert.doesNotMatch(open.words, /guest/i);
                const rows = await p.evaluate(`[...document.querySelectorAll('.gl-one-acct, #gl-one .ovk-set-row')].map((n) => {
                    const r = n.getBoundingClientRect(); return [n.dataset.platform || 'switch', Math.round(r.height), r.right <= innerWidth]; })`);
                assert.equal(rows.length, 5);
                for (const [what, tall, inside] of rows) assert.ok(tall >= 44 && inside, `${width} px: ${what} is ${tall} px and on screen`);
                assert.equal(await p.evaluate('!!document.getElementById("gl-one-ban")'), false, 'Chat\'s answer without ban_once: no Ban once');
                assert.deepEqual(await p.evaluate('[...document.querySelector(".gl-one-body").children].map((n) => n.className)'), ['gl-one-accounts', 'gl-one-chat'], 'the accounts first');
                assert.deepEqual(await p.evaluate('[...document.querySelectorAll(".gl-one-off")].map((b) => b.getAttribute("aria-label"))'), ['Disconnect Twitch']);
                const links = await p.evaluate('[...document.querySelectorAll(".gl-one-go")].map((a) => [a.textContent, a.getAttribute("href"), a.target])');
                assert.deepEqual(links.map((l) => l[0]), ['Connect again', 'Connect'], 'nobody connected is asked');
                const to = new URL(links[1][1]);
                assert.equal(`${to.origin}${to.pathname}`, 'https://openre.stream/accounts/youtube/connect');
                assert.equal(to.searchParams.get('for'), 'video,chat');
                assert.equal(to.searchParams.get('next'), `${origin}/broadcast?restreams=accounts`, 'comes back to this tab');
                assert.equal(links[1][2], '', 'same tab while nothing is live here');
            });
        }

        // ── The switches, live here, and back from a sign-in ───────────────────────────────────────
        await visit('/?part=1', 390, 'vibe', async (p) => {
            await p.evaluate('document.getElementById("gl-one").open = true; document.getElementById("gl-one-anons").click()');
            await h.eventually(async () => assert.deepEqual(puts.pop(), { path: '/one-chat', body: { anons: false } }));
            await p.evaluate('document.getElementById("gl-one-on").click()');
            await h.eventually(async () => assert.equal(await p.evaluate('!!document.getElementById("gl-one-anons")'), false, 'off: no anons row'));
            assert.deepEqual(puts.pop(), { path: '/one-chat', body: { on: false } });
            assert.equal(await p.evaluate('document.getElementById("gl-one").open'), true, 'stays open');
            assert.match(await p.evaluate('document.querySelector("#gl-one > summary").innerText'), /One chat off/);
            // Live from this browser: a Connect opens a new tab, so the stream goes on.
            await p.evaluate('broadcastState.streams.set(1, {}); _glOneRender()');
            assert.deepEqual(await p.evaluate('[...document.querySelectorAll(".gl-one-go")].map((a) => a.target)'), ['_blank', '_blank']);
            await p.evaluate(`history.replaceState(null, '', '/broadcast?restreams=accounts&connected=twitch'); document.getElementById("gl-one").open = false;
                document.getElementById("bc-ws-restream-details").open = false; _glOneCameBack()`);
            assert.deepEqual(await p.evaluate('[location.pathname + location.search, document.getElementById("gl-one").open, document.getElementById("bc-ws-restream-details").open, window.toasts.pop()]'),
                ['/broadcast', true, true, ['Twitch is connected.', 'success']]);
        });
        // held-anons-reply: Anons off is saved but its answer is held, then One chat off. The two switches are apart, so Off
        // goes out and shows at once, and the older Anons answer (still "on") does not switch it back on when it comes.
        Object.assign(chat, { on: true, anons: true });
        puts.length = 0;
        await visit('/?part=1', 390, 'vibe', async (p) => {
            await p.evaluate(`{ const real = window.api; let saves = 0;
                window.api = async (url, opts) => { const late = opts && opts.method === 'PUT' && ++saves === 1; const r = await real(url, opts); if (late) await new Promise((go) => { window.letGo = go; }); return r; }; }
                document.getElementById("gl-one").open = true; document.getElementById("gl-one-anons").click()`);
            await h.eventually(async () => assert.deepEqual(puts.pop(), { path: '/one-chat', body: { anons: false } }));
            await h.eventually(async () => assert.equal(await p.evaluate('typeof window.letGo'), 'function'));
            await p.evaluate('document.getElementById("gl-one-on").click()');
            await h.eventually(async () => assert.deepEqual(puts.pop(), { path: '/one-chat', body: { on: false } }, 'Off does not wait for the Anons answer'));
            await h.eventually(async () => assert.match(await p.evaluate('document.querySelector("#gl-one > summary").innerText'), /One chat off/));
            await p.evaluate('window.letGo(); new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))');
            assert.match(await p.evaluate('document.querySelector("#gl-one > summary").innerText'), /One chat off/, 'the older answer does not switch it back on');
            assert.deepEqual([chat.on, chat.anons], [false, false]);
            assert.equal(await p.evaluate('!!document.getElementById("gl-one-anons")'), false);
        });
        // Off first and held before it is sent, then Anons off: Anons goes out alone, the panel shows Off while Off waits
        // (its switch not pressable again), and once Off is sent both are saved and it stays off.
        Object.assign(chat, { on: true, anons: true });
        puts.length = 0;
        await visit('/?part=1', 390, 'vibe', async (p) => {
            await p.evaluate(`{ const real = window.api; let saves = 0;
                window.api = async (url, opts) => { if (opts && opts.method === 'PUT' && ++saves === 1) await new Promise((go) => { window.letGo = go; }); return real(url, opts); }; }
                document.getElementById("gl-one").open = true; document.getElementById("gl-one-on").click(); document.getElementById("gl-one-anons").click()`);
            await h.eventually(async () => assert.deepEqual(puts.map((x) => x.body), [{ anons: false }], 'Anons does not wait for Off'));
            await h.eventually(async () => assert.match(await p.evaluate('document.querySelector("#gl-one > summary").innerText'), /One chat off/));
            assert.deepEqual(await p.evaluate('[document.getElementById("gl-one-on").checked, document.getElementById("gl-one-on").disabled, !!document.getElementById("gl-one-anons")]'),
                [false, true, false], 'Off still being saved: shown as pressed');
            await p.evaluate('window.letGo()');
            await h.eventually(async () => assert.deepEqual(puts.map((x) => x.body), [{ anons: false }, { on: false }]));
            await h.eventually(async () => assert.equal(await p.evaluate('document.getElementById("gl-one-on").disabled'), false));
            assert.match(await p.evaluate('document.querySelector("#gl-one > summary").innerText'), /One chat off/);
            assert.deepEqual([chat.on, chat.anons], [false, false]);
            assert.equal(await p.evaluate('!!document.getElementById("gl-one-anons")'), false);
        });
        // ── Ban once: Chat's answer has the field; off to begin with, its own lane, the rights it needs ──────────────
        Object.assign(chat, { on: true, anons: true, ban_once: false });
        accounts = [
            { platform: 'twitch', state: 'connected', login: 'moved', can: ['chat', 'video'], connect_url: 'https://openre.stream/accounts/twitch/connect' },
            { platform: 'kick', state: 'connected', login: 'moved', can: ['chat', 'video', 'moderate'], connect_url: 'https://openre.stream/accounts/kick/connect' },
            { platform: 'youtube', state: 'not_connected', can: [], connect_url: 'https://openre.stream/accounts/youtube/connect' },
        ];
        const fors = (p) => p.evaluate('Object.fromEntries([...document.querySelectorAll(".gl-one-acct")].map((li) => { const a = li.querySelector("a.gl-one-go"); return [li.dataset.platform, a && [a.textContent, new URL(a.href).searchParams.get("for")]]; }))');
        let switched = 0;
        for (const [width, theme] of views) {
            chat.ban_once = false;
            await visit('/?part=1', width, theme, async (p, pic) => {
                await p.evaluate('document.getElementById("gl-one").open = true');
                const off = await pic('ban-off');
                assert.deepEqual(await p.evaluate('[...document.querySelector(".gl-one-body").children].map((n) => n.className)'), ['gl-one-accounts', 'gl-one-chat', 'gl-one-ban'], 'accounts, One chat, Ban once');
                assert.ok(off.words.includes('Ban once\nA ban or time-out in your chat here also counts on your Twitch and Kick.'), `${width} px, ${theme}: Ban once`);
                assert.equal(off.sideways, false);
                assert.deepEqual(await fors(p), { twitch: null, kick: null, youtube: ['Connect', 'video,chat'] }, 'nothing new needed: nobody connected is asked again');
                if (width !== 390 || theme !== 'vibe') return;
                // By keyboard: Space on the switch; the focus stays on it after the save.
                await p.evaluate('document.getElementById("gl-one-ban").focus()');
                for (const type of ['keyDown', 'keyUp']) await p.send('Input.dispatchKeyEvent', { type, key: ' ', code: 'Space', windowsVirtualKeyCode: 32, ...(type === 'keyDown' ? { text: ' ' } : {}) });
                await h.eventually(async () => assert.deepEqual(puts.pop(), { path: '/one-chat', body: { ban_once: true } }));
                await h.eventually(async () => assert.match(await p.evaluate('document.querySelector("#gl-one > summary").innerText'), /Ban once on/));
                assert.equal(await p.evaluate('document.activeElement && document.activeElement.id'), 'gl-one-ban', 'focus stays on the switch');
                const on = await pic('ban-on');
                assert.ok(on.words.includes('Connected as moved, but it may not ban or time out yet.'), 'Twitch lacks the right to moderate');
                assert.deepEqual(await fors(p), { twitch: ['Connect again', 'video,chat,moderate'], kick: null, youtube: ['Connect', 'video,chat'] },
                    'the missing right with the ones it has; Kick has it; YouTube has no bans here');
                const rows = await p.evaluate(`[...document.querySelectorAll('.gl-one-acct')].map((n) => { const r = n.getBoundingClientRect(); return [Math.round(r.height), r.right <= innerWidth]; })`);
                for (const [tall, inside] of rows) assert.ok(tall >= 44 && inside, `a row is ${tall} px and on screen`);
                assert.equal(on.sideways, false);
                switched = chat.ban_once === true ? 1 : 0;
            });
        }
        assert.equal(switched, 1, 'switched on by keyboard');
        chat.ban_once = true;
        // Its own lane: a Ban once save held does not hold Anons back.
        puts.length = 0;
        await visit('/?part=1', 1280, 'paper', async (p) => {
            await p.evaluate(`{ const real = window.api;
                window.api = async (url, opts) => { if (opts && opts.body && 'ban_once' in opts.body) await new Promise((go) => { window.letGo = go; }); return real(url, opts); }; }
                document.getElementById("gl-one").open = true; document.getElementById("gl-one-ban").click(); document.getElementById("gl-one-anons").click()`);
            await h.eventually(async () => assert.deepEqual(puts.map((x) => x.body), [{ anons: false }], 'Anons does not wait for Ban once'));
            assert.deepEqual(await p.evaluate('[document.getElementById("gl-one-ban").checked, document.getElementById("gl-one-ban").disabled]'), [false, true]);
            await p.evaluate('window.letGo()');
            await h.eventually(async () => assert.deepEqual(puts.map((x) => x.body), [{ anons: false }, { ban_once: false }]));
            await h.eventually(async () => assert.equal(await p.evaluate('document.getElementById("gl-one-ban").disabled'), false));
            assert.deepEqual(await fors(p), { twitch: null, kick: null, youtube: ['Connect', 'video,chat'] }, 'switched off: not asked any more');
        });
        // Chat has Ban once off: the switch says why and is not drawn again on this page.
        banOff = true;
        await visit('/?part=1', 390, 'paper', async (p) => {
            await p.evaluate('document.getElementById("gl-one").open = true; document.getElementById("gl-one-ban").click()');
            await h.eventually(async () => assert.deepEqual(await p.evaluate('window.toasts.pop()'), ['Ban once is not on for OpenVibe yet.', 'error']));
            await h.eventually(async () => assert.equal(await p.evaluate('!!document.getElementById("gl-one-ban")'), false));
            assert.equal(await p.evaluate('!!document.getElementById("gl-one-on")'), true, 'One chat stays');
        });
        banOff = false;

        // ── Disconnect: one question first that says what stops; No changes nothing ─────────────────────────────
        await visit('/?part=1', 390, 'vibe', async (p) => {
            await p.evaluate('document.getElementById("gl-one").open = true; window.answer = false; document.querySelector(".gl-one-off").click()');
            await h.eventually(async () => assert.ok(await p.evaluate('window.asked')));
            const [title, words, ok] = await p.evaluate('window.asked');
            assert.deepEqual([title, ok], ['Disconnect Twitch?', 'Disconnect']);
            assert.match(words, /Your places on Twitch stop getting their key from it, and your chat, title and bans no longer reach it\./);
            await p.evaluate('new Promise((r) => setTimeout(r, 50))');
            assert.deepEqual(deleted, [], 'No: nothing asked of OpenRestream');
            // Yes, pressed once signed in as another account (switched in another tab while the question was open): that
            // account keeps its Twitch, and OpenRestream is not asked.
            await p.evaluate('window.asked = null; window.answer = new Promise((r) => { window.sayYes = r; }); document.querySelector(".gl-one-off").click()');
            await h.eventually(async () => assert.equal((await p.evaluate('window.asked'))[0], 'Disconnect Twitch?'));
            signedIn = 902;
            await p.evaluate('window.sayYes(true)');
            await h.eventually(async () => assert.deepEqual(await p.evaluate('window.toasts.pop()'), ['You changed accounts since pressing Disconnect: nothing was changed.', 'error']));
            signedIn = 901;
            assert.deepEqual(deleted, [], 'nothing disconnected on the other account');
            assert.deepEqual(await p.evaluate('[document.querySelector(\'.gl-one-acct[data-platform="twitch"] .gl-one-acct-state\').textContent.startsWith("Connected"), document.querySelector(".gl-one-off").disabled]'),
                [true, false], 'still connected here, and it can be pressed again');
            await p.evaluate('window.answer = true; document.querySelector(".gl-one-off").focus()');
            for (const type of ['keyDown', 'keyUp']) await p.send('Input.dispatchKeyEvent', { type, key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, ...(type === 'keyDown' ? { text: '\r' } : {}) });
            await h.eventually(async () => assert.deepEqual(deleted, ['twitch']));
            await h.eventually(async () => assert.equal(await p.evaluate('document.querySelector(\'.gl-one-acct[data-platform="twitch"] .gl-one-acct-state\').textContent'), 'Not connected'));
            assert.deepEqual(await p.evaluate('[window.toasts.pop(), document.getElementById("gl-one").open, document.activeElement === document.querySelector("#gl-one > summary")]'),
                [['Twitch is disconnected.', 'success'], true, true], 'said, still open, the focus in the part');
            assert.match(await p.evaluate('document.querySelector("#gl-one > summary").innerText'), /1 of 3 connected/);
        });
        // Two Disconnects answered out of order: Twitch's answer, read while Kick was still connected, comes after
        // Kick's. Each account stays as its own answer left it: none connected.
        accounts = accounts.map((a) => (a.platform === 'twitch' ? { ...a, state: 'connected', login: 'moved', can: ['chat', 'video'] } : a));
        deleted.length = 0;
        await visit('/?part=1', 1280, 'paper', async (p) => {
            const row = (platform) => `document.querySelector('.gl-one-acct[data-platform="${platform}"]')`;
            await p.evaluate(`{ const real = window.api; window.twitchIn = new Promise((r) => { window.twitchHeld = r; });
                window.api = async (url, opts) => { const r = await real(url, opts);
                    if (opts && opts.method === 'DELETE' && url.endsWith('/twitch')) { window.twitchHeld(); await new Promise((go) => { window.letTwitch = go; }); }
                    return r; }; }
                window.answer = true; document.getElementById("gl-one").open = true; ${row('twitch')}.querySelector(".gl-one-off").click()`);
            await p.evaluate('window.twitchIn');   // done there, its answer held here
            assert.deepEqual(deleted, ['twitch']);
            assert.match(await p.evaluate('document.querySelector("#gl-one > summary").innerText'), /2 of 3 connected/);
            assert.deepEqual(await p.evaluate(`[${row('twitch')}.querySelector(".gl-one-off").disabled, ${row('kick')}.querySelector(".gl-one-off").disabled]`), [true, false]);
            await p.evaluate(`${row('kick')}.querySelector(".gl-one-off").click()`);
            await h.eventually(async () => assert.equal(await p.evaluate(`${row('kick')}.querySelector(".gl-one-acct-state").textContent`), 'Not connected'));
            assert.equal(await p.evaluate(`${row('twitch')}.querySelector(".gl-one-off").disabled`), true, "drawn again: Twitch's Disconnect still pressed");
            await p.evaluate('window.letTwitch()');
            await h.eventually(async () => assert.equal(await p.evaluate(`${row('twitch')}.querySelector(".gl-one-acct-state").textContent`), 'Not connected'));
            assert.equal(await p.evaluate(`${row('kick')}.querySelector(".gl-one-acct-state").textContent`), 'Not connected', 'the older list does not bring Kick back');
            assert.match(await p.evaluate('document.querySelector("#gl-one > summary").innerText'), /0 of 3 connected/);
            assert.deepEqual(deleted, ['twitch', 'kick']);
        });
        delete chat.ban_once;

        puts.length = 0;
        chat.on = true;
        chat.available = false;
        accounts = null;
        await visit('/?part=1', 390, 'paper', async (p) => assert.equal(await p.evaluate('!!document.getElementById("gl-one")'), false, 'on for them, off on the server: absent'));
        // On at the server, but this person has no accounts part (their restreams still run on Live): nothing it could do, so
        // it is not offered.
        chat.available = true;
        await visit('/?part=1', 390, 'paper', async (p) => assert.equal(await p.evaluate('!!document.getElementById("gl-one")'), false, 'no accounts to write as: absent'));
        chat.available = false;

        // ── Chat's settings: "Keep mine on OpenVibe" ───────────────────────────────────────────────
        const shown = (p) => p.evaluate('[...document.querySelectorAll("[data-keep-mine]")].map((n) => n.getClientRects().length > 0)');
        await visit('/keep', 390, 'paper', async (p) => assert.deepEqual(await shown(p), [false, false], 'Chat has it off: not there'));
        chat.available = true;
        for (const [width, theme] of [[390, 'paper'], [1280, 'vibe']]) {
            await visit('/keep', width, theme, async (p, pic) => {
                assert.deepEqual(await shown(p), [true, true]);
                const kept = await pic('keep');
                assert.match(kept.words, /Keep mine on OpenVibe/);
                assert.equal(kept.sideways, false);
                await p.evaluate('document.querySelector("label[data-keep-mine] input").click()');
                await h.eventually(async () => assert.deepEqual(puts.pop(), { path: '/keep-mine', body: { keep: true } }));
                assert.equal(await p.evaluate('document.querySelector("label[data-keep-mine] input").checked'), true);
            });
            chat.keep_mine = false;
        }
        say(`one-chat-accounts-chrome: ok (${views.length} views off and on, the same tab while off)`);
    } finally {
        await browser.close();
        server.close();
        sink.close();
    }
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
