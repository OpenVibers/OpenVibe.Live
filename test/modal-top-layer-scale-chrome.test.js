'use strict';
// Dialogs in the browser's top layer (#1674): what a typed amount in Donate is worth. Billing's scale reaches the page
// twice: the boot question (/api/payments/vibes-scale, app.js ovVibes.ready) and the Donate's own balance answer
// (vibes.js _initDonateModal → ovVibes.learn). The balance is the current one, whichever order they arrive in, and only
// the balance of the Donate open now counts.
// The fixture (Live's ovVibes, showModal/closeModal, the real vibes.js, real Chromium) is
// test/helpers/modal-top-layer-page.js; the other parts of the matrix are the other test/modal-top-layer*-chrome.test.js
// files.
//
// 12-22 review of #1674 on 8327841d:
//   (12) the balance's scale counts the moment the balance answers: boot scale 0, the balance's 2, the optional PowerChat
//        lookup still out, a typed 5 is sent as 500 units.
// 12-22 review of #1674 on dd3cfb9f:
//   (13) the balance's 2 first, then a late boot 0: the boot answer changes nothing, a typed 5 is still sent as 500 units
//        (it was 5); and a stale Donate's reply (closed before its balance came back) is no current balance: the boot
//        answer after it still counts, and the stale reply's own scale never does.
//   node test/modal-top-layer-scale-chrome.test.js
const { run, assert } = require('./helpers/modal-top-layer-page');

// Opens Donate at 5.00 Vibes and sends a typed 5 once the balance has answered (the PowerChat lookup still out)
const DONATE_FIVE = `(async () => {
    currentStreamData = { user_id: 7 }; window.__holdLink = true; window.__balance = 500;
    showModal('donate');
    await __balanceAsk;   // the balance has answered; the PowerChat lookup has not
    document.getElementById('modal-donate-amount').value = '5';
    window.__sent = [];
    await doDonate();
    const out = { scale: ovVibes.scale, sent: __sent };
    window.__releaseLink();
    return out;
})()`;

run('modal-top-layer-scale-chrome', 'a typed amount uses the balance’s scale, in either order, and a stale Donate’s balance never counts', async ({ w, S, load, step }) => {
    let q;
    // ── (12) boot scale 0 answers first, then the balance's 2 while the PowerChat lookup is still out: 500 units
    step('(12) boot 0 first, then the balance');
    S.bootScale = 0;
    q = await load();
    const boot = await q.evaluate(`ovVibes.ready()`);
    assert.equal(boot, 0, `${w}: the boot scale answered 0 first`);
    assert.deepEqual(await q.evaluate(DONATE_FIVE), { scale: 2, sent: [500] },
        `${w}: a typed 5 is sent at the balance's scale (500 units) while the PowerChat lookup is out`);
    await q.close();

    // ── (13a) the balance's 2 first, the boot 0 late: still 500 units
    step('(13a) the balance first, then a late boot 0');
    S.holdScale = true;
    q = await load();
    const late = await q.evaluate(`(async () => {
        const boot = ovVibes.ready();   // the boot question, asked first (as app.js does at load), answered late
        currentStreamData = { user_id: 7 }; window.__holdLink = true; window.__balance = 500;
        showModal('donate');
        await __balanceAsk;
        await Promise.resolve();
        const before = ovVibes.scale;
        window.__bootAsked = boot;
        return { before };
    })()`);
    assert.deepEqual(late, { before: 2 }, `${w}: the balance said 2`);
    assert.equal(S.parkedScale.length, 1, `${w}: the boot scale is still out`);
    S.releaseScale();
    const after = await q.evaluate(`(async () => {
        const boot = await __bootAsked;   // the late boot 0 has arrived
        document.getElementById('modal-donate-amount').value = '5';
        window.__sent = [];
        await doDonate();
        const out = { boot, scale: ovVibes.scale, five: ovVibes.units('5'), step: ovVibes.step, sent: __sent };
        window.__releaseLink();
        return out;
    })()`);
    assert.deepEqual(after, { boot: 2, scale: 2, five: 500, step: '0.01', sent: [500] },
        `${w}: a late boot 0 does not change the balance's scale: a typed 5 is still 500 units`);
    await q.close();

    // ── (13b) a stale Donate's reply first (closed before its balance came back, saying 0), then the boot's 2: the stale
    // reply is no current balance, so the boot answer counts, and the stale reply's own scale never did
    step('(13b) a stale Donate reply, then the boot answer');
    S.holdScale = true; S.bootScale = 2;
    q = await load();
    const stale = await q.evaluate(`(async () => {
        window.__inits = []; const init = _initDonateModal;
        _initDonateModal = function () { const r = init.apply(this, arguments); __inits.push(r); return r; };
        window.__bootAsked = ovVibes.ready();
        window.__hold = true; __replies.length = 0;
        showModal('donate'); const p = __inits[__inits.length - 1]; closeModal();
        __replies.shift()({ balance: 0, scale: 0 }); await p;
        window.__hold = false;
        return { scale: ovVibes.scale };
    })()`);
    assert.deepEqual(stale, { scale: 0 }, `${w}: nothing has said a scale yet (whole units until the boot answer)`);
    S.releaseScale();
    const settled = await q.evaluate(`(async () => ({ boot: await __bootAsked, scale: ovVibes.scale, five: ovVibes.units('5') }))()`);
    assert.deepEqual(settled, { boot: 2, scale: 2, five: 500 }, `${w}: a stale Donate's reply never stood for the current balance: the boot's 2 counts`);
    S.bootScale = 2;
    await q.close();
});
