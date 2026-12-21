'use strict';
// The owner, 12-20 (the Sign Up dialog over a channel page in Firefox on the Dell: "I am unable to click this sign in
// button … I can click only at a certain edge of the button. Fix for any and all buttons"): an open dialog lives in the
// browser's top layer, so no page layer, embed or extension overlay (here a full-screen layer at the highest z-index)
// can sit over its buttons. Live's own showModal/closeModal, real style.css, real Chromium: the dialog's button is what
// the pointer meets at its centre and its edges, the dialog keeps its look (a dark scrim, the card centred), and once
// closed the page is back as it was.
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
const app = fs.readFileSync(path.join(root, 'public/js/app.js'), 'utf8');
const pick = (name) => {
    const start = app.indexOf('function ' + name + '(');
    assert.notEqual(start, -1, name + ' is in app.js');
    return app.slice(start, app.indexOf('\n}\n', start) + 2);
};
const money = app.match(/const MONEY_MODALS = [^\n]+\n/);
assert.ok(money, 'MONEY_MODALS');
const watch = app.slice(app.indexOf('(function ovTopLayerWatch()'), app.indexOf('})();', app.indexOf('(function ovTopLayerWatch()')) + 5);
assert.ok(watch.startsWith('(function ovTopLayerWatch()'), 'the watcher is in app.js');
// zero balance: Donate opens the wallet with the reason inside it (Shared #968's note), no toast and nothing left behind
// the sheet (12-20 and 12-21 reviews)
const vibes = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'vibes.js'), 'utf8');
const zeroBranch = vibes.slice(vibes.indexOf('if (bal < 1 && !directAvailable)'), vibes.indexOf('if (bal < 1 && !directAvailable)') + 500);
const opens = zeroBranch.indexOf('openWallet(');
assert.ok(opens > 0 && /openWallet\(\{\s*note:\s*`[^`]*Vibes[^`]*`/.test(zeroBranch) && !/toast\(/.test(zeroBranch.slice(0, opens)),
    'Donate at zero opens the wallet with its reason as the note, and no toast over it');
const code = [money[0], pick('ovTopLayer'), pick('_ovTopOpen'), pick('_ovRaiseToasts'), pick('toast'), pick('showModal'), pick('closeModal'), watch].join('\n');
const page = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<link rel="stylesheet" href="/style.css"><style>body{margin:0;background:#0b0f19;color:#e6edf7;font:14px system-ui}
#cover{position:fixed;inset:0;z-index:2147483647;cursor:text}</style></head><body>
<main style="height:1400px"><p>A channel page</p></main>
<div id="modal-overlay" class="modal-overlay"><div class="modal"><div id="modal-content"></div></div></div>
<div id="toast-container" class="toast-container"></div>
<div id="cover">an embed or an extension's layer, over everything</div>
<script>
var streamKeyModal = () => '', addGoalModal = () => '', createManagedStreamModal = () => '', openvibeBucksDonateModal = () => '',
    openvibeBucksCashoutModal = () => '', addRewardModal = () => '';
${code}
window.showModal = showModal; window.closeModal = closeModal;
</script></body></html>`;
const server = http.createServer((req, res) => {
    if (req.url.split('?')[0] === '/style.css') { res.writeHead(200, { 'content-type': 'text/css' }); return res.end(fs.readFileSync(path.join(root, 'public/css/style.css'))); }
    res.writeHead(200, { 'content-type': 'text/html' }); res.end(page);
});

(async () => {
    await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
    const base = `http://127.0.0.1:${server.address().port}`;
    const browser = await h.launch({ tmpDir: fs.mkdtempSync(path.join(os.tmpdir(), 'ov-modal-top-')) });
    try {
        for (const [w, ht] of [[1366, 768], [390, 844]]) {
            const p = await h.openPage(browser, await browser.newContext(), { width: w, height: ht });
            await p.goto(base, { maxMs: 6000 });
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
            const closed = await p.evaluate(`(() => { closeModal(); const o = document.getElementById('modal-overlay');
                return { display: getComputedStyle(o).display, top: o.matches(':popover-open'), cover: document.elementFromPoint(innerWidth / 2, innerHeight / 2).id }; })()`);
            assert.deepEqual(closed, { display: 'none', top: false, cover: 'cover' }, `${w}: closed, the page is as it was`);
            // a direct opener (Subscribe, Redeem, API Token, Chat tools add .show themselves): the watcher takes it up too
            const direct = await p.evaluate(`(async () => {
                const o = document.getElementById('modal-overlay');
                document.getElementById('modal-content').innerHTML = '<button class="btn" id="redeem">Redeem</button>';
                o.classList.add('show');
                await new Promise((r) => setTimeout(r, 30));
                const b = document.getElementById('redeem').getBoundingClientRect();
                return { top: o.matches(':popover-open'), hit: document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2).id };
            })()`);
            assert.deepEqual(direct, { top: true, hit: 'redeem' }, `${w}: a dialog opened directly is on top too`);
            // what opens over the dialog (the Buy Vibes wallet, the icon picker: a fixed layer added to the page) is above it
            const nested = await p.evaluate(`(async () => {
                const sheet = document.createElement('div');
                sheet.id = 'wallet'; sheet.style.cssText = 'position:fixed;left:20px;right:20px;bottom:20px;height:180px;z-index:3000;background:#123';
                sheet.innerHTML = '<button id="buy" style="width:100%;height:60px">Buy Vibes</button>';
                document.body.appendChild(sheet);
                await new Promise((r) => setTimeout(r, 30));
                const b = document.getElementById('buy').getBoundingClientRect();
                const cs = getComputedStyle(sheet);
                return { hit: document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2).id, bg: cs.backgroundColor, border: cs.borderTopWidth };
            })()`);
            assert.deepEqual(nested, { hit: 'buy', bg: 'rgb(17, 34, 51)', border: '0px' }, `${w}: a layer opened over the dialog is on top of it and keeps its look`);
            // cold: the wallet's stylesheet arrives after the wallet itself (the first Buy Vibes), once as a <style> and once
            // as a <link> that fires load; it still ends up above the dialog. A layer that was on screen before stays below.
            const cold = await p.evaluate(`(async () => {
                const hit = (id) => { const b = document.getElementById(id).getBoundingClientRect(); return document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2).id; };
                const w1 = document.createElement('div'); w1.className = 'cold-wallet';
                w1.innerHTML = '<button id="buy-cold" style="width:100%;height:60px">Buy Vibes</button>';
                document.body.appendChild(w1);
                await new Promise((r) => setTimeout(r, 120));
                const st = document.createElement('style');
                st.textContent = '.cold-wallet{position:fixed;left:30px;right:30px;top:120px;height:120px;z-index:3100;background:#234}';
                document.head.appendChild(st);
                await new Promise((r) => setTimeout(r, 400));
                const a = hit('buy-cold');
                w1.remove();
                const w2 = document.createElement('div'); w2.className = 'link-wallet';
                w2.innerHTML = '<button id="buy-link" style="width:100%;height:60px">Buy Vibes</button>';
                document.body.appendChild(w2);
                const ln = document.createElement('link'); ln.rel = 'stylesheet';
                ln.href = 'data:text/css,' + encodeURIComponent('.link-wallet{position:fixed;left:30px;right:30px;top:140px;height:100px;z-index:3100;background:#345}');
                await new Promise((r) => { ln.onload = r; ln.onerror = r; document.head.appendChild(ln); });
                await new Promise((r) => setTimeout(r, 30));
                const b = hit('buy-link');
                w2.remove();
                await new Promise((r) => setTimeout(r, 30));
                // back to the dialog after the wallet closes: its own button answers again, and the old cover stays below
                const back = hit('redeem');
                const cover = document.getElementById('cover');
                return { a, b, back, coverLifted: cover.hasAttribute('popover') };
            })()`);
            assert.deepEqual(cold, { a: 'buy-cold', b: 'buy-link', back: 'redeem', coverLifted: false }, `${w}: a wallet whose CSS arrives late still opens above the dialog, and closing it returns to the dialog`);
            // zero balance: Donate says so in a toast, then opens the wallet; the wallet's Close under the toast still answers,
            // and once the wallet closes a toast takes clicks again
            const zero = await p.evaluate(`(async () => {
                document.getElementById('redeem').focus();
                toast('You don’t have any Vibes yet', 'info');
                const w = document.createElement('div'); w.className = 'zero-wallet';
                w.innerHTML = '<button id="wallet-close" style="position:absolute;right:20px;top:4px;width:120px;height:48px">Close</button>';
                document.body.appendChild(w);
                const st = document.createElement('style');
                st.textContent = '.zero-wallet{position:fixed;left:0;right:0;top:60px;height:240px;z-index:3100;background:#123}';
                document.head.appendChild(st);
                await new Promise((r) => setTimeout(r, 400));
                const tb = document.querySelector('#toast-container .toast').getBoundingClientRect();
                const cb = document.getElementById('wallet-close').getBoundingClientRect();
                const wr = w.getBoundingClientRect();
                const covers = !(tb.right <= wr.left || tb.left >= wr.right || tb.bottom <= wr.top || tb.top >= wr.bottom);
                const overlap = !covers;   // the toast is off the wallet entirely (its Close icon is visible)
                document.getElementById('wallet-close').focus();
                const pts = [[cb.left + 4, cb.top + cb.height / 2], [cb.left + cb.width / 2, cb.top + cb.height / 2], [cb.right - 4, cb.top + cb.height / 2]];
                const closeHits = pts.map(([x, y]) => document.elementFromPoint(x, y)?.id);
                const toastShown = document.getElementById('toast-container').matches(':popover-open') && getComputedStyle(document.querySelector('#toast-container .toast')).visibility !== 'hidden';
                w.remove();
                await new Promise((r) => setTimeout(r, 30));
                const focusBack = document.activeElement && document.activeElement.id;
                // the earlier wallet (#wallet) is still open over the dialog: clicks still pass; once it closes too, they don't
                const stillThrough = getComputedStyle(document.querySelector('#toast-container .toast')).pointerEvents;
                document.getElementById('wallet').remove();
                await new Promise((r) => setTimeout(r, 30));
                const back = stillThrough + '/' + getComputedStyle(document.querySelector('#toast-container .toast')).pointerEvents;
                document.querySelectorAll('#toast-container .toast').forEach((x) => x.remove());
                return { overlap, closeHits, toastShown, back, focusBack };
            })()`);
            assert.ok(zero.overlap, `${w}: the toast moves off the wallet, so its Close icon shows`);
            assert.deepEqual({ closeHits: zero.closeHits, toastShown: zero.toastShown, back: zero.back, focusBack: zero.focusBack },
                { closeHits: ['wallet-close', 'wallet-close', 'wallet-close'], toastShown: true, back: 'none/auto', focusBack: 'redeem' }, `${w}: a toast over the wallet stays readable and lets its Close through`);
            // an error toast while the dialog is open is above it
            const toasted = await p.evaluate(`(async () => {
                toast('Payment failed: try again', 'error');
                await new Promise((r) => setTimeout(r, 30));
                const t = document.querySelector('#toast-container .toast');
                const r = t.getBoundingClientRect();
                return { above: t.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)) };
            })()`);
            assert.deepEqual(toasted, { above: true }, `${w}: an error toast shows above the open dialog`);
            await p.evaluate("document.getElementById('wallet')?.remove(); closeModal()");
            // opened again (a second dialog in the same visit)
            assert.ok(await p.evaluate(`(() => { showModal('login'); return document.getElementById('modal-overlay').matches(':popover-open'); })()`), `${w}: it opens again`);
            await p.close();
        }
        console.log('modal-top-layer-chrome: passed (the dialog over any layer, its look kept, closes clean, opens again)');
    } finally {
        await browser.close();
        server.close();
    }
})().catch((e) => { console.error(e); process.exit(1); });
