'use strict';
// Captions on each place, in the Restream tab, in Chrome (public/js/restream-captions.js): the studio's list and its
// edit form drawn by their own code from the real /api/restream routes, with OpenRestream's captions on
// (test/helpers/openre-destinations-fake.js). Each card says whether your words go there; the form has the shared
// switch (off), what it does, the language, and for YouTube only the caption address. Turning the switch moves
// nothing on the sheet; saving sends them, the card says so, and the address is never shown again. At 390 and 1280 px,
// light and dark, with no sideways scroll and a 44 px switch row. No request leaves this machine.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const h = require('openvibe-shared/browser-harness');

if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) { console.log('restream-captions-chrome: skipped (no Chrome)'); process.exit(0); }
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

const root = path.join(__dirname, '..', 'public');
const read = (name) => fs.readFileSync(path.join(root, name), 'utf8');
const workspace = read('js/broadcast-workspace.js');
const start = workspace.indexOf('const _wsRestreamPlatforms'), end = workspace.indexOf('// ── Per-platform OAuth', start);
assert.ok(start >= 0 && end > start, 'the Restream sheet\'s code');
const sheet = workspace.slice(start, end);
const ADDRESS = 'https://upload.youtube.com/closedcaption?cid=abcd-efgh-ijkl-mnop';

(async () => {
    await db.initDb();
    const ore = fake.install({ captions: true });
    const { slotId, ids } = await fake.person();
    await ore.move(slotId);
    await db.run("UPDATE users SET restream_by = 'openre' WHERE id = 901");
    const there = (platform, name) => [...ore.dests.values()].find((d) => d.platform === platform && d.name === name);

    const express = require('express');
    const app = express();
    app.use(express.json());
    app.use('/api/restream', require('../server/streaming/restream-routes'));
    const page = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<link rel="stylesheet" href="/style.css"><link rel="stylesheet" href="/broadcast.css"><link rel="stylesheet" href="/ov-forms.css"></head><body>
<div id="bc-ws-restream-list"></div>
<script>
const _wsState = { selectedId: ${slotId} };
function _glSyncRestreams() {}
function toast() {}
async function _wsLoadOAuthStatus() { return {}; }
function _wsRestreamPlatformChanged() {}
function _wsRenderRestreamConnect() {}
function _wsShowOverlay(o) { document.body.appendChild(o); }
function _wsHideOverlay(o) { o.remove(); }
async function _wsConfirmUnsaved() { return 'discard'; }
function esc(s) { return String(s).replace(/[&<>"']/g, (c) => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c])); }
window.sent = [];
async function api(url, opts) {
    if (url === '/restream/places') return null;
    const method = (opts && opts.method) || 'GET';
    if (method !== 'GET') window.sent.push(opts.body);
    const r = await fetch('/api' + url, { method, headers: { 'content-type': 'application/json' }, body: opts && opts.body ? JSON.stringify(opts.body) : undefined });
    const body = await r.json();
    if (!r.ok) throw new Error(body.error);
    return body;
}
</script><script src="/captions.js"></script><script>
${sheet}
window.drawn = _wsLoadRestreamDests(${slotId}).then(() => true);
</script></body></html>`;
    const files = { '/style.css': 'css/style.css', '/broadcast.css': 'css/features/broadcast.css', '/captions.js': 'js/restream-captions.js' };
    const server = http.createServer((req, res) => {
        if (req.url === '/ov-forms.css') { res.writeHead(200, { 'content-type': 'text/css' }); return res.end(fs.readFileSync(path.join(shared, 'ov-forms.css'))); }
        if (files[req.url]) {
            res.writeHead(200, { 'content-type': req.url.endsWith('css') ? 'text/css' : 'application/javascript' });
            return res.end(read(files[req.url]));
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
    const browser = await h.launch({ args: ['--proxy-server=http://127.0.0.1:' + sink.address().port] });

    const rect = (sel) => `(() => { const r = document.querySelector(${JSON.stringify(sel)}).getBoundingClientRect(); return [Math.round(r.top), Math.round(r.height), Math.round(r.width)]; })()`;
    const lineOf = (id) => `document.querySelector('[data-restreamid="${id}"] .bc-ws-restream-captions')?.textContent || null`;
    const views = [[390, 'paper'], [390, 'vibe'], [1280, 'paper'], [1280, 'vibe']];
    try {
        for (const [width, theme] of views) {
            // Every view starts from the same places: Twitch on in Spanish, the others off.
            for (const d of ore.dests.values()) Object.assign(d, { captions: false, captions_lang: null, captions_url: null });
            Object.assign(there('twitch', 'Twitch'), { captions: true, captions_lang: 'es' });
            const where = `${width} px, ${theme}`;
            const ctx = await browser.newContext();
            const p = await h.openPage(browser, ctx, { width, height: 1400 });
            await p.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
            await gotoReady(p, `http://127.0.0.1:${server.address().port}/?ov-try=${theme}`, { timeout: 45000 });
            await h.eventually(async () => assert.equal(await p.evaluate('window.drawn.then(() => document.querySelectorAll(".bc-ws-restream-captions").length)'), 6), { timeout: 30000 })
                .catch(async (err) => { throw new Error(`${where}: ${err.message}; page: ${JSON.stringify(p.state.errors)} ${await p.evaluate('document.body.innerText')}`); });
            assert.equal(await p.evaluate(lineOf(ids.twitch)), 'Captions: on, in Spanish', `${where}: the card says where the words go`);
            assert.equal(await p.evaluate(lineOf(ids.kick)), 'Captions: off');
            assert.equal(await p.evaluate('document.documentElement.scrollWidth > innerWidth'), false, `${where}: no sideways scroll`);

            // YouTube's form: the switch off, the line, the language, the address.
            await p.evaluate(`document.querySelector('[data-restreamid="${ids.youtube}"] button[title="Edit"]').click()`);
            await h.eventually(async () => assert.equal(await p.evaluate('!!document.getElementById("ws-rs-captions")'), true), { timeout: 10000 });
            const form = await p.evaluate(`(() => {
                const sw = document.getElementById('ws-rs-captions');
                return { role: sw.getAttribute('role'), checked: sw.checked, look: getComputedStyle(sw).appearance, row: sw.closest('label').getBoundingClientRect().height,
                    words: document.getElementById('ws-rs-captions-part').innerText, lang: document.getElementById('ws-rs-captions-lang').value,
                    address: getComputedStyle(document.getElementById('ws-rs-captions-url').closest('.form-group')).display,
                    sideways: document.querySelector('.bc-restream-sheet').scrollWidth > document.querySelector('.bc-restream-sheet').clientWidth };
            })()`);
            assert.deepEqual([form.role, form.checked, form.look, form.lang], ['switch', false, 'none', 'en'], `${where}: the shared switch, off, in the channel's language`);
            assert.ok(form.row >= 44, `${where}: the switch row is a 44 px target (${form.row})`);
            assert.match(form.words, /Captions\s+Your words show under the video there, for people who switch captions on\./);
            assert.match(form.words, /Kept sealed and never shown again/);
            assert.notEqual(form.address, 'none', `${where}: YouTube has the caption address`);
            assert.equal(form.sideways, false, `${where}: the sheet has no sideways scroll`);

            // Turning it on moves nothing on the sheet.
            const before = await p.evaluate(`[${rect('#ws-rs-captions-part')}, ${rect('#ws-rs-save')}]`);
            await p.evaluate('document.getElementById("ws-rs-captions").click()');
            const after = await p.evaluate(`[${rect('#ws-rs-captions-part')}, ${rect('#ws-rs-save')}]`);
            assert.deepEqual(after, before, `${where}: no layout jump when the switch turns`);

            await p.evaluate(`(() => { const a = document.getElementById('ws-rs-captions-url'); a.value = ${JSON.stringify(ADDRESS)}; a.dispatchEvent(new Event('input', { bubbles: true })); document.getElementById('ws-rs-save').click(); })()`);
            await h.eventually(async () => assert.equal(await p.evaluate('!!document.getElementById("ws-rs-captions")'), false), { timeout: 10000 });
            const body = (await p.evaluate('window.sent')).pop();
            assert.deepEqual([body.captions, body.captions_lang, body.captions_url], [true, 'en', ADDRESS], `${where}: saved with the switch, the language and the address`);
            assert.equal(await p.evaluate(lineOf(ids.youtube)), 'Captions: on, in English', `${where}: the card says it at once`);
            assert.equal(there('youtube', 'Moved on YouTube').captions_url, ADDRESS);

            // Again: the address is not shown; Twitch's form has none.
            await p.evaluate(`document.querySelector('[data-restreamid="${ids.youtube}"] button[title="Edit"]').click()`);
            await h.eventually(async () => assert.equal(await p.evaluate('!!document.getElementById("ws-rs-captions")'), true), { timeout: 10000 });
            assert.deepEqual(await p.evaluate(`[document.getElementById('ws-rs-captions').checked, document.getElementById('ws-rs-captions-url').value,
                document.getElementById('ws-rs-captions-url').placeholder, !!document.getElementById('ws-rs-captions-url-clear'), document.body.innerHTML.includes('closedcaption')]`),
            [true, '', 'Saved. Leave blank to keep it', true, false], `${where}: the saved address is never shown again`);
            await p.evaluate('document.getElementById("ws-rs-cancel").click()');
            await p.evaluate(`document.querySelector('[data-restreamid="${ids.twitch}"] button[title="Edit"]').click()`);
            await h.eventually(async () => assert.equal(await p.evaluate('!!document.getElementById("ws-rs-captions")'), true), { timeout: 10000 });
            assert.deepEqual(await p.evaluate(`[document.getElementById('ws-rs-captions').checked, document.getElementById('ws-rs-captions-lang').value,
                getComputedStyle(document.getElementById('ws-rs-captions-url').closest('.form-group')).display]`), [true, 'es', 'none'], `${where}: Twitch: on in Spanish, no address`);
            assert.deepEqual((p.state.errors || []).filter((e) => !/favicon/.test(e.url || '')), [], `${where}: no page errors`);
            await p.close();
            await ctx.dispose();
        }

        // Added with captions off: the language and the address chosen for it are kept, the switch stays off, and its
        // form says so when opened again (docs/restreaming.md, "Saved there").
        {
            for (const d of ore.dests.values()) Object.assign(d, { captions: false, captions_lang: null, captions_url: null });
            const ctx = await browser.newContext();
            const p = await h.openPage(browser, ctx, { width: 390, height: 1400 });
            await gotoReady(p, `http://127.0.0.1:${server.address().port}/?ov-try=paper`, { timeout: 45000 });
            await h.eventually(async () => assert.equal(await p.evaluate('window.drawn.then(() => document.querySelectorAll(".bc-ws-restream-captions").length)'), 6), { timeout: 30000 });
            await p.evaluate('_wsAddRestreamDest()');
            await h.eventually(async () => assert.equal(await p.evaluate('!!document.getElementById("ws-rs-captions")'), true), { timeout: 10000 });
            await p.evaluate(`(() => {
                document.querySelector('[data-restream-platform="youtube"]').click();
                const put = (id, v) => { const f = document.getElementById(id); f.value = v; f.dispatchEvent(new Event('input', { bubbles: true })); };
                put('ws-rs-name', 'Added YouTube');
                put('ws-rs-server-url', 'rtmp://a.rtmp.youtube.com/live2');
                put('ws-rs-stream-key', 'yt-added-key');
                const lang = document.getElementById('ws-rs-captions-lang'); lang.value = 'es'; lang.dispatchEvent(new Event('change', { bubbles: true }));
                put('ws-rs-captions-url', ${JSON.stringify(ADDRESS)});
                document.getElementById('ws-rs-captions').click();
                document.getElementById('ws-rs-captions').click();
                document.getElementById('ws-rs-save').click();
            })()`);
            await h.eventually(async () => assert.equal(await p.evaluate('!!document.getElementById("ws-rs-captions")'), false), { timeout: 10000 });
            const body = (await p.evaluate('window.sent')).pop();
            assert.deepEqual([body.platform, body.captions, body.captions_lang, body.captions_url], ['youtube', false, 'es', ADDRESS], 'add, off: the form sends both');
            const added = there('youtube', 'Added YouTube');
            assert.deepEqual([added.captions, added.captions_lang, added.captions_url], [false, 'es', ADDRESS], 'add, off: OpenRestream keeps the language and the address');
            const id = await p.evaluate('_wsRestreamDests.find((d) => d.name === "Added YouTube").id');
            assert.equal(await p.evaluate(lineOf(id)), 'Captions: off', 'its card says off');
            await p.evaluate(`document.querySelector('[data-restreamid="${id}"] button[title="Edit"]').click()`);
            await h.eventually(async () => assert.equal(await p.evaluate('!!document.getElementById("ws-rs-captions")'), true), { timeout: 10000 });
            assert.deepEqual(await p.evaluate(`[document.getElementById('ws-rs-captions').checked, document.getElementById('ws-rs-captions-lang').value,
                document.getElementById('ws-rs-captions-url').placeholder, document.body.innerHTML.includes('closedcaption')]`),
            [false, 'es', 'Saved. Leave blank to keep it', false], 'reopened: off, in Spanish, the address saved and not shown');
            assert.deepEqual((p.state.errors || []).filter((e) => !/favicon/.test(e.url || '')), [], 'add, off: no page errors');
            await p.close();
            await ctx.dispose();
        }
        say(`restream-captions-chrome: ok (${views.length} views, and a place added off)`);
    } finally {
        await browser.close();
        server.close();
        sink.close();
    }
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
