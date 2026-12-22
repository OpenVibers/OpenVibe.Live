'use strict';
// Arranging the dashboard's Overlays tab (PR #1708's review), in real Chrome with the real dashboard markup, styles,
// dashboard.js and openvibe-shared's Arrange editor. A stub Network behind /api/me/arrange keeps one layout per device
// across reloads and can hold a Save, so the order writes land in is the test's to choose.
//   1. Arrow Up on Chat moves it above the guide: no card covers another, and the DOM (reading, Tab) order follows.
//   2. A saved Alerts-first layout: Tab from Arrange goes into Alerts. A saved 50% opacity, hidden label and height
//      are drawn on the tab, and still after Done.
//   3. The editor is the Overlays tab's: Home, another page or another account closes it. A slow Save then Reset ends
//      at the default (Network gets them in that order), and a Save a reload cut off is drawn and sent again.
//   node test/dashboard-arrange-chrome.test.js
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
let h;
try { h = require('openvibe-shared/browser-harness'); } catch { h = null; }
if (process.env.OV_SKIP_BROWSER === '1' || !h || !h.findChrome()) { console.log('dashboard-arrange-chrome: skipped'); process.exit(0); }

const uiLayout = require('openvibe-sdk/ui-layout');
const { CATALOG } = require('../server/me/arrange');
const root = path.join(__dirname, '..');
const sharedDir = path.dirname(require('openvibe-shared/files').path('ov-arrange.js'));
const files = {
    '/css/style.css': path.join(root, 'public/css/style.css'),
    '/css/features/dashboard.css': path.join(root, 'public/css/features/dashboard.css'),
    '/js/dashboard.js': path.join(root, 'public/js/dashboard.js'),
};
const frag = fs.readFileSync(path.join(root, 'public/fragments/dashboard.html'), 'utf8');

// The page: app.js's globals the dashboard uses (currentUser, api, toast, ov.url), then the dashboard on its Overlays tab.
const boot = `
let currentUser = { id: Number(sessionStorage.getItem('as') || 7), username: 'arranger' };
window.toast = () => {};
window.confirm = () => { window.__asked = (window.__asked || 0) + 1; return true; };
window.ov = { url: (p) => p + '?v=test' };
async function api(p, opts = {}) {
    const r = await fetch('/api' + p, { method: opts.method || 'GET', headers: { 'Content-Type': 'application/json', 'X-As': String(currentUser.id) },
        body: opts.body ? JSON.stringify(opts.body) : undefined, keepalive: !!opts.keepalive });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) throw { status: r.status, message: data.error || 'Request failed' };
    return data;
}`;
const page = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<link rel="stylesheet" href="/css/style.css"><link rel="stylesheet" href="/css/features/dashboard.css"></head>
<body><main><section class="page active" id="page-dashboard">${frag}</section></main>
<script>${boot}</script><script src="/js/dashboard.js"></script>
<script>_dashRelocateCards(); switchDashTab('overlays', document.querySelector('#dash-tabs [data-dtab="overlays"]'));</script></body></html>`;

// The stub Network: { "<user>|<device>": layout }, and the writes in the order they took effect.
const store = new Map();
const log = [];
let holdPuts = false;
const held = [];
function release() { while (held.length) held.shift()(); }
const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    const send = (status, body, type = 'application/json') => { res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store' }); res.end(type === 'application/json' ? JSON.stringify(body) : body); };
    if (u.pathname.startsWith('/api/me/arrange/live.overlays')) {
        const key = `${req.headers['x-as']}|${u.searchParams.get('device')}`;
        let raw = '';
        req.on('data', (c) => { raw += c; });
        req.on('end', () => {
            if (req.method === 'GET') { log.push(`GET ${key}`); return send(200, { catalog: CATALOG, layout: store.get(key) || null }); }
            if (req.method === 'POST' && u.pathname.endsWith('/reset')) { store.delete(key); log.push(`RESET ${key}`); return send(204, ''); }
            const { layout } = JSON.parse(raw);
            const v = uiLayout.validate(CATALOG, layout);
            if (!v.ok) { log.push(`REFUSED ${key} ${v.reasons[0]}`); return send(422, { error: v.reasons[0] }); }
            const land = () => { if (res.destroyed || res.writableEnded) return; store.set(key, layout); log.push(`PUT ${key}`); send(200, layout); };
            if (holdPuts) { log.push(`HELD ${key}`); held.push(land); } else land();
        });
        return;
    }
    if (u.pathname.startsWith('/shared/')) {
        const f = path.join(sharedDir, path.basename(u.pathname));
        if (fs.existsSync(f)) return send(200, fs.readFileSync(f), f.endsWith('.css') ? 'text/css' : 'text/javascript');
    }
    if (files[u.pathname]) return send(200, fs.readFileSync(files[u.pathname]), u.pathname.endsWith('.css') ? 'text/css' : 'text/javascript');
    if (u.pathname === '/') return send(200, page, 'text/html');
    send(404, '', 'text/plain');
});

const ID = { guide: 'dash-card-ovl-guide', chat: 'dash-card-overlay', viewers: 'dash-card-viewers', alerts: 'dash-card-alerts', scenes: 'dash-card-scenes' };
/** The default layout with `order` top to bottom (one column, no gaps), then `change`. */
function layoutOf(order, change = () => {}) {
    const l = uiLayout.applyDefaults(CATALOG, 'computer');
    let y = 0;
    for (const id of order) { const p = l.parts.find((x) => x.id === id); p.place = { x: 0, y, w: 2, h: 2 }; y += 2; }
    change(l);
    assert.deepStrictEqual(uiLayout.validate(CATALOG, l), { ok: true, reasons: [] });
    return l;
}
const entry = (l, id) => l.parts.find((p) => p.id === id);

(async () => {
    await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
    const url = `http://127.0.0.1:${server.address().port}/`;
    const browser = await h.launch({ tmpDir: fs.mkdtempSync(path.join(os.tmpdir(), 'dash-arrange-')) });
    const key = async (p, k, code, vk, shift = false) => {
        for (const type of ['rawKeyDown', 'keyUp']) await p.send('Input.dispatchKeyEvent', { type, key: k, code, windowsVirtualKeyCode: vk, modifiers: shift ? 8 : 0 });
    };
    const fresh = async () => {
        const p = await h.openPage(browser, await browser.newContext(), { width: 1280, height: 900 });
        await p.goto(url, { maxMs: 15000 });
        await h.eventually(async () => assert.ok(await p.evaluate('!!document.querySelector("#dash-panel-overlays .dash-arrange-btn")'), 'the Arrange button'), { timeout: 8000 });
        return p;
    };
    const openEditor = async (p) => {
        await p.evaluate('document.querySelector(".dash-arrange-btn").click(), 1');
        await h.eventually(async () => assert.ok(await p.evaluate('!!document.querySelector(".ov-arrange-bar") && document.getElementById("dash-grid-overlays").classList.contains("ov-arrange-editing")'), 'the editor is open'), { timeout: 8000 });
    };
    const domOrder = (p) => p.evaluate(`[...document.getElementById('dash-grid-overlays').children].map((el) => el.id)`);
    const shown = (p) => p.evaluate(`(() => {
        const r = (id) => { const el = document.getElementById(id); const b = el.getBoundingClientRect(); return { id, top: b.top, bottom: b.bottom, hidden: el.hidden || b.height === 0 }; };
        return ${JSON.stringify(Object.values(ID))}.map(r).filter((x) => !x.hidden).sort((a, b) => a.top - b.top);
    })()`);
    const noneCover = (cards) => { for (let i = 1; i < cards.length; i++) assert.ok(cards[i].top >= cards[i - 1].bottom - 0.5, `${cards[i].id} (top ${cards[i].top}) is not over ${cards[i - 1].id} (bottom ${cards[i - 1].bottom})`); };
    const user = '7|computer';
    try {
        // ── 1. Arrow Up on Chat: above the guide, nothing covered, DOM order as shown; Undo puts it back; Save keeps it.
        store.clear();
        let p = await fresh();
        await openEditor(p);
        await p.evaluate(`document.getElementById('${ID.chat}').focus(), 1`);
        await key(p, 'ArrowUp', 'ArrowUp', 38);
        let cards = await shown(p);
        noneCover(cards);
        assert.deepStrictEqual(cards.map((c) => c.id).slice(0, 2), [ID.chat, ID.guide], 'Chat is now above the guide');
        assert.deepStrictEqual((await domOrder(p)).slice(0, 2), [ID.chat, ID.guide], 'and first in reading and Tab order');
        assert.strictEqual(await p.evaluate('document.activeElement.id'), ID.chat, 'Chat keeps the focus');
        await key(p, 'ArrowUp', 'ArrowUp', 38);
        assert.match(await p.evaluate('document.querySelector(".ov-arrange-bar [data-status]").textContent'), /already first/);
        await p.evaluate('document.querySelector(".ov-arrange-bar [data-undo]").click(), 1');
        assert.deepStrictEqual((await domOrder(p)).slice(0, 2), [ID.guide, ID.chat], 'Undo puts Chat back');
        await p.evaluate(`document.getElementById('${ID.chat}').focus(), 1`);
        await key(p, 'ArrowUp', 'ArrowUp', 38);
        // Shift with the arrows still resizes in the editor, and growing Chat over the guide is refused in plain words.
        await key(p, 'ArrowDown', 'ArrowDown', 40, true);
        assert.match(await p.evaluate('document.querySelector(".ov-arrange-bar [data-status]").textContent'), /cover/);
        noneCover(await shown(p));
        await p.evaluate('document.querySelector(".ov-arrange-bar [data-save]").click(), 1');
        await h.eventually(() => assert.ok(store.has(user), 'saved'));
        const saved = store.get(user);
        assert.ok(entry(saved, 'chat').place.y < entry(saved, 'guide').place.y, 'Network has Chat above the guide');
        await p.evaluate('document.querySelector(".ov-arrange-bar [data-done]").click(), 1');
        await h.eventually(async () => assert.ok(!(await p.evaluate('!!document.querySelector(".ov-arrange-bar")'))));
        assert.deepStrictEqual((await domOrder(p)).slice(0, 2), [ID.chat, ID.guide], 'after Done too');
        noneCover(await shown(p));
        await p.close();

        // ── 2. A saved layout: Alerts first, Chat at half opacity with its label off and four cells tall.
        store.set(user, layoutOf(['alerts', 'guide', 'chat', 'viewers', 'scenes'], (l) => {
            Object.assign(entry(l, 'chat').style, { opacity: 0.5, label: false });
            entry(l, 'chat').place.h = 6; entry(l, 'viewers').place.y = 10; entry(l, 'scenes').place.y = 12;
        }));
        p = await fresh();
        const drawn = async () => p.evaluate(`(() => { const c = document.getElementById('${ID.chat}'), hd = c.querySelector('h3');
            return { opacity: getComputedStyle(c).opacity, label: hd.getBoundingClientRect().width, minH: getComputedStyle(c).minHeight, name: hd.textContent.trim() }; })()`);
        const want = { opacity: '0.5', label: 1, minH: '384px', name: 'Chat on your stream' };
        assert.deepStrictEqual(await drawn(), want, 'opacity, label and height as saved');
        assert.strictEqual((await domOrder(p))[0], ID.alerts);
        await p.evaluate('document.querySelector(".dash-arrange-btn").focus(), 1');
        await key(p, 'Tab', 'Tab', 9);
        assert.strictEqual(await p.evaluate('document.activeElement.closest(".dash-card") && document.activeElement.closest(".dash-card").id'), ID.alerts, 'Tab goes into Alerts, the first card shown');
        await openEditor(p);
        await h.eventually(async () => assert.strictEqual((await drawn()).opacity, '0.5', 'the editor shows the same opacity'));
        await p.evaluate('document.querySelector(".ov-arrange-bar [data-done]").click(), 1');
        await h.eventually(async () => assert.ok(!(await p.evaluate('!!document.querySelector(".ov-arrange-bar")'))));
        assert.deepStrictEqual(await drawn(), want, 'and still after Done');
        assert.strictEqual((await domOrder(p))[0], ID.alerts);
        await p.close();

        // ── 3a. The editor is the Overlays tab's: Home closes it; so do another page and another account.
        store.clear();
        p = await fresh();
        await openEditor(p);
        await p.evaluate(`switchDashTab('home', document.querySelector('#dash-tabs [data-dtab="home"]')), 1`);
        assert.ok(!(await p.evaluate('!!document.querySelector(".ov-arrange-bar")')), 'Home shows no Overlays editor');
        assert.ok(await p.evaluate('document.getElementById("dash-panel-home").classList.contains("active")'));
        await p.evaluate(`switchDashTab('overlays', document.querySelector('#dash-tabs [data-dtab="overlays"]')), 1`);
        // An unsaved move asks before the tab changes; "stay" keeps the editor and the tab.
        await openEditor(p);
        await p.evaluate(`document.getElementById('${ID.scenes}').focus(), 1`);
        await key(p, 'ArrowUp', 'ArrowUp', 38);
        await p.evaluate('window.confirm = () => { window.__asked = (window.__asked || 0) + 1; return false; }, 1');
        await p.evaluate(`switchDashTab('home', document.querySelector('#dash-tabs [data-dtab="home"]')), 1`);
        assert.ok(await p.evaluate('!!document.querySelector(".ov-arrange-bar") && document.getElementById("dash-panel-overlays").classList.contains("active")'), 'stayed');
        await p.evaluate('window.confirm = () => { window.__asked = (window.__asked || 0) + 1; return true; }, window.__asked = 0, 1');
        await p.evaluate('document.querySelector(".ov-arrange-bar [data-done]").click(), 1');
        assert.strictEqual(await p.evaluate('window.__asked'), 1, 'Done asked once about the unsaved move');
        assert.ok(!(await p.evaluate('!!document.querySelector(".ov-arrange-bar")')));
        await openEditor(p);
        await p.evaluate(`document.dispatchEvent(new CustomEvent('ov:page', { detail: { page: 'home', changed: true } })), 1`);
        assert.ok(!(await p.evaluate('!!document.querySelector(".ov-arrange-bar")')), 'another page closes it');
        await openEditor(p);
        const reads = log.length;
        await p.evaluate(`currentUser = { id: 8, username: 'other' }; window.dispatchEvent(new CustomEvent('openvibe-auth-changed', { detail: { user: currentUser } })), 1`);
        assert.ok(!(await p.evaluate('!!document.querySelector(".ov-arrange-bar")')), 'another account closes it');
        await h.eventually(() => assert.ok(log.slice(reads).includes('GET 8|computer'), 'and the tab is read again for that account'));
        await p.close();

        // ── 3b. Hide Alerts, Save (Network slow), then Reset: Network gets them in that order and ends at the default.
        store.clear();
        log.length = 0;
        p = await fresh();
        await openEditor(p);
        await p.evaluate(`document.getElementById('${ID.alerts}').focus(), 1`);
        await key(p, 'Enter', 'Enter', 13);
        await h.eventually(async () => assert.ok(await p.evaluate('!!document.querySelector(".ov-arrange-sheet [data-visible]")')));
        await p.evaluate('document.querySelector(".ov-arrange-sheet [data-visible]").click(), document.querySelector(".ov-arrange-sheet [data-close]").click(), 1');
        holdPuts = true;
        await p.evaluate('document.querySelector(".ov-arrange-bar [data-save]").click(), 1');
        await h.eventually(() => assert.ok(log.includes(`HELD ${user}`), 'the Save reached Network and waits'));
        await p.evaluate('document.querySelector(".ov-arrange-bar [data-reset]").click(), 1');
        await p.evaluate('document.querySelector(".ov-arrange-bar [data-done]").click(), 1');
        assert.ok(!(await p.evaluate(`document.getElementById('${ID.alerts}').hidden`)), 'Done draws the last thing pressed: the default');
        holdPuts = false;
        release();
        await h.eventually(() => assert.ok(log.includes(`RESET ${user}`)));
        assert.deepStrictEqual(log.filter((x) => /^(PUT|RESET)/.test(x)), [`PUT ${user}`, `RESET ${user}`], 'in the order pressed');
        assert.ok(!store.has(user), 'Network ends at the default');
        assert.ok(!(await p.evaluate(`document.getElementById('${ID.alerts}').hidden`)), 'and the tab still shows Alerts');
        await p.close();

        // ── 3c. A Save a reload cut off: drawn at once after the reload, sent again, and kept.
        store.clear();
        log.length = 0;
        p = await fresh();
        await openEditor(p);
        await p.evaluate(`document.getElementById('${ID.alerts}').focus(), 1`);
        await key(p, 'Enter', 'Enter', 13);
        await h.eventually(async () => assert.ok(await p.evaluate('!!document.querySelector(".ov-arrange-sheet [data-visible]")')));
        await p.evaluate('document.querySelector(".ov-arrange-sheet [data-visible]").click(), document.querySelector(".ov-arrange-sheet [data-close]").click(), 1');
        holdPuts = true;
        await p.evaluate('document.querySelector(".ov-arrange-bar [data-save]").click(), 1');
        await h.eventually(() => assert.ok(log.includes(`HELD ${user}`)));
        await p.goto(url, { maxMs: 15000, quietMs: 300 });
        await h.eventually(async () => assert.ok(await p.evaluate('!!document.querySelector("#dash-panel-overlays .dash-arrange-btn")')), { timeout: 8000 });
        assert.ok(await p.evaluate(`document.getElementById('${ID.alerts}').hidden`), 'after the reload the tab shows the Save, not Network\'s old copy');
        await h.eventually(() => assert.strictEqual(log.filter((x) => x === `HELD ${user}`).length, 2, 'the Save is sent again'));
        holdPuts = false;
        release();
        await h.eventually(() => assert.ok(store.has(user)));
        assert.strictEqual(entry(store.get(user), 'alerts').visible, false, 'Network keeps it');
        await h.eventually(async () => assert.strictEqual(await p.evaluate(`sessionStorage.getItem('ov-arrange-pending:7:computer')`), null, 'nothing is left pending'));
        await p.close();
        console.log('dashboard-arrange-chrome: Arrow Up reorders without covering, saved order/opacity/label/height drawn and tabbed; the editor is the tab\'s; Save then Reset lands in order; a cut-off Save survives a reload');
    } finally {
        release();
        await browser.close();
        server.close();
    }
})().catch((e) => { console.error(e); process.exit(1); });
