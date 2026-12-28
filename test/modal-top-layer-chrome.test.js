'use strict';
// The owner, 12-20 (the Sign Up dialog over a channel page in Firefox on the Dell: "I am unable to click this sign in
// button … I can click only at a certain edge of the button. Fix for any and all buttons"): an open dialog lives in the
// browser's top layer, so no page layer, embed or extension overlay (here a full-screen layer at the highest z-index)
// can sit over its buttons.
// The fixture (Live's showModal/closeModal and watcher, real style.css, vibes.js, the shared navbar and Wallet, real
// Chromium) is test/helpers/modal-top-layer-page.js; the other parts of the matrix are the other
// test/modal-top-layer*-chrome.test.js files (split at the 12-22 review on dd3cfb9f: as one file it ran past the
// runner's 120 s watchdog).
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
//   (7) a stale balance reply changes neither the balance nor the page's Vibes scale (what a typed amount is worth).
// 12-28 review on 3b5678cc:
//   (9) the dialog closes (a donation on its way goes through) or is replaced while its Wallet is up: the Wallet leaves
//       the top layer and closes with it.
//   node test/modal-top-layer-chrome.test.js
const { run, BUY, LATE, walletState, WALLETS, h, assert } = require('./helpers/modal-top-layer-page');

run('modal-top-layer-chrome', 'the dialog over any layer, late layers stay below, the real Wallet over Donate gives focus back inside it, only the Wallet takes its claim, a late balance belongs to its Donate', async ({ w, base, S, load, fresh, clickOn, key, step }) => {
    let q;
    step('Sign Up over a top layer, late layers, toasts');
    S.slowOnce.add('ov-window.css');
    const p = await load();
    const click = (selector) => clickOn(p, selector);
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
    step('(2) Donate at zero, the real cold Wallet');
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
    await key(p, 'Escape', 'Escape', 27);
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
    await key(p, 'Escape', 'Escape', 27);
    await focusIn('Escape from Buy Vibes', 'donate-buy');

    // the page's Donate button never had focus back while Donate was open, and Donate closes clean
    const end = await p.evaluate(`(() => { closeModal(); return { top: document.getElementById('modal-overlay').matches(':popover-open'), lifted: document.querySelectorAll('[data-ov-top]:popover-open:not(#toast-container)').length }; })()`);
    assert.deepEqual(end, { top: false, lifted: 0 }, `${w}: Donate closed, nothing left in the top layer`);
    // opened again (a second dialog in the same visit)
    assert.ok(await p.evaluate(`(() => { showModal('login'); return document.getElementById('modal-overlay').matches(':popover-open'); })()`), `${w}: it opens again`);
    await p.close();

    step('(3a) a late layer while a cold Wallet loads');
    // (3a) Buy Vibes, the Wallet still loading, a layer turns up: it stays under Donate; the Wallet that then
    // arrives is above Donate and its Close answers
    q = await fresh();
    S.holdWallet = true;
    await q.evaluate(`${BUY}.id = 'donate-buy'`);
    await clickOn(q, '#donate-buy');
    const lateOverDonate = await q.evaluate(LATE(`document.getElementById('donate-buy')`));
    assert.deepEqual(lateOverDonate, { lifted: false, hit: true }, `${w}: a layer that turns up while the cold Wallet loads stays under Donate`);
    S.releaseWallet();
    await h.eventually(async () => {
        const s = await q.evaluate(walletState);
        assert.ok(s && s.lifted && s.xHit, `${w}: the real Wallet arrives above Donate (and the late layer) with its Close answering: ${JSON.stringify(s)}`);
    }, { timeout: 8000 });
    assert.equal(await q.evaluate(`document.getElementById('late-layer').matches(':popover-open')`), false, `${w}: the late layer was never lifted`);
    await clickOn(q, '.ovw[data-ov-window="ov-wallet"] .ovw-x');
    await h.eventually(async () => assert.ok(await q.evaluate(`!document.querySelector('.ovw[data-ov-window="ov-wallet"]')`), `${w}: the Wallet closed`), { timeout: 4000 });

    step('(4) a balance reply belongs to its Donate');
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
    step('(3b) Sign Up replaces Donate while the Wallet loads');
    // Up (the claim was that Donate's), and the Wallet that arrives later is not lifted over Sign Up either
    q = await fresh();
    S.holdWallet = true;
    await q.evaluate(`${BUY}.id = 'donate-buy'`);
    await clickOn(q, '#donate-buy');
    await q.evaluate(`showModal('register'); document.querySelector('#modal-content a.btn').id = 'signup-go'; document.getElementById('signup-go').focus()`);
    const lateOverSignUp = await q.evaluate(LATE(`document.querySelector('#modal-content a.btn')`));
    assert.deepEqual(lateOverSignUp, { lifted: false, hit: true }, `${w}: a layer that turns up after Sign Up replaced Donate stays under Sign Up`);
    // the Wallet Donate asked for, let go now, never mounts over Sign Up: (8), in both renderers
    S.releaseWallet();
    await q.close();

    // ── (9) 12-28 review on 3b5678cc: the dialog ends while its Wallet is up. A donation on its way goes through and
    // closes Donate (vibes.js doDonate → closeModal) while the Buy Vibes Wallet, opened meanwhile, is over it; or Sign
    // Up replaces Donate under it. The Wallet goes with its Donate: nothing stays in the top layer or keeps the keyboard.
    for (const what of ['closed by the donation going through', 'replaced by Sign Up']) {
        const closing = what.startsWith('closed');
        step(`(9) Donate ${what} under its Wallet`);
        q = await fresh();
        await q.evaluate(`(() => {
            currentStreamData = { user_id: 7 };
            const a0 = api;
            api = (url, opts) => (url === '/funds/donate' ? new Promise((ok) => { window.__donated = () => ok({}); }) : a0(url, opts));
            ${BUY}.id = 'donate-buy';
            document.getElementById('modal-donate-amount').value = '1';
        })()`);
        if (closing) {
            await clickOn(q, '#modal-donate-send');
            await h.eventually(async () => assert.ok(await q.evaluate(`typeof window.__donated === 'function'`), `${w}: the donation is on its way`), { timeout: 4000 });
        }
        await clickOn(q, '#donate-buy');
        await h.eventually(async () => {
            const s = await q.evaluate(walletState);
            assert.ok(s && s.lifted && s.xHit, `${w} ${what}: the Wallet is up over Donate: ${JSON.stringify(s)}`);
        }, { timeout: 8000 });
        await q.evaluate(closing ? `__donated()` : `showModal('register'); document.querySelector('#modal-content a.btn').id = 'signup-go'`);
        await h.eventually(async () => {
            const s = await q.evaluate(`(() => {
                const a = document.activeElement, o = document.getElementById('modal-overlay');
                return { up: !!document.querySelector('.ovw[data-ov-window="ov-wallet"]:not(.is-out)'),
                    lifted: document.querySelectorAll('[data-ov-top]:popover-open:not(#toast-container)').length,
                    open: o.matches(':popover-open'), inWallet: !!(a && a.closest(${WALLETS})), inDialog: !!(a && o.contains(a)) };
            })()`);
            assert.deepEqual(s, { up: false, lifted: 0, open: !closing, inWallet: false, inDialog: !closing },
                `${w} Donate ${what}: its Wallet left the top layer and closed, and the keyboard is not in it`);
        }, { timeout: 4000 });
        if (!closing) {
            const hit = await q.evaluate(`(() => { const r = document.getElementById('signup-go').getBoundingClientRect();
                return document.getElementById('signup-go').contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)); })()`);
            assert.ok(hit, `${w}: Sign Up's button is what the pointer meets, not the Wallet`);
        }
        await q.close();
    }
});
