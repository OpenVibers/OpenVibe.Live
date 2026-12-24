'use strict';
// Plan 171: the Auto title controls say what they really do, in real Chrome at 390 and 1280 px, dark and light.
//   - legacy (no v2 marker): "Your style" opens without writing anything; the cadence reads as a check that changes
//     the title only when the stream moved on; past titles are style examples, not titles to reuse; Save is
//     "Save style" and says Auto title is still off when it is; history rows from old data never show "null",
//     "Invalid Date" or a 1970 date; the select and Save are 44 px targets; no sideways scroll;
//   - v2: the live card in Lock mode does not claim it updates, and saving "Your style" while off keeps it off;
//   - toggle-save-refusal: with "Your style" open, turning Auto title on or off, a refused save, and a save the server
//     answers with the old state all leave the words saying the state the server confirmed;
//   - focus-repaint: a focused Undo keeps its focus through an unchanged repaint (the poll) and a changed one;
//   - server: the legacy start prompt says past titles are examples, not titles to reuse.
// The API is stubbed in the page: nothing here touches real settings.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const h = require('openvibe-shared/browser-harness');

const auto = require('../server/streaming/auto-title');
assert.ok(/examples of their style, not titles to reuse/.test(auto.START), 'the start prompt: past titles are style examples only');

if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) { console.log('auto-title-truth-chrome: skipped (no Chrome)'); process.exit(0); }
const root = path.join(__dirname, '..');
const THEMES = {
    dark: 'color-scheme:dark;--bg-primary:#0a0f1c;--bg-secondary:#101828;--bg-tertiary:#172238;--bg-card:#131c2e;--bg-hover:#1c2a44;--bg-input:#0d1424;--text-primary:#e6edf7;--text-secondary:#96a7c2;--text-muted:#8192ac;--border:#23314b',
    light: 'color-scheme:light;--bg-primary:#f6f8fb;--bg-secondary:#ffffff;--bg-tertiary:#eef2f7;--bg-card:#ffffff;--bg-hover:#e7ecf3;--bg-input:#ffffff;--text-primary:#111827;--text-secondary:#374151;--text-muted:#5b6474;--border:#d5dbe5',
};
const page = (theme) => `<!doctype html><html lang="en" data-theme="${theme}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<link rel="stylesheet" href="/shared/kit.css">
<link rel="stylesheet" href="/css/features/broadcast.css">
<style>
:root{${THEMES[theme]};--accent:#3b82f6;--accent-light:#60a5fa;--accent-strong:#2563eb;--on-accent:#fff;--success:#22c55e;--warning:#f59e0b;--danger:#ef4444;--live-red:#ef4444}
*{box-sizing:border-box}body{margin:0;padding:20px;background:var(--bg-primary);color:var(--text-primary);font:15px/1.5 system-ui,sans-serif}
</style></head><body><div id="bc-stream-manager"><h1>Go Live</h1><p id="bc-page-subtitle"></p>
<nav class="bc-ws-sidebar gl-slots"><div class="bc-ws-list" id="bc-ws-list"></div></nav>
<div class="bc-workspace"><div class="bc-ws-main"><div class="bc-ws-empty" id="bc-ws-empty"></div><div class="bc-ws-panel" id="bc-ws-panel" style="display:none"></div></div></div></div>
<script>
window.__toasts = [];
window.__calls = [];
window.__v2 = /[?&]v2=1/.test(location.search);
window.__auto = window.__v2
  ? { enabled: false, mode: 'lock', seed_title: '', keyword: '', instructions: '', next_check_at: null, last_signal: null, history: [] }
  : { enabled: false, instructions: 'lowercase', every_minutes: 10, history: [
      { title: 'From before sources were kept', source: null, at: null, stream_id: null },
      { title: 'kitchen cleaning w/ the goose', source: 'streamer', at: '2026-12-10T10:00:00Z', stream_id: 3 },
      { title: null, source: 'auto', at: 'not a time' },
      { title: 'Odd row', source: 'mystery', at: 'not a time' },
    ] };
const MS = { id: 7, user_id: 1, username: 'alex', display_name: 'Alex', title: 'Sunday robot repair', description: '', category: 'Tech',
  is_nsfw: 0, content_labels: { labels: [], suggested: [] }, protocol: 'rtmp', streaming_method: 'rtmp', slug: 'main', stream_key: 'k'.repeat(32),
  browser_mode: 'camera', default_vod_visibility: 'public', default_clip_visibility: 'public' };
window.MS = MS;
window.esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
window.channelPath = (u, s) => '/@' + u + (s ? '/' + s : '');
window.toast = (m, k) => window.__toasts.push([k || 'info', String(m)]);
window.currentUser = { username: 'alex', display_name: 'Alex' };
window.broadcastState = { streams: new Map(), settings: {}, stats: {} };
window._bcMyLive = [];
const data = async (p, opts = {}) => {
  const method = String(opts.method || 'GET').toUpperCase();
  const body = opts.body ? JSON.parse(JSON.stringify(opts.body)) : null;
  window.__calls.push({ path: p, method, body });
  if (p === '/streams/managed') return { managed_streams: [MS] };
  if (p === '/streams/managed/7/profile') return { managed_stream: MS, broadcast_settings: {}, stream_key: MS.stream_key };
  if (p === '/streams/managed/7/auto-title' && method === 'GET') return JSON.parse(JSON.stringify(window.__auto));
  if (p === '/streams/managed/7/auto-title' && method === 'PUT') {
    if (window.__refuse) { const e = new Error('Could not save auto title'); e.status = 500; throw e; }
    for (const k of Object.keys(body || {})) { if (k === 'enabled' && window.__keepEnabled) continue; window.__auto[k] = body[k]; }
    const a = window.__auto;
    return window.__v2 ? JSON.parse(JSON.stringify(a)) : { enabled: a.enabled, instructions: a.instructions, every_minutes: a.every_minutes };
  }
  if (p.startsWith('/streams/managed/7/title-suggestions')) return { suggestions: [] };
  return {};
};
window.api = async (p, opts = {}) => {
  const d = await data(p, opts);
  return opts && opts.withMeta ? { data: d, status: 200, headers: { get: (n) => (window.__v2 && /x-openvibe-auto-title/i.test(n) ? '2' : null) } } : d;
};
</script>
<script src="/js/broadcast-workspace.js"></script>
<script>
for (const k of ['_glPreviewWatch', '_wsEnsureSaveBar', '_wsStartLiveStatsTimer', '_wsRenderSidebar']) window[k] = () => {};
for (const k of ['_wsPipLoad', '_wsLoadRestreamDests', '_wsLoadHistory', '_glBotPicks']) window[k] = async () => {};
window._glBotSumText = () => 'Same as your channel';
window._glSourceHTML = window._glSourceHTML || (() => '');
initBroadcastWorkspace().then(() => { window.__ready = true; }).catch((e) => { window.__readyError = String(e && e.stack || e); });
</script></body></html>`;

const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    const send = (type, body) => { res.writeHead(200, { 'content-type': type }); res.end(body); };
    if (u.pathname === '/shared/kit.css') return send('text/css', fs.readFileSync(path.join(root, 'node_modules/openvibe-shared/kit.css')));
    if (u.pathname === '/css/features/broadcast.css') return send('text/css', fs.readFileSync(path.join(root, 'public/css/features/broadcast.css')));
    if (u.pathname === '/js/broadcast-workspace.js') return send('application/javascript', fs.readFileSync(path.join(root, 'public/js/broadcast-workspace.js')));
    return send('text/html; charset=utf-8', page(u.searchParams.get('theme') === 'light' ? 'light' : 'dark'));
});

async function open(browser, base, query, width) {
    const context = await browser.newContext();
    const p = await h.openPage(browser, context, { width, height: 900 });
    await p.goto(`${base}/?${query}`, { maxMs: 8000 });
    await h.eventually(async () => {
        assert.strictEqual(await p.evaluate('!!window.__readyError'), false, await p.evaluate('window.__readyError || ""'));
        assert.strictEqual(await p.evaluate('(document.getElementById("gl-auto-state") || {}).textContent'), 'off');
        assert.ok(await p.evaluate('window.__calls.some((c) => c.path === "/streams/managed/7/auto-title")'));
    }, { timeout: 5000 });
    return { p, context };
}

(async () => {
    await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
    const base = `http://127.0.0.1:${server.address().port}`;
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-auto-truth-'));
    const browser = await h.launch({ tmpDir: tmp });
    try {
        for (const theme of ['dark', 'light']) {
            for (const width of [1280, 390]) {
                const tag = `${theme} ${width}`;
                const { p, context } = await open(browser, base, `theme=${theme}`, width);
                // Opening "Your style" writes nothing.
                await p.evaluate('document.getElementById("gl-auto-how").click()');
                assert.ok(await p.evaluate('!!document.querySelector("#gl-ideas:not([hidden]) .gl-auto-check")'), `${tag}: the legacy panel opens`);
                assert.strictEqual(await p.evaluate('window.__calls.filter((c) => c.method !== "GET").length'), 0, `${tag}: opening writes no settings`);
                const read = await p.evaluate(`(() => { const b = document.getElementById('gl-ideas'); return {
                    text: b.textContent, check: b.querySelector('.gl-auto-check').textContent, style: b.querySelector('.gl-auto-style-note').textContent,
                    off: !b.querySelector('.gl-auto-off-note').hidden, save: b.querySelector('.gl-auto-legacy-save').textContent,
                    label: (b.querySelector('label[for="gl-auto-every"]') || {}).textContent || '',
                    rows: [...b.querySelectorAll('.gl-auto-history li')].map((li) => li.textContent) }; })()`);
                assert.ok(/Every 10 min it checks/.test(read.check) && /only when the stream moved on/.test(read.check) && /two checks after you edit/.test(read.check), `${tag}: the cadence is a check, not a forced update (${read.check})`);
                assert.ok(/show it your style/.test(read.style) && /not a copy of an old one/.test(read.style), `${tag}: past titles are style examples`);
                assert.ok(read.off, `${tag}: says Auto title is off and Save does not turn it on`);
                assert.strictEqual(read.save, 'Save style');
                assert.strictEqual(read.label, 'Check every');
                assert.ok(!/\bnull\b|undefined|Invalid Date|1970/.test(read.text), `${tag}: no null, undefined or bad date in the panel (${read.text})`);
                assert.deepStrictEqual(read.rows.map((r) => r.split(' · ')[0]), ['From before sources were kept', 'kitchen cleaning w/ the goose', 'Odd row'], `${tag}: rows without a title are skipped`);
                assert.strictEqual(read.rows[0], 'From before sources were kept', `${tag}: a row without source or time shows only its title`);
                assert.ok(/ · you · /.test(read.rows[1]), `${tag}: a known source is named`);
                assert.strictEqual(read.rows[2], 'Odd row', `${tag}: an unknown source and a bad time are left out`);
                // Touch targets, theme tokens, no sideways scroll.
                const boxes = await p.evaluate(`['#gl-auto-every', '.gl-auto-legacy-save'].map((q) => { const r = document.querySelector(q).getBoundingClientRect(); return [q, Math.round(r.height), Math.round(r.right)]; })`);
                for (const [q, hgt, right] of boxes) {
                    assert.ok(hgt >= 44, `${tag}: ${q} is at least 44 px tall (${hgt})`);
                    assert.ok(right <= width, `${tag}: ${q} fits the width`);
                }
                const colors = await p.evaluate(`(() => { const s = getComputedStyle(document.getElementById('gl-auto-every')); const v = (n) => { const d = document.createElement('i'); d.style.color = 'var(' + n + ')'; document.body.append(d); const c = getComputedStyle(d).color; d.remove(); return c; }; return { bg: s.backgroundColor, fg: s.color, tBg: v('--bg-tertiary'), tFg: v('--text-primary') }; })()`);
                assert.deepStrictEqual([colors.bg, colors.fg], [colors.tBg, colors.tFg], `${tag}: the select uses theme tokens`);
                assert.ok(await p.evaluate('document.documentElement.scrollWidth <= window.innerWidth + 1'), `${tag}: no sideways scroll`);
                // The check line follows the chosen interval; Save sends style and interval only and says it is still off.
                await p.evaluate(`(() => { const s = document.getElementById('gl-auto-every'); s.value = '30'; s.dispatchEvent(new Event('change')); })()`);
                assert.ok(/^Every 30 min it checks/.test(await p.evaluate('document.querySelector(".gl-auto-check").textContent')), `${tag}: the line follows the interval`);
                await p.evaluate('document.querySelector(".gl-auto-legacy-save").click()');
                await h.eventually(async () => {
                    const puts = await p.evaluate('window.__calls.filter((c) => c.method === "PUT")');
                    assert.strictEqual(puts.length, 1);
                    assert.deepStrictEqual(Object.keys(puts[0].body).sort(), ['every_minutes', 'instructions'], `${tag}: Save never turns Auto title on`);
                    assert.deepStrictEqual(await p.evaluate('window.__toasts[window.__toasts.length - 1]'), ['success', 'Saved. Auto title is still off.']);
                }, { timeout: 3000 });
                assert.strictEqual(await p.evaluate('document.getElementById("gl-auto-state").textContent'), 'off', `${tag}: still off`);
                await p.close(); await context.dispose();
            }
        }

        // v2: "Your style" while off saves without turning it on, and says so; a locked live card does not claim updates.
        for (const width of [1280, 390]) {
            const { p, context } = await open(browser, base, 'v2=1', width);
            await p.evaluate('document.getElementById("gl-auto-how").click()');
            await h.eventually(async () => assert.ok(await p.evaluate('!!document.querySelector("dialog#gl-auto-sheet[open]")')), { timeout: 3000 });
            await p.evaluate('document.querySelector(".gl-auto-save").click()');
            await h.eventually(async () => {
                const puts = await p.evaluate('window.__calls.filter((c) => c.method === "PUT")');
                assert.strictEqual(puts.length, 1);
                assert.strictEqual(puts[0].body.enabled, false, `${width}: Your style keeps Auto title off`);
                assert.deepStrictEqual(await p.evaluate('window.__toasts[window.__toasts.length - 1]'), ['success', 'Saved. Auto title is still off.']);
            }, { timeout: 3000 });
            await p.evaluate(`(() => { _glAuto.enabled = true; _glAuto.mode = 'lock'; _glAuto.history = [{ title: 'Sunday robot repair', source: 'streamer', at: '2026-12-17T04:00:00Z' }]; window._bcMyLive.push({ managed_stream_id: 7 }); _glAutoTitlePaint(); })()`);
            assert.strictEqual(await p.evaluate('document.querySelector(".gl-auto-live-hint").textContent'), 'Locked: the title stays until you change it', `${width}: Lock does not claim updates`);
            await p.evaluate(`(() => { _glAuto.mode = 'auto'; _glAutoTitlePaint(); })()`);
            assert.strictEqual(await p.evaluate('document.querySelector(".gl-auto-live-hint").textContent'), 'Updates when the stream moves on', `${width}: Auto says it updates`);
            assert.strictEqual(await p.evaluate('document.querySelectorAll("#gl-auto-live .gl-auto-live-hint").length'), 1, `${width}: a repaint replaces the live card`);
            assert.ok(await p.evaluate('document.documentElement.scrollWidth <= window.innerWidth + 1'), `${width}: no sideways scroll`);
            await p.close(); await context.dispose();
        }
        // toggle-save-refusal: the words follow the confirmed state, not the one asked for or shown when the panel opened.
        for (const width of [1280, 390]) {
            const tag = `toggle-save-refusal ${width}`;
            const { p, context } = await open(browser, base, 'theme=dark', width);
            const last = () => p.evaluate('window.__toasts[window.__toasts.length - 1] || null');
            const offNote = () => p.evaluate('!document.querySelector("#gl-ideas .gl-auto-off-note").hidden');
            const chip = () => p.evaluate('document.getElementById("gl-auto-state").textContent');
            const idle = () => h.eventually(async () => assert.strictEqual(await p.evaluate('document.getElementById("gl-auto-title").getAttribute("aria-busy")'), null), { timeout: 3000 });
            await p.evaluate('document.getElementById("gl-auto-how").click()');
            assert.ok(await offNote(), `${tag}: off, the panel says so`);
            await p.evaluate('document.getElementById("gl-auto-title").click()');
            await h.eventually(async () => {
                assert.strictEqual(await chip(), 'on');
                assert.strictEqual(await offNote(), false, `${tag}: turned on with the panel open, it no longer says off`);
                assert.ok(/^Auto title is on/.test((await last())[1]), `${tag}: the toast says on`);
            }, { timeout: 3000 });
            await idle();
            // A refused save: an error, and the panel still says what is true (on).
            await p.evaluate('window.__refuse = true; document.querySelector(".gl-auto-legacy-save").click()');
            await h.eventually(async () => assert.deepStrictEqual(await last(), ['error', 'Could not save auto title']), { timeout: 3000 });
            assert.strictEqual(await offNote(), false, `${tag}: a refused save changes nothing on screen`);
            assert.strictEqual(await chip(), 'on');
            // The server keeps it on when asked to turn it off: the chip and the toast say it is still on.
            await p.evaluate('window.__refuse = false; window.__keepEnabled = true; document.getElementById("gl-auto-title").click()');
            await h.eventually(async () => assert.deepStrictEqual(await last(), ['error', 'Auto title is still on: it did not change.'], `${tag}: never "off" when it stayed on`), { timeout: 3000 });
            assert.strictEqual(await chip(), 'on');
            assert.strictEqual(await offNote(), false);
            await idle();
            await p.evaluate('window.__keepEnabled = false; document.getElementById("gl-auto-title").click()');
            await h.eventually(async () => {
                assert.strictEqual(await chip(), 'off');
                assert.strictEqual(await offNote(), true, `${tag}: turned off with the panel open, it says off again`);
            }, { timeout: 3000 });
            await p.close(); await context.dispose();

            // v2: the start sheet asks for on; the server answers off: the toast says it is still off.
            const v = await open(browser, base, 'v2=1', width);
            await v.p.evaluate('window.__keepEnabled = true; document.getElementById("gl-auto-title").click()');
            await h.eventually(async () => assert.ok(await v.p.evaluate('!!document.querySelector("dialog#gl-auto-sheet[open]")')), { timeout: 3000 });
            await v.p.evaluate('document.querySelector(".gl-auto-save").click()');
            await h.eventually(async () => {
                const puts = await v.p.evaluate('window.__calls.filter((c) => c.method === "PUT")');
                assert.strictEqual(puts.length, 1);
                assert.strictEqual(puts[0].body.enabled, true);
                assert.deepStrictEqual(await v.p.evaluate('window.__toasts[window.__toasts.length - 1]'), ['success', 'Saved. Auto title is still off.'], `${tag} v2: the confirmed state, not the asked one`);
            }, { timeout: 3000 });
            assert.strictEqual(await v.p.evaluate('document.getElementById("gl-auto-state").textContent'), 'off');
            await v.p.close(); await v.context.dispose();
        }

        // focus-repaint: the live card's Undo keeps the keyboard focus through the poll's repaints.
        for (const width of [1280, 390]) {
            const tag = `focus-repaint ${width}`;
            const { p, context } = await open(browser, base, 'v2=1', width);
            await p.evaluate(`(() => { _glAuto.enabled = true; _glAuto.mode = 'auto'; _glAuto.history = [
                { title: 'Ferris wheel at dusk', source: 'auto', at: '2026-12-17T05:00:00Z', reason: 'new scene: ferris wheel' },
                { title: 'Sunday robot repair', source: 'streamer', at: '2026-12-17T04:00:00Z' }];
                window._bcMyLive.push({ managed_stream_id: 7 }); _glAutoTitlePaint(); })()`);
            await p.evaluate('window.__undo = document.querySelectorAll("#gl-auto-live .gl-auto-undo")[1]; window.__undo.focus()');
            assert.ok(await p.evaluate('document.activeElement === window.__undo'), `${tag}: Undo is focused`);
            await p.evaluate('_glAuto.history = JSON.parse(JSON.stringify(_glAuto.history)); _glAutoTitlePaint(); _glAutoTitlePaint()');
            assert.ok(await p.evaluate('document.activeElement === window.__undo && window.__undo.isConnected'), `${tag}: an unchanged repaint keeps the same focused Undo`);
            await p.evaluate(`(() => { _glAuto.history = [{ title: 'Night market walk', source: 'auto', at: '2026-12-17T06:00:00Z', reason: 'new scene: market' }, ..._glAuto.history]; _glAutoTitlePaint(); })()`);
            assert.strictEqual(await p.evaluate('document.activeElement && document.activeElement.classList.contains("gl-auto-undo") ? document.activeElement.dataset.title : null'), 'Sunday robot repair', `${tag}: a changed repaint puts the focus back on the same title's Undo`);
            assert.strictEqual(await p.evaluate('document.querySelectorAll("#gl-auto-live .gl-auto-live-hint").length'), 1, `${tag}: one card`);
            await p.close(); await context.dispose();
        }
        console.log('auto-title-truth-chrome: toggle-save-refusal and focus-repaint hold;');
        console.log('auto-title-truth-chrome: legacy cadence is a check, style is examples, Save keeps off, no null history, Lock hint honest, 390/1280 dark/light');
    } finally { await browser.close(); server.close(); fs.rmSync(tmp, { recursive: true, force: true }); }
})().catch((e) => { console.error(e); process.exit(1); });
