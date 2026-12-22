'use strict';
// Dialogs in the browser's top layer (#1674): Donate's own Wallet among other Wallets, and the Wallet going with its Donate.
// The fixture (Live's showModal/closeModal and watcher, real style.css, vibes.js, the shared navbar and Wallet, real
// Chromium) is test/helpers/modal-top-layer-page.js; the other parts of the matrix are the other
// test/modal-top-layer*-chrome.test.js files (split at the 12-22 review on dd3cfb9f: as one file it ran past the
// runner's 120 s watchdog).
//
// 12-21 review of #1674 on cfd201fb:
//   (5) Donate's surface is the Wallet its own call opened, not any Wallet-shaped window: with another Wallet on its way
//       (the #vibes link's, the menu's), before or after Donate's, Donate's Wallet is the one above Donate with its Close
//       answering, the other is never lifted, and Close gives focus back inside Donate;
//   (6) a Wallet lives and dies with the Donate that asked for it: one still up when Sign Up replaces Donate, or Donate is
//       opened again, leaves the top layer and closes.
// 12-21 review of #1674 on f2cd69d8:
//   (5b) with another Wallet on the page under the dialog, mounted before or after Donate's, the keyboard is Donate's
//       Wallet's: focus is in it (and goes back to it when anything gives it to the other), and Escape closes it, not the
//       hidden one, which stays.
//   node test/modal-top-layer-wallets-chrome.test.js
const { run, BUY, walletState, h, assert } = require('./helpers/modal-top-layer-page');

run('modal-top-layer-wallets-chrome', 'a Wallet is the one its Donate’s call opened, the keyboard is the visible Wallet’s, and it goes with that Donate', async ({ w, base, S, load, fresh, clickOn, key, step }) => {
    let q;
    step('(5) another Wallet on its way');
    // ── (5) another Wallet on its way, before Donate's and after it: Donate's own (told apart here by its note) is
    // the one above Donate, the other is not lifted, and Donate's Close gives focus back inside Donate
    for (const [order, how] of [['other first', 'Escape'], ['Donate first', 'Escape'], ['other first', 'Close'], ['Donate first', 'Close']]) {
        q = await fresh();
        S.holdWallet = true;
        await q.evaluate(`(() => {
            ${BUY}.id = 'donate-buy';
            const other = () => { OpenVibeNavbar.openWallet(); };   // the #vibes link's, the menu's: no note
            const donate = () => { _openWalletFromDonate(document.getElementById('donate-buy'), { note: 'From Donate' }); };
            if (${JSON.stringify(order)} === 'other first') { other(); donate(); } else { donate(); other(); }
        })()`);
        S.releaseWallet();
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
        if (how === 'Escape') await key(q, 'Escape', 'Escape', 27); else await clickOn(q, '#wallet-donate .ovw-x');
        await h.eventually(async () => {
            const s = await q.evaluate(`({ gone: !document.getElementById('wallet-donate'),
                other: [...document.querySelectorAll('.ovw[data-ov-window="ov-wallet"]')].filter((x) => !x.classList.contains('is-out')).map((x) => x.matches(':popover-open')),
                inDonate: document.getElementById('modal-overlay').contains(document.activeElement) && !!document.getElementById('donate-balance-line') })`);
            assert.deepEqual(s, { gone: true, other: [false], inDonate: true }, `${w} ${order}, ${how}: Donate's Wallet closed (the hidden one stays, under the dialog) and focus is back inside Donate`);
        }, { timeout: 4000 });
        await q.close();
    }

    step('(6) the Wallet goes with its Donate');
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
});
