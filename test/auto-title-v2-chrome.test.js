'use strict';
// Task Z — Auto title v2 in the Go Live card, in real Chrome at 1280 and 390 px:
//   - turning Auto title on opens the small shared sheet (dialog.ovk-sheet), not an inline panel;
//   - suggested titles arrive as 6–10 chips with their one-line "why" (hover title + touch tooltip),
//     and typing a keyword refreshes them with ?keyword=;
//   - picking a suggestion + Lock and pressing Save PUTs /auto-title with enabled, mode and seed_title;
//   - while live the card shows the current title (with its auto mark), the Lock line (not "Updates…"),
//     the latest reason ("new scene: ferris wheel") and the history list with Undo;
//   - opening the sheet does not shift the card; controls are 44 px targets; no native select is used.
// The API is stubbed in the page with D20's documented shapes (GET/PUT /auto-title, GET /title-suggestions).
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const h = require('openvibe-shared/browser-harness');

if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) { console.log('auto-title-v2-chrome: skipped (no Chrome)'); process.exit(0); }
const root = path.join(__dirname, '..');
const html = `<!doctype html><html lang="en" data-theme="vibe"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<link rel="stylesheet" href="/shared/kit.css">
<link rel="stylesheet" href="/css/features/broadcast.css">
<style>
:root{color-scheme:dark;--bg-primary:#0a0f1c;--bg-secondary:#101828;--bg-tertiary:#172238;--bg-card:#131c2e;--bg-hover:#1c2a44;--bg-input:#0d1424;--text-primary:#e6edf7;--text-secondary:#96a7c2;--text-muted:#8192ac;--accent:#3b82f6;--accent-light:#60a5fa;--accent-strong:#2563eb;--on-accent:#fff;--border:#23314b;--success:#22c55e;--success-text:#4ade80;--warning:#f59e0b;--warning-text:#fbbf24;--danger:#ef4444;--danger-text:#f87171;--live-red:#ef4444;--ov-dur-2:.2s;--ov-dur-3:.32s}
*{box-sizing:border-box}body{margin:0;padding:20px;background:var(--bg-primary);color:var(--text-primary);font:15px/1.5 Inter,system-ui,sans-serif}
.wrap{max-width:1100px;margin:0 auto}
</style></head><body><div class="wrap"><div id="bc-stream-manager"><h1>Go Live</h1><p id="bc-page-subtitle"></p>
<nav class="bc-ws-sidebar gl-slots"><div class="bc-ws-list" id="bc-ws-list"></div></nav>
<div class="bc-workspace"><div class="bc-ws-main"><div class="bc-ws-empty" id="bc-ws-empty"></div><div class="bc-ws-panel" id="bc-ws-panel" style="display:none"></div></div></div></div></div>
<script>
window.__toasts = [];
window.__apiState = { calls: [], v2: !/(?:^|[?&])legacy(?:=1)?(?:&|$)/.test(location.search), hold7: null, holdPut7: null, auto: {
  enabled: false, mode: 'auto', seed_title: '', keyword: '', instructions: '', next_check_at: null, last_signal: null, history: []
}, title: 'Sunday robot repair' };
const MS = {
  id: 7, user_id: 1, username: 'alex', display_name: 'Alex', title: 'Sunday robot repair', description: '', category: 'Tech',
  is_nsfw: 0, content_labels: { labels: [], suggested: [] }, protocol: 'rtmp', streaming_method: 'rtmp', slug: 'main',
  stream_key: 'k'.repeat(32), browser_mode: 'camera', default_vod_visibility: 'public', default_clip_visibility: 'public',
};
window.MS = MS;
window.esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
window.channelPath = (u, s) => '/@' + u + (s ? '/' + s : '');
window.toast = (m, k) => window.__toasts.push([k || 'info', String(m)]);
window.currentUser = { username: 'alex', display_name: 'Alex' };
window.broadcastState = { streams: new Map(), settings: {}, stats: {} };
window._bcMyLive = [];
window.__apiData = async (p, opts = {}) => {
  const method = String(opts.method || 'GET').toUpperCase();
  const body = opts.body ? JSON.parse(JSON.stringify(opts.body)) : null;
  window.__apiState.calls.push({ path: p, method, body, headers: opts.headers || {} });
  if (p === '/powerchat/status') return { enabled: false };
  if (p === '/streams/managed') return { managed_streams: [ { ...MS, title: window.__apiState.title } ] };
  if (p === '/streams/channel') return {};
  if (p === '/streams/managed/7/profile') return { managed_stream: { ...MS, title: window.__apiState.title }, broadcast_settings: {}, stream_key: MS.stream_key };
  if (p === '/streams/managed/7/auto-title' && method === 'GET') {
    if (window.__apiState.hold7) await window.__apiState.hold7;
    if (!window.__apiState.v2) {
      const a = window.__apiState.auto;
      return { enabled: a.enabled, instructions: a.instructions, every_minutes: 10, history: [] };
    }
    return JSON.parse(JSON.stringify(window.__apiState.auto));
  }
  if (p === '/streams/managed/7/auto-title' && method === 'PUT') {
    if (window.__apiState.holdPut7) await window.__apiState.holdPut7;
    const b = body || {};
    const a = window.__apiState.auto;
    if (typeof b.enabled === 'boolean') a.enabled = b.enabled;
    if (b.mode === 'auto' || b.mode === 'lock') a.mode = b.mode;
    for (const k of ['seed_title', 'keyword', 'instructions']) if (typeof b[k] === 'string') a[k] = b[k];
    if (b.seed_title && !a.history.some((x) => x.title === b.seed_title)) {
      a.history.unshift({ title: b.seed_title, source: b.mode === 'lock' ? 'auto' : 'start', at: '2026-12-17T04:00:00.000Z', reason: 'new scene: ferris wheel' });
    }
    return JSON.parse(JSON.stringify(a));
  }
  if (p.startsWith('/streams/managed/7/title-suggestions')) {
    const q = new URL('http://x' + p).searchParams.get('keyword') || '';
    if (!q) return { suggestions: [
      { title: 'Sunday robot repair', why: 'Based on a recent signal from this stream.', source: 'history' },
      { title: 'Fixing the desk bot', why: 'Drawn from titles you used on this stream slot.', source: 'history' },
      { title: 'Chat picks the next wrench', why: 'Based on a recent signal from this stream.', source: 'live' },
      { title: 'Solder and coffee', why: 'Based on a recent signal from this stream.', source: 'live' },
      { title: 'Motors and mistakes', why: 'Based on a recent signal from this stream.', source: 'live' },
      { title: 'A tiny arm that waves', why: 'Uses the title seed you provided.', source: 'seed' },
      { title: 'Tabletop electronics night', why: 'Drawn from titles you used on this stream slot.', source: 'history' },
      { title: 'Testing the new gripper', why: 'Based on a recent signal from this stream.', source: 'live' },
    ] };
    return { suggestions: [
      { title: 'Ferris wheel at dusk', why: 'Uses the keyword you provided.', source: 'keyword' },
      { title: 'Park Seattle at night', why: 'Uses the keyword you provided.', source: 'keyword' },
      { title: 'Riding the wheel', why: 'Uses the keyword you provided.', source: 'keyword' },
      { title: 'Lights over the fair', why: 'Uses the keyword you provided.', source: 'keyword' },
      { title: 'Seattle park walk', why: 'Uses the keyword you provided.', source: 'keyword' },
      { title: 'Ferris wheel ride', why: 'Uses the keyword you provided.', source: 'keyword' },
    ] };
  }
  if (p === '/streams/managed/7' && method === 'PUT') {
    if (body && typeof body.title === 'string') window.__apiState.title = body.title;
    return { managed_stream: { ...MS, title: window.__apiState.title } };
  }
  return {};
};
window.api = async (p, opts = {}) => {
  const data = await window.__apiData(p, opts);
  if (opts && opts.withMeta) {
    const headers = { get: (name) => (String(name).toLowerCase() === 'x-openvibe-auto-title' && window.__apiState.v2) ? '2' : null };
    return { data, headers, status: 200 };
  }
  return data;
};
</script>
<script src="/js/broadcast-workspace.js"></script>
<script>
window._glPreviewWatch = () => {};
window._wsEnsureSaveBar = () => {};
window._wsPipLoad = async () => {};
window._wsLoadRestreamDests = async () => {};
window._wsLoadHistory = async () => {};
window._glBotPicks = async () => {};
window._glBotSumText = () => 'Same as your channel';
window._glSourceHTML = window._glSourceHTML || (() => '');
window._wsStartLiveStatsTimer = () => {};
window._wsRenderSidebar = () => {};
initBroadcastWorkspace().then(() => { window.__ready = true; }).catch((e) => { window.__readyError = String(e && e.stack || e); });
</script></body></html>`;

const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    const send = (type, body) => { res.writeHead(200, { 'content-type': type }); res.end(body); };
    if (u.pathname === '/shared/kit.css') return send('text/css', fs.readFileSync(path.join(root, 'node_modules/openvibe-shared/kit.css')));
    if (u.pathname === '/css/features/broadcast.css') return send('text/css', fs.readFileSync(path.join(root, 'public/css/features/broadcast.css')));
    if (u.pathname === '/js/broadcast-workspace.js') return send('application/javascript', fs.readFileSync(path.join(root, 'public/js/broadcast-workspace.js')));
    return send('text/html; charset=utf-8', html);
});

(async () => {
    await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
    const base = `http://127.0.0.1:${server.address().port}`;
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-auto-title-'));
    const browser = await h.launch({ tmpDir: tmp });
    try {
        for (const width of [1280, 390]) {
            const context = await browser.newContext();
            const p = await h.openPage(browser, context, { width, height: 900 });
            await p.goto(`${base}/`, { maxMs: 8000 });
            await h.eventually(async () => {
                assert.strictEqual(await p.evaluate('!!window.__readyError'), false, await p.evaluate('window.__readyError || ""'));
                assert.ok(await p.evaluate('!!document.querySelector("#gl-auto-title")'), `${width}: the Go Live card has the Auto title chip`);
            }, { timeout: 5000 });
            await h.eventually(async () => {
                assert.strictEqual(await p.evaluate('document.getElementById("gl-auto-state").textContent'), 'off', `${width}: starts off`);
                const gets = await p.evaluate('window.__apiState.calls.filter((c) => c.method === "GET" && c.path === "/streams/managed/7/auto-title")');
                assert.ok(gets.length >= 1 && !Object.keys(gets[0].headers || {}).some((k) => /auto-title/i.test(k)), `${width}: the capability read is unmarked`);
            }, { timeout: 5000 });

            // 1. Turning Auto title on opens the small shared sheet; the card does not move.
            const before = await p.evaluate('(() => { const r = document.querySelector(".gl-card").getBoundingClientRect(); return { top: Math.round(r.top), height: Math.round(r.height) }; })()');
            await p.evaluate('document.getElementById("gl-auto-title").click()');
            await h.eventually(async () => {
                assert.ok(await p.evaluate('!!document.querySelector("dialog#gl-auto-sheet.ovk-sheet[open]")'), `${width}: the sheet opens on turning Auto title on`);
            }, { timeout: 3000 });
            const after = await p.evaluate('(() => { const r = document.querySelector(".gl-card").getBoundingClientRect(); return { top: Math.round(r.top), height: Math.round(r.height) }; })()');
            assert.deepStrictEqual(after, before, `${width}: opening the sheet does not shift the card`);
            assert.strictEqual(await p.evaluate('document.querySelectorAll("#gl-auto-sheet select").length'), 0, `${width}: no native select in the sheet`);
            assert.ok(await p.evaluate('document.querySelectorAll("#gl-auto-sheet [data-ov-icon]").length >= 3'), `${width}: icons are data-ov-icon glyphs`);

            // 2. Suggested titles: 6-10 chips with a one-line why (hover title; touch long-press tooltip).
            await h.eventually(async () => {
                const n = await p.evaluate('document.querySelectorAll(".gl-auto-suggestion").length');
                assert.ok(n >= 6 && n <= 10, `${width}: 6-10 suggested title chips (got ${n})`);
            }, { timeout: 3000 });
            const first = await p.evaluate(`(() => { const b = document.querySelector('.gl-auto-suggestion'); return { title: b.querySelector('.gl-auto-suggestion-t').textContent, titleAttr: b.title, why: b.querySelector('.gl-auto-suggestion-why')?.textContent || '' }; })()`);
            assert.strictEqual(first.title, 'Sunday robot repair');
            assert.ok(first.titleAttr.includes('Based on a recent signal') && first.why === first.titleAttr, `${width}: each chip carries its one-line why`);
            if (width <= 700) {
                await p.evaluate(`(() => { const b = document.querySelector('.gl-auto-suggestion'); b.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerType: 'touch', pointerId: 9 })); })()`);
                await new Promise((r) => setTimeout(r, 500));
                assert.ok(await p.evaluate('document.querySelector(".gl-auto-suggestion").classList.contains("is-tip")'), 'long-press shows the why on a phone');
                await p.evaluate(`document.querySelector('.gl-auto-suggestion').dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerType: 'touch', pointerId: 9 }))`);
            }

            // 3. Typing a keyword refreshes the suggestions with ?keyword=.
            await p.evaluate(`(() => { const i = document.getElementById('gl-auto-keyword'); i.value = 'ferris wheel'; i.dispatchEvent(new Event('input', { bubbles: true })); })()`);
            await h.eventually(async () => {
                const calls = await p.evaluate('window.__apiState.calls.filter((c) => c.path.includes("title-suggestions"))');
                assert.ok(calls.some((c) => /[?&]keyword=ferris%20wheel(?:&|$)/.test(c.path)), `${width}: keyword typed refreshes suggestions with ?keyword= (${JSON.stringify(calls.map((c) => c.path))})`);
                const t = await p.evaluate('(document.querySelector(".gl-auto-suggestion .gl-auto-suggestion-t") || {}).textContent || ""');
                assert.strictEqual(t, 'Ferris wheel at dusk', `${width}: keyword suggestions are shown`);
            }, { timeout: 4000 });

            // 4. Picking one and Lock, then Save, sends enabled, mode and seed_title.
            await p.evaluate(`document.querySelector('.gl-auto-suggestion').click()`);
            assert.strictEqual(await p.evaluate('document.getElementById("gl-auto-seed").value'), 'Ferris wheel at dusk', `${width}: a picked suggestion fills the seed title`);
            await p.evaluate(`document.querySelector('input[name="gl-auto-mode"][value="lock"]').click()`);
            assert.ok(await p.evaluate('document.querySelector(\'input[name="gl-auto-mode"][value="lock"]\').checked'), `${width}: Lock is selected`);
            const sizes = await p.evaluate(`(() => { const sel = ['#gl-auto-title', '#gl-auto-how', '.gl-auto-suggestion', '.gl-auto-refresh', '.gl-auto-save', '.gl-auto-input', '.gl-auto-mode span']; const bad = []; for (const q of sel) { const el = document.querySelector(q); if (!el) { bad.push(q + ':missing'); continue; } const r = el.getBoundingClientRect(); if (r.width && (r.height < 44 || (q.includes('icon') && r.width < 44))) bad.push(q + ':' + Math.round(r.width) + 'x' + Math.round(r.height)); } return bad; })()`);
            assert.deepStrictEqual(sizes, [], `${width}: touch targets are at least 44 px (${sizes.join(', ')})`);
            await p.evaluate('document.querySelector(".gl-auto-save").click()');
            await h.eventually(async () => {
                const puts = await p.evaluate('window.__apiState.calls.filter((c) => c.method === "PUT" && c.path === "/streams/managed/7/auto-title")');
                assert.ok(puts.length >= 1, `${width}: Save PUTs /auto-title`);
                const c = puts[puts.length - 1];
                assert.strictEqual(c.body.enabled, true);
                assert.strictEqual(c.body.mode, 'lock');
                assert.strictEqual(c.body.seed_title, 'Ferris wheel at dusk');
                assert.strictEqual(c.body.keyword, 'ferris wheel');
                assert.strictEqual(c.headers['X-OpenVibe-Auto-Title'], '2', `${width}: the v2 marker header is sent`);
                assert.ok(!await p.evaluate('!!document.getElementById("gl-auto-sheet")'), `${width}: the sheet closes after saving`);
            }, { timeout: 4000 });
            assert.strictEqual(await p.evaluate('document.getElementById("gl-auto-state").textContent'), 'locked', `${width}: the chip shows the mode`);

            // 5. While live: the current title (auto mark), the cadence line, the latest reason and history with Undo.
            await p.evaluate('window._bcMyLive.push({ managed_stream_id: 7 }); window._wsRenderPanel();');
            await h.eventually(async () => {
                assert.ok(await p.evaluate('!!document.querySelector("#gl-auto-live:not([hidden])")'), `${width}: the live auto-title card shows`);
                assert.strictEqual(await p.evaluate('document.querySelector(".gl-auto-live-title").textContent'), 'Ferris wheel at dusk');
                assert.strictEqual(await p.evaluate('(document.querySelector(".gl-auto-mark") || {}).textContent || ""'), 'auto', `${width}: the auto mark when the AI set it`);
                assert.strictEqual(await p.evaluate('document.querySelector(".gl-auto-live-hint").textContent'), 'Locked: the title stays until you change it', `${width}: a locked title does not claim it updates`);
                assert.strictEqual(await p.evaluate('document.querySelector(".gl-auto-live-reason-v").textContent'), 'new scene: ferris wheel');
                const hist = await p.evaluate('[...document.querySelectorAll(".gl-auto-live-history .gl-auto-history-meta")].map((n) => n.textContent)');
                assert.ok(hist.some((x) => x.includes('new scene: ferris wheel')), `${width}: the history shows the reason (${JSON.stringify(hist)})`);
                assert.ok(await p.evaluate('document.querySelectorAll(".gl-auto-undo").length >= 1'), `${width}: history has Undo`);
            }, { timeout: 5000 });
            const undoCount = await p.evaluate('window.__apiState.calls.length');
            await p.evaluate('document.querySelector(".gl-auto-undo").click()');
            await h.eventually(async () => {
                const puts = await p.evaluate('window.__apiState.calls.filter((c) => c.method === "PUT" && c.path === "/streams/managed/7/auto-title")');
                assert.ok(await p.evaluate('window.__apiState.calls.length') > undoCount, `${width}: Undo calls the API`);
                const last = puts[puts.length - 1];
                assert.strictEqual(last.body.mode, 'lock', `${width}: Undo restores and locks`);
                assert.strictEqual(last.body.seed_title, 'Ferris wheel at dusk');
            }, { timeout: 4000 });
            assert.ok(await p.evaluate('document.documentElement.scrollWidth <= window.innerWidth + 1'), `${width}: no horizontal overflow`);
            await p.close();
            await context.dispose();
        }
        // Legacy controls: without the server's X-OpenVibe-Auto-Title: 2 marker (off node or outside the pilot),
        // no v2 sheet: the chip toggles directly and "Your style" opens the legacy inline panel.
        const ctx2 = await browser.newContext();
        const p2 = await h.openPage(browser, ctx2, { width: 1280, height: 900 });
        await p2.goto(`${base}/?legacy=1`, { maxMs: 8000 });
        await h.eventually(async () => {
            assert.strictEqual(await p2.evaluate('!!window.__readyError'), false, await p2.evaluate('window.__readyError || ""'));
            assert.ok(await p2.evaluate('!!document.querySelector("#gl-auto-title")'));
        }, { timeout: 5000 });
        await p2.evaluate('document.getElementById("gl-auto-title").click()');
        await h.eventually(async () => {
            assert.strictEqual(await p2.evaluate('document.getElementById("gl-auto-state").textContent'), 'on', 'legacy chip says on (its cadence is a check, explained in Your style)');
            assert.strictEqual(await p2.evaluate('!!document.querySelector("dialog#gl-auto-sheet")'), false, 'legacy: no v2 sheet opens');
            const puts = await p2.evaluate('window.__apiState.calls.filter((c) => c.method === "PUT" && c.path === "/streams/managed/7/auto-title")');
            assert.ok(puts.length >= 1);
            assert.ok(!puts[0].headers['X-OpenVibe-Auto-Title'], 'legacy PUT carries no v2 marker');
            assert.deepStrictEqual(Object.keys(puts[0].body).sort(), ['enabled']);
        }, { timeout: 4000 });
        await p2.evaluate('document.getElementById("gl-auto-how").click()');
        assert.ok(await p2.evaluate('!!document.querySelector("#gl-ideas:not([hidden]) #gl-auto-instructions")'), 'legacy Your style opens its inline panel');
        assert.strictEqual(await p2.evaluate('!!document.querySelector("dialog#gl-auto-sheet")'), false);
        await p2.close(); await ctx2.dispose();

        // Late slot response: switching slots while the old read is in flight must not aim the controls at slot 7.
        const ctx3 = await browser.newContext();
        const p3 = await h.openPage(browser, ctx3, { width: 1280, height: 900 });
        await p3.goto(`${base}/`, { maxMs: 8000 });
        await h.eventually(async () => {
            assert.strictEqual(await p3.evaluate('!!window.__readyError'), false, await p3.evaluate('window.__readyError || ""'));
        }, { timeout: 5000 });
        const race = await p3.evaluate(`(async () => {
            let release; const gate = new Promise((resolve) => { release = resolve; });
            window.__apiState.hold7 = gate;
            _wsState.selectedMs = { ...window.MS, id: 7 };
            const pending = _glAutoTitleLoad({ id: 7, user_id: 1 });
            _wsState.selectedMs = { ...window.MS, id: 8 };
            _glAuto = { msId: 8, v2: true, enabled: false, mode: 'lock', seed_title: '', keyword: '', instructions: '', history: [] };
            _glAutoTitlePaint();
            window.__apiState.hold7 = null;
            release();
            await pending;
            return { msId: _glAuto && _glAuto.msId, mode: _glAuto && _glAuto.mode };
        })()`);
        assert.deepStrictEqual(race, { msId: 8, mode: 'lock' }, 'a late slot 7 response is discarded for slot 8');
        // A delayed toggle-off PUT for slot 7 resolving after slot 8 was selected must not turn slot 8 off.
        const putRace = await p3.evaluate(`(async () => {
            let release; const gate = new Promise((resolve) => { release = resolve; });
            window.__apiState.holdPut7 = gate;
            _wsState.selectedMs = { ...window.MS, id: 7 };
            _glAuto = { msId: 7, v2: true, enabled: true, mode: 'auto', seed_title: '', keyword: '', instructions: '', history: [] };
            _glAutoTitlePaint();
            const btn = document.getElementById('gl-auto-title');
            btn.removeAttribute('aria-busy');
            const pending = _glAutoTitleToggle(btn);
            _wsState.selectedMs = { ...window.MS, id: 8 };
            _glAuto = { msId: 8, v2: true, enabled: true, mode: 'lock', seed_title: 'eight', keyword: '', instructions: '', history: [] };
            _glAutoLoadSeq++;
            _glAutoTitlePaint();
            window.__apiState.holdPut7 = null;
            release();
            await pending;
            return { msId: _glAuto && _glAuto.msId, enabled: _glAuto && _glAuto.enabled, mode: _glAuto && _glAuto.mode, state: document.getElementById('gl-auto-state').textContent };
        })()`);
        assert.deepStrictEqual(putRace, { msId: 8, enabled: true, mode: 'lock', state: 'locked' }, 'a late slot 7 toggle-off reply is discarded for slot 8');
        await p3.close(); await ctx3.dispose();

        console.log('auto-title-v2-chrome: sheet opens (no card shift), suggested/keyword chips with why, pick+lock saves seed/mode, live history reason + Undo, v2 marker required, late slot discarded at 1280/390');
    } finally { await browser.close(); server.close(); fs.rmSync(tmp, { recursive: true, force: true }); }
})().catch((e) => { console.error(e); process.exit(1); });
