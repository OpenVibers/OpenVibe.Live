'use strict';
// The owner, 12-20 (the Sign Up dialog over a channel page in Firefox on the Dell: "I am unable to click this sign in
// button … I can click only at a certain edge of the button. Fix for any and all buttons"): an open dialog lives in the
// browser's top layer, so no page layer, embed or extension overlay (here a full-screen layer at the highest z-index)
// can sit over its buttons. Live's own showModal/closeModal and watcher, real style.css, real Chromium.
//
// 12-21 review of #1674:
//   (1) a layer that turns up by itself while a dialog is open (late, or whose CSS arrives late) stays below it: only the
//       dialog's own surfaces (ovOverDialog) go above, so nothing can rise over Sign Up's button and take its clicks;
//   (2) the real Donate-at-zero flow (vibes.js → the shared navbar's openWallet → ov-wallet.js in ov-window.js, loaded
//       cold, the window's stylesheet late): the Wallet opens above Donate with its reason, and its Escape and Close give
//       focus back inside Donate, never to the page's Donate button behind the dialog.
// 12-21 review of #1674 on 726d1566:
//   (3) while a cold Wallet loads, a layer that turns up by itself is not taken for it: only the Wallet's own window and
//       scrim are lifted, so the late layer never covers Donate (or the Sign Up that replaced it) and the real Wallet's
//       Close is still above Donate when it arrives; the claim belongs to the Donate that made it;
//   (4) Donate's balance reply belongs to the exact Donate that asked: after it closed, was replaced or was opened again
//       it opens no Wallet and paints nothing.
// 12-21 review of #1674 on cfd201fb:
//   (5) Donate's surface is the Wallet its own call opened, not any Wallet-shaped window: with another Wallet on its way
//       (the #vibes link's, the menu's), before or after Donate's, Donate's Wallet is the one above Donate with its Close
//       answering, the other is never lifted, and Close gives focus back inside Donate;
//   (6) a Wallet lives and dies with the Donate that asked for it: one still up when Sign Up replaces Donate, or Donate is
//       opened again, leaves the top layer and closes; one that arrives after Sign Up replaced Donate is closed and never
//       takes Sign Up's focus (3b);
//   (7) a stale balance reply changes neither the balance nor the page's Vibes scale (what a typed amount is worth).
// 12-21 review of #1674 on f2cd69d8:
//   (8) a Wallet Donate asked for, whose Donate closed, was replaced by Sign Up or was opened again before it could mount
//       (its script, or the window's script, still on the way), never mounts: in the shared window and in ov-wallet.js's
//       own <dialog> (where ov-window.js cannot load), it takes no focus, and the native one never leaves Sign Up inert;
//   (9) the native <dialog> Wallet over Donate: above it, Escape gives focus back inside Donate, and when Sign Up replaces
//       Donate it closes and Sign Up takes the click;
//   (5b) with another Wallet on the page under the dialog, mounted before or after Donate's, the keyboard is Donate's
//       Wallet's: focus is in it (and goes back to it when anything gives it to the other), and Escape closes it, not the
//       hidden one, which stays.
// 12-22 review of #1674 on 8327841d:
//   (10) a cold Wallet's script that fails after its Donate closed, was replaced by Sign Up or was opened again sends the
//        page nowhere; only the Donate still open falls back to the network's Wallet page, as the navbar does;
//   (11) two native <dialog> Wallets, in both mount orders: the one on top takes Escape, and Donate's, closed, gives focus
//        back inside Donate, never to the competing Wallet (an older one is closed as Donate's arrives);
//   (12) the balance's scale counts the moment the balance answers: boot scale 0, the balance's 2, the optional PowerChat
//        lookup still out, a typed 5 is sent as 500 units.
//   node test/modal-top-layer-chrome.test.js
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const h = require('openvibe-shared/browser-harness');

if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) {
    console.log('modal-top-layer-chrome: skipped (no Chrome)');
    process.exit(0);
}
const root = path.join(__dirname, '..');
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
        return { balance: window.__balance || 0, scale: 2 };
    }
    if (url.startsWith('/powerchat/donate-link') && window.__holdLink) return new Promise((ok) => { window.__releaseLink = () => ok({}); });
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

// The window's stylesheet answers late the first time (the cold Wallet arrives before its CSS: review round 3)
const slowOnce = new Set(['ov-window.css']);
let bootScale = 2;   // what /api/payments/vibes-scale says at boot
// The Wallet's script waits while the test holds it (a cold Wallet still on its way), and goes once it lets go
let holdWallet = false, failWallet = false;   // failWallet: the held script answers 404 when let go
const parked = [];
const releaseWallet = () => { holdWallet = false; parked.splice(0).forEach((go) => go()); };
// The window's script (ov-window.js, which ov-wallet.js loads before it mounts) waits while the test holds it, and with
// failWindow answers 404: ov-wallet.js then mounts in its own modal <dialog>
let holdWindow = false, failWindow = false;
const parkedWindow = [];
const releaseWindow = () => { holdWindow = false; parkedWindow.splice(0).forEach((go) => go()); };
const server = http.createServer((req, res) => {
    const url = req.url.split('?')[0];
    const send = (type, body, status = 200) => { res.writeHead(status, { 'content-type': type, 'cache-control': 'no-store' }); res.end(body); };
    if (url === '/style.css') return send('text/css', fs.readFileSync(path.join(root, 'public/css/style.css')));
    if (url === '/vibes.js') return send('text/javascript', fs.readFileSync(path.join(root, 'public/js/vibes.js')));
    if (url === '/api/payments/vibes-scale') return send('application/json', JSON.stringify({ scale: bootScale }));
    if (url.startsWith('/api/frame/')) return send('application/json', '{"error":"unavailable"}', 503);
    if (url.startsWith('/shared/')) {
        const file = path.resolve(sharedDir, url.slice('/shared/'.length));
        if (!file.startsWith(sharedDir + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) return send('text/plain', '', 404);
        const type = file.endsWith('.css') ? 'text/css' : file.endsWith('.js') ? 'text/javascript' : 'application/octet-stream';
        const name = path.basename(file);
        if (slowOnce.delete(name)) { setTimeout(() => send(type, fs.readFileSync(file)), 500); return; }
        if (holdWallet && /^ov-wallet.*\.js$/.test(name)) { parked.push(() => (failWallet ? send('text/plain', '', 404) : send(type, fs.readFileSync(file)))); return; }
        if (/^ov-window.*\.js$/.test(name) && (holdWindow || failWindow)) {
            const answer = () => (failWindow ? send('text/plain', '', 404) : send(type, fs.readFileSync(file)));
            if (holdWindow) parkedWindow.push(answer); else answer();
            return;
        }
        return send(type, fs.readFileSync(file));
    }
    if (url === '/') return send('text/html', page);
    return send('text/plain', '', 404);
});

(async () => {
    await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
    const base = `http://127.0.0.1:${server.address().port}`;
    const browser = await h.launch({ tmpDir: fs.mkdtempSync(path.join(os.tmpdir(), 'ov-modal-top-')) });
    try {
        for (const [w, ht] of [[1280, 800], [390, 844]]) {
            slowOnce.add('ov-window.css');
            const p = await h.openPage(browser, await browser.newContext(), { width: w, height: ht, block: ['*://openvibe.network/*', '*://*.openvibe.network/*'] });
            await p.goto(base, { maxMs: 8000 });
            let keyPage = null;   // the page the key goes to (the first page, then each fresh one)
            const key = async (k, code, vk) => {
                const on = keyPage || p;
                await on.send('Input.dispatchKeyEvent', { type: 'keyDown', key: k, code, windowsVirtualKeyCode: vk });
                await on.send('Input.dispatchKeyEvent', { type: 'keyUp', key: k, code, windowsVirtualKeyCode: vk });
            };
            const click = async (selector) => {
                const r = await p.evaluate(`(() => { const b = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect(); return { x: b.left + b.width / 2, y: b.top + b.height / 2 }; })()`);
                await p.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: r.x, y: r.y });
                await p.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: r.x, y: r.y, button: 'left', clickCount: 1 });
                await p.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: r.x, y: r.y, button: 'left', clickCount: 1 });
            };

            // ── Sign Up over a layer at the top z-index: the button is what the pointer meets, the dialog keeps its look
            const open = await p.evaluate(`(() => {
                showModal('register');
                const o = document.getElementById('modal-overlay');
                const a = document.querySelector('#modal-content a.btn');
                const r = a.getBoundingClientRect();
                const hits = [0.5, 0.1, 0.9].map((fx) => a.contains(document.elementFromPoint(r.left + r.width * fx, r.top + r.height / 2)));
                const cs = getComputedStyle(o); const or = o.getBoundingClientRect();
                const card = document.querySelector('#modal-overlay .modal').getBoundingClientRect();
                return { hits, top: o.matches(':popover-open'), display: cs.display, bg: cs.backgroundColor,
                    full: or.left === 0 && or.top === 0 && Math.abs(or.width - document.documentElement.clientWidth) <= 1 && Math.abs(or.height - document.documentElement.clientHeight) <= 1,
                    centred: Math.abs((card.left + card.right) / 2 - or.width / 2) < 2, border: cs.borderTopWidth };
            })()`);
            assert.deepEqual(open.hits, [true, true, true], `${w}: the button is what the pointer meets, centre and both edges, over a layer at the top z-index`);
            assert.ok(open.top, `${w}: the open dialog is in the top layer`);
            assert.equal(open.display, 'flex');
            assert.equal(open.bg, 'rgba(0, 0, 0, 0.7)', `${w}: the dark scrim, not the browser's popover box`);
            assert.ok(open.full && open.centred && open.border === '0px', `${w}: the overlay fills the window and the card is centred: ${JSON.stringify(open)}`);

            // ── (1) a layer that turns up later by itself (an extension's, an embed's, a banner), at once or once its CSS
            // arrives (a <style>, a <link> that fires load), never rises over Sign Up and never takes its clicks
            const late = await p.evaluate(`(async () => {
                const a = document.querySelector('#modal-content a.btn');
                const hits = () => { const r = a.getBoundingClientRect(); return [0.5, 0.1, 0.9].map((fx) => a.contains(document.elementFromPoint(r.left + r.width * fx, r.top + r.height / 2))); };
                const tick = () => new Promise((r) => requestAnimationFrame(() => r()));
                const l1 = document.createElement('div'); l1.id = 'late-now';
                l1.style.cssText = 'position:fixed;inset:0;z-index:3000;background:rgba(200,0,0,.3)';
                document.body.appendChild(l1);
                await tick();
                const now = hits();
                const l2 = document.createElement('div'); l2.className = 'late-styled';
                document.body.appendChild(l2);
                await tick();
                const st = document.createElement('style');
                st.textContent = '.late-styled{position:fixed;inset:0;z-index:2147483000;background:rgba(0,200,0,.3)}';
                document.head.appendChild(st);
                l2.classList.add('shown');
                await tick();
                const styled = hits();
                const l3 = document.createElement('div'); l3.className = 'late-linked';
                document.body.appendChild(l3);
                const ln = document.createElement('link'); ln.rel = 'stylesheet';
                ln.href = 'data:text/css,' + encodeURIComponent('.late-linked{position:fixed;inset:0;z-index:2147483000;background:rgba(0,0,200,.3)}');
                await new Promise((r) => { ln.onload = r; ln.onerror = r; document.head.appendChild(ln); });
                await tick();
                const linked = hits();
                const lifted = [l1, l2, l3].filter((n) => n.hasAttribute('popover')).length;
                [l1, l2, l3, st, ln].forEach((n) => n.remove());
                return { now, styled, linked, lifted };
            })()`);
            assert.deepEqual(late, { now: [true, true, true], styled: [true, true, true], linked: [true, true, true], lifted: 0 },
                `${w}: a layer that turns up while Sign Up is open stays below it, and Sign Up's button keeps its clicks`);
            const closed = await p.evaluate(`(() => { closeModal(); const o = document.getElementById('modal-overlay');
                return { display: getComputedStyle(o).display, top: o.matches(':popover-open'), cover: document.elementFromPoint(innerWidth / 2, innerHeight / 2).id }; })()`);
            assert.deepEqual(closed, { display: 'none', top: false, cover: 'cover' }, `${w}: closed, the page is as it was`);

            // a direct opener (Subscribe, Redeem, API Token, Chat tools add .show themselves): the watcher takes it up too
            const direct = await p.evaluate(`(async () => {
                const o = document.getElementById('modal-overlay');
                document.getElementById('modal-content').innerHTML = '<button class="btn" id="redeem">Redeem</button>';
                o.classList.add('show');
                await Promise.resolve();
                const b = document.getElementById('redeem').getBoundingClientRect();
                return { top: o.matches(':popover-open'), hit: document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2).id };
            })()`);
            assert.deepEqual(direct, { top: true, hit: 'redeem' }, `${w}: a dialog opened directly is on top too`);
            // an error toast while the dialog is open is above it
            const toasted = await p.evaluate(`(async () => {
                toast('Payment failed: try again', 'error');
                const t = document.querySelector('#toast-container .toast');
                const r = t.getBoundingClientRect();
                const above = t.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2));
                document.querySelectorAll('#toast-container .toast').forEach((x) => x.remove());
                closeModal();
                return { above };
            })()`);
            assert.deepEqual(toasted, { above: true }, `${w}: an error toast shows above the open dialog`);

            // ── (2) Donate at zero, the real flow: the page's Donate button (behind the dialog) has focus, Donate opens, finds
            // no Vibes and opens the shared Wallet (cold: navbar → ov-wallet.js → ov-window.js, the window's CSS late)
            await p.evaluate(`document.getElementById('cover').remove(); document.getElementById('page-donate').focus(); document.getElementById('page-donate').click()`);
            const walletUp = async (what) => h.eventually(async () => {
                const s = await p.evaluate(`(() => {
                    const win = document.querySelector('.ovw[data-ov-window="ov-wallet"]:not(.is-out)');
                    if (!win) return null;
                    const x = win.querySelector('.ovw-x').getBoundingClientRect();
                    const reason = document.getElementById('ov-wallet-reason');
                    // settled: a phone's sheet slides up, so its Close is where it stays only once it has arrived
                    if (win.getAnimations({ subtree: true }).some((a) => a.playState === 'running' && a.effect && a.effect.getComputedTiming().iterations !== Infinity)) return null;
                    return { lifted: win.matches(':popover-open'), xHit: !!document.elementFromPoint(x.left + x.width / 2, x.top + x.height / 2)?.closest('.ovw-x'),
                        fixed: getComputedStyle(win).position === 'fixed', inWallet: win.contains(document.activeElement),
                        reason: reason ? reason.textContent : '', described: win.getAttribute('aria-describedby') };
                })()`);
                assert.ok(s && s.lifted && s.fixed && s.xHit && s.inWallet, `${w} ${what}: the Wallet is above Donate, its Close answers and has focus: ${JSON.stringify(s)}`);
                return s;
            }, { timeout: 8000 });
            const focusIn = async (what, expectId) => h.eventually(async () => {
                const s = await p.evaluate(`(() => {
                    const a = document.activeElement;
                    return { gone: !document.querySelector('.ovw[data-ov-window="ov-wallet"]'), donateOpen: document.getElementById('modal-overlay').matches(':popover-open'),
                        inDonate: !!(a && document.getElementById('modal-overlay').contains(a)), id: a ? (a.id || a.textContent.trim().slice(0, 20)) : null };
                })()`);
                assert.ok(s.gone && s.donateOpen && s.inDonate, `${w} ${what}: the Wallet closed and focus is inside Donate, not behind it: ${JSON.stringify(s)}`);
                if (expectId) assert.equal(s.id, expectId, `${w} ${what}: focus is back on ${expectId}`);
                return s;
            }, { timeout: 4000 });

            const cold = await walletUp('cold, at zero');
            assert.match(cold.reason, /Donating needs Vibes\. Your balance is 0\.00/, `${w}: the Wallet says why it opened`);
            assert.equal(cold.described, 'ov-wallet-reason', `${w}: the reason is read with the Wallet's name`);
            // a toast over the Wallet never takes its Close's clicks, and takes clicks again once it closes
            const through = await p.evaluate(`(() => { toast('Saved', 'info'); const x = document.querySelector('.ovw[data-ov-window="ov-wallet"] .ovw-x').getBoundingClientRect();
                return { xHit: !!document.elementFromPoint(x.left + x.width / 2, x.top + x.height / 2)?.closest('.ovw-x'),
                    pe: getComputedStyle(document.querySelector('#toast-container .toast')).pointerEvents }; })()`);
            assert.deepEqual(through, { xHit: true, pe: 'none' }, `${w}: a toast over the Wallet lets its Close through`);
            await key('Escape', 'Escape', 27);
            await focusIn('Escape', 'buy some');
            assert.equal(await p.evaluate(`getComputedStyle(document.querySelector('#toast-container .toast')).pointerEvents`), 'auto', `${w}: toasts take clicks again`);
            await p.evaluate(`document.querySelectorAll('#toast-container .toast').forEach((x) => x.remove())`);

            // warm: "buy some" in the balance line, then the Wallet's own Close
            await click('#donate-balance-line a');
            await walletUp('warm, from buy some');
            await click('.ovw[data-ov-window="ov-wallet"] .ovw-x');
            await focusIn('Close', 'buy some');

            // the Buy Vibes button, then Escape: back on that button
            await p.evaluate(`[...document.querySelectorAll('#modal-content button')].find((b) => /Buy Vibes/.test(b.textContent)).id = 'donate-buy'`);
            await click('#donate-buy');
            await walletUp('from Buy Vibes');
            await key('Escape', 'Escape', 27);
            await focusIn('Escape from Buy Vibes', 'donate-buy');

            // the page's Donate button never had focus back while Donate was open, and Donate closes clean
            const end = await p.evaluate(`(() => { closeModal(); return { top: document.getElementById('modal-overlay').matches(':popover-open'), lifted: document.querySelectorAll('[data-ov-top]:popover-open:not(#toast-container)').length }; })()`);
            assert.deepEqual(end, { top: false, lifted: 0 }, `${w}: Donate closed, nothing left in the top layer`);
            // opened again (a second dialog in the same visit)
            assert.ok(await p.evaluate(`(() => { showModal('login'); return document.getElementById('modal-overlay').matches(':popover-open'); })()`), `${w}: it opens again`);
            await p.close();

            // ── (3) a layer that turns up while a cold Wallet loads is not the Wallet (each case on a fresh page: cold)
            const fresh = async () => {
                const q = await h.openPage(browser, await browser.newContext(), { width: w, height: ht, block: ['*://openvibe.network/*', '*://*.openvibe.network/*'] });
                await q.goto(base, { maxMs: 8000 });
                // Donate with Vibes (no Wallet of its own), its balance painted; every _initDonateModal run is kept to wait on
                keyPage = q;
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
            const BUY = `[...document.querySelectorAll('#modal-content button')].find((b) => /Buy Vibes/.test(b.textContent))`;
            // a full-window layer at a high z-index added on its own, then what the pointer meets at the dialog's button
            const LATE = (button) => `(async () => {
                const l = document.createElement('div'); l.id = 'late-layer';
                l.style.cssText = 'position:fixed;inset:0;z-index:5000;background:rgba(200,0,0,.3)';
                document.body.appendChild(l);
                for (let i = 0; i < 3; i++) await new Promise((r) => requestAnimationFrame(() => r()));
                const b = ${button}; const r = b.getBoundingClientRect();
                return { lifted: l.matches(':popover-open'), hit: b.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)) };
            })()`;
            const walletState = `(() => {
                const win = document.querySelector('.ovw[data-ov-window="ov-wallet"]:not(.is-out)');
                if (!win || win.getAnimations({ subtree: true }).some((a) => a.playState === 'running' && a.effect && a.effect.getComputedTiming().iterations !== Infinity)) return null;
                const x = win.querySelector('.ovw-x').getBoundingClientRect();
                return { lifted: win.matches(':popover-open'), xHit: !!document.elementFromPoint(x.left + x.width / 2, x.top + x.height / 2)?.closest('.ovw-x') };
            })()`;

            // (3a) Buy Vibes, the Wallet still loading, a layer turns up: it stays under Donate; the Wallet that then
            // arrives is above Donate and its Close answers
            let q = await fresh();
            holdWallet = true;
            await q.evaluate(`${BUY}.id = 'donate-buy'`);
            await clickOn(q, '#donate-buy');
            const lateOverDonate = await q.evaluate(LATE(`document.getElementById('donate-buy')`));
            assert.deepEqual(lateOverDonate, { lifted: false, hit: true }, `${w}: a layer that turns up while the cold Wallet loads stays under Donate`);
            releaseWallet();
            await h.eventually(async () => {
                const s = await q.evaluate(walletState);
                assert.ok(s && s.lifted && s.xHit, `${w}: the real Wallet arrives above Donate (and the late layer) with its Close answering: ${JSON.stringify(s)}`);
            }, { timeout: 8000 });
            assert.equal(await q.evaluate(`document.getElementById('late-layer').matches(':popover-open')`), false, `${w}: the late layer was never lifted`);
            await clickOn(q, '.ovw[data-ov-window="ov-wallet"] .ovw-x');
            await h.eventually(async () => assert.ok(await q.evaluate(`!document.querySelector('.ovw[data-ov-window="ov-wallet"]')`), `${w}: the Wallet closed`), { timeout: 4000 });

            // ── (4) the balance reply belongs to the Donate that asked (the Wallet's opener counted, not opened)
            const replies = await q.evaluate(`(async () => {
                window.__opened = 0; OpenVibeNavbar.openWallet = () => { __opened++; };
                document.getElementById('late-layer').remove();
                closeModal(); window.__hold = true; __replies.length = 0;
                const out = {};
                // closed before its zero balance came back
                showModal('donate'); let p = __inits[__inits.length - 1]; closeModal();
                __replies.shift()({ balance: 0, scale: 2 }); await p;
                out.closed = { opened: __opened, open: document.getElementById('modal-overlay').classList.contains('show') };
                // replaced by Sign Up before it came back
                showModal('donate'); p = __inits[__inits.length - 1]; showModal('register');
                __replies.shift()({ balance: 0, scale: 2 }); await p;
                out.replaced = { opened: __opened, signUp: /Sign Up/.test(document.querySelector('#modal-content h3').textContent), donate: !!document.getElementById('donate-balance-line') };
                closeModal();
                // opened again: the new Donate's answer (5.00) comes first, the old one's (0) after it
                showModal('donate'); const a = __inits[__inits.length - 1]; const ra = __replies.shift(); closeModal();
                showModal('donate'); const b = __inits[__inits.length - 1]; const rb = __replies.shift();
                rb({ balance: 500, scale: 2 }); await b;
                // (7) the old reply says another scale: it must not change what a typed 5 is worth in the open Donate
                ra({ balance: 0, scale: 0 }); await a;
                out.reopened = { opened: __opened, line: document.getElementById('donate-balance-line').textContent.trim() };
                out.scale = { scale: window.ovVibes.scale, five: window.ovVibes.units('5'), chip: document.querySelector('[data-vibes-units="500"]').textContent };
                // and closed before it came back: the same
                showModal('donate'); const c = __inits[__inits.length - 1]; const rc = __replies.shift(); closeModal();
                rc({ balance: 0, scale: 0 }); await c;
                out.scaleClosed = window.ovVibes.scale;
                // and the Donate open now, at zero, still opens the Wallet
                closeModal(); showModal('donate'); p = __inits[__inits.length - 1];
                __replies.shift()({ balance: 0, scale: 2 }); await p;
                out.current = { opened: __opened };
                window.__hold = false; closeModal();
                return out;
            })()`);
            assert.deepEqual(replies.closed, { opened: 0, open: false }, `${w}: a zero balance that comes back after Donate closed opens no Wallet`);
            assert.deepEqual(replies.replaced, { opened: 0, signUp: true, donate: false }, `${w}: nor after Sign Up replaced Donate`);
            assert.deepEqual(replies.reopened, { opened: 0, line: 'Your balance: 5.00 Vibes' }, `${w}: an old reply never writes over a reopened Donate's newer balance`);
            assert.deepEqual(replies.scale, { scale: 2, five: 500, chip: '5.00 Vibes' }, `${w}: an old reply never changes the Vibes scale the open Donate converts with`);
            assert.equal(replies.scaleClosed, 2, `${w}: nor one that comes back after Donate closed`);
            assert.deepEqual(replies.current, { opened: 1 }, `${w}: the open Donate at zero still opens the Wallet`);
            await q.close();

            // (3b) Buy Vibes, then Sign Up replaces Donate while the Wallet loads: a layer that turns up stays under Sign
            // Up (the claim was that Donate's), and the Wallet that arrives later is not lifted over Sign Up either
            q = await fresh();
            holdWallet = true;
            await q.evaluate(`${BUY}.id = 'donate-buy'`);
            await clickOn(q, '#donate-buy');
            await q.evaluate(`showModal('register'); document.querySelector('#modal-content a.btn').id = 'signup-go'; document.getElementById('signup-go').focus()`);
            const lateOverSignUp = await q.evaluate(LATE(`document.querySelector('#modal-content a.btn')`));
            assert.deepEqual(lateOverSignUp, { lifted: false, hit: true }, `${w}: a layer that turns up after Sign Up replaced Donate stays under Sign Up`);
            // the Wallet Donate asked for, let go now, never mounts over Sign Up: (8), in both renderers
            releaseWallet();
            await q.close();

            // ── (5) another Wallet on its way, before Donate's and after it: Donate's own (told apart here by its note) is
            // the one above Donate, the other is not lifted, and Donate's Close gives focus back inside Donate
            for (const [order, how] of [['other first', 'Escape'], ['Donate first', 'Escape'], ['other first', 'Close'], ['Donate first', 'Close']]) {
                q = await fresh();
                holdWallet = true;
                await q.evaluate(`(() => {
                    ${BUY}.id = 'donate-buy';
                    const other = () => { OpenVibeNavbar.openWallet(); };   // the #vibes link's, the menu's: no note
                    const donate = () => { _openWalletFromDonate(document.getElementById('donate-buy'), { note: 'From Donate' }); };
                    if (${JSON.stringify(order)} === 'other first') { other(); donate(); } else { donate(); other(); }
                })()`);
                releaseWallet();
                const both = await h.eventually(async () => {
                    const s = await q.evaluate(`(() => {
                        const wins = [...document.querySelectorAll('.ovw[data-ov-window="ov-wallet"]:not(.is-out)')];
                        if (wins.length !== 2 || wins.some((x) => x.getAnimations({ subtree: true }).some((a) => a.playState === 'running' && a.effect && a.effect.getComputedTiming().iterations !== Infinity))) return null;
                        const mine = wins.find((x) => x.querySelector('#ov-wallet-reason')), other = wins.find((x) => !x.querySelector('#ov-wallet-reason'));
                        if (!mine || !other) return { mine: !!mine, other: !!other };
                        mine.id = 'wallet-donate';
                        const x = mine.querySelector('.ovw-x').getBoundingClientRect();
                        return { mine: mine.matches(':popover-open'), xHit: !!document.elementFromPoint(x.left + x.width / 2, x.top + x.height / 2)?.closest('#wallet-donate .ovw-x'),
                            other: other.matches(':popover-open') };
                    })()`);
                    assert.deepEqual(s, { mine: true, xHit: true, other: false }, `${w} ${order}: Donate's own Wallet is above Donate with its Close answering, the other Wallet is not lifted: ${JSON.stringify(s)}`);
                    return s;
                }, { timeout: 8000 });
                assert.ok(both);
                // (5b) the keyboard is Donate's Wallet's, whichever Wallet mounted last: focus is in it, and goes back to it
                // when anything gives it to the hidden one
                await h.eventually(async () => {
                    assert.equal(await q.evaluate(`document.getElementById('wallet-donate').contains(document.activeElement)`), true,
                        `${w} ${order}: focus is in Donate's Wallet, the one that is up, not the hidden one`);
                }, { timeout: 4000 });
                const pulled = await q.evaluate(`(() => {
                    const other = [...document.querySelectorAll('.ovw[data-ov-window="ov-wallet"]')].find((x) => x.id !== 'wallet-donate');
                    other.querySelector('.ovw-x').focus();
                    return { inMine: document.getElementById('wallet-donate').contains(document.activeElement), inOther: other.contains(document.activeElement) };
                })()`);
                assert.deepEqual(pulled, { inMine: true, inOther: false }, `${w} ${order}: focus given to the hidden Wallet goes back to Donate's`);
                if (how === 'Escape') await key('Escape', 'Escape', 27); else await clickOn(q, '#wallet-donate .ovw-x');
                await h.eventually(async () => {
                    const s = await q.evaluate(`({ gone: !document.getElementById('wallet-donate'),
                        other: [...document.querySelectorAll('.ovw[data-ov-window="ov-wallet"]')].filter((x) => !x.classList.contains('is-out')).map((x) => x.matches(':popover-open')),
                        inDonate: document.getElementById('modal-overlay').contains(document.activeElement) && !!document.getElementById('donate-balance-line') })`);
                    assert.deepEqual(s, { gone: true, other: [false], inDonate: true }, `${w} ${order}, ${how}: Donate's Wallet closed (the hidden one stays, under the dialog) and focus is back inside Donate`);
                }, { timeout: 4000 });
                await q.close();
            }

            // ── (6) Donate's Wallet up, then Sign Up replaces Donate, or Donate is opened again: the Wallet goes with the
            // Donate it belonged to (out of the top layer at once, closed), and the dialog open now keeps its clicks and focus
            for (const [what, next, button] of [['Sign Up replaces Donate', `showModal('register')`, '#modal-content a.btn'],
                ['Donate opened again', `showModal('donate')`, '#modal-content button[data-vibes-units="100"]']]) {
                q = await fresh();
                await q.evaluate(`${BUY}.id = 'donate-buy'`);
                await clickOn(q, '#donate-buy');
                await h.eventually(async () => {
                    const s = await q.evaluate(walletState);
                    assert.ok(s && s.lifted && s.xHit, `${w} ${what}: Donate's Wallet is up: ${JSON.stringify(s)}`);
                }, { timeout: 8000 });
                const at = await q.evaluate(`(() => { ${next};
                    const win = document.querySelector('.ovw[data-ov-window="ov-wallet"]');
                    return new Promise((ok) => requestAnimationFrame(() => requestAnimationFrame(() => {
                        const b = document.querySelector(${JSON.stringify(button)}).getBoundingClientRect();
                        ok({ lifted: !!(win && win.matches(':popover-open')), hit: !!document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2)?.closest(${JSON.stringify(button)}) });
                    })));
                })()`);
                assert.deepEqual(at, { lifted: false, hit: true }, `${w} ${what}: the old Donate's Wallet leaves the top layer at once and the dialog open now takes the clicks`);
                await h.eventually(async () => {
                    const s = await q.evaluate(`({ wallet: document.querySelectorAll('.ovw[data-ov-window="ov-wallet"]').length, inDialog: document.getElementById('modal-overlay').contains(document.activeElement) })`);
                    assert.deepEqual(s, { wallet: 0, inDialog: true }, `${w} ${what}: the old Donate's Wallet is closed and focus is inside the dialog open now`);
                }, { timeout: 4000 });
                await q.close();
            }

            // ── (8) a Wallet Donate asked for never mounts once its Donate is gone (closed, replaced by Sign Up, opened again)
            // while its script, or the window's script, is still on the way: in the shared window and in ov-wallet.js's own
            // modal <dialog>. Nothing of it reaches the page, it takes no focus, and Sign Up is never left inert.
            const WALLETS = `'.ovw[data-ov-window="ov-wallet"], dialog.ov-wallet'`;
            for (const renderer of ['window', 'native']) {
                for (const held of ['wallet script', 'window script']) {
                    for (const [what, next] of [['closed', `(closeModal(), document.getElementById('page-donate'))`],
                        ['replaced by Sign Up', `(showModal('register'), document.querySelector('#modal-content a.btn'))`],
                        ['opened again', `(closeModal(), showModal('donate'), document.querySelector('#modal-content button[data-vibes-units="100"]'))`]]) {
                        const label = `${w} ${renderer}, ${held} held, Donate ${what}`;
                        q = await fresh();
                        failWindow = renderer === 'native';
                        if (held === 'wallet script') holdWallet = true; else holdWindow = true;
                        await q.evaluate(`(() => {
                            ${BUY}.id = 'donate-buy';
                            window.__asks = []; const ow = _openWalletFromDonate;
                            window._openWalletFromDonate = function () { const r = ow.apply(this, arguments);
                                __asks.push(Promise.resolve(r).then((v) => (v === null ? 'cancelled' : 'opened'), (e) => 'failed: ' + (e && e.message))); return r; };
                            window.__mounts = 0;
                            new MutationObserver((rs) => rs.forEach((r) => r.addedNodes.forEach((n) => { if (n.nodeType === 1 && n.matches(${WALLETS})) __mounts++; })))
                                .observe(document.body, { childList: true });
                            window.__focusLog = [];
                            document.addEventListener('focusin', (e) => __focusLog.push(e.target.closest(${WALLETS}) ? 'wallet' : (e.target.id || e.target.tagName)), true);
                        })()`);
                        await clickOn(q, '#donate-buy');
                        // the call is on its way: its Wallet's script, or (that loaded and the Wallet asked for) the window's, waits
                        await h.eventually(async () => assert.ok(held === 'wallet script' ? parked.length > 0 : parkedWindow.length > 0, `${label}: the Wallet is on its way`), { timeout: 8000 });
                        const focusId = await q.evaluate(`(() => { const f = ${next}; if (!f.id) f.id = 'focus-me';
                            f.addEventListener('click', (e) => { e.preventDefault(); window.__clicked = f.id; }); f.focus(); __focusLog.length = 0; return f.id; })()`);
                        if (held === 'wallet script') releaseWallet(); else releaseWindow();
                        const s = await q.evaluate(`(async () => {
                            const asks = await Promise.all(__asks);
                            for (let i = 0; i < 3; i++) await new Promise((r) => requestAnimationFrame(() => r()));
                            return { asks, mounts: __mounts, stolen: __focusLog.includes('wallet'), focus: document.activeElement.id,
                                wallets: document.querySelectorAll(${WALLETS}).length, open: document.getElementById('modal-overlay').classList.contains('show') };
                        })()`);
                        assert.deepEqual(s, { asks: ['cancelled'], mounts: 0, stolen: false, focus: focusId, wallets: 0, open: what !== 'closed' },
                            `${label}: the Wallet never mounts, takes no focus, and what had focus keeps it`);
                        if (what !== 'closed') {
                            // the dialog open now takes a real click (never inert under a stale native Wallet)
                            await clickOn(q, '#' + focusId);
                            assert.equal(await q.evaluate(`window.__clicked`), focusId, `${label}: the dialog open now takes the click`);
                        }
                        // held at the window's script, the Wallet's own open was under way and stopped just before it mounted
                        if (held === 'window script') assert.equal(await q.evaluate(`!!window.OVWindow`), renderer === 'window', `${label}: the ${renderer} renderer was the one on the way`);
                        failWindow = false;
                        await q.close();
                    }
                }
            }

            // ── (9) the native <dialog> Wallet (ov-window.js cannot load): over Donate, its Escape gives focus back inside
            // Donate; when Sign Up replaces Donate it closes, and Sign Up takes the click
            failWindow = true;
            q = await fresh();
            await q.evaluate(`${BUY}.id = 'donate-buy'`);
            const nativeUp = async (what) => h.eventually(async () => {
                const s = await q.evaluate(`(() => { const d = document.querySelector('dialog.ov-wallet[open]'); if (!d) return null;
                    const x = d.querySelector('.ov-wallet-close').getBoundingClientRect();
                    return { xHit: !!document.elementFromPoint(x.left + x.width / 2, x.top + x.height / 2)?.closest('.ov-wallet-close'), inWallet: d.contains(document.activeElement) }; })()`);
                assert.deepEqual(s, { xHit: true, inWallet: true }, `${w} native, ${what}: the Wallet's <dialog> is above Donate with focus in it`);
            }, { timeout: 8000 });
            await clickOn(q, '#donate-buy');
            await nativeUp('from Buy Vibes');
            await key('Escape', 'Escape', 27);
            await h.eventually(async () => {
                const s = await q.evaluate(`({ gone: !document.querySelector('dialog.ov-wallet'), focus: document.activeElement.id })`);
                assert.deepEqual(s, { gone: true, focus: 'donate-buy' }, `${w} native: Escape closes the Wallet and focus is back on Buy Vibes, inside Donate`);
            }, { timeout: 4000 });
            await clickOn(q, '#donate-buy');
            await nativeUp('again');
            await q.evaluate(`(() => { showModal('register'); const a = document.querySelector('#modal-content a.btn'); a.id = 'signup-go';
                a.addEventListener('click', (e) => { e.preventDefault(); window.__clicked = a.id; }); })()`);
            await h.eventually(async () => {
                const s = await q.evaluate(`({ wallets: document.querySelectorAll('dialog.ov-wallet').length, inDialog: document.getElementById('modal-overlay').contains(document.activeElement) })`);
                assert.deepEqual(s, { wallets: 0, inDialog: true }, `${w} native: Donate's Wallet closes when Sign Up replaces Donate, focus inside Sign Up`);
            }, { timeout: 4000 });
            await clickOn(q, '#signup-go');
            assert.equal(await q.evaluate(`window.__clicked`), 'signup-go', `${w} native: Sign Up takes the click`);
            failWindow = false;
            await q.close();

            // ── (10) a cold Wallet's script that fails: the Donate that asked for it is gone (closed, replaced by Sign Up,
            // opened again) → the page goes nowhere; the Donate still open → the network's Wallet page, as the navbar does
            for (const [what, next] of [['closed', `closeModal()`], ['replaced by Sign Up', `showModal('register')`],
                ['opened again', `(closeModal(), showModal('donate'))`], ['still open', ``]]) {
                const label = `${w} cold Wallet script fails, Donate ${what}`;
                q = await fresh();
                holdWallet = true; failWallet = true;
                await q.evaluate(`(() => {
                    ${BUY}.id = 'donate-buy';
                    window.__nav = [];
                    navigation.addEventListener('navigate', (e) => { __nav.push(e.destination.url); e.preventDefault(); });
                    window.__asks = []; const ow = _openWalletFromDonate;
                    window._openWalletFromDonate = function () { const r = ow.apply(this, arguments);
                        __asks.push(Promise.resolve(r).then(() => 'settled', (e) => 'failed: ' + (e && e.message))); return r; };
                })()`);
                await clickOn(q, '#donate-buy');
                await h.eventually(async () => assert.ok(parked.length > 0, `${label}: the Wallet's script is on its way`), { timeout: 8000 });
                await q.evaluate(`(() => { ${next}; })()`);
                releaseWallet();
                const s = await q.evaluate(`(async () => ({ asks: await Promise.all(__asks), nav: __nav, here: location.href === ${JSON.stringify(base + '/')} }))()`);
                assert.deepEqual(s, { asks: ['settled'], nav: what === 'still open' ? ['https://openvibe.network/wallet'] : [], here: true },
                    `${label}: ${what === 'still open' ? 'the open Donate falls back to the network\'s Wallet page' : 'no stale navigation'}`);
                failWallet = false;
                await q.close();
            }

            // ── (11) two native <dialog> Wallets (ov-window.js cannot load), mounted in either order: the one on top takes
            // Escape, and Donate's, closed, gives focus back inside Donate (Buy Vibes), never to the competing Wallet
            failWindow = true;
            for (const order of ['other first', 'Donate first']) {
                const label = `${w} native, ${order}`;
                q = await fresh();
                // both opens wait at the window's script, each on its own request (Chromium would share one between them and
                // let both go in either order), answered 404 one at a time: the order they mount in is the test's
                holdWindow = true;
                await q.evaluate(`(() => {
                    ${BUY}.id = 'donate-buy';
                    let n = 0; const add = Node.prototype.appendChild;
                    Node.prototype.appendChild = function (c) { if (c && c.tagName === 'SCRIPT' && /\\/ov-window\\.js/.test(c.src)) c.src += '&ask=' + (++n); return add.call(this, c); };
                })()`);
                const other = `OpenVibeNavbar.openWallet()`;   // the #vibes link's, the menu's: no note
                const donate = `_openWalletFromDonate(document.getElementById('donate-buy'), { note: 'From Donate' })`;
                for (const [i, call] of (order === 'other first' ? [other, donate] : [donate, other]).entries()) {
                    await q.evaluate(`(() => { ${call}; })()`);
                    await h.eventually(async () => assert.equal(parkedWindow.length, i + 1, `${label}: Wallet ${i + 1} waits for its window`), { timeout: 8000 });
                }
                const NATIVE = `(() => {
                    const open = [...document.querySelectorAll('dialog.ov-wallet[open]')];
                    const mine = open.find((d) => d.querySelector('#ov-wallet-reason'));
                    const a = document.activeElement;
                    return { open: open.length, mine: !!mine, focus: mine && mine.contains(a) ? "Donate's Wallet" : a && a.closest('dialog.ov-wallet') ? 'other Wallet'
                        : document.getElementById('modal-overlay').contains(a) ? (a.id || 'Donate') : 'page' };
                })()`;
                holdWindow = false;
                parkedWindow.shift()();
                await h.eventually(async () => assert.equal(await q.evaluate(`document.querySelectorAll('dialog.ov-wallet').length`), 1, `${label}: the first Wallet is up`), { timeout: 8000 });
                parkedWindow.shift()();
                // Donate's Wallet arrived last: it is the only one (the older one closed as it came), and has the keyboard;
                // the other arrived last: it is on top of Donate's, and has the keyboard
                const up = order === 'other first' ? { open: 1, mine: true, focus: "Donate's Wallet" } : { open: 2, mine: true, focus: 'other Wallet' };
                await h.eventually(async () => assert.deepEqual(await q.evaluate(NATIVE), up,
                    `${label}: the Wallets are up`), { timeout: 8000 });
                await key('Escape', 'Escape', 27);
                if (order === 'Donate first') {
                    // Escape closed the one on top, not Donate's under it, and the keyboard is back in Donate's
                    await h.eventually(async () => assert.deepEqual(await q.evaluate(NATIVE), { open: 1, mine: true, focus: "Donate's Wallet" },
                        `${label}: Escape closes the Wallet on top (the other), Donate's stays with the keyboard`), { timeout: 4000 });
                    await key('Escape', 'Escape', 27);
                }
                await h.eventually(async () => assert.deepEqual(await q.evaluate(NATIVE), { open: 0, mine: false, focus: 'donate-buy' },
                    `${label}: Donate's Wallet closed and focus is back on Buy Vibes, inside Donate`), { timeout: 4000 });
                await q.evaluate(`document.getElementById('donate-buy').addEventListener('click', () => { window.__clicked = 'donate-buy'; }, { capture: true, once: true })`);
                await q.evaluate(`window._openWalletFromDonate = () => null`);
                await clickOn(q, '#donate-buy');
                assert.equal(await q.evaluate(`window.__clicked`), 'donate-buy', `${label}: Donate takes the click (nothing modal is left over it)`);
                await q.close();
            }
            failWindow = false;

            // ── (12) boot scale 0, the balance says 2 while the optional PowerChat lookup is still out: a typed 5 is 500 units
            bootScale = 0;
            q = await h.openPage(browser, await browser.newContext(), { width: w, height: ht, block: ['*://openvibe.network/*', '*://*.openvibe.network/*'] });
            await q.goto(base, { maxMs: 8000 });
            const scaled = await q.evaluate(`(async () => {
                const boot = await ovVibes.ready();
                currentStreamData = { user_id: 7 }; window.__holdLink = true; window.__balance = 500;
                showModal('donate');
                await __balanceAsk;   // the balance has answered; the PowerChat lookup has not
                document.getElementById('modal-donate-amount').value = '5';
                window.__sent = [];
                await doDonate();
                const out = { boot, scale: ovVibes.scale, sent: __sent };
                window.__releaseLink();
                return out;
            })()`);
            assert.deepEqual(scaled, { boot: 0, scale: 2, sent: [500] }, `${w}: a typed 5 is sent at the balance's scale (500 units) while the PowerChat lookup is out`);
            bootScale = 2;
            await q.close();
        }
        console.log('modal-top-layer-chrome: passed (the dialog over any layer, late layers stay below, the real Wallet over Donate gives focus back inside it, only the Wallet takes its claim, a late balance belongs to its Donate, a Wallet is the one its Donate’s call opened and goes with that Donate, a stale Wallet never mounts in either renderer, the keyboard is the visible Wallet’s, a failed cold Wallet navigates only for the Donate open now, the native Wallet on top takes Escape, a typed amount uses the balance’s scale)');
    } finally {
        await browser.close();
        server.close();
    }
})().catch((e) => { console.error(e); process.exit(1); });
