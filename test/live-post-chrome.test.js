'use strict';
// The Go live panel's Restreams part in Chrome, for a person on OpenRestream, drawn by its own code from the real
// /api/restream routes (OpenRestream: test/helpers/openre-destinations-fake.js and a stand-in of its /api/v1/accounts and
// /api/v1/live-post, OpenRestream #697).
//  - "Post when I go live": absent while OpenRestream has it off (the same tab, pixel for pixel); on: one quiet line
//    until opened, then what is posted and when, Mastodon, Bluesky and Nostr, each off until switched on; a Connect that
//    comes back to this tab (a new tab while live here), a bunker:// address for Nostr, and Disconnect with one question
//    first that says what stops.
//  - A place without a key: with Twitch connected for video the key is optional and the form says why; Kick, connected
//    without video, asks for the key and offers Connect beside it; saved without a key, the card says where it comes from.
// At 390 and 1280 px, light and dark, no sideways scroll, 44 px rows (and inputs and buttons on touch).
// OV_SHOTS=<dir> keeps the pictures. No request leaves this machine.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const h = require('openvibe-shared/browser-harness');

if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) { console.log('live-post-chrome: skipped (no Chrome)'); process.exit(0); }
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
const platformChanged = section(workspace, 'function _wsRestreamPlatformChanged', 'function _wsCopyOverlayUrl');
const part = section(workspace, '/* ── One chat everywhere, and your accounts connected once', null);

(async () => {
    await db.initDb();
    const ore = fake.install();
    const { slotId } = await fake.person();
    await db.run('DELETE FROM platform_connections WHERE user_id = 901');
    await ore.move(slotId);
    await db.run("UPDATE users SET restream_by = 'openre' WHERE id = 901");
    // A second account of the same person's browser, also on OpenRestream.
    await db.run("INSERT INTO users (id, username, display_name, password_hash, role, restream_by) OVERRIDING SYSTEM VALUE VALUES (902, 'other', 'Other', 'x', 'streamer', 'openre')");
    await db.run("INSERT INTO linked_accounts (user_id, service, service_user_id, subject_id) VALUES (902, 'network', '92', 'usr_01J0000000000000000000000U')");

    let accounts = null;
    let places = null;   // OpenRestream's live-post places; null: OPENRE_LIVE_POST off (404)
    let readFails = false;   // the read after a change does not come back (the change is taken all the same)
    const sent = [];
    const notFound = () => Object.assign(new Error('off'), { status: 404, code: 'openre.not_found' });
    client.request = async (method, p, opts = {}) => {
        if (`${method} ${p}` === 'GET /api/v1/accounts') { if (!accounts) throw notFound(); return { accounts }; }
        if (!places) throw notFound();
        if (`${method} ${p}` === 'GET /api/v1/live-post') { if (readFails) throw Object.assign(new Error('away'), { status: 503 }); return { places, recent: [] }; }
        sent.push({ method, path: p, body: opts.body });
        if (method === 'PUT') { const x = places.find((q) => p.endsWith(`/${q.place}`)); Object.assign(x, opts.body); return x; }
        if (method === 'DELETE') { const x = places.find((q) => p.endsWith(`/${q.place}`)); Object.assign(x, { state: 'not_connected', on: false, handle: null }); return { place: x.place, removed: true }; }
        if (p === '/api/v1/live-post/nostr') { Object.assign(places[2], { state: 'connected', handle: 'npub1qy…x9z4' }); return places[2]; }
        throw notFound();
    };

    const express = require('express');
    const app = express();
    app.use(express.json());
    app.use('/api/restream', require('../server/streaming/restream-routes'));
    app.get('/api/chat/one-chat', (_req, res) => res.json({ available: false }));
    const signIns = [];

    const stubs = `
const _wsState = { selectedId: ${slotId} };
const broadcastState = { activeStreamId: null, streams: new Map() };
const currentUser = { id: 901, username: 'moved' };
window.toasts = [];
window.opened = [];
window.open = (u, t) => { window.opened.push([u, t]); return null; };
function toast(m, t) { window.toasts.push([m, t]); }
function _glSyncRestreams() {}
function _wsConnectPlatform() {}
function _wsRenderRestreamConnect() {}
function _wsShowOverlay(o) { document.body.appendChild(o); }
function _wsHideOverlay(o) { o.remove(); }
async function _wsConfirmUnsaved() { return 'discard'; }
function _wsConfirmAction(message, o) { window.asked = [o.title, message, o.okLabel]; return Promise.resolve(window.answer).then((a) => a === true); }
function _glOpenFold(id) { const d = document.getElementById(id); if (d) d.open = true; }
async function _wsLoadOAuthStatus() { return {}; }
function esc(s) { return String(s).replace(/[&<>"']/g, (c) => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c])); }
async function api(url, opts = {}) {
    if (url === '/restream/places') return null;
    const r = await fetch('/api' + url, { method: opts.method || 'GET', headers: { 'content-type': 'application/json', ...(opts.headers || {}) }, body: opts.body ? JSON.stringify(opts.body) : undefined });
    const data = await r.json().catch(() => ({}));
    if (window.holdPut && opts.method === 'PUT') { const held = window.holdPut; window.holdPut = null; window.putAnswered(); await held; }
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
${platformChanged}
${withPart ? part : ''}
${withPart ? 'const _glOneFirst = _glOneDraw; _glOneDraw = function () { return (window.oneDone = _glOneFirst.apply(this, arguments)); };' : ''}
window.drawn = (async () => { await _wsLoadRestreamDests(${slotId}); await window.oneDone; return true; })();
</script></body></html>`;

    const files = { '/style.css': 'css/style.css', '/broadcast.css': 'css/features/broadcast.css' };
    const server = http.createServer((req, res) => {
        if (files[req.url] || req.url === '/kit.css') {
            res.writeHead(200, { 'content-type': 'text/css' });
            return res.end(req.url === '/kit.css' ? fs.readFileSync(path.join(shared, 'kit.css')) : read(files[req.url]));
        }
        const url = new URL(req.url, 'http://localhost');
        if (url.pathname.startsWith('/api/')) return app(req, res);
        if (url.pathname.startsWith('/live-post/')) { signIns.push(url); res.writeHead(200, { 'content-type': 'text/html' }); return res.end('<p>sign in</p>'); }
        const theme = BUILTIN_THEMES.find((t) => t.id === url.searchParams.get('ov-try'));
        if (url.pathname !== '/' || !theme) { res.writeHead(404); return res.end(); }
        const vars = Object.entries(theme.variables).map(([k, v]) => `${k}:${v}`).join(';');
        res.writeHead(200, { 'content-type': 'text/html; charset=UTF-8' }).end(tab(url.searchParams.get('part') === '1')
            .replace('<html>', `<html data-theme="${theme.id}" data-theme-mode="${theme.mode}">`).replace('</head>', `<style>:root{${vars}}</style></head>`));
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
            if (width < 500) await p.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 1 });
            await gotoReady(p, `${origin}${url}${url.includes('?') ? '&' : '?'}ov-try=${theme}`, { timeout: 45000 });
            await h.eventually(async () => assert.equal(await p.evaluate('window.drawn'), true), { timeout: 30000 })
                .catch(async (err) => { throw new Error(`${err.message}; page: ${JSON.stringify(p.state.errors)} ${await p.evaluate('document.body.innerText')}`); });
            const picture = async (name) => {
                await p.evaluate(`document.fonts.ready.then(() => { document.getAnimations().forEach((a) => { try { a.finish(); } catch { a.pause(); } }); document.activeElement && document.activeElement.blur(); })
                    .then(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))))`);
                const { data } = await p.send('Page.captureScreenshot', { format: 'png' });
                const png = Buffer.from(data, 'base64');
                if (shots) fs.writeFileSync(path.join(shots, `${name}-${width}-${theme}.png`), png);
                return { words: await p.evaluate('document.body.innerText'), sideways: await p.evaluate('document.documentElement.scrollWidth > innerWidth'), png };
            };
            return await look(p, picture);
        } finally { await p.close(); await ctx.dispose(); }
    }
    const sizes = (p, sel) => p.evaluate(`[...document.querySelectorAll(${JSON.stringify(sel)})].filter((n) => n.getClientRects().length).map((n) => {
        const r = n.getBoundingClientRect(); return [n.id || n.className || n.tagName, Math.round(r.height), r.left >= 0 && r.right <= innerWidth]; })`);

    try {
        // ── OpenRestream has it off: no row, the same tab as without this part ─────────────────────
        for (const [width, theme] of views) {
            const without = await visit('/', width, theme, (_p, pic) => pic('without'));
            const off = await visit('/?part=1', width, theme, async (p, pic) => {
                assert.equal(await p.evaluate('!!document.getElementById("gl-post")'), false, 'absent, not greyed');
                return pic('off');
            });
            assert.equal(off.words, without.words, `${width} px, ${theme}: the same words`);
            assert.ok(off.png.equals(without.png), `${width} px, ${theme}: the same picture`);
        }

        // ── On there: closed to one line; opened, the three places, everything off ─────────────────
        places = [
            { place: 'mastodon', state: 'connected', handle: '@moved@mastodon.social', on: false, words: null, at_end: 'edit', at_end_choices: ['edit', 'delete', 'keep'],
                connect: { url: `${origin}/live-post/mastodon/connect`, asks: 'server' } },
            { place: 'bluesky', state: 'not_connected', on: false, at_end: 'delete', at_end_choices: ['delete', 'keep'], connect: { url: `${origin}/live-post/bluesky/connect`, asks: 'handle' } },
            { place: 'nostr', state: 'not_connected', on: false, at_end: 'edit', at_end_choices: ['edit', 'delete'], connect: { bunker: 'https://openre.stream/api/v1/live-post/nostr' } },
        ];
        for (const [width, theme] of views) {
            await visit('/?part=1', width, theme, async (p, pic) => {
                const closed = await pic('post-closed');
                assert.match(closed.words, /Post when I go live\s*Off/, 'closed to one line');
                assert.doesNotMatch(closed.words, /Mastodon|Bluesky|Nostr/, 'nothing else while closed');
                const [[, sum]] = await sizes(p, '#gl-post > summary');
                assert.ok(sum >= 44 && sum < 70, `${width} px: one line, a 44 px target (${sum})`);

                await p.evaluate('document.querySelector("#gl-post > summary").click()');
                const open = await pic('post-open');
                assert.equal(open.sideways, false, `${width} px, ${theme}: no sideways scroll`);
                for (const words of ['When a public stream starts, one post goes to each place you switch on: the picture, the title (or your words) and the link to watch.',
                    'Once a stream, never for unlisted or private ones.', 'when the stream ends', 'Post to Mastodon', 'As @moved@mastodon.social', 'Bluesky', 'Nostr']) {
                    assert.ok(open.words.includes(words), `${width} px, ${theme}: "${words}"`);
                }
                assert.doesNotMatch(open.words, /guest/i);
                assert.equal(await p.evaluate('document.getElementById("gl-post-mastodon").checked'), false, 'off until switched on');
                for (const [what, tall, inside] of await sizes(p, '.gl-post-place, #gl-post .ovk-set-row')) assert.ok(tall >= 44 && inside, `${width} px: ${what} is ${tall} px and on screen`);
                const touch = await p.evaluate('matchMedia("(pointer: coarse)").matches');
                assert.equal(touch, width < 500, 'a phone is touch');
                if (touch) for (const [what, tall, inside] of await sizes(p, '#gl-post input.form-input, #gl-post .gl-one-go')) assert.ok(tall >= 44 && inside, `${width} px: ${what} is ${tall} px`);
                const widest = await p.evaluate('Math.max(...[...document.querySelectorAll("#gl-post *")].map((n) => n.getBoundingClientRect().right))');
                assert.ok(widest <= width, `nothing wider than the screen (${widest})`);
                assert.deepEqual(await p.evaluate('[...document.querySelectorAll("#gl-post .gl-post-ask")].map((n) => n.placeholder)'),
                    ['Your handle, like alex.bsky.social', 'bunker:// address from your signer']);
            });
        }

        // ── The switch, the words, the end; Connect comes back to this tab; Nostr's bunker ──────────
        await visit('/?part=1', 390, 'vibe', async (p, pic) => {
            await p.evaluate('document.getElementById("gl-post").open = true; document.getElementById("gl-post-mastodon").click()');
            await h.eventually(async () => assert.deepEqual(sent.pop(), { method: 'PUT', path: '/api/v1/live-post/mastodon', body: { on: true } }));
            await h.eventually(async () => assert.equal(await p.evaluate('!!document.getElementById("gl-post-words-mastodon")'), true, 'on: its words and its end'));
            assert.match(await p.evaluate('document.querySelector("#gl-post > summary").innerText'), /On for Mastodon/);
            assert.equal(await p.evaluate('document.getElementById("gl-post").open'), true, 'stays open');
            assert.deepEqual(await p.evaluate('[...document.querySelectorAll("#gl-post-end-mastodon option")].map((o) => o.textContent)'),
                ['Change it to say the stream ended', 'Take the post away', 'Leave it as it is']);
            await p.evaluate('const w = document.getElementById("gl-post-words-mastodon"); w.value = " I am live! "; w.dispatchEvent(new Event("change"))');
            await h.eventually(async () => assert.deepEqual(sent.pop(), { method: 'PUT', path: '/api/v1/live-post/mastodon', body: { on: true, words: 'I am live!' } }));
            await p.evaluate('const e = document.getElementById("gl-post-end-mastodon"); e.value = "keep"; e.dispatchEvent(new Event("change"))');
            await h.eventually(async () => assert.deepEqual(sent.pop(), { method: 'PUT', path: '/api/v1/live-post/mastodon', body: { on: true, at_end: 'keep' } }));
            const on = await pic('post-on');
            assert.equal(on.sideways, false);

            // Switched off there, but the read after it fails: it stays off on screen, with no "Nothing changed".
            readFails = true;
            const toasts = await p.evaluate('window.toasts.length');
            await p.evaluate('document.getElementById("gl-post-mastodon").click()');
            await h.eventually(async () => assert.deepEqual(sent.pop(), { method: 'PUT', path: '/api/v1/live-post/mastodon', body: { on: false } }));
            await h.eventually(async () => assert.equal(await p.evaluate('!!document.getElementById("gl-post-words-mastodon")'), false, 'off: no words, no end'));
            readFails = false;
            assert.deepEqual(await p.evaluate('[document.getElementById("gl-post-mastodon").checked, document.getElementById("gl-post-mastodon").disabled, window.toasts.length]'),
                [false, false, toasts], 'the switch stays where it was put, and nothing says it failed');
            assert.match(await p.evaluate('document.querySelector("#gl-post > summary").innerText'), /Off/);
            assert.equal(places[0].on, false, 'switched off there');

            // Nostr: the bunker address goes to Live's server, which passes it on; connected, still off.
            await p.evaluate('document.getElementById("gl-post-ask-nostr").value = "bunker://ab12?relay=wss://relay.example&secret=s"; document.querySelector("[data-place=nostr] .gl-one-go").click()');
            await h.eventually(async () => assert.deepEqual(sent.pop(), { method: 'POST', path: '/api/v1/live-post/nostr', body: { bunker: 'bunker://ab12?relay=wss://relay.example&secret=s' } }));
            await h.eventually(async () => assert.equal(await p.evaluate('document.getElementById("gl-post-nostr").checked'), false));
            assert.deepEqual(await p.evaluate('window.toasts.pop()'), ['Nostr is connected. Switch it on to post there.', 'success']);

            // Disconnect: one question first that says what stops; No changes nothing, Yes forgets it there.
            await p.evaluate('window.answer = false; document.querySelector("[data-place=nostr] .gl-one-off").click()');
            await h.eventually(async () => assert.deepEqual(await p.evaluate('window.asked'),
                ['Disconnect Nostr?', 'Nothing more is posted to Nostr when you go live, and OpenVibe signs out there. You can connect it again later.', 'Disconnect']));
            assert.equal(sent.length, 0, 'No: nothing asked of OpenRestream');
            await p.evaluate('window.answer = true; document.querySelector("[data-place=nostr] .gl-one-off").click()');
            await h.eventually(async () => assert.deepEqual(sent.pop(), { method: 'DELETE', path: '/api/v1/live-post/nostr', body: undefined }));
            await h.eventually(async () => assert.equal(await p.evaluate('!!document.getElementById("gl-post-ask-nostr")'), true, 'gone: it can be connected again'));
            assert.deepEqual(await p.evaluate('[window.toasts.pop(), document.activeElement === document.querySelector("#gl-post > summary")]'),
                [['Nostr is disconnected. Also remove OpenVibe from your Nostr signer.', 'success'], true]);

            // Pressed as this account, Yes pressed once signed in as another (accounts switched in another tab): that
            // account keeps its Mastodon, and OpenRestream is not asked.
            sent.length = 0;
            await p.evaluate('window.asked = null; window.answer = new Promise((r) => { window.sayYes = r; }); document.querySelector("[data-place=mastodon] .gl-one-off").click()');
            await h.eventually(async () => assert.equal((await p.evaluate('window.asked'))[0], 'Disconnect Mastodon?'));
            signedIn = 902;
            await p.evaluate('window.sayYes(true)');
            await h.eventually(async () => assert.deepEqual(await p.evaluate('window.toasts.pop()'), ['You changed accounts since pressing Disconnect: nothing was changed.', 'error']));
            signedIn = 901;
            assert.deepEqual(sent, [], 'nothing disconnected on the other account');
            assert.deepEqual(await p.evaluate('[!!document.getElementById("gl-post-mastodon"), document.querySelector("[data-place=mastodon] .gl-one-off").disabled]'), [true, false]);

            // A switch saved just before Disconnect, whose answer comes after it: the place stays disconnected on screen.
            await p.evaluate('window.holdPut = new Promise((r) => { window.letPut = r; }); window.putIn = new Promise((r) => { window.putAnswered = r; }); document.getElementById("gl-post-mastodon").click()');
            await p.evaluate('window.putIn');
            assert.deepEqual(sent.pop(), { method: 'PUT', path: '/api/v1/live-post/mastodon', body: { on: true } });
            await p.evaluate('window.answer = true; document.querySelector("[data-place=mastodon] .gl-one-off").click()');
            await h.eventually(async () => assert.deepEqual(sent.pop(), { method: 'DELETE', path: '/api/v1/live-post/mastodon', body: undefined }));
            await h.eventually(async () => assert.equal(await p.evaluate('!!document.getElementById("gl-post-ask-mastodon")'), true, 'gone'));
            await p.evaluate('window.letPut(); new Promise((r) => setTimeout(r))');   // the held answer, and what it draws
            assert.deepEqual(await p.evaluate('[!!document.getElementById("gl-post-ask-mastodon"), !!document.getElementById("gl-post-mastodon")]'), [true, false],
                'the older answer draws nothing: still disconnected');
            assert.match(await p.evaluate('document.querySelector("#gl-post > summary").innerText'), /Off/);

            // Live here: Connect opens a new tab, so the stream goes on.
            await p.evaluate('broadcastState.streams.set(1, {}); document.getElementById("gl-post-ask-bluesky").value = "alex.bsky.social"; document.querySelector("[data-place=bluesky] .gl-one-go").click()');
            const [[to, target]] = await p.evaluate('window.opened');
            assert.equal(target, '_blank');
            const u = new URL(to);
            assert.deepEqual([u.pathname, u.searchParams.get('handle'), u.searchParams.get('next')], ['/live-post/bluesky/connect', 'alex.bsky.social', `${origin}/broadcast?restreams=post`]);
            // Back from the sign-in: the part is open, and one word.
            await p.evaluate(`history.replaceState(null, '', '/broadcast?restreams=post&connected=bluesky'); document.getElementById("gl-post").open = false; _glOneCameBack()`);
            assert.deepEqual(await p.evaluate('[location.pathname + location.search, document.getElementById("gl-post").open, window.toasts.pop()]'),
                ['/broadcast', true, ['Bluesky is connected. Switch it on to post there.', 'success']]);
        });
        // Not live here: the same tab goes to the sign-in.
        await visit('/?part=1', 1280, 'paper', async (p) => {
            await p.evaluate('document.getElementById("gl-post").open = true; document.getElementById("gl-post-ask-bluesky").value = "alex.bsky.social"; document.querySelector("[data-place=bluesky] .gl-one-go").click()');
            await h.eventually(async () => assert.equal(signIns.length, 1));
            assert.equal(signIns[0].searchParams.get('handle'), 'alex.bsky.social');
        });

        // Two Disconnects answered out of order: Nostr's answer, read while Mastodon was still there, comes after
        // Mastodon's. Each place stays as its own answer left it: both gone.
        Object.assign(places[0], { state: 'connected', handle: '@moved@mastodon.social', on: false });
        Object.assign(places[2], { state: 'connected', handle: 'npub1qy…x9z4', on: false });
        sent.length = 0;
        await visit('/?part=1', 390, 'paper', async (p) => {
            await p.evaluate(`{ const real = window.api; window.nostrIn = new Promise((r) => { window.nostrHeld = r; });
                window.api = async (url, opts) => { const r = await real(url, opts);
                    if (opts && opts.method === 'DELETE' && url.endsWith('/nostr')) { window.nostrHeld(); await new Promise((go) => { window.letNostr = go; }); }
                    return r; }; }
                window.answer = true; document.getElementById("gl-post").open = true; document.querySelector("[data-place=nostr] .gl-one-off").click()`);
            await p.evaluate('window.nostrIn');   // done there, its answer held here
            assert.deepEqual(sent.map((x) => `${x.method} ${x.path}`), ['DELETE /api/v1/live-post/nostr']);
            assert.deepEqual(await p.evaluate('[document.querySelector("[data-place=nostr] .gl-one-off").disabled, document.querySelector("[data-place=mastodon] .gl-one-off").disabled]'), [true, false]);
            await p.evaluate('document.querySelector("[data-place=mastodon] .gl-one-off").click()');
            await h.eventually(async () => assert.equal(await p.evaluate('!!document.getElementById("gl-post-ask-mastodon")'), true, 'Mastodon gone'));
            assert.equal(await p.evaluate('document.querySelector("[data-place=nostr] .gl-one-off").disabled'), true, 'drawn again: Nostr\'s Disconnect still pressed');
            await p.evaluate('window.letNostr()');
            await h.eventually(async () => assert.equal(await p.evaluate('!!document.getElementById("gl-post-ask-nostr")'), true, 'Nostr gone'));
            assert.deepEqual(await p.evaluate('[!!document.getElementById("gl-post-ask-mastodon"), !!document.getElementById("gl-post-mastodon"), document.querySelectorAll("#gl-post .gl-one-off").length]'),
                [true, false, 0], 'the older list does not bring Mastodon back: both disconnected');
            assert.deepEqual(sent.map((x) => `${x.method} ${x.path}`), ['DELETE /api/v1/live-post/nostr', 'DELETE /api/v1/live-post/mastodon']);
        });

        // save-during-other-disconnect: Mastodon switched on while Nostr is disconnected, its answer held until Nostr's
        // Disconnect has answered; then the other way round, Mastodon's answer first, Nostr's held. Each place takes only
        // its own answer: Mastodon on, Nostr gone, both times. (The same place's Disconnect still wins: above.)
        for (const putFirst of [false, true]) {
            Object.assign(places[0], { state: 'connected', handle: '@moved@mastodon.social', on: false });
            Object.assign(places[2], { state: 'connected', handle: 'npub1qy…x9z4', on: false });
            sent.length = 0;
            await visit('/?part=1', 390, 'paper', async (p) => {
                await p.evaluate('window.answer = true; document.getElementById("gl-post").open = true');
                if (!putFirst) {
                    await p.evaluate('window.holdPut = new Promise((r) => { window.letPut = r; }); window.putIn = new Promise((r) => { window.putAnswered = r; }); document.getElementById("gl-post-mastodon").click()');
                    await p.evaluate('window.putIn');   // switched on there, its answer held here
                    await p.evaluate('document.querySelector("[data-place=nostr] .gl-one-off").click()');
                    await h.eventually(async () => assert.equal(await p.evaluate('!!document.getElementById("gl-post-ask-nostr")'), true, 'Nostr gone'));
                    await p.evaluate('window.letPut()');
                } else {
                    await p.evaluate(`{ const real = window.api; window.nostrIn = new Promise((r) => { window.nostrHeld = r; });
                        window.api = async (url, opts) => { const r = await real(url, opts);
                            if (opts && opts.method === 'DELETE' && url.endsWith('/nostr')) { window.nostrHeld(); await new Promise((go) => { window.letNostr = go; }); }
                            return r; }; }
                        document.querySelector("[data-place=nostr] .gl-one-off").click()`);
                    await p.evaluate('window.nostrIn');   // gone there, its answer held here
                    await p.evaluate('document.getElementById("gl-post-mastodon").click()');
                    await h.eventually(async () => assert.equal(await p.evaluate('!!document.getElementById("gl-post-words-mastodon")'), true, 'Mastodon on'));
                    assert.equal(await p.evaluate('document.querySelector("[data-place=nostr] .gl-one-off").disabled'), true, 'Nostr\'s Disconnect still pressed');
                    await p.evaluate('window.letNostr()');
                    await h.eventually(async () => assert.equal(await p.evaluate('!!document.getElementById("gl-post-ask-nostr")'), true, 'Nostr gone'));
                }
                await h.eventually(async () => assert.deepEqual(await p.evaluate(`[document.getElementById("gl-post-mastodon")?.checked,
                    !!document.getElementById("gl-post-words-mastodon"), !!document.getElementById("gl-post-ask-nostr"), !!document.getElementById("gl-post-nostr")]`),
                [true, true, true, false], `${putFirst ? 'Mastodon answered first' : 'Nostr answered first'}: Mastodon on, Nostr gone`));
                assert.match(await p.evaluate('document.querySelector("#gl-post > summary").innerText'), /On for Mastodon/);
                assert.deepEqual(sent.map((x) => `${x.method} ${x.path}`), putFirst
                    ? ['DELETE /api/v1/live-post/nostr', 'PUT /api/v1/live-post/mastodon'] : ['PUT /api/v1/live-post/mastodon', 'DELETE /api/v1/live-post/nostr']);
                assert.deepEqual([places[0].on, places[2].state], [true, 'not_connected'], 'as stored there');
            });
        }

        // ── A place without a key ─────────────────────────────────────────────────────────────────
        accounts = [
            { platform: 'twitch', state: 'connected', login: 'moved', can: ['chat', 'video'], connect_url: 'https://openre.stream/accounts/twitch/connect' },
            { platform: 'kick', state: 'connected', login: 'moved', can: ['chat'], connect_url: 'https://openre.stream/accounts/kick/connect' },
        ];
        for (const [width, theme] of views) {
            await visit('/?part=1', width, theme, async (p, pic) => {
                await p.evaluate('_wsAddRestreamDest()');
                const key = () => p.evaluate(`[document.getElementById("ws-rs-stream-key").placeholder, document.querySelector(".ws-rs-key-by")?.innerText || null,
                    document.getElementById("ws-rs-save").disabled]`);
                assert.deepEqual(await key(), ['Optional', 'The key comes from your Twitch account by itself. Paste one only to use another.', false], 'Twitch connected: no key needed');
                const form = await pic('key-optional');
                assert.equal(form.sideways, false);
                await p.evaluate('document.querySelector("[data-restream-platform=kick]").click()');
                const [holder, line, disabled] = await key();
                assert.deepEqual([holder, line.replace(/\s+/g, ' ').trim(), disabled], ['Paste stream key', 'Or connect Kick, and the key comes by itself. Connect', true], 'Kick without video: the key, or Connect');
                const go = new URL(await p.evaluate('document.querySelector(".ws-rs-key-by a").href'));
                assert.equal(`${go.origin}${go.pathname}`, 'https://openre.stream/accounts/kick/connect');
                assert.equal(go.searchParams.get('next'), `${origin}/broadcast?restreams=accounts`);
                if (width < 500) for (const [what, tall] of await sizes(p, '.ws-rs-key-by a')) assert.ok(tall >= 44, `${what} is ${tall} px`);
                await p.evaluate('document.querySelector("[data-restream-platform=custom]").click()');
                assert.equal((await key())[1], null, 'any other place: as before');
                await p.evaluate('document.querySelector(".bc-restream-overlay").remove()');
            });
        }
        // Saved without a key: made there with none, and the card says where it comes from.
        await visit('/?part=1', 390, 'paper', async (p, pic) => {
            await p.evaluate('_wsAddRestreamDest(); document.getElementById("ws-rs-name").value = "Twitch two"; document.getElementById("ws-rs-save").click()');
            await h.eventually(async () => assert.match(await p.evaluate('document.getElementById("bc-ws-restream-list").innerText'),
                /The key comes from your Twitch account by itself when you go live\./));
            const made = ore.calls.filter((c) => c.add).pop();
            assert.deepEqual([made.body.name, 'stream_key' in made.body], ['Twitch two', false]);
            assert.equal((await pic('keyless-card')).sideways, false);
        });
        // Its account needs connecting again: the place is still renamed and turned off without its key (empty keeps it so).
        accounts = [{ ...accounts[0], state: 'connect_again', can: [] }, accounts[1]];
        await visit('/?part=1', 390, 'paper', async (p) => {
            await p.evaluate('_wsEditRestreamDest(_wsRestreamDests.find((d) => d.name === "Twitch two").id)');
            assert.deepEqual(await p.evaluate(`[document.getElementById("ws-rs-stream-key").value, document.getElementById("ws-rs-stream-key").placeholder,
                document.querySelector(".ws-rs-key-by")?.innerText.replace(/\\s+/g, " ").trim(), document.getElementById("ws-rs-save").disabled]`),
            ['', 'No key saved — leave blank to keep it so', 'Or connect Twitch, and the key comes by itself. Connect again', false], 'Save without a key');
            await p.evaluate(`const n = document.getElementById("ws-rs-name"); n.value = "Twitch renamed"; n.dispatchEvent(new Event("input", { bubbles: true }));
                document.getElementById("ws-rs-enabled").click(); document.getElementById("ws-rs-save").click()`);
            await h.eventually(async () => {
                const u = ore.calls.filter((c) => c.update).pop();
                assert.ok(u && u.body.name === 'Twitch renamed' && u.body.enabled === false, JSON.stringify(u));
                assert.equal('stream_key' in u.body, false, 'no key sent: none is kept');
            });
            await h.eventually(async () => assert.match(await p.evaluate('document.getElementById("bc-ws-restream-list").innerText'), /Twitch renamed/));
        });
        say(`live-post-chrome: ok (${views.length} views off and on)`);
    } finally {
        await browser.close();
        server.close();
        sink.close();
    }
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
