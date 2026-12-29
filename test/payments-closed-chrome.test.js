'use strict';
// While OpenVibe takes no money (Billing's /rates `payments`, 2026-12-22) the subscribe and donate sheets sell nothing,
// in Billing's words when it is closed and in their own when nobody can say, and keep what is a person's own: Vibes they
// already have (at Billing's rate) and a creator's PowerChat. Coming back from paying says which of the outcomes it was.
//   node test/payments-closed-chrome.test.js
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const h = require('openvibe-shared/browser-harness');
const shared = require('openvibe-shared/files');

if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) { console.log('payments-closed-chrome: skipped (no Chrome)'); process.exit(0); }
const root = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
const app = read('public/js/app.js');
const back = app.split('\n').find((l) => l.includes('showCheckoutOutcome()'));
assert.ok(back, 'app.js loads the money feature when a checkout comes back');
assert.ok(app.indexOf(back) > app.lastIndexOf("document.addEventListener('DOMContentLoaded'"), 'when the page starts, not from a file that is not loaded yet');
// The page's own Vibes scale (app.js), asked at boot as the site does: a stand-in that always learns 2 hides a failed question.
const vibesAt = app.indexOf('window.ovVibes = (function () {');
const vibesScale = app.slice(vibesAt, app.indexOf('}());\n', vibesAt) + 6);
assert.ok(vibesAt > 0 && vibesScale.endsWith('}());\n'), 'window.ovVibes is in app.js');

const page = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<script src="/theme-loader.js"></script><link rel="stylesheet" href="/style.css"><link rel="stylesheet" href="/money.css"></head>
<body><div id="modal-overlay" class="show"><div class="modal"><div id="modal-content"></div></div></div>
<script>
const said = [], S = { config: {}, channel: {}, balance: 0, direct: false, wait: null };
window._appendTiers = (box) => { const n = document.createElement('p'); n.className = 'vip-tiers'; box.append(n); };
var currentUser = { id: 1 };
const toast = (text, type) => said.push([type, text]);
${vibesScale}window.ovVibes.ready();
window.OpenVibeNavbar = { openWallet: () => said.push(['wallet', '']), refreshWallet() {} };
async function api(p) {
    if (p === '/payments/config' && S.wait) { const config = S.config; await new Promise((go) => S.wait.push(go)); return config; }
    if (p === '/payments/config') { if (!S.config) throw new Error('away'); return S.config; }
    if (p.startsWith('/payments/channel/')) return S.channel;
    if (p === '/funds/balance') return S.balanceScale === null ? { balance: S.balance } : { balance: S.balance, scale: 2 };
    if (p.startsWith('/powerchat/donate-link')) return { mode: S.direct ? 'direct' : 'none' };
    return {};
}
window.ov = { load: async (name) => { said.push(['load', name]); await new Promise((r) => { const s = document.createElement('script'); s.src = '/vibes.js'; s.onload = r; document.head.append(s); }); } };
document.addEventListener('DOMContentLoaded', () => { ${back} });
</script></body></html>`;
const files = {
    '/theme-loader.js': ['text/javascript', () => fs.readFileSync(shared.path('theme-loader.js'))], '/vibes.js': ['text/javascript', () => read('public/js/vibes.js')],
    '/style.css': ['text/css', () => read('public/css/style.css')], '/money.css': ['text/css', () => read('public/css/features/money.css')],
};
let scaleFails = false;   // the question about the Vibes scale fails (Billing away at that moment)
let scaleAsked = 0;
const server = http.createServer((req, res) => {
    const at = new URL(req.url, 'http://x').pathname;
    if (at === '/api/payments/vibes-scale') { scaleAsked++; res.writeHead(scaleFails ? 503 : 200, { 'content-type': 'application/json' }); res.end(scaleFails ? '{"error":"away"}' : '{"scale":2}'); return; }
    const f = files[at];
    res.writeHead(200, { 'content-type': f ? f[0] : 'text/html' }); res.end(f ? f[1]() : page);
});

const CLOSED = { open: false, title: 'We’re not taking your money yet', message: 'OpenVibe isn’t where we want it to be.', note: '' };
const DUNNO = 'We can’t check payments right now';
const SELLS = { enabled: true, paymentsMaster: true, providers: { stripe: true, powerchat: true }, subPriceUsd: 5, vibesPerUsd: 100 };
const CHANNEL = { subject_id: 's', subscribed: false, subscriberCount: 0, priceUsd: 5, priceConfirmed: true, priceCents: 500, powerchat: { direct: true, site: true, siteTotalUsd: 5.5, feePct: 10 } };

(async () => {
    await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
    const base = `http://127.0.0.1:${server.address().port}`;
    const browser = await h.launch({ tmpDir: fs.mkdtempSync(path.join(os.tmpdir(), 'ov-pay-closed-')), args: ['--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'] });
    let done = 0;
    try {
        for (const width of [390, 1280]) for (const theme of ['paper', 'vibe']) {
            const p = await h.openPage(browser, await browser.newContext(), { width, height: 900 });
            const at = `${width}px ${theme}: `;
            await p.goto(`${base}/?ov-try=${theme}`);
            await p.evaluate(`ov.load('money').then(() => { said.length = 0; })`);
            const subscribe = async (state) => await p.evaluate(`(async () => {
                Object.assign(S, ${JSON.stringify(state)});
                document.getElementById('modal-content').innerHTML = openvibeSubscribeModal('mia');
                await _initSubscribe();
                const box = document.getElementById('subscribe-options');
                return { subscribed: /subscribed/.test(box.textContent), vip: box.querySelectorAll('.vip-tiers').length, units: box.dataset.priceUnits, says: [...box.querySelectorAll('button')].map((b) => b.textContent.trim()), pays: [...box.querySelectorAll('button')].map((b) => (b.getAttribute('onclick').match(/,'(\\w+)'\\)/) || [])[1]),
                    title: (box.querySelector('.payments-closed h4') || {}).textContent || '', off: box.querySelectorAll('.payments-closed-off li').length,
                    price: !document.getElementById('sub-price-line').hidden, wide: document.documentElement.scrollWidth };
            })()`);
            const donate = async (state) => await p.evaluate(`(async () => {
                said.length = 0; Object.assign(S, ${JSON.stringify(state)});
                window._donateStreamerId = () => 7; window._channelUsername = () => 'mia';
                document.getElementById('modal-content').innerHTML = openvibeBucksDonateModal();
                const shown = () => { const b = document.getElementById('modal-donate-buy'); return !!b && b.getClientRects().length > 0; };
                const early = shown();
                await _initDonateModal();
                return { early, buy: shown(), send: !!document.getElementById('modal-donate-send'), note: (document.querySelector('.payments-closed h4') || {}).textContent || '',
                    tip: document.getElementById('donate-powerchat-direct').style.display !== 'none', wallet: said.some((x) => x[0] === 'wallet'), line: document.getElementById('donate-balance-line').innerText };
            })()`);

            // Open: everything that sells is there (what the rest of this test takes away).
            const open = await subscribe({ config: { ...SELLS, payments: { open: true } }, channel: CHANNEL, balance: 0 });
            assert.deepStrictEqual([open.pays, open.title, open.price, open.vip], [['stripe', 'powerchat', 'powerchat_site', 'bucks'], '', true, 1], at + JSON.stringify(open));
            // Closed, and nobody can say (Billing away, a config without an answer): no way to pay, whatever else it lists.
            const states = [[CLOSED, CLOSED.title, 3], [{ open: false, unknown: true, title: DUNNO, message: 'x' }, DUNNO, 0], [undefined, DUNNO, 0]];
            for (const [payments, title, off] of states) {
                const config = { ...SELLS, payments };
                const none = await subscribe({ config, channel: CHANNEL, balance: 499 });
                assert.deepStrictEqual([none.pays, none.title, none.off, none.price, none.vip], [[], title, off, false, 0], at + JSON.stringify(none));
                assert.ok(none.wide <= width, at + 'fits');
                const own = await subscribe({ config, channel: CHANNEL, balance: 500 });
                assert.deepStrictEqual([own.pays, own.title, own.vip], [['bucks'], title, 0], at + 'Vibes a person has still subscribe: ' + JSON.stringify(own));
                assert.deepStrictEqual(own.says, ['Subscribe with Vibes: $5 a month (5.00 Vibes)'], at + 'and the button says what it takes');
                assert.strictEqual(own.units, '500', at + 'which is what goes with the press');
            }
            // The question at boot failed, and asked again it still fails: nothing has said the scale, so the button names no
            // count (500 units are never "500 Vibes" beside a wallet that says 5.00), and the press still sends the 500.
            const bootFails = async () => {
                scaleFails = true;
                await p.goto(`${base}/?ov-try=${theme}`);
                await p.evaluate(`ov.load('money').then(() => window.ovVibes.ready()).then(() => { said.length = 0; })`);
            };
            await bootFails();
            const blind = await subscribe({ config: { ...SELLS, payments: { open: true } }, channel: CHANNEL, balance: 0 });
            assert.deepStrictEqual([blind.says.at(-1), blind.units], ['Subscribe with Vibes: $5 a month', '500'], at + 'open, no scale known: no count');
            const mute = await subscribe({ config: { ...SELLS, payments: CLOSED }, channel: CHANNEL, balance: 500, balanceScale: null });
            assert.deepStrictEqual(mute.says, ['Subscribe with Vibes: $5 a month'], at + 'a balance that does not say its scale: no count');
            // Billing answers again: the next sheet asks once more, and names the count as the wallet does.
            scaleFails = false;
            const asked = scaleAsked;
            const again = await subscribe({ config: { ...SELLS, payments: { open: true } }, channel: CHANNEL, balance: 0, balanceScale: 2 });
            assert.deepStrictEqual([again.says.at(-1), scaleAsked - asked], ['Subscribe with Vibes: $5 a month (5.00 Vibes)', 1], at + 'asked again once');
            await subscribe({ config: { ...SELLS, payments: { open: true } }, channel: CHANNEL, balance: 0 });
            assert.strictEqual(scaleAsked - asked, 1, at + 'and not again once known');
            // Closed: the balance itself says what its units are.
            await bootFails();
            const late = await subscribe({ config: { ...SELLS, payments: CLOSED }, channel: CHANNEL, balance: 500 });
            assert.deepStrictEqual(late.says, ['Subscribe with Vibes: $5 a month (5.00 Vibes)'], at + 'never "500 Vibes"');
            scaleFails = false;
            // Closed and the price not confirmed: enough Vibes or not, there is no price to subscribe at, so only the words.
            const noPrice = await subscribe({ config: { ...SELLS, payments: CLOSED }, channel: { ...CHANNEL, priceConfirmed: false, priceCents: null }, balance: 5000 });
            assert.deepStrictEqual([noPrice.pays, noPrice.title, noPrice.vip], [[], CLOSED.title, 0], at + JSON.stringify(noPrice));
            // A membership someone has shows without the config, and nothing beside it sells.
            const mine = await subscribe({ config: null, channel: { ...CHANNEL, subscribed: true }, balance: 0 });
            assert.deepStrictEqual([mine.pays, mine.subscribed, mine.vip], [[], true, 0], at + JSON.stringify(mine));
            // $4.99 at 137 Vibes a dollar costs 684: 683 is not enough.
            const rate = { config: { ...SELLS, vibesPerUsd: 137, payments: CLOSED }, channel: { ...CHANNEL, priceUsd: 4.99, priceCents: 499 } };
            assert.deepStrictEqual([(await subscribe({ ...rate, balance: 683 })).pays, (await subscribe({ ...rate, balance: 684 })).pays], [[], ['bucks']], at + 'Billing’s rate');
            assert.deepStrictEqual((await subscribe({ ...rate, balance: 684 })).says, ['Subscribe with Vibes: $4.99 a month (6.84 Vibes)'], at + 'at that rate');

            // Donate: no Buy button and no wallet when closed or unknown; the form and a creator's own PowerChat stay.
            const buys = await donate({ config: { ...SELLS, payments: { open: true } }, balance: 0, direct: false });
            assert.deepStrictEqual([buys.early, buys.buy, buys.wallet, buys.note], [false, true, true, ''], at + 'Buy Vibes shows once Billing said open, not before');
            for (const [config, title] of [[{ ...SELLS, payments: CLOSED }, CLOSED.title], [null, DUNNO]]) {
                const x = await donate({ config, balance: 0, direct: true });
                assert.deepStrictEqual([x.buy, x.wallet, x.note, x.send, x.tip, /buy some/.test(x.line)], [false, false, title, true, true, false], at + JSON.stringify(x));
            }

            // Closed and opened again before Billing answered: each opening shows its own answer, whichever comes first, and
            // one that was closed for good says nothing and opens no wallet.
            for (const order of [[0, 1], [1, 0]]) {
                const got = await p.evaluate(`(async () => {
                    const openWith = (payments) => { S.config = { ...${JSON.stringify(SELLS)}, payments }; document.getElementById('modal-content').innerHTML = openvibeBucksDonateModal(); return _initDonateModal(); };
                    said.length = 0; S.balance = 0; S.direct = false; S.wait = [];
                    const runs = [openWith({ open: true }), openWith(${JSON.stringify(CLOSED)})];
                    while (S.wait.length < 2) await new Promise((r) => setTimeout(r, 5));
                    for (const i of ${JSON.stringify(order)}) { S.wait[i](); await runs[i]; }
                    S.wait = null;
                    const buy = document.getElementById('modal-donate-buy');
                    return { notes: document.querySelectorAll('.payments-closed').length, buy: !!buy, said: said.length };
                })()`);
                assert.deepStrictEqual(got, { notes: 1, buy: false, said: 0 }, `${at}answers in the order ${order}`);
            }
            const shut = await p.evaluate(`(async () => {
                said.length = 0; S.config = { ...${JSON.stringify(SELLS)}, payments: { open: true } }; S.wait = [];
                document.getElementById('modal-content').innerHTML = openvibeBucksDonateModal();
                const run = _initDonateModal(), overlay = document.getElementById('modal-overlay');
                while (!S.wait.length) await new Promise((r) => setTimeout(r, 5));
                overlay.classList.remove('show'); S.wait[0](); await run; overlay.classList.add('show'); S.wait = null;
                return said.length;
            })()`);
            assert.strictEqual(shut, 0, at + 'a closed sheet opens no wallet');

            // The link on the accent reads in every theme.
            await subscribe({ config: { ...SELLS, payments: CLOSED }, channel: CHANNEL, balance: 0 });
            if (process.env.SHOTS) fs.writeFileSync(path.join(process.env.SHOTS, `closed-${width}-${theme}.png`), Buffer.from((await p.send('Page.captureScreenshot', { format: 'png' })).data, 'base64'));
            const ratio = await p.evaluate(`(() => {
                const cs = getComputedStyle(document.querySelector('.payments-closed-go a'));
                const lum = (t) => t.match(/[\\d.]+/g).slice(0, 3).map((v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }).reduce((s, v, i) => s + v * [0.2126, 0.7152, 0.0722][i], 0);
                const a = lum(cs.color), b = lum(cs.backgroundColor);
                return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
            })()`);
            assert.ok(ratio >= 4.5, `${at}Read the code is ${ratio.toFixed(2)}:1`);

            // Back from PayPal: the page itself loads what says so, each outcome in its own words, and the address is clean.
            const words = new Set();
            for (const [outcome, type] of [['success', 'success'], ['closed', 'info'], ['unconfirmed', 'warning'], ['error', 'error'], ['cancel', 'info']]) {
                await p.goto(`${base}/?purchase=${outcome}&keep=1`);
                await h.eventually(async () => assert.ok(await p.evaluate('said.length > 1')), { timeout: 5000, every: 50 });
                const got = await p.evaluate('({ said, search: location.search })');
                assert.deepStrictEqual([got.said.map((x) => x[0]), got.search], [['load', type], '?keep=1'], at + outcome + JSON.stringify(got));
                words.add(got.said[1][1]);
            }
            assert.strictEqual(words.size, 5, at + 'five outcomes, five sentences');
            done++;
        }
    } finally { await browser.close(); server.close(); }
    console.log(`payments-closed-chrome: ${done} screens passed`);
})().catch((e) => { console.error(e); process.exit(1); });
