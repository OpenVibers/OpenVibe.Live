'use strict';
// The fixture every test/modal-top-layer*-chrome.test.js shares (#1674: dialogs in the browser's top layer): Live's own
// showModal/closeModal, ovVibes and watcher from app.js, the real vibes.js, style.css and the shared navbar and Wallet,
// served from one loopback origin, with knobs that hold or fail the Wallet's script, the window's script and the boot
// Vibes scale, so each test picks the order things arrive in.
//
// The suite was one file until the 12-22 review on dd3cfb9f: at 60 cold pages it ran past the runner's 120 s watchdog
// on hosted CI and was killed without a word. Each file now runs a part of the matrix (both widths), and run() bounds
// it: past its budget it fails at once and names the step it was on.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const h = require('openvibe-shared/browser-harness');

const root = path.join(__dirname, '..', '..');
const sharedDir = path.join(root, 'node_modules', 'openvibe-shared');   // served at /shared/ as on the site
const app = fs.readFileSync(path.join(root, 'public/js/app.js'), 'utf8');
const pick = (name) => {
    const start = app.indexOf('function ' + name + '(');
    assert.notEqual(start, -1, name + ' is in app.js');
    return app.slice(start, app.indexOf('\n}\n', start) + 2);
};
const between = (from, to) => {
    const start = app.indexOf(from);
    assert.notEqual(start, -1, from + ' is in app.js');
    return app.slice(start, app.indexOf(to, start) + to.length);
};
const money = app.match(/const MONEY_MODALS = [^\n]+\n/);
assert.ok(money, 'MONEY_MODALS');
const seq = app.match(/let _ovDialogSeq = 0;[^\n]*\n/);
assert.ok(seq, '_ovDialogSeq');
const code = [between('window.ovVibes = (function () {', '}());\n'), money[0], seq[0], pick('ovDialogToken'), pick('ovDialogIsCurrent'),
    pick('ovTopLayer'), pick('_ovTopOpen'),
    pick('_ovRaiseToasts'), pick('toast'), pick('showModal'), pick('closeModal'), between('(function ovTopLayerWatch()', '\n})();')].join('\n');

const page = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<link rel="stylesheet" href="/style.css"><style>body{margin:0;background:#0b0f19;color:#e6edf7;font:14px system-ui}
#cover{position:fixed;left:0;right:0;top:0;height:100%;z-index:2147483647;cursor:text}
#page-donate{position:fixed;left:12px;bottom:12px;z-index:5}</style></head><body>
<main style="height:1400px"><p>A channel page</p></main>
<div id="modal-overlay" class="modal-overlay" onclick="closeModal()"><div class="modal" onclick="event.stopPropagation()"><div id="modal-content"></div></div></div>
<div id="toast-container" class="toast-container"></div>
<div id="cover">an embed or an extension's layer, over everything</div>
<button id="page-donate" onclick="showModal('donate')">Donate</button>
<script>
var currentUser = { id: 1, username: 'alice' }, currentStreamData = null;
// the balance answers 0 (or window.__balance); with window.__hold the test answers each ask itself, in the order it picks
var __replies = [];
// window.__holdLink keeps the PowerChat lookup out until __releaseLink(); a donation's amount goes into __sent;
// __balanceAsk is the last balance ask
var api = async (url, opts) => {
    if (url.startsWith('/funds/balance')) {
        if (window.__hold) return new Promise((ok) => __replies.push(ok));
        return { balance: window.__balance || 0, scale: window.__balanceScale === undefined ? 2 : window.__balanceScale };
    }
    if (url.startsWith('/powerchat/donate-link') && window.__holdLink) return new Promise((ok) => { window.__releaseLink = () => ok({}); });
    if (url === '/payments/config') return { payments: { open: true } };   // closed: payments-closed-chrome.test.js
    if (url === '/funds/donate') { (window.__sent = window.__sent || []).push(opts.body.amount); return {}; }
    return url.startsWith('/funds/goals') ? { goals: [] } : {};
};
var __api = api;
api = (url, opts) => { const r = __api(url, opts); if (url.startsWith('/funds/balance')) window.__balanceAsk = r; return r; };
var streamKeyModal = () => '', addGoalModal = () => '', createManagedStreamModal = () => '';
${code}
window.showModal = showModal; window.closeModal = closeModal;
</script>
<script src="/vibes.js"></script>
<script src="/shared/navbar.js"></script>
<script>OpenVibeNavbar.init({ auth: 'external', service: 'live', user: { id: 1, username: 'alice', display_name: 'Alice' },
    token: 'test-token', frameBase: location.origin + '/api/frame', messages: false });</script>
</body></html>`;

/** What the server does: every field is the test's to set (and put back) between its pages. */
const S = {
    bootScale: 2,          // what /api/payments/vibes-scale says at boot
    holdScale: false,      // the boot scale waits until releaseScale() (it answers after the balance)
    slowOnce: new Set(),   // a shared file named here answers late, once (the cold Wallet's stylesheet)
    holdWallet: false,     // the Wallet's script waits (a cold Wallet still on its way) until releaseWallet()
    failWallet: false,     // ... and then answers 404
    holdWindow: false,     // the window's script (ov-window.js, which ov-wallet.js loads before it mounts) waits
    failWindow: false,     // ... or answers 404: ov-wallet.js then mounts in its own modal <dialog>
    parked: [], parkedWindow: [], parkedScale: [],
};
S.releaseWallet = () => { S.holdWallet = false; S.parked.splice(0).forEach((go) => go()); };
S.releaseWindow = () => { S.holdWindow = false; S.parkedWindow.splice(0).forEach((go) => go()); };
S.releaseScale = () => { S.holdScale = false; S.parkedScale.splice(0).forEach((go) => go()); };

const server = http.createServer((req, res) => {
    const url = req.url.split('?')[0];
    const send = (type, body, status = 200) => { res.writeHead(status, { 'content-type': type, 'cache-control': 'no-store' }); res.end(body); };
    if (url === '/style.css') return send('text/css', fs.readFileSync(path.join(root, 'public/css/style.css')));
    if (url === '/vibes.js') return send('text/javascript', fs.readFileSync(path.join(root, 'public/js/vibes.js')));
    if (url === '/api/payments/vibes-scale') {
        const answer = () => send('application/json', JSON.stringify({ scale: S.bootScale }));
        if (S.holdScale) S.parkedScale.push(answer); else answer();
        return;
    }
    if (url.startsWith('/api/frame/')) return send('application/json', '{"error":"unavailable"}', 503);
    if (url.startsWith('/shared/')) {
        const file = path.resolve(sharedDir, url.slice('/shared/'.length));
        if (!file.startsWith(sharedDir + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) return send('text/plain', '', 404);
        const type = file.endsWith('.css') ? 'text/css' : file.endsWith('.js') ? 'text/javascript' : 'application/octet-stream';
        const name = path.basename(file);
        if (S.slowOnce.delete(name)) { setTimeout(() => send(type, fs.readFileSync(file)), 500); return; }
        if (S.holdWallet && /^ov-wallet.*\.js$/.test(name)) { S.parked.push(() => (S.failWallet ? send('text/plain', '', 404) : send(type, fs.readFileSync(file)))); return; }
        if (/^ov-window.*\.js$/.test(name) && (S.holdWindow || S.failWindow)) {
            const answer = () => (S.failWindow ? send('text/plain', '', 404) : send(type, fs.readFileSync(file)));
            if (S.holdWindow) S.parkedWindow.push(answer); else answer();
            return;
        }
        return send(type, fs.readFileSync(file));
    }
    if (url === '/') return send('text/html', page);
    return send('text/plain', '', 404);
});

const BLOCK = ['*://openvibe.network/*', '*://*.openvibe.network/*'];
/** The Donate dialog's Buy Vibes button. */
const BUY = `[...document.querySelectorAll('#modal-content button')].find((b) => /Buy Vibes/.test(b.textContent))`;
/** A full-window layer at a high z-index added on its own, then what the pointer meets at the dialog's button. */
const LATE = (button) => `(async () => {
    const l = document.createElement('div'); l.id = 'late-layer';
    l.style.cssText = 'position:fixed;inset:0;z-index:5000;background:rgba(200,0,0,.3)';
    document.body.appendChild(l);
    for (let i = 0; i < 3; i++) await new Promise((r) => requestAnimationFrame(() => r()));
    const b = ${button}; const r = b.getBoundingClientRect();
    return { lifted: l.matches(':popover-open'), hit: b.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)) };
})()`;
/** The shared Wallet window once it has settled: in the top layer, and whether its Close is what the pointer meets. */
const walletState = `(() => {
    const win = document.querySelector('.ovw[data-ov-window="ov-wallet"]:not(.is-out)');
    if (!win || win.getAnimations({ subtree: true }).some((a) => a.playState === 'running' && a.effect && a.effect.getComputedTiming().iterations !== Infinity)) return null;
    const x = win.querySelector('.ovw-x').getBoundingClientRect();
    return { lifted: win.matches(':popover-open'), xHit: !!document.elementFromPoint(x.left + x.width / 2, x.top + x.height / 2)?.closest('.ovw-x') };
})()`;
/** Either renderer's Wallet: the shared window, or ov-wallet.js's own <dialog>. */
const WALLETS = `'.ovw[data-ov-window="ov-wallet"], dialog.ov-wallet'`;

/**
 * Runs `body(t)` at a desktop and a phone width in one Chrome, with the fixture served. `t`: w, ht, base, S, load()
 * (a new page on the fixture), fresh() (one with Donate open, its 5.00 balance painted, every _initDonateModal run kept
 * in window.__inits), clickOn(q, selector), key(q, key, code, vk), step(label). Past `budgetMs` (under the runner's
 * 120 s) the file fails at once and says which step it was on.
 */
function run(name, summary, body, { budgetMs = 90000 } = {}) {
    if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) {
        console.log(`${name}: skipped (no Chrome)`);
        process.exit(0);
    }
    let at = 'starting Chrome';
    const started = Date.now();
    const watchdog = setTimeout(() => {
        console.error(`${name}: over its ${budgetMs / 1000} s budget, at: ${at}`);
        process.exit(1);
    }, budgetMs);
    (async () => {
        await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
        const base = `http://127.0.0.1:${server.address().port}`;
        const browser = await h.launch({ tmpDir: fs.mkdtempSync(path.join(os.tmpdir(), 'ov-modal-top-')) });
        try {
            for (const [w, ht] of [[1280, 800], [390, 844]]) {
                const load = async () => {
                    const q = await h.openPage(browser, await browser.newContext(), { width: w, height: ht, block: BLOCK });
                    await q.goto(base, { maxMs: 8000 });
                    return q;
                };
                const fresh = async () => {
                    const q = await load();
                    await q.evaluate(`(async () => {
                        window.__inits = []; const init = _initDonateModal;
                        _initDonateModal = function () { const r = init.apply(this, arguments); __inits.push(r); return r; };
                        window.__balance = 500; showModal('donate'); await __inits[__inits.length - 1];
                    })()`);
                    return q;
                };
                const clickOn = async (q, selector) => {
                    const r = await q.evaluate(`(() => { const b = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect(); return { x: b.left + b.width / 2, y: b.top + b.height / 2 }; })()`);
                    await q.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: r.x, y: r.y });
                    await q.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: r.x, y: r.y, button: 'left', clickCount: 1 });
                    await q.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: r.x, y: r.y, button: 'left', clickCount: 1 });
                };
                const key = async (q, k, code, vk) => {
                    await q.send('Input.dispatchKeyEvent', { type: 'keyDown', key: k, code, windowsVirtualKeyCode: vk });
                    await q.send('Input.dispatchKeyEvent', { type: 'keyUp', key: k, code, windowsVirtualKeyCode: vk });
                };
                const step = (label) => { at = `${w} px: ${label} (${Math.round((Date.now() - started) / 1000)} s in)`; };
                await body({ w, ht, base, S, load, fresh, clickOn, key, step });
            }
            console.log(`${name}: passed (${summary}) in ${Math.round((Date.now() - started) / 1000)} s`);
        } finally {
            clearTimeout(watchdog);
            await browser.close();
            server.close();
        }
    })().catch((e) => { console.error(`${name}: failed at: ${at}`); console.error(e); process.exit(1); });
}

module.exports = { run, S, BUY, LATE, walletState, WALLETS, h, assert };
