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
const code = [money[0], pick('ovTopLayer'), pick('showModal'), pick('closeModal')].join('\n');
const page = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<link rel="stylesheet" href="/style.css"><style>body{margin:0;background:#0b0f19;color:#e6edf7;font:14px system-ui}
#cover{position:fixed;inset:0;z-index:2147483647;cursor:text}</style></head><body>
<main style="height:1400px"><p>A channel page</p></main>
<div id="modal-overlay" class="modal-overlay"><div class="modal"><div id="modal-content"></div></div></div>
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
