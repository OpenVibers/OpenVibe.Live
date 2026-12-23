'use strict';
// Dialogs in the browser's top layer (#1674): a cold Wallet whose script fails.
// The fixture (Live's showModal/closeModal and watcher, real style.css, vibes.js, the shared navbar and Wallet, real
// Chromium) is test/helpers/modal-top-layer-page.js; the other parts of the matrix are the other
// test/modal-top-layer*-chrome.test.js files (split at the 12-22 review on dd3cfb9f: as one file it ran past the
// runner's 120 s watchdog).
//
// 12-22 review of #1674 on 8327841d:
//   (10) a cold Wallet's script that fails after its Donate closed, was replaced by Sign Up or was opened again sends the
//        page nowhere; only the Donate still open falls back to the network's Wallet page, as the navbar does.
//   node test/modal-top-layer-fallback-chrome.test.js
const { run, BUY, h, assert } = require('./helpers/modal-top-layer-page');

run('modal-top-layer-fallback-chrome', 'a failed cold Wallet navigates only for the Donate open now', async ({ w, base, S, load, fresh, clickOn, key, step }) => {
    let q;
    step('(10) a cold Wallet script that fails');
    // ── (10) a cold Wallet's script that fails: the Donate that asked for it is gone (closed, replaced by Sign Up,
    // opened again) → the page goes nowhere; the Donate still open → the network's Wallet page, as the navbar does
    for (const [what, next] of [['closed', `closeModal()`], ['replaced by Sign Up', `showModal('register')`],
        ['opened again', `(closeModal(), showModal('donate'))`], ['still open', ``]]) {
        const label = `${w} cold Wallet script fails, Donate ${what}`;
        q = await fresh();
        S.holdWallet = true; S.failWallet = true;
        await q.evaluate(`(() => {
            ${BUY}.id = 'donate-buy';
            window.__nav = [];
            navigation.addEventListener('navigate', (e) => { __nav.push(e.destination.url); e.preventDefault(); });
            window.__asks = []; const ow = _openWalletFromDonate;
            window._openWalletFromDonate = function () { const r = ow.apply(this, arguments);
                __asks.push(Promise.resolve(r).then(() => 'settled', (e) => 'failed: ' + (e && e.message))); return r; };
        })()`);
        await clickOn(q, '#donate-buy');
        await h.eventually(async () => assert.ok(S.parked.length > 0, `${label}: the Wallet's script is on its way`), { timeout: 8000 });
        await q.evaluate(`(() => { ${next}; })()`);
        S.releaseWallet();
        const s = await q.evaluate(`(async () => ({ asks: await Promise.all(__asks), nav: __nav, here: location.href === ${JSON.stringify(base + '/')} }))()`);
        assert.deepEqual(s, { asks: ['settled'], nav: what === 'still open' ? ['https://openvibe.network/wallet'] : [], here: true },
            `${label}: ${what === 'still open' ? 'the open Donate falls back to the network\'s Wallet page' : 'no stale navigation'}`);
        S.failWallet = false;
        await q.close();
    }
});
