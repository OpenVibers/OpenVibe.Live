'use strict';
// One title everywhere in the Go live panel's Restreams part, in Chrome, drawn by its own code from the real
// /api/restream routes (OpenRestream faked: its accounts, its switch, its channel-info answer). Off there: no switch.
// On: the switch beside the accounts, off to begin with; switched on, it says "One title on" in the closed line, and
// what each platform said about the last title: set, or "Connect again" with the link that asks for the channel right
// and comes back to this tab. Unsure of a category: that platform's own 5 under its row, and the one pressed goes
// there alone (category_ids). At 390 and 1280 px, light and dark, no sideways scroll, 44 px rows, links and choices.
// OV_SHOTS=<dir> keeps the pictures. No request leaves this machine.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const h = require('openvibe-shared/browser-harness');

if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) { console.log('one-title-chrome: skipped (no Chrome)'); process.exit(0); }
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
const oneTitle = require('../server/openre/one-title');

const root = path.join(__dirname, '..', 'public');
const read = (name) => fs.readFileSync(path.join(root, name), 'utf8');
const workspace = read('js/broadcast-workspace.js');
const sheet = workspace.slice(workspace.indexOf('const _wsRestreamPlatforms'), workspace.indexOf('// ── Per-platform OAuth'));
const part = workspace.slice(workspace.indexOf('/* ── One chat everywhere, and your accounts connected once'));
assert.ok(sheet.length > 1000 && part.length > 1000);

(async () => {
    await db.initDb();
    const ore = fake.install();
    const { slotId } = await fake.person();
    await db.run('DELETE FROM platform_connections WHERE user_id = 901');
    await ore.move(slotId);
    await db.run("UPDATE users SET restream_by = 'openre' WHERE id = 901");

    let open = false;
    const accounts = [
        { platform: 'twitch', state: 'connected', login: 'moved', can: ['video', 'channel'], connect_url: 'https://openre.stream/accounts/twitch/connect' },
        { platform: 'kick', state: 'connected', login: 'moved', can: ['video'], connect_url: 'https://openre.stream/accounts/kick/connect' },
    ];
    const answer = { platforms: [
        { platform: 'twitch', name: 'Twitch', state: 'set', message: 'Twitch has the new title and category.' },
        { platform: 'kick', name: 'Kick', state: 'no_right', message: 'Kick is connected without the right to change the channel. Connect Kick again and allow it.',
            connect_url: 'https://openre.stream/accounts/kick/connect?for=channel' },
    ] };
    const puts = [];
    client.request = async (method, p, opts = {}) => {
        if (`${method} ${p}` === 'GET /api/v1/accounts') return { accounts };
        if (`${method} ${p}` === 'GET /api/v1/categories?q=') {
            if (!open) throw Object.assign(new Error('off'), { status: 404, code: 'openre.not_found' });
            return { categories: [] };
        }
        assert.match(`${method} ${p}`, /^PUT \/api\/v1\/streams\/[^/]+\/channel-info$/);
        puts.push(opts.body);
        return answer;
    };

    const express = require('express');
    const app = express();
    app.use(express.json());
    app.use('/api/restream', require('../server/streaming/restream-routes'));
    app.get('/api/chat/one-chat', (_req, res) => res.json({ available: false }));

    const stubs = `
const _wsState = { selectedId: ${slotId} };
const broadcastState = { activeStreamId: null, streams: new Map() };
const currentUser = { id: 901, username: 'moved' };
window.toasts = [];
function toast(m, t) { window.toasts.push([m, t]); }
function _glSyncRestreams() {}
function _wsConnectPlatform() {}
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
    const page = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<link rel="stylesheet" href="/style.css"><link rel="stylesheet" href="/kit.css"><link rel="stylesheet" href="/broadcast.css"></head><body>
<details class="gl-fold" id="bc-ws-restream-details" open><summary>Restreams</summary><div class="bc-ws-slot-settings-inner">
<div id="bc-ws-restream-list" class="bc-ws-restream-list"></div>
<button id="ws-add-restream-destination" class="btn btn-small btn-outline" style="margin-top:8px">Add Destination</button>
</div></details>
<script>${stubs}</script><script>
${sheet}
${part}
const _glOneFirst = _glOneDraw; _glOneDraw = function () { return (window.oneDone = _glOneFirst.apply(this, arguments)); };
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
        const theme = BUILTIN_THEMES.find((t) => t.id === url.searchParams.get('ov-try'));
        if (url.pathname !== '/' || !theme) { res.writeHead(404); return res.end(); }
        const vars = Object.entries(theme.variables).map(([k, v]) => `${k}:${v}`).join(';');
        res.writeHead(200, { 'content-type': 'text/html; charset=UTF-8' }).end(page.replace('<html>', `<html data-theme="${theme.id}" data-theme-mode="${theme.mode}">`)
            .replace('</head>', `<style>:root{${vars}}</style></head>`));
    });
    const sink = http.createServer((_req, res) => { res.writeHead(404); res.end(); });
    sink.on('connect', (_req, socket) => socket.destroy());
    const listen = (s) => new Promise((r) => s.listen(0, '127.0.0.1', r));
    await Promise.all([listen(server), listen(sink)]);
    const origin = `http://127.0.0.1:${server.address().port}`;
    const browser = await h.launch({ args: ['--proxy-server=http://127.0.0.1:' + sink.address().port] });
    const shots = process.env.OV_SHOTS || null;

    async function visit(width, theme, look) {
        const ctx = await browser.newContext();
        const p = await h.openPage(browser, ctx, { width, height: 1600 });
        try {
            await gotoReady(p, `${origin}/?ov-try=${theme}`, { timeout: 45000 });
            await h.eventually(async () => assert.equal(await p.evaluate('window.drawn'), true), { timeout: 30000 })
                .catch(async (err) => { throw new Error(`${err.message}; page: ${JSON.stringify(p.state.errors)}`); });
            const picture = async (name) => {
                if (shots) fs.writeFileSync(path.join(shots, `one-title-${name}-${width}-${theme}.png`), Buffer.from((await p.send('Page.captureScreenshot', { format: 'png' })).data, 'base64'));
                return { words: await p.evaluate('document.body.innerText'), sideways: await p.evaluate('document.documentElement.scrollWidth > innerWidth') };
            };
            return await look(p, picture);
        } finally { await p.close(); await ctx.dispose(); }
    }
    const views = [[390, 'paper'], [390, 'vibe'], [1280, 'paper'], [1280, 'vibe']];

    try {
        // ── Off on OpenRestream: the accounts, no switch ─────────────────────────────────────────────
        await visit(390, 'paper', async (p) => {
            await p.evaluate('document.getElementById("gl-one").open = true');
            assert.equal(await p.evaluate('!!document.getElementById("gl-one-title-on")'), false, 'off there: no switch');
        });

        // ── On there: the switch, off to begin with; switched on from the page ───────────────────────
        open = true;
        oneTitle._reset();
        await visit(390, 'vibe', async (p, pic) => {
            await p.evaluate('document.getElementById("gl-one").open = true');
            const shown = await pic('off');
            assert.match(shown.words, /One title everywhere/);
            assert.ok(shown.words.includes('The title and category you set here also go to Twitch and Kick, just as you wrote them. Keep title rests there while this is on.'));
            assert.equal(await p.evaluate('document.getElementById("gl-one-title-on").checked'), false, 'off to begin with');
            await p.evaluate('document.getElementById("gl-one-title-on").click()');
            await h.eventually(async () => assert.match(await p.evaluate('document.querySelector("#gl-one > summary").innerText'), /One title on/));
            assert.equal(await p.evaluate('document.getElementById("gl-one").open'), true, 'stays open');
            assert.equal(await p.evaluate('document.activeElement && document.activeElement.id'), 'gl-one-title-on', 'focus stays on the switch');
        });
        assert.equal((await db.get('SELECT one_title FROM users WHERE id = 901')).one_title, true);

        // A title change (as the slot's save makes one): one call, then the panel says what each platform did.
        const slot = await db.getManagedStreamById(slotId);
        await oneTitle.send(slot, { title: 'Speedrun night', category: 'Minecraft' }, { by: 901 });
        assert.deepEqual(puts, [{ title: 'Speedrun night', category: 'Minecraft' }]);

        for (const [width, theme] of views) {
            await visit(width, theme, async (p, pic) => {
                const closed = await pic('closed');
                assert.match(closed.words, /Your accounts\s*2 of 2 connected · One title on/, 'one quiet line while closed');
                await p.evaluate('document.getElementById("gl-one").open = true');
                const opened = await pic('open');
                assert.equal(opened.sideways, false, `${width} px, ${theme}: no sideways scroll`);
                for (const words of ['Twitch has the new title and category.', answer.platforms[1].message, 'Connect again']) {
                    assert.ok(opened.words.includes(words), `${width} px, ${theme}: "${words}"`);
                }
                assert.doesNotMatch(opened.words, /guest/i);
                const rows = await p.evaluate(`[...document.querySelectorAll('.gl-one-said-row, .gl-one-said-go, #gl-one-title-on')].map((n) => {
                    const box = n.id ? n.closest('.ovk-set-row') : n; const r = box.getBoundingClientRect(); return [n.className || n.id, Math.round(r.height), r.left >= 0 && r.right <= innerWidth]; })`);
                assert.equal(rows.length, 4);
                for (const [what, tall, inside] of rows) assert.ok(tall >= 44 && inside, `${width} px: ${what} is ${tall} px and on screen`);
                const link = new URL(await p.evaluate('document.querySelector(".gl-one-said-go").getAttribute("href")'));
                assert.equal(`${link.origin}${link.pathname}`, 'https://openre.stream/accounts/kick/connect');
                assert.equal(link.searchParams.get('for'), 'video,channel', 'asks for the right to change the channel');
                assert.equal(link.searchParams.get('next'), `${origin}/broadcast?restreams=accounts`, 'comes back to this tab');
            });
        }

        // ── Unsure of the category: that platform's own 5 under its row, 44 px each; one press sends it there alone ──
        const kickWas = answer.platforms[1];
        answer.platforms = [
            { platform: 'twitch', name: 'Twitch', state: 'unsure', message: 'Twitch has no category called "Mincraft". Pick one of its own; nothing changed there.',
                unsure: { asked: 'Mincraft', choices: [{ id: '27471', name: 'Minecraft' }, { id: '1', name: 'Minecraft Dungeons: a very long name that has to wrap on a phone' },
                    { id: '2', name: 'Minecraft Legends' }, { id: '3', name: 'Minecraft Story Mode' }, { id: '4', name: 'Mine' }] } },
            kickWas,
        ];
        await oneTitle.send(slot, { category: 'Mincraft' }, { by: 901 });
        assert.deepEqual(puts[1], { category: 'Mincraft' });
        for (const [width, theme] of views) {
            await visit(width, theme, async (p, pic) => {
                await p.evaluate('document.getElementById("gl-one").open = true');
                const shown = await pic('unsure');
                assert.equal(shown.sideways, false, `${width} px, ${theme}: no sideways scroll`);
                const picks = await p.evaluate(`[...document.querySelectorAll('.gl-one-said-row[data-platform="twitch"] .gl-one-pick-btn')].map((n) => {
                    const r = n.getBoundingClientRect(); return [n.textContent, Math.round(r.height), r.left >= 0 && r.right <= innerWidth]; })`);
                assert.deepEqual(picks.map((x) => x[0]), answer.platforms[0].unsure.choices.map((c) => c.name), 'its own five, in its order');
                for (const [what, tall, inside] of picks) assert.ok(tall >= 44 && inside, `${width} px: "${what}" is ${tall} px and on screen`);
                assert.equal(await p.evaluate('document.querySelectorAll(\'.gl-one-said-row[data-platform="kick"] .gl-one-pick-btn\').length'), 0, 'none where it was not unsure');
            });
        }
        answer.platforms = [{ platform: 'twitch', name: 'Twitch', state: 'set', message: 'Twitch has the new category.' },
            { platform: 'kick', name: 'Kick', state: 'unchanged', message: 'Nothing to change on Kick.' }];
        await visit(390, 'paper', async (p, pic) => {
            await p.evaluate('document.getElementById("gl-one").open = true; document.querySelector(\'[aria-label="Use Minecraft on Twitch"]\').click()');
            await h.eventually(async () => assert.equal(await p.evaluate('document.querySelectorAll(".gl-one-pick-btn").length'), 0));
            const shown = await pic('picked');
            assert.ok(shown.words.includes('Twitch has the category Minecraft.'), 'its row says what it has now');
            assert.ok(shown.words.includes(kickWas.message), 'Kick\'s row as it was');
            assert.equal(await p.evaluate('document.activeElement && document.activeElement.dataset.platform'), 'twitch', 'focus on its row');
        });
        assert.deepEqual(puts[2], { category_ids: { twitch: '27471' } }, 'the picked id, for Twitch alone');
        answer.platforms = [answer.platforms[0], kickWas];

        // Switched off again from the page: no answers shown, the closed line says nothing of it. held-title-save: the save
        // is held before it is sent and the whole part is read again meanwhile (as a failed One chat save or coming back to
        // the tab does): the switch stays shown as pressed and not pressable, and the save's answer still draws.
        await visit(1280, 'paper', async (p) => {
            await p.evaluate(`{ const real = window.api;
                window.api = async (url, opts) => { if (url === '/restream/one-title' && opts && opts.method === 'PUT') await new Promise((go) => { window.letGo = go; }); return real(url, opts); }; }
                document.getElementById("gl-one").open = true; document.getElementById("gl-one-title-on").click()`);
            await h.eventually(async () => assert.equal(await p.evaluate('typeof window.letGo'), 'function'));
            await p.evaluate('_glOneDraw(); window.oneDone');
            assert.deepEqual(await p.evaluate('[document.getElementById("gl-one-title-on").checked, document.getElementById("gl-one-title-on").disabled]'),
                [false, true], 'Off still being saved: shown as pressed, the read meanwhile does not draw it back on');
            await p.evaluate('window.letGo()');
            await h.eventually(async () => assert.doesNotMatch(await p.evaluate('document.querySelector("#gl-one > summary").innerText'), /One title/));
            assert.deepEqual(await p.evaluate('[document.getElementById("gl-one-title-on").checked, document.getElementById("gl-one-title-on").disabled]'), [false, false]);
            assert.equal(await p.evaluate('document.querySelectorAll(".gl-one-said-row").length'), 0);
        });
        assert.equal((await db.get('SELECT one_title FROM users WHERE id = 901')).one_title, false);
        say(`one-title-chrome: ok (${views.length} views)`);
    } finally {
        await browser.close();
        server.close();
        sink.close();
    }
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
