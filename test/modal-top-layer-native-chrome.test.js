'use strict';
// Dialogs in the browser's top layer (#1674): ov-wallet.js's own <dialog> Wallet (ov-window.js cannot load) over Donate.
// The fixture (Live's showModal/closeModal and watcher, real style.css, vibes.js, the shared navbar and Wallet, real
// Chromium) is test/helpers/modal-top-layer-page.js; the other parts of the matrix are the other
// test/modal-top-layer*-chrome.test.js files (split at the 12-22 review on dd3cfb9f: as one file it ran past the
// runner's 120 s watchdog).
//
// 12-21 review of #1674 on f2cd69d8:
//   (9) the native <dialog> Wallet over Donate: above it, Escape gives focus back inside Donate, and when Sign Up replaces
//       Donate it closes and Sign Up takes the click.
// 12-22 review of #1674 on 8327841d:
//   (11) two native <dialog> Wallets, in both mount orders: the one on top takes Escape, and Donate's, closed, gives focus
//        back inside Donate, never to the competing Wallet (an older one is closed as Donate's arrives).
//   node test/modal-top-layer-native-chrome.test.js
const { run, BUY, h, assert } = require('./helpers/modal-top-layer-page');

run('modal-top-layer-native-chrome', 'the native Wallet over Donate gives focus back inside it, and the native Wallet on top takes Escape', async ({ w, base, S, load, fresh, clickOn, key, step }) => {
    let q;
    step('(9) the native Wallet over Donate');
    // ── (9) the native <dialog> Wallet (ov-window.js cannot load): over Donate, its Escape gives focus back inside
    // Donate; when Sign Up replaces Donate it closes, and Sign Up takes the click
    S.failWindow = true;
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
    await key(q, 'Escape', 'Escape', 27);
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
    S.failWindow = false;
    await q.close();

    step('(11) two native Wallets');
    // ── (11) two native <dialog> Wallets (ov-window.js cannot load), mounted in either order: the one on top takes
    // Escape, and Donate's, closed, gives focus back inside Donate (Buy Vibes), never to the competing Wallet
    S.failWindow = true;
    for (const order of ['other first', 'Donate first']) {
        const label = `${w} native, ${order}`;
        q = await fresh();
        // both opens wait at the window's script, each on its own request (Chromium would share one between them and
        // let both go in either order), answered 404 one at a time: the order they mount in is the test's
        S.holdWindow = true;
        await q.evaluate(`(() => {
            ${BUY}.id = 'donate-buy';
            let n = 0; const add = Node.prototype.appendChild;
            Node.prototype.appendChild = function (c) { if (c && c.tagName === 'SCRIPT' && /\\/ov-window\\.js/.test(c.src)) c.src += '&ask=' + (++n); return add.call(this, c); };
        })()`);
        const other = `OpenVibeNavbar.openWallet()`;   // the #vibes link's, the menu's: no note
        const donate = `_openWalletFromDonate(document.getElementById('donate-buy'), { note: 'From Donate' })`;
        for (const [i, call] of (order === 'other first' ? [other, donate] : [donate, other]).entries()) {
            await q.evaluate(`(() => { ${call}; })()`);
            await h.eventually(async () => assert.equal(S.parkedWindow.length, i + 1, `${label}: Wallet ${i + 1} waits for its window`), { timeout: 8000 });
        }
        const NATIVE = `(() => {
            const open = [...document.querySelectorAll('dialog.ov-wallet[open]')];
            const mine = open.find((d) => d.querySelector('#ov-wallet-reason'));
            const a = document.activeElement;
            return { open: open.length, mine: !!mine, focus: mine && mine.contains(a) ? "Donate's Wallet" : a && a.closest('dialog.ov-wallet') ? 'other Wallet'
                : document.getElementById('modal-overlay').contains(a) ? (a.id || 'Donate') : 'page' };
        })()`;
        S.holdWindow = false;
        S.parkedWindow.shift()();
        await h.eventually(async () => assert.equal(await q.evaluate(`document.querySelectorAll('dialog.ov-wallet').length`), 1, `${label}: the first Wallet is up`), { timeout: 8000 });
        S.parkedWindow.shift()();
        // Donate's Wallet arrived last: it is the only one (the older one closed as it came), and has the keyboard;
        // the other arrived last: it is on top of Donate's, and has the keyboard
        const up = order === 'other first' ? { open: 1, mine: true, focus: "Donate's Wallet" } : { open: 2, mine: true, focus: 'other Wallet' };
        await h.eventually(async () => assert.deepEqual(await q.evaluate(NATIVE), up,
            `${label}: the Wallets are up`), { timeout: 8000 });
        await key(q, 'Escape', 'Escape', 27);
        if (order === 'Donate first') {
            // Escape closed the one on top, not Donate's under it, and the keyboard is back in Donate's
            await h.eventually(async () => assert.deepEqual(await q.evaluate(NATIVE), { open: 1, mine: true, focus: "Donate's Wallet" },
                `${label}: Escape closes the Wallet on top (the other), Donate's stays with the keyboard`), { timeout: 4000 });
            await key(q, 'Escape', 'Escape', 27);
        }
        await h.eventually(async () => assert.deepEqual(await q.evaluate(NATIVE), { open: 0, mine: false, focus: 'donate-buy' },
            `${label}: Donate's Wallet closed and focus is back on Buy Vibes, inside Donate`), { timeout: 4000 });
        await q.evaluate(`document.getElementById('donate-buy').addEventListener('click', () => { window.__clicked = 'donate-buy'; }, { capture: true, once: true })`);
        await q.evaluate(`window._openWalletFromDonate = () => null`);
        await clickOn(q, '#donate-buy');
        assert.equal(await q.evaluate(`window.__clicked`), 'donate-buy', `${label}: Donate takes the click (nothing modal is left over it)`);
        await q.close();
    }
    S.failWindow = false;
});
