'use strict';
// Dialogs in the browser's top layer (#1674): a stale Wallet never mounts, in ov-wallet.js's own <dialog>.
// The fixture (Live's showModal/closeModal and watcher, real style.css, vibes.js, the shared navbar and Wallet, real
// Chromium) is test/helpers/modal-top-layer-page.js; the other parts of the matrix are the other
// test/modal-top-layer*-chrome.test.js files (split at the 12-22 review on dd3cfb9f: as one file it ran past the
// runner's 120 s watchdog).
//
// 12-21 review of #1674 on f2cd69d8:
//   (8) a Wallet Donate asked for, whose Donate closed, was replaced by Sign Up or was opened again before it could mount
//       (its script, or the window's script, still on the way), never mounts: in the shared window and in ov-wallet.js's
//       own <dialog> (where ov-window.js cannot load), it takes no focus, and the native one never leaves Sign Up inert.
//       This file is the native <dialog>; test/modal-top-layer-stale-window-chrome.test.js is the other.
//   node test/modal-top-layer-stale-native-chrome.test.js
const { run, BUY, WALLETS, h, assert } = require('./helpers/modal-top-layer-page');

const RENDERER = 'native';   // ov-wallet.js’s own <dialog>, where ov-window.js cannot load

run('modal-top-layer-stale-native-chrome', 'a stale Wallet never mounts in the native renderer, takes no focus and leaves the dialog open now its clicks', async ({ w, base, S, load, fresh, clickOn, key, step }) => {
    let q;
    // ── (8) a Wallet Donate asked for never mounts once its Donate is gone (closed, replaced by Sign Up, opened again)
    // while its script, or the window's script, is still on the way: in the shared window and in ov-wallet.js's own
    // modal <dialog>. Nothing of it reaches the page, it takes no focus, and Sign Up is never left inert.
    for (const renderer of [RENDERER]) {
        for (const held of ['wallet script', 'window script']) {
            for (const [what, next] of [['closed', `(closeModal(), document.getElementById('page-donate'))`],
                ['replaced by Sign Up', `(showModal('register'), document.querySelector('#modal-content a.btn'))`],
                ['opened again', `(closeModal(), showModal('donate'), document.querySelector('#modal-content button[data-vibes-units="100"]'))`]]) {
                const label = `${w} ${renderer}, ${held} held, Donate ${what}`;
                step(label);
                q = await fresh();
                S.failWindow = renderer === 'native';
                if (held === 'wallet script') S.holdWallet = true; else S.holdWindow = true;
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
                await h.eventually(async () => assert.ok(held === 'wallet script' ? S.parked.length > 0 : S.parkedWindow.length > 0, `${label}: the Wallet is on its way`), { timeout: 8000 });
                const focusId = await q.evaluate(`(() => { const f = ${next}; if (!f.id) f.id = 'focus-me';
                    f.addEventListener('click', (e) => { e.preventDefault(); window.__clicked = f.id; }); f.focus(); __focusLog.length = 0; return f.id; })()`);
                if (held === 'wallet script') S.releaseWallet(); else S.releaseWindow();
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
                S.failWindow = false;
                await q.close();
            }
        }
    }
});
