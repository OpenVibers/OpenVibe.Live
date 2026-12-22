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
const code = [between('window.ovVibes = (function () {', '}());\n'), money[0], pick('ovTopLayer'), pick('_ovTopOpen'),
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
var api = async (url) => url.startsWith('/funds/balance') ? { balance: 0, scale: 2 } : url.startsWith('/funds/goals') ? { goals: [] } : {};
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
const server = http.createServer((req, res) => {
    const url = req.url.split('?')[0];
    const send = (type, body, status = 200) => { res.writeHead(status, { 'content-type': type, 'cache-control': 'no-store' }); res.end(body); };
    if (url === '/style.css') return send('text/css', fs.readFileSync(path.join(root, 'public/css/style.css')));
    if (url === '/vibes.js') return send('text/javascript', fs.readFileSync(path.join(root, 'public/js/vibes.js')));
    if (url === '/api/payments/vibes-scale') return send('application/json', '{"scale":2}');
    if (url.startsWith('/api/frame/')) return send('application/json', '{"error":"unavailable"}', 503);
    if (url.startsWith('/shared/')) {
        const file = path.resolve(sharedDir, url.slice('/shared/'.length));
        if (!file.startsWith(sharedDir + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) return send('text/plain', '', 404);
        const type = file.endsWith('.css') ? 'text/css' : file.endsWith('.js') ? 'text/javascript' : 'application/octet-stream';
        const name = path.basename(file);
        if (slowOnce.delete(name)) { setTimeout(() => send(type, fs.readFileSync(file)), 500); return; }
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
            const key = async (k, code, vk) => {
                await p.send('Input.dispatchKeyEvent', { type: 'keyDown', key: k, code, windowsVirtualKeyCode: vk });
                await p.send('Input.dispatchKeyEvent', { type: 'keyUp', key: k, code, windowsVirtualKeyCode: vk });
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
        }
        console.log('modal-top-layer-chrome: passed (the dialog over any layer, late layers stay below, the real Wallet over Donate gives focus back inside it)');
    } finally {
        await browser.close();
        server.close();
    }
})().catch((e) => { console.error(e); process.exit(1); });
