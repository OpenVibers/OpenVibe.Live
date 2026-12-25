'use strict';
// 12-22 recheck of #1674 (dialogs in the top layer, toasts raised above them): on a phone the toast box spans the window,
// and over a tall dialog (Donate) it sat on the dialog's own × and took the tap meant for it: Donate's "No Vibes yet"
// note as it opens, "Enter a valid amount" after a tap on Donate. Now a toast over the dialog's card moves into the free
// space above or below it, and where there is none it stays in sight but lets the taps through to the card's buttons. A
// toast that does not touch the card (a computer's corner, a short dialog) is left as it was and still takes its clicks.
// The fixture is test/helpers/modal-top-layer-page.js (Live's showModal/closeModal and toast, the real style.css).
//   node test/modal-top-layer-toast-chrome.test.js
const { run, assert } = require('./helpers/modal-top-layer-page');

const NOTE = 'No Vibes yet — tip this channel directly via PowerChat below, or buy Vibes first. ⚡';

run('modal-top-layer-toast-chrome', 'toasts never take the taps meant for a dialog\'s buttons and stay in sight', async ({ w, fresh, load, clickOn, step }) => {
    const phone = w < 500;
    const size = (q, height) => q.send('Emulation.setDeviceMetricsOverride', { width: w, height, deviceScaleFactor: 1, mobile: phone });
    // the × the site's dialog has (index.html), then two toasts over the open dialog, and what each control meets
    const look = (q) => q.evaluate(`(async () => {
        if (!document.querySelector('#modal-overlay .modal-close')) document.querySelector('#modal-overlay .modal').insertAdjacentHTML('afterbegin', '<button class="modal-close" onclick="closeModal()">&times;</button>');
        toast(${JSON.stringify(NOTE)}, 'error');
        toast('Enter a valid amount', 'error');
        await new Promise((r) => setTimeout(r, 300));
        const t = document.getElementById('toast-container');
        const card = document.querySelector('#modal-overlay .modal').getBoundingClientRect(), box = t.getBoundingClientRect();
        const missed = [...document.querySelectorAll('#modal-overlay .modal button, #modal-overlay .modal input, #modal-overlay .modal a')]
            .filter((b) => b.offsetParent).filter((b) => {
                const r = b.getBoundingClientRect();
                if (r.bottom <= 0 || r.top >= innerHeight) return false;
                return !b.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2));
            }).map((b) => (b.textContent || b.id).trim().slice(0, 24));
        return { missed, shown: t.matches(':popover-open') && t.children.length === 2 && box.top >= 0 && box.bottom <= innerHeight,
            overCard: box.left < card.right && box.right > card.left && box.top < card.bottom && box.bottom > card.top,
            through: t.classList.contains('ov-toast-through'), top: Math.round(box.top), boxH: Math.round(box.height),
            cardTop: Math.round(card.top), cardH: Math.round(card.height) };
    })()`);

    step('a tall dialog with no room for the toasts');
    let q = await fresh();
    await size(q, phone ? 664 : 720);
    let r = await look(q);
    const tall = r;   // where the toasts sit unmoved, and their box's and the card's heights at this width
    assert.deepEqual(r.missed, [], `${w}: every button of the dialog is what the pointer meets, toasts or not: ${JSON.stringify(r)}`);
    assert.ok(r.shown, `${w}: the toasts are still in sight above the dialog: ${JSON.stringify(r)}`);
    if (phone) assert.ok(r.overCard && r.through, `${w}: with no room they stay over the card and let the taps through: ${JSON.stringify(r)}`);
    else assert.ok(!r.overCard && !r.through && r.top === 76, `${w}: in the corner, off the card, they are left as they were: ${JSON.stringify(r)}`);
    // a real tap on the × closes the dialog (it closed the toast instead)
    await clickOn(q, '#modal-overlay .modal-close');
    assert.equal(await q.evaluate(`document.getElementById('modal-overlay').classList.contains('show')`), false, `${w}: the × closes the dialog under a toast`);

    if (phone) {
        // 12-23 review: a fixed 844 px window put the card's top 7 px inside the toasts here and under them on hosted CI,
        // whose fonts make the toasts shorter, so there the toasts never met the card and stayed put (as they should).
        // The window's height comes from what was measured above: the card (centred) starts halfway between the least
        // room the toasts need above it and the bottom of their unmoved box, so they meet the card and have room above.
        const cardTop = tall.boxH + Math.round((16 + tall.top) / 2);
        step('room above the dialog');
        q = await fresh();
        await size(q, tall.cardH + 2 * cardTop);
        r = await look(q);
        assert.ok(r.cardTop >= tall.boxH + 16 && r.cardTop < tall.top + tall.boxH, `${w}: the card starts where the unmoved toasts would cover it, with room for them above: ${JSON.stringify({ tall, r })}`);
        assert.deepEqual(r.missed, [], `${w}: every button of the dialog is what the pointer meets: ${JSON.stringify(r)}`);
        assert.ok(r.shown && !r.overCard && !r.through && r.top === 8, `${w}: with room above the card the toasts move there and keep their clicks: ${JSON.stringify(r)}`);
    }

    step('a short dialog the toasts do not touch');
    q = await load();
    await size(q, phone ? 664 : 720);
    await q.evaluate(`showModal('register')`);
    r = await look(q);
    assert.deepEqual(r.missed, [], `${w}: Sign Up's buttons are what the pointer meets: ${JSON.stringify(r)}`);
    assert.ok(r.shown && !r.overCard && !r.through && r.top === (phone ? 64 : 76), `${w}: off the card the toasts stay where they were and keep their clicks: ${JSON.stringify(r)}`);
});
