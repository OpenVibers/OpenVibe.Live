'use strict';
// Arranging the dashboard's Overlays tab (PR #1708's review), in real Chrome with the real dashboard markup, styles,
// dashboard.js and openvibe-shared's Arrange editor. A stub Network behind /api/me/arrange keeps one layout per device
// across reloads and can hold a Save, so the order writes land in is the test's to choose.
//   1. Arrow Up on Chat moves it above the guide: no card covers another, and the DOM (reading, Tab) order follows.
//   2. A saved Alerts-first layout: Tab from Arrange goes into Alerts. A saved 50% opacity, hidden label and height
//      are drawn on the tab, and still after Done.
//   3. The editor is the Overlays tab's: Home, another page or another account closes it. A slow Save then Reset ends
//      at the default (Network gets them in that order), and a Save a reload cut off is drawn and sent again.
//   4. reload-both-orders-and-502: Save, a reload, then Reset ends at the default whether the older Save reaches Network
//      or Live last, and a Reset whose answer was a 502 stays pending, is sent again and lands.
//   5. new-edit-survives-older-ack: a change made while a Save was on its way is still unsaved when the Save answers.
//   6. pointer-arrow-parity: dragging Chat below Viewers gives the very layout Arrow Down gives, nothing covered.
//   7. another-tab-account: this browser signs in as someone else in another tab while a Save waits to be sent again:
//      the retry is refused as another account's (nothing is kept in theirs) and stays pending for this person.
// /api/me/arrange is Live's real router (server/me/arrange.js) with a stand-in sign-in; Network behind it is a stub.
//   node test/dashboard-arrange-chrome.test.js
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const express = require('express');
let h;
try { h = require('openvibe-shared/browser-harness'); } catch { h = null; }
if (process.env.OV_SKIP_BROWSER === '1' || !h || !h.findChrome()) { console.log('dashboard-arrange-chrome: skipped'); process.exit(0); }

process.env.LIVE_ARRANGE_OVERLAYS = '1';   // the switch is off by default; this test is about the tab with it on
const uiLayout = require('openvibe-sdk/ui-layout');
const { CATALOG, createArrangeRouter } = require('../server/me/arrange');
const root = path.join(__dirname, '..');
const sharedDir = path.dirname(require('openvibe-shared/files').path('ov-arrange.js'));
const files = {
    '/css/style.css': path.join(root, 'public/css/style.css'),
    '/css/features/dashboard.css': path.join(root, 'public/css/features/dashboard.css'),
    '/js/dashboard.js': path.join(root, 'public/js/dashboard.js'),
};
const frag = fs.readFileSync(path.join(root, 'public/fragments/dashboard.html'), 'utf8');

// The page: app.js's globals the dashboard uses (currentUser, api, toast, ov.url), then the dashboard on its Overlays tab.
// As in app.js, the session api() sends is the browser's (localStorage, shared by its tabs: 'signed-in-as' stands for
// a sign-in in another tab), not this page's currentUser; and a refusal carries its body as err.data.
const boot = `
let currentUser = { id: Number(sessionStorage.getItem('as') || 7), username: 'arranger' };
window.toast = () => {};
window.confirm = () => { window.__asked = (window.__asked || 0) + 1; return true; };
window.ov = { url: (p) => p + '?v=test' };
async function api(p, opts = {}) {
    const r = await fetch('/api' + p, { method: opts.method || 'GET', headers: { 'Content-Type': 'application/json', 'X-As': localStorage.getItem('signed-in-as') || String(currentUser.id) },
        body: opts.body ? JSON.stringify(opts.body) : undefined, keepalive: !!opts.keepalive });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) throw { status: r.status, message: data.error || 'Request failed', data };
    return data;
}`;
const page = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<link rel="stylesheet" href="/css/style.css"><link rel="stylesheet" href="/css/features/dashboard.css"></head>
<body><main><section class="page active" id="page-dashboard">${frag}</section></main>
<script>${boot}</script><script src="/js/dashboard.js"></script>
<script>_dashRelocateCards(); switchDashTab('overlays', document.querySelector('#dash-tabs [data-dtab="overlays"]'));</script></body></html>`;

// The stub Network behind Live's router: { "<user>|<device>": layout }, and the writes in the order they took effect.
// holdPuts holds every PUT at Network, holdNextPut only the next one; holdNextAtLive holds the next PUT before Live's
// router has seen it (a request still on its way); failNextReset and failNextPut answer the next reset or PUT 500
// (Live: 502).
const store = new Map();
const log = [];
let holdPuts = false, holdNextPut = false, holdNextAtLive = false, failNextReset = false, failNextPut = false;
const held = [], heldAtLive = [];
function release() { while (held.length) held.shift()(); }
function releaseAtLive() { while (heldAtLive.length) heldAtLive.shift()(); }
async function network(url, opts) {
    const u = new URL(url);
    const key = `${String(opts.headers.Authorization).replace(/^Bearer tok-/, '')}|${u.searchParams.get('device')}`;
    const answer = (status, body) => ({ status, json: async () => body });
    if (opts.method === 'GET') { log.push(`GET ${key}`); return store.has(key) ? answer(200, store.get(key)) : answer(404, { detail: 'none' }); }
    if (opts.method === 'POST' && u.pathname.endsWith('/reset')) {
        if (failNextReset) { failNextReset = false; log.push(`FAILED ${key}`); return answer(500, { detail: 'busy' }); }
        log.push(`RESET ${key}`);
        return store.delete(key) ? answer(204) : answer(404, {});
    }
    const { layout } = JSON.parse(opts.body);
    if (failNextPut) { failNextPut = false; log.push(`FAILED-PUT ${key}`); return answer(500, { detail: 'busy' }); }
    if (holdPuts || holdNextPut) { holdNextPut = false; log.push(`HELD ${key}`); await new Promise((go) => held.push(go)); }
    store.set(key, layout); log.push(`PUT ${key}`);
    return answer(200, layout);
}
const app = express();
app.use('/api/me/arrange', (req, res, next) => {
    if (req.method !== 'GET') res.on('finish', () => log.push(`ANSWER ${req.method} ${res.statusCode}`));
    if (req.method === 'PUT' && holdNextAtLive) { holdNextAtLive = false; log.push('HELD-AT-LIVE'); heldAtLive.push(next); return; }
    next();
});
// The stand-in sign-in: X-As names the person, and their Network session is tok-<id>.
const signedIn = (req, res, next) => { req.user = { id: Number(req.headers['x-as']) }; req.authSource = 'network'; next(); };
app.use('/api/me/arrange', createArrangeRouter({ auth: signedIn, tokenOf: (req) => `tok-${req.user.id}`, fetchImpl: network, networkUrl: () => 'http://network.test' }));
app.use((req, res) => {
    const u = new URL(req.url, 'http://x');
    const send = (status, body, type) => { res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store' }); res.end(body); };
    if (u.pathname.startsWith('/shared/')) {
        const f = path.join(sharedDir, path.basename(u.pathname));
        if (fs.existsSync(f)) return send(200, fs.readFileSync(f), f.endsWith('.css') ? 'text/css' : 'text/javascript');
    }
    if (files[u.pathname]) return send(200, fs.readFileSync(files[u.pathname]), u.pathname.endsWith('.css') ? 'text/css' : 'text/javascript');
    if (u.pathname === '/') return send(200, page, 'text/html');
    send(404, '', 'text/plain');
});
const server = http.createServer(app);

const ID = { guide: 'dash-card-ovl-guide', chat: 'dash-card-overlay', viewers: 'dash-card-viewers', alerts: 'dash-card-alerts', stream: 'dash-card-stream-source', scenes: 'dash-card-scenes' };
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
    const reload = async (p) => {
        await p.goto(url, { maxMs: 15000, quietMs: 300 });
        await h.eventually(async () => assert.ok(await p.evaluate('!!document.querySelector("#dash-panel-overlays .dash-arrange-btn")')), { timeout: 8000 });
    };
    const bar = (p, what) => p.evaluate(`document.querySelector(".ov-arrange-bar [data-${what}]").click(), 1`);
    const status = (p) => p.evaluate('document.querySelector(".ov-arrange-bar [data-status]").textContent');
    /** Hides a card in the editor through its sheet (Enter on the card, then Visible off). */
    const hide = async (p, part) => {
        await p.evaluate(`document.getElementById('${ID[part]}').focus(), 1`);
        await key(p, 'Enter', 'Enter', 13);
        await h.eventually(async () => assert.ok(await p.evaluate('!!document.querySelector(".ov-arrange-sheet [data-visible]")')));
        await p.evaluate('document.querySelector(".ov-arrange-sheet [data-visible]").click(), document.querySelector(".ov-arrange-sheet [data-close]").click(), 1');
        assert.ok(await p.evaluate(`document.getElementById('${ID[part]}').hidden`), `${part} is hidden`);
    };
    const pending = (p) => p.evaluate(`JSON.parse(sessionStorage.getItem('ov-arrange-pending:7:computer') || 'null')`);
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
        store.set(user, layoutOf(['alerts', 'guide', 'chat', 'viewers', 'scenes', 'stream'], (l) => {
            Object.assign(entry(l, 'chat').style, { opacity: 0.5, label: false });
            entry(l, 'chat').place.h = 6; entry(l, 'viewers').place.y = 10; entry(l, 'scenes').place.y = 12; entry(l, 'stream').place.y = 14;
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
        holdNextPut = true;
        await p.evaluate('document.querySelector(".ov-arrange-bar [data-save]").click(), 1');
        await h.eventually(() => assert.ok(log.includes(`HELD ${user}`)));
        await reload(p);
        assert.ok(await p.evaluate(`document.getElementById('${ID.alerts}').hidden`), 'after the reload the tab shows the Save, not Network\'s old copy');
        release();
        await h.eventually(() => assert.strictEqual(log.filter((x) => x === `PUT ${user}`).length, 2, 'the Save is sent again, after the first'));
        assert.strictEqual(entry(store.get(user), 'alerts').visible, false, 'Network keeps it');
        await h.eventually(async () => assert.strictEqual(await p.evaluate(`sessionStorage.getItem('ov-arrange-pending:7:computer')`), null, 'nothing is left pending'));
        await p.close();
        // ── 4. reload-both-orders-and-502 (PR #1708's review). a) Save, the reload, then Reset, and the Save from before the
        //    reload reaches Network last: Live sends the Reset only after it, so Network ends at the default.
        store.clear();
        log.length = 0;
        p = await fresh();
        await openEditor(p);
        await hide(p, 'alerts');
        holdNextPut = true;
        await bar(p, 'save');
        await h.eventually(() => assert.ok(log.includes(`HELD ${user}`), 'the Save is at Network, unanswered'));
        await reload(p);
        assert.ok(await p.evaluate(`document.getElementById('${ID.alerts}').hidden`), 'the reload shows the Save');
        await openEditor(p);
        await bar(p, 'reset');
        await h.eventually(async () => assert.strictEqual(((await pending(p)) || {}).layout, null, 'the Reset is the newest press'));
        release();
        await h.eventually(() => assert.ok(log.includes(`RESET ${user}`)));
        assert.deepStrictEqual(log.filter((x) => /^(PUT|RESET) /.test(x)), [`PUT ${user}`, `PUT ${user}`, `RESET ${user}`], 'the older Save, its resend, then the Reset');
        assert.ok(!store.has(user), 'Network ends at the default: the newest press');
        await h.eventually(async () => assert.strictEqual(await pending(p), null, 'nothing is left pending'));
        await bar(p, 'done');
        assert.ok(!(await p.evaluate(`document.getElementById('${ID.alerts}').hidden`)), 'the tab shows the default');
        await p.close();

        // b) The same, but the Save from before the reload reaches Live only after the Reset: Live refuses it as older
        //    than a press that page already sent, and Network is not asked.
        store.clear();
        log.length = 0;
        p = await fresh();
        await openEditor(p);
        await hide(p, 'alerts');
        holdNextAtLive = true;
        await bar(p, 'save');
        await h.eventually(() => assert.ok(log.includes('HELD-AT-LIVE'), 'the Save is still on its way to Live'));
        await reload(p);
        await h.eventually(() => assert.ok(log.includes(`PUT ${user}`), 'the reload sends the Save again'));
        await openEditor(p);
        await bar(p, 'reset');
        await h.eventually(() => assert.ok(log.includes(`RESET ${user}`)));
        releaseAtLive();
        await h.eventually(() => assert.ok(log.includes('ANSWER PUT 409'), 'the late Save is refused as older'));
        assert.deepStrictEqual(log.filter((x) => /^(PUT|RESET) /.test(x)), [`PUT ${user}`, `RESET ${user}`]);
        assert.ok(!store.has(user), 'Network ends at the default');
        await p.close();

        // c) A Reset answered 502 (Network failed): the outcome is not known, so it stays pending and shown, is sent
        //    again, and lands. Before, it was dropped and the tab went back to the Save.
        store.set(user, layoutOf(['guide', 'chat', 'viewers', 'alerts', 'stream', 'scenes'], (l) => { entry(l, 'alerts').visible = false; }));
        log.length = 0;
        p = await fresh();
        assert.ok(await p.evaluate(`document.getElementById('${ID.alerts}').hidden`));
        await openEditor(p);
        failNextReset = true;
        await bar(p, 'reset');
        await h.eventually(() => assert.ok(log.includes(`FAILED ${user}`) && log.includes('ANSWER POST 502')));
        assert.strictEqual(((await pending(p)) || {}).layout, null, 'the Reset stays pending after the 502');
        await h.eventually(() => assert.ok(log.includes(`RESET ${user}`), 'and is sent again'), { timeout: 8000 });
        assert.ok(!store.has(user), 'Network ends at the default');
        await h.eventually(async () => assert.match(await status(p), /Reset to the default/));
        await h.eventually(async () => assert.strictEqual(await pending(p), null));
        await bar(p, 'done');
        assert.ok(!(await p.evaluate(`document.getElementById('${ID.alerts}').hidden`)), 'the tab shows the default');
        await p.close();

        // ── 5. new-edit-survives-older-ack: hide Alerts, Save (Network slow), hide Viewers while it is on its way. The
        //    answer acknowledges only what was sent: Viewers is still unsaved, Save is offered, and Done asks.
        store.clear();
        log.length = 0;
        p = await fresh();
        await openEditor(p);
        await hide(p, 'alerts');
        holdNextPut = true;
        await bar(p, 'save');
        await h.eventually(() => assert.ok(log.includes(`HELD ${user}`)));
        await hide(p, 'viewers');
        release();
        await h.eventually(() => assert.ok(store.has(user)));
        assert.strictEqual(entry(store.get(user), 'alerts').visible, false, 'Network has what was sent');
        assert.notStrictEqual(entry(store.get(user), 'viewers').visible, false, 'and not the newer change');
        await h.eventually(async () => assert.match(await status(p), /newer change is not saved yet/));
        assert.strictEqual(await p.evaluate('document.querySelector(".ov-arrange-bar [data-save]").disabled'), false, 'Save is offered for it');
        await p.evaluate('window.__asked = 0, window.confirm = () => { window.__asked++; return false; }, 1');
        await bar(p, 'done');
        assert.strictEqual(await p.evaluate('window.__asked'), 1, 'Done asks about the newer change');
        assert.ok(await p.evaluate('!!document.querySelector(".ov-arrange-bar")'), 'and stays when told to');
        await bar(p, 'save');
        await h.eventually(() => assert.strictEqual(entry(store.get(user), 'viewers').visible, false, 'the newer change saves'));
        await h.eventually(async () => assert.match(await status(p), /^Saved\./));
        await bar(p, 'done');
        assert.strictEqual(await p.evaluate('window.__asked'), 1, 'nothing left to ask about');
        assert.ok(!(await p.evaluate('!!document.querySelector(".ov-arrange-bar")')));
        await p.close();

        // ── 6. pointer-arrow-parity: Arrow Down on Chat, and dragging Chat below the middle of Viewers, give one layout.
        store.clear();
        p = await fresh();
        await openEditor(p);
        await p.evaluate(`document.getElementById('${ID.chat}').focus(), 1`);
        await key(p, 'ArrowDown', 'ArrowDown', 40);
        const byArrow = await p.evaluate('JSON.stringify(_dashArr.editor.layout())');
        const arrowOrder = await domOrder(p);
        const arrowSaid = await status(p);
        await p.close();
        p = await fresh();
        await openEditor(p);
        // Viewers at the bottom of the window, so the press (low in Chat) and the drop are both in view.
        await p.evaluate(`document.getElementById('${ID.viewers}').scrollIntoView({ block: 'end', behavior: 'instant' }), 1`);
        const box = (id) => p.evaluate(`(() => { const b = document.getElementById('${id}').getBoundingClientRect(); return { x: b.left + b.width / 2, top: b.top, mid: b.top + b.height / 2, bottom: b.bottom }; })()`);
        const chatBox = await box(ID.chat), viewersBox = await box(ID.viewers);
        assert.ok(chatBox.bottom - 20 > 0 && viewersBox.mid + 8 < 900, `both in the window: ${JSON.stringify([chatBox, viewersBox])}`);
        const mouse = (type, x, y) => p.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', buttons: type === 'mouseReleased' ? 0 : 1, clickCount: 1 });
        const y0 = chatBox.bottom - 20, y1 = viewersBox.mid + 8;
        await mouse('mousePressed', chatBox.x, y0);
        for (let i = 1; i <= 6; i++) await mouse('mouseMoved', chatBox.x, y0 + ((y1 - y0) * i) / 6);
        await mouse('mouseReleased', chatBox.x, y1);
        assert.strictEqual(await p.evaluate('JSON.stringify(_dashArr.editor.layout())'), byArrow, 'the drag gives the layout Arrow Down gives');
        assert.deepStrictEqual(await domOrder(p), arrowOrder, 'and the same reading and Tab order');
        noneCover(await shown(p));
        assert.strictEqual(await status(p), arrowSaid, 'and says the same: ' + arrowSaid);
        assert.ok(!(await p.evaluate('!!document.querySelector(".ov-arrange-sheet")')), 'a drag is not a long press');
        await bar(p, 'undo');
        assert.deepStrictEqual((await domOrder(p)).slice(0, 3), [ID.guide, ID.chat, ID.viewers], 'one Undo puts it back');
        await p.close();

        // ── 7. another-tab-account: a Save answered 502 waits to be sent again; meanwhile another tab of this browser
        //    signs in as person 8, so the session the retry carries is theirs. Before, it was kept in person 8's account.
        store.clear();
        log.length = 0;
        p = await fresh();
        await openEditor(p);
        await hide(p, 'alerts');
        failNextPut = true;
        await bar(p, 'save');
        await h.eventually(() => assert.ok(log.includes(`FAILED-PUT ${user}`) && log.includes('ANSWER PUT 502')));
        await p.evaluate(`localStorage.setItem('signed-in-as', '8'), 1`);
        await h.eventually(() => assert.strictEqual(log.filter((x) => x.startsWith('ANSWER PUT')).length, 2, 'the retry is sent'), { timeout: 8000 });
        assert.ok(log.includes('ANSWER PUT 409'), `the retry is refused as another account's: ${log.join(', ')}`);
        assert.ok(!store.has('8|computer'), 'nothing is kept in person 8\'s account');
        assert.ok(!store.has(user), 'nor yet in this person\'s');
        const kept = await pending(p);
        assert.ok(kept && kept.layout && entry(kept.layout, 'alerts').visible === false, 'the Save stays pending for this person');
        // This person signs in again: the reload sends it as them, and it lands in their account.
        await p.evaluate(`localStorage.removeItem('signed-in-as'), 1`);
        await reload(p);
        await h.eventually(() => assert.ok(store.has(user), 'sent again as this person'));
        assert.strictEqual(entry(store.get(user), 'alerts').visible, false);
        assert.ok(!store.has('8|computer'));
        await h.eventually(async () => assert.strictEqual(await pending(p), null, 'nothing is left pending'));
        await p.close();
        console.log('dashboard-arrange-chrome: Arrow Up reorders without covering, saved order/opacity/label/height drawn and tabbed; the editor is the tab\'s; Save then Reset lands in order; a cut-off Save survives a reload; reload-both-orders-and-502; new-edit-survives-older-ack; pointer-arrow-parity; another-tab-account');
    } finally {
        release();
        releaseAtLive();
        await browser.close();
        server.close();
    }
})().catch((e) => { console.error(e); process.exit(1); });
