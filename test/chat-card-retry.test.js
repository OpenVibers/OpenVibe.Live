'use strict';
// The chat name card offers Try again when its profile does not arrive (plan new 68: an ordinary restart must not
// trap a profile card; show the name and actions at once, then upgrade or offer a retry after the time limit).
// Runs chat.js's own loadContextMenuProfile and basicContextCard in a DOM with a fake api().
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { parseHTML } = require('linkedom');

const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'chat.js'), 'utf8');
const pick = (re, what) => { const m = re.exec(src); assert.ok(m, `${what} exists`); return m[0]; };
const code = [
    pick(/async function loadContextMenuProfile\(menu, username, userId, isAnon\) \{[\s\S]*?\n\}/, 'loadContextMenuProfile'),
    pick(/function basicContextCard\(username[^)]*\) \{[\s\S]*?\n\}/, 'basicContextCard'),
    pick(/function redrawContextCardKeepingFocus\(menu, draw\) \{[\s\S]*?\n\}/, 'redrawContextCardKeepingFocus'),
].join('\n');

const { window, document } = parseHTML('<!doctype html><html><body><input id="composer"></body></html>');
// linkedom keeps no focus: model the browser's rule that matters here. A focused node that leaves the page (replaced by
// innerHTML or removed) or becomes disabled gives the focus back to the body.
let focused = null;
Object.defineProperty(document, 'activeElement', {
    configurable: true,
    get: () => (focused && focused.isConnected && !focused.disabled ? focused : document.body),
});
for (let proto = window.HTMLElement.prototype; proto; proto = Object.getPrototypeOf(proto)) {
    if (Object.prototype.hasOwnProperty.call(proto, 'focus')) proto.focus = function focus() { focused = this; };
}
window.HTMLElement.prototype.focus = function focus() { focused = this; };
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const tick = () => new Promise((r) => setImmediate(r));

function harness() {
    const calls = [];
    const ctx = {
        esc, AbortSignal, document,
        api: (url) => new Promise((resolve, reject) => calls.push({ url, resolve, reject })),
        // The full card's shape (chat-shared.js buildUserMenu): Reply first, then the same Message and Channel actions.
        renderContextMenu: (menu, profile) => {
            menu.innerHTML = `<div class="full">${esc(profile.username)}</div><div class="ctx-actions">
                <button class="ctx-btn" onclick="ctxReply()">Reply</button>
                <button class="ctx-btn" data-username="${esc(profile.username)}" onclick="ctxWhisper(this.dataset.username)">Message</button>
                <button class="ctx-btn" data-username="${esc(profile.username)}" onclick="ctxViewChannel(this.dataset.username)">Channel</button></div>`;
        },
        renderAnonContextMenu: () => { throw new Error('not anon'); },
    };
    vm.createContext(ctx);
    vm.runInContext(`${code}\nthis.load = loadContextMenuProfile; this.card = basicContextCard;`, ctx);
    const menu = document.createElement('div');
    document.body.appendChild(menu);
    menu.innerHTML = ctx.card('maticus');
    return { ctx, calls, menu };
}

(async () => {
    // A timeout (Chat restarting): the name and actions stay, with a note and Try again.
    {
        const { ctx, calls, menu } = harness();
        assert.strictEqual(menu.querySelector('.ctx-retry'), null, 'no Try again before anything failed');
        ctx.load(menu, 'maticus', '7', false);
        assert.strictEqual(calls.length, 1);
        assert.match(calls[0].url, /\/chat\/user\/maticus\/profile$/);
        calls[0].reject(Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' }));
        await tick();
        assert.strictEqual(menu.querySelector('.ctx-name').textContent, 'maticus', 'the name stays');
        assert.strictEqual(menu.querySelectorAll('.ctx-actions .ctx-btn[data-username]').length, 2, 'Message and Channel stay');
        const btn = menu.querySelector('.ctx-retry');
        assert.ok(btn, 'Try again is offered after the time limit');
        assert.match(btn.textContent, /Try again/);
        assert.match(menu.querySelector('.ctx-retry-note').textContent, /didn't load/);

        // Try again asks once more and the full card replaces the basic one when it arrives.
        btn.dispatchEvent(new document.defaultView.Event('click'));
        assert.strictEqual(calls.length, 2, 'Try again asks for the profile again');
        assert.strictEqual(btn.getAttribute('aria-disabled'), 'true', 'the button waits while it tries');
        assert.ok(!btn.disabled, 'without the disabled attribute, which would drop the keyboard focus');
        btn.dispatchEvent(new document.defaultView.Event('click'));
        assert.strictEqual(calls.length, 2, 'a second press while it tries asks nothing more');
        assert.match(btn.textContent, /Trying again/);
        calls[1].resolve({ username: 'maticus' });
        await tick();
        assert.ok(menu.querySelector('.full'), 'the full card arrives');
        assert.strictEqual(menu.querySelector('.ctx-retry'), null);
    }

    // A server error (502 while Chat restarts) also offers Try again; a failed retry offers it again.
    {
        const { ctx, calls, menu } = harness();
        ctx.load(menu, 'maticus', '7', false);
        calls[0].reject({ status: 502, message: 'Bad gateway' });
        await tick();
        menu.querySelector('.ctx-retry').dispatchEvent(new document.defaultView.Event('click'));
        calls[1].reject({ status: 503, message: 'Unavailable' });
        await tick();
        const again = menu.querySelector('.ctx-retry');
        assert.ok(again && !again.disabled, 'Try again comes back after a second failure');
    }

    // An answer that will not change (no such person) keeps the plain card, with no pointless Try again.
    {
        const { ctx, calls, menu } = harness();
        ctx.load(menu, 'ghost', null, false);
        calls[0].reject({ status: 404, message: 'User not found' });
        await tick();
        assert.ok(menu.querySelector('.ctx-name'), 'the name stays');
        assert.strictEqual(menu.querySelector('.ctx-retry'), null, 'no Try again for a 404');
    }

    // A late answer from an earlier try never overwrites the newer card; a dismissed card is left alone.
    {
        const { ctx, calls, menu } = harness();
        ctx.load(menu, 'maticus', '7', false);
        ctx.load(menu, 'maticus', '7', false);
        calls[1].resolve({ username: 'maticus' });
        await tick();
        calls[0].reject(new Error('timeout'));
        await tick();
        assert.ok(menu.querySelector('.full'), 'the older failure does not blank the full card');

        const h = harness();
        h.ctx.load(h.menu, 'maticus', '7', false);
        h.menu.remove();
        h.calls[0].reject(new Error('timeout'));
        await tick();
        assert.strictEqual(h.menu.querySelector('.ctx-retry'), null, 'a dismissed card is not redrawn');
    }

    // chat-card-retry::keyboard-focus-after-outcomes. Tab to Try again, Enter: whatever the answer, the focus stays in
    // the open card (the redraw replaces the focused button, which would hand the focus to the page). A card that was
    // closed, or that the focus left, is not taken over.
    {
        const enter = (el) => { assert.strictEqual(document.activeElement, el, 'Enter goes to the focused button'); el.dispatchEvent(new window.Event('click')); };
        const { ctx, calls, menu } = harness();
        ctx.load(menu, 'maticus', '7', false);
        calls[0].reject(Object.assign(new Error('timeout'), { name: 'TimeoutError' }));
        await tick();
        menu.querySelector('.ctx-retry').focus();
        enter(menu.querySelector('.ctx-retry'));
        assert.strictEqual(document.activeElement, menu.querySelector('.ctx-retry'), 'the focus stays on Try again while it tries');

        // Another failure: the focus is on the new Try again.
        calls[1].reject({ status: 503 });
        await tick();
        assert.ok(menu.querySelector('.ctx-retry-note'));
        assert.strictEqual(document.activeElement, menu.querySelector('.ctx-retry'), 'after a failure the focus is on the new Try again');

        // An answer that will not change: no Try again any more, the focus goes to the card's first action.
        enter(menu.querySelector('.ctx-retry'));
        calls[2].reject({ status: 404 });
        await tick();
        assert.strictEqual(menu.querySelector('.ctx-retry'), null);
        assert.strictEqual(document.activeElement, menu.querySelector('.ctx-actions .ctx-btn'), 'after a 4xx the focus is on Message');
        assert.ok(menu.contains(document.activeElement));
    }
    {
        // Success: the full card replaces the basic one and the focus is on its first action.
        const { ctx, calls, menu } = harness();
        ctx.load(menu, 'maticus', '7', false);
        calls[0].reject({ status: 502 });
        await tick();
        menu.querySelector('.ctx-retry').focus();
        menu.querySelector('.ctx-retry').dispatchEvent(new window.Event('click'));
        calls[1].resolve({ username: 'maticus' });
        await tick();
        assert.ok(menu.querySelector('.full'));
        assert.strictEqual(document.activeElement, menu.querySelector('.ctx-actions .ctx-btn'), 'after success the focus is on the full card\'s first action');
    }
    {
        // On Message while the profile loads: the focus stays on Message in the full card.
        const { ctx, calls, menu } = harness();
        ctx.load(menu, 'maticus', '7', false);
        const message = menu.querySelector('[onclick^="ctxWhisper"]');
        message.focus();
        calls[0].resolve({ username: 'maticus' });
        await tick();
        assert.ok(menu.querySelector('.full'), 'the full card arrived');
        assert.strictEqual(document.activeElement, menu.querySelector('[onclick^="ctxWhisper"]'), 'the focus stays on Message');
    }
    {
        // Closed while it tries: nothing is drawn and the focus is not taken.
        const { ctx, calls, menu } = harness();
        ctx.load(menu, 'maticus', '7', false);
        calls[0].reject({ status: 502 });
        await tick();
        menu.querySelector('.ctx-retry').focus();
        menu.querySelector('.ctx-retry').dispatchEvent(new window.Event('click'));
        menu.remove();
        const composer = document.getElementById('composer');
        composer.focus();
        calls[1].resolve({ username: 'maticus' });
        await tick();
        assert.strictEqual(document.activeElement, composer, 'a closed card takes no focus');
        assert.strictEqual(menu.querySelector('.full'), null);
    }
    {
        // The focus left the open card while it tried: the card redraws but leaves the focus where it went.
        const { ctx, calls, menu } = harness();
        ctx.load(menu, 'maticus', '7', false);
        calls[0].reject({ status: 502 });
        await tick();
        menu.querySelector('.ctx-retry').focus();
        menu.querySelector('.ctx-retry').dispatchEvent(new window.Event('click'));
        const composer = document.getElementById('composer');
        composer.focus();
        calls[1].reject({ status: 503 });
        await tick();
        assert.ok(menu.querySelector('.ctx-retry'));
        assert.strictEqual(document.activeElement, composer, 'focus elsewhere is not stolen by the redraw');
        // And nothing in an untouched card is focused by its redraw either.
        const h = harness();
        focused = null;
        h.ctx.load(h.menu, 'maticus', '7', false);
        h.calls[0].resolve({ username: 'maticus' });
        await tick();
        assert.strictEqual(document.activeElement, document.body, 'a card nobody was in takes no focus');
    }

    // The buttons are 44 px targets on touch screens.
    const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'css', 'chat-shared.css'), 'utf8');
    assert.match(css, /@media \(pointer: coarse\) \{ \.chat-context-menu \.ctx-btn \{ min-height: 44px; \} \}/);

    console.log('chat card retry: all checks passed');
})().catch((err) => { console.error(err); process.exit(1); });
