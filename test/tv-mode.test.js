'use strict';
/**
 * TV mode (plan 178): on a TV the remote's arrows move focus to the nearest control that way, Back goes back, fields
 * keep the arrows they use and let go of the rest (Back lets go of a field), and the text is larger. It is opt-in
 * (?tv=1, remembered; ?tv=0 ends it, on load or on an in-app move): public/js/app.js loads the "tv" feature only then,
 * so phones and desktops get none of it.
 *
 *   node test/tv-mode.test.js
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const PUB = path.join(__dirname, '..', 'public');
const tv = require('../public/js/tv-nav');

let passed = 0;
function check(name, fn) { fn(); passed++; console.log(`  ✓ ${name}`); }

const box = (left, top, w = 100, h = 60) => ({ left, top, right: left + w, bottom: top + h, width: w, height: h });

// A 3 × 2 grid of cards, 100 × 60, 20 px apart, and a wide button under it.
const grid = {};
for (let row = 0; row < 2; row++) for (let col = 0; col < 3; col++) grid[`r${row}c${col}`] = box(col * 120, row * 80);
grid.more = box(0, 160, 340, 44);
const candsFrom = (fromId) => Object.entries(grid).filter(([id]) => id !== fromId).map(([id, rect]) => ({ rect, item: id }));

check('the arrows go to the control straight that way in a grid', () => {
    assert.strictEqual(tv.pick(grid.r0c1, candsFrom('r0c1'), 'right'), 'r0c2');
    assert.strictEqual(tv.pick(grid.r0c1, candsFrom('r0c1'), 'left'), 'r0c0');
    assert.strictEqual(tv.pick(grid.r0c1, candsFrom('r0c1'), 'down'), 'r1c1');
    assert.strictEqual(tv.pick(grid.r1c1, candsFrom('r1c1'), 'up'), 'r0c1');
    assert.strictEqual(tv.pick(grid.r1c2, candsFrom('r1c2'), 'down'), 'more', 'the wide button under the row');
    assert.strictEqual(tv.pick(grid.more, candsFrom('more'), 'up'), 'r1c1', 'up from the wide button: the card over its middle');
});

check('nothing that way: no pick (the page scrolls as usual)', () => {
    assert.strictEqual(tv.pick(grid.r0c2, candsFrom('r0c2'), 'right'), null);
    assert.strictEqual(tv.pick(grid.r0c0, candsFrom('r0c0'), 'up'), null);
    assert.strictEqual(tv.pick(grid.more, candsFrom('more'), 'down'), null);
});

check('straight ahead beats nearer but off to the side', () => {
    const from = box(0, 0);
    const cands = [{ rect: box(130, 200), item: 'diagonal-near' }, { rect: box(0, 260), item: 'straight-below' }];
    assert.strictEqual(tv.pick(from, cands, 'down'), 'straight-below');
});

const el = (tagName, extra = {}) => Object.assign({ tagName, getAttribute: (k) => (extra.attrs || {})[k] ?? null }, extra);
const DIRS4 = ['left', 'right', 'up', 'down'];
const kept = (e) => DIRS4.filter((d) => tv.keepsArrow(e, d));

check('a field keeps only the arrows it uses; none keeps all four, so the remote can always leave it', () => {
    assert.deepStrictEqual(kept(el('INPUT', { type: 'range' })), ['left', 'right'], 'a slider keeps its own axis');
    assert.deepStrictEqual(kept(el('INPUT', { type: 'range', attrs: { orient: 'vertical' } })), ['up', 'down']);
    assert.deepStrictEqual(kept(el('DIV', { attrs: { role: 'slider' } })), ['left', 'right']);
    assert.deepStrictEqual(kept(el('DIV', { attrs: { role: 'slider', 'aria-orientation': 'vertical' } })), ['up', 'down']);
    assert.deepStrictEqual(kept(el('INPUT', { type: 'text', value: 'hello', selectionStart: 2, selectionEnd: 2 })), ['left', 'right'], 'caret in the middle');
    assert.deepStrictEqual(kept(el('INPUT', { type: 'text', value: 'hello', selectionStart: 0, selectionEnd: 0 })), ['right'], 'caret at the start');
    assert.deepStrictEqual(kept(el('INPUT', { type: 'search', value: 'hello', selectionStart: 5, selectionEnd: 5 })), ['left'], 'caret at the end');
    assert.deepStrictEqual(kept(el('INPUT', { value: '', selectionStart: 0, selectionEnd: 0 })), [], 'an empty field');
    assert.deepStrictEqual(kept(el('TEXTAREA', { value: 'one\ntwo', selectionStart: 1, selectionEnd: 1 })), ['left', 'right', 'down'], 'first line');
    assert.deepStrictEqual(kept(el('TEXTAREA', { value: 'one\ntwo', selectionStart: 7, selectionEnd: 7 })), ['left', 'up'], 'end of the last line');
    assert.deepStrictEqual(kept(el('TEXTAREA', { value: '', selectionStart: 0, selectionEnd: 0 })), [], 'an empty chat box');
    assert.deepStrictEqual(kept(el('INPUT', { type: 'number', value: '', selectionStart: null })), ['up', 'down']);
    assert.deepStrictEqual(kept(el('SELECT')), [], 'a closed select: Enter opens its list');
    assert.deepStrictEqual(kept(el('SELECT', { multiple: true })), ['up', 'down']);
    assert.deepStrictEqual(kept(el('VIDEO', { controls: true })), ['left', 'right']);
    for (const e of [el('A'), el('BUTTON'), el('SUMMARY'), el('VIDEO'), el('INPUT', { type: 'checkbox' }), el('INPUT', { type: 'radio' }),
        el('INPUT', { type: 'submit' }), el('DIV', { attrs: { role: 'button' } }), el('DIV', { attrs: { role: 'combobox', 'aria-expanded': 'false' } })]) {
        assert.deepStrictEqual(kept(e), [], `${e.tagName} ${e.type || ''}`);
    }
    for (const e of [el('INPUT', { type: 'date' }), el('INPUT', { type: 'range' }), el('TEXTAREA', { value: '' }), el('DIV', { isContentEditable: true, textContent: '' })]) {
        assert.ok(tv.isEditor(e), `Back lets go of ${e.tagName} ${e.type || ''}`);
    }
    assert.ok(!tv.isEditor(el('BUTTON')) && !tv.isEditor(el('SELECT')) && !tv.isEditor(el('INPUT', { type: 'checkbox' })));
});

check('a TV remote\'s Back button is known by name and by the webOS and Tizen codes; Escape and BrowserBack are not taken', () => {
    assert.ok(tv.isBackKey({ key: 'GoBack' }));
    assert.ok(tv.isBackKey({ key: 'Unidentified', keyCode: 461 }));
    assert.ok(tv.isBackKey({ key: 'XF86Back', keyCode: 10009 }));
    assert.ok(!tv.isBackKey({ key: 'Escape', keyCode: 27 }));
    assert.ok(!tv.isBackKey({ key: 'BrowserBack', keyCode: 166 }));
});

// A small page for the key handler: elements with rects, focus, and a document that hands out the focusable ones.
// `props` gives an element its tag, type, value, caret or attributes; the page is in TV mode unless `tvOn` is false.
function page(rects, activeId, props = {}, tvOn = true) {
    const els = {};
    const classes = new Set(tvOn ? ['ov-tv'] : []);
    const doc = {
        body: { id: 'body' },
        documentElement: { classList: { contains: (c) => classes.has(c), add: (c) => classes.add(c), remove: (c) => classes.delete(c) } },
        defaultView: { getComputedStyle: () => ({ visibility: 'visible' }), history: { length: 3, back() { doc.wentBack = true; } } },
        querySelectorAll: (sel) => (/dialog/.test(sel) ? [] : Object.values(els)),
    };
    for (const [id, r] of Object.entries(rects)) {
        const p = props[id] || {};
        els[id] = Object.assign({
            id, tagName: 'BUTTON', getAttribute: (k) => (p.attrs || {})[k] ?? null, contains: (x) => x === els[id], closest: () => null,
            matches: (sel) => sel === ':disabled' && !!p.disabled,
            getBoundingClientRect: () => r, focus() { doc.activeElement = els[id]; }, click() { doc.clicked = id; },
        }, p);
    }
    doc.activeElement = activeId ? els[activeId] : doc.body;
    return doc;
}
const key = (k, more = {}) => Object.assign({ key: k, defaultPrevented: false, prevented: false, preventDefault() { this.prevented = true; } }, more);

check('the handler moves focus and stops the page scrolling; with nothing focused it starts top-left', () => {
    const doc = page(grid, 'r0c0');
    let e = key('ArrowRight'); tv.onKey(e, doc);
    assert.strictEqual(doc.activeElement.id, 'r0c1'); assert.ok(e.prevented);
    e = key('ArrowDown'); tv.onKey(e, doc);
    assert.strictEqual(doc.activeElement.id, 'r1c1');
    const fresh = page(grid, null);
    tv.onKey(key('ArrowRight'), fresh);
    assert.strictEqual(fresh.activeElement.id, 'r0c0');
});

check('a key a widget already handled, a modifier, or an edge leaves everything alone', () => {
    const doc = page(grid, 'r0c0');
    tv.onKey(key('ArrowRight', { defaultPrevented: true }), doc);
    tv.onKey(key('ArrowRight', { shiftKey: true }), doc);
    assert.strictEqual(doc.activeElement.id, 'r0c0');
    const e = key('ArrowUp'); tv.onKey(e, doc);
    assert.strictEqual(doc.activeElement.id, 'r0c0'); assert.ok(!e.prevented, 'the page may scroll');
    const back = key('GoBack'); tv.onKey(back, doc);
    assert.ok(doc.wentBack && back.prevented);
});

check('the remote leaves a slider by its other axis and an editor at the caret\'s edge, and the slider keeps its own', () => {
    const doc = page(grid, 'r0c1', { r0c1: { tagName: 'INPUT', type: 'range' } });
    let e = key('ArrowRight'); tv.onKey(e, doc);
    assert.strictEqual(doc.activeElement.id, 'r0c1', 'right moves the slider'); assert.ok(!e.prevented);
    tv.onKey(key('ArrowDown'), doc);
    assert.strictEqual(doc.activeElement.id, 'r1c1', 'down leaves it');
    const chat = page(grid, 'r0c1', { r0c1: { tagName: 'TEXTAREA', value: 'hi', selectionStart: 1, selectionEnd: 1 } });
    e = key('ArrowLeft'); tv.onKey(e, chat);
    assert.strictEqual(chat.activeElement.id, 'r0c1', 'the caret moves'); assert.ok(!e.prevented);
    chat.activeElement.selectionStart = chat.activeElement.selectionEnd = 0;
    tv.onKey(key('ArrowLeft'), chat);
    assert.strictEqual(chat.activeElement.id, 'r0c0', 'at the start, left leaves');
});

check('Back in a field lets go of it (no page change); then the arrows move focus; Back again goes back', () => {
    const doc = page(grid, 'r0c1', { r0c1: { tagName: 'INPUT', type: 'date' } });
    tv.onKey(key('ArrowDown'), doc);
    assert.strictEqual(doc.activeElement.id, 'r0c1', 'a date field steps with every arrow');
    const back = key('GoBack'); tv.onKey(back, doc);
    assert.ok(back.prevented && !doc.wentBack, 'Back let go of the field and did not leave the page');
    tv.onKey(key('ArrowDown'), doc);
    assert.strictEqual(doc.activeElement.id, 'r1c1');
    tv.onKey(key('GoBack'), doc);
    assert.ok(doc.wentBack, 'Back on a button goes back');
    const again = page(grid, 'r0c1', { r0c1: { tagName: 'INPUT', type: 'date' } });
    tv.onKey(key('GoBack'), again);
    const enter = key('Enter'); tv.onKey(enter, again);
    assert.ok(enter.prevented, 'Enter goes back into the field without sending anything');
    tv.onKey(key('ArrowDown'), again);
    assert.strictEqual(again.activeElement.id, 'r0c1', 'editing again: the field has its arrows back');
});

check('Up at the very start of a textarea leaves it, even when its text starts with a new line', () => {
    assert.deepStrictEqual(kept(el('TEXTAREA', { value: '\nsecond', selectionStart: 0, selectionEnd: 0 })), ['right', 'down'], 'caret at 0');
    assert.deepStrictEqual(kept(el('TEXTAREA', { value: '\nsecond', selectionStart: 1, selectionEnd: 1 })), ['left', 'right', 'up'], 'on the second line');
    const doc = page(grid, 'r1c1', { r1c1: { tagName: 'TEXTAREA', value: '\nsecond', selectionStart: 0, selectionEnd: 0 } });
    const e = key('ArrowUp'); tv.onKey(e, doc);
    assert.strictEqual(doc.activeElement.id, 'r0c1', 'Up moved focus out'); assert.ok(e.prevented);
});

// Listeners run in the browser's order: the window's capture, the document's capture, the target, the document's
// bubble; stopImmediatePropagation ends it. chat.js hears its box's keys from a document capture listener.
function wired(doc) {
    const on = { winCap: [], docCap: [], docBub: [] };
    doc.defaultView.addEventListener = (type, fn, cap) => { if (type === 'keydown' && cap) on.winCap.push(fn); };
    doc.addEventListener = (type, fn, cap) => { if (type === 'keydown') (cap ? on.docCap : on.docBub).push(fn); };
    const press = (k) => {
        const e = key(k, { stopped: false, stopImmediatePropagation() { this.stopped = true; } });
        Object.defineProperty(e, 'defaultPrevented', { get() { return this.prevented; } });
        e.target = doc.activeElement;
        for (const fn of [...on.winCap, ...on.docCap, ...on.docBub]) { if (e.stopped) break; fn(e); }
        return e;
    };
    return { press };
}

check('a field Back let go of: Enter and the arrows are TV mode\'s before the field\'s own handlers (nothing is sent)', () => {
    const doc = page(grid, 'r1c1', { r1c1: { tagName: 'TEXTAREA', value: 'half a mess', selectionStart: 11, selectionEnd: 11 } });
    const sent = [];
    const { press } = wired(doc);
    doc.__ovTv = false;
    tv.install(doc);
    // chat.js: Enter (no Shift) sends; Up at the caret's start recalls an older message.
    doc.addEventListener('keydown', (e) => {
        if (e.target.tagName !== 'TEXTAREA') return;
        if (e.key === 'Enter') { e.preventDefault(); sent.push(e.target.value); }
        if (e.key === 'ArrowUp' && e.target.selectionStart === 0) { e.target.value = 'old message'; e.preventDefault(); }
    }, true);
    const chat = doc.activeElement;
    press('GoBack');
    assert.ok(!doc.wentBack, 'Back let go of the box');
    press('Enter');
    assert.deepStrictEqual(sent, [], 'Enter after Back sent nothing');
    assert.strictEqual(doc.activeElement, chat, 'and went back into the box');
    press('Enter');
    assert.deepStrictEqual(sent, ['half a mess'], 'editing again: Enter sends as before');
    chat.value = ''; chat.selectionStart = chat.selectionEnd = 0; sent.length = 0;
    press('GoBack');
    press('ArrowUp');
    assert.strictEqual(doc.activeElement.id, 'r0c1', 'Up after Back moved focus out of the empty box');
    assert.strictEqual(chat.value, '', 'and recalled no old message into it');
    press('GoBack');
    assert.ok(doc.wentBack, 'Back on a button goes back a page');
});

check('disabled controls, ones taken out of the Tab order and aria-disabled ones are skipped', () => {
    for (const p of [{ disabled: true }, { attrs: { tabindex: '-1' } }, { attrs: { 'aria-disabled': 'true' } }]) {
        const doc = page({ a: box(0, 0), b: box(120, 0), c: box(240, 0) }, 'a', { b: p });
        tv.onKey(key('ArrowRight'), doc);
        assert.strictEqual(doc.activeElement.id, 'c', JSON.stringify(p));
    }
});

check('Enter ticks a checkbox or picks a radio (a remote has no Space bar)', () => {
    const doc = page(grid, 'r0c0', { r0c0: { tagName: 'INPUT', type: 'radio' } });
    const e = key('Enter'); tv.onKey(e, doc);
    assert.ok(e.prevented && doc.clicked === 'r0c0');
    const btn = page(grid, 'r0c0');
    const e2 = key('Enter'); tv.onKey(e2, btn);
    assert.ok(!e2.prevented && !btn.clicked, 'a button presses itself');
});

check('an email or number field whose caret the browser hides still lets the remote out by its other axis', () => {
    // Chrome gives email and number inputs no selectionStart: the caret's place is unknown.
    const hidden = { selectionStart: null, selectionEnd: null };
    assert.deepStrictEqual(kept(el('INPUT', { type: 'email', value: 'sam@example.org', ...hidden })), ['left', 'right'], 'email: the caret moves across; up and down leave');
    assert.deepStrictEqual(kept(el('INPUT', { type: 'number', value: '42', ...hidden })), ['up', 'down'], 'number: up and down step; left and right leave');
    const throws = el('INPUT', { type: 'email', value: 'x@y.z' });
    Object.defineProperty(throws, 'selectionStart', { get() { throw new Error('InvalidStateError'); } });
    assert.deepStrictEqual(kept(throws), ['left', 'right'], 'a caret API that throws is the same');
    assert.deepStrictEqual(kept(el('INPUT', { type: 'text', value: 'hello', selectionStart: 1, selectionEnd: 4 })), ['left', 'right'], 'a selection on one line: up and down leave');
    for (const [type, value, dir, to] of [['email', 'sam@example.org', 'ArrowDown', 'r1c1'], ['number', '42', 'ArrowRight', 'r0c2']]) {
        const doc = page(grid, 'r0c1', { r0c1: { tagName: 'INPUT', type, value, ...hidden } });
        const e = key(dir); tv.onKey(e, doc);
        assert.strictEqual(doc.activeElement.id, to, `${type}: ${dir} leaves the field`); assert.ok(e.prevented);
    }
});

// A page with layers: a dialog, an aria-modal sheet and a popover, each with its own close behaviour, plus `opener`.
function layered(kind, { refuse = false } = {}) {
    const evs = [];
    class Ev { constructor(type, o = {}) { Object.assign(this, { type, cancelable: !!o.cancelable, defaultPrevented: false }, o); } preventDefault() { if (this.cancelable) this.defaultPrevented = true; } }
    class KE extends Ev {}
    const doc = page({ opener: box(0, 0), inside: box(200, 200) }, 'inside');
    doc.defaultView.Event = Ev; doc.defaultView.KeyboardEvent = KE;
    const inside = doc.activeElement, opener = Object.assign(doc.querySelectorAll('*').find((x) => x.id === 'opener'), { isConnected: true });
    const layer = {
        tagName: kind === 'dialog' ? 'DIALOG' : 'DIV', open: true, shown: true, closed: 0,
        hasAttribute: (a) => a === 'popover' && kind === 'popover', popover: kind === 'popover' ? 'auto' : undefined,
        getAttribute: (a) => (a === 'aria-modal' && kind === 'sheet' ? 'true' : null),
        matches: (sel) => sel === ':popover-open' && layer.shown,
        contains: (x) => x === inside || x === layer,
        getBoundingClientRect: () => (layer.shown ? box(150, 150, 300, 300) : box(0, 0, 0, 0)),
        querySelectorAll: () => [inside],
        dispatchEvent(ev) {
            evs.push(ev.type + (ev.key ? ':' + ev.key : ''));
            if (ev.type === 'cancel' && refuse) ev.preventDefault();
            if (ev.type === 'keydown' && ev.key === 'Escape' && !refuse) { layer.shown = false; doc.activeElement = doc.body; }
            return !ev.defaultPrevented;
        },
        close() { layer.open = false; layer.shown = false; layer.closed++; doc.activeElement = doc.body; },
        hidePopover() { layer.shown = false; doc.activeElement = doc.body; },
    };
    if (kind !== 'dialog') delete layer.close;
    const all = doc.querySelectorAll;
    doc.querySelectorAll = (sel) => {
        if (sel === '[popover]') return kind === 'popover' ? [layer] : [];
        if (/dialog|aria-modal/.test(sel)) return kind === 'popover' || !layer.shown ? [] : [layer];
        return all(sel);
    };
    inside.closest = (sel) => (/dialog|aria-modal|popover/.test(sel) ? layer : null);
    inside.dispatchEvent = (ev) => layer.dispatchEvent(ev);   // a key sent to the focused control bubbles to its layer
    if (tv.track) tv.track(doc, inside, opener);   // focus went from the opener into the layer (install() does this on focusin)
    return { doc, layer, evs, opener };
}

check('Back closes the open dialog, sheet or menu first and puts focus back on its opener; the page stays', () => {
    for (const kind of ['dialog', 'sheet', 'popover']) {
        const { doc, layer, evs, opener } = layered(kind);
        const back = key('GoBack'); tv.onKey(back, doc);
        assert.ok(back.prevented && !doc.wentBack, `${kind}: Back did not leave the page`);
        assert.ok(!layer.shown, `${kind}: closed`);
        assert.strictEqual(doc.activeElement, opener, `${kind}: focus is back on the control that opened it`);
        if (kind === 'dialog') assert.deepStrictEqual(evs, ['cancel'], 'the dialog was asked with its cancel event');
        if (kind === 'sheet') assert.deepStrictEqual(evs, ['keydown:Escape'], 'the sheet was sent its Escape');
        tv.onKey(key('GoBack'), doc);
        assert.ok(doc.wentBack, `${kind}: with it closed, Back goes back a page`);
    }
    const { doc, layer } = layered('dialog', { refuse: true });
    tv.onKey(key('GoBack'), doc);
    assert.ok(layer.shown && !doc.wentBack, 'a dialog that refuses its cancel stays, and the page too');
    tv.onKey(key('GoBack'), doc);
    assert.ok(doc.wentBack, 'Back again is not held by it');
});

check('Enter presses a custom role="button" (and role switches, tabs …); a disabled control never activates', () => {
    const edit = page(grid, 'r0c0', { r0c0: { tagName: 'SPAN', attrs: { role: 'button', tabindex: '0' } } });   // channel.html's About edit pen
    let e = key('Enter'); tv.onKey(e, edit);
    assert.ok(e.prevented && edit.clicked === 'r0c0', 'the span role="button" was pressed');
    const sw = page(grid, 'r0c0', { r0c0: { tagName: 'DIV', attrs: { role: 'switch', tabindex: '0' } } });
    tv.onKey(key('Enter'), sw); assert.strictEqual(sw.clicked, 'r0c0');
    const plain = page(grid, 'r0c0', { r0c0: { tagName: 'DIV', attrs: { tabindex: '0' } } });
    e = key('Enter'); tv.onKey(e, plain); assert.ok(!e.prevented && !plain.clicked, 'a focusable div with no role is left alone');
    const handled = page(grid, 'r0c0', { r0c0: { tagName: 'SPAN', attrs: { role: 'button' } } });
    tv.onKey(key('Enter', { defaultPrevented: true }), handled); assert.ok(!handled.clicked, 'its own Enter handler already pressed it');
    for (const [name, p] of [
        ['a checkbox in a disabled fieldset', { tagName: 'INPUT', type: 'checkbox', disabled: false, matches: (sel) => sel === ':disabled' }],
        ['a disabled checkbox', { tagName: 'INPUT', type: 'checkbox', disabled: true }],
        ['an aria-disabled checkbox', { tagName: 'INPUT', type: 'checkbox', attrs: { 'aria-disabled': 'true' }, closest: (sel) => (/aria-disabled/.test(sel) ? {} : null) }],
        ['an aria-disabled role="button"', { tagName: 'SPAN', attrs: { role: 'button', 'aria-disabled': 'true' }, closest: (sel) => (/aria-disabled/.test(sel) ? {} : null) }],
    ]) {
        const doc = page(grid, 'r0c0', { r0c0: p });
        e = key('Enter'); tv.onKey(e, doc);
        assert.ok(!doc.clicked, `${name} did not activate`);
        assert.ok(e.prevented, `${name}: nor did the browser's Enter (no click, no form sent)`);
    }
});

// Found on a 1920 × 1080 TV-sized Chrome, 12-23 (home, channel and watch pages, dark and light).
check('home: a tile lifted a pixel by its focus look does not put its own row "below" it (Down went sideways for ever)', () => {
    // .hero-stat--clickable:focus-visible { transform: translateY(-1px) }: the focused tile sits 1 px above its row.
    const row = { clips: box(758, 100, 186, 98), ai: box(946, 99, 186, 98), hours: box(1134, 100, 186, 98), more: box(832, 262, 246, 51) };
    const doc = page(row, 'ai');
    const e = key('ArrowDown'); tv.onKey(e, doc);
    assert.strictEqual(doc.activeElement.id, 'more', 'Down from the lifted tile goes to the button under the row');
    assert.ok(e.prevented);
    assert.strictEqual(tv.pick(row.ai, [{ rect: row.clips, item: 'clips' }], 'down'), null, 'its neighbour is beside it, not below');
    assert.strictEqual(tv.pick(row.clips, [{ rect: box(946, 101, 186, 98), item: 'ai' }], 'up'), null);
});

check('channel: Up from the chat box goes to the chat\'s buttons, not the resize grip as tall as the chat beside it', () => {
    const chat = { input: box(1598, 876, 255, 42), grip: box(1505, 56, 12, 1024), people: box(1773, 66, 40, 36) };
    const doc = page(chat, 'input');
    tv.onKey(key('ArrowUp'), doc);
    assert.strictEqual(doc.activeElement.id, 'people');
    const rightOf = page({ input: box(1598, 876, 255, 42), side: box(1900, 0, 12, 1080), send: box(1856, 874, 46, 44) }, 'input');
    tv.onKey(key('ArrowRight'), rightOf);
    assert.strictEqual(rightOf.activeElement.id, 'send', 'the same holds across: a full-height strip is not "right of" a field it spans');
});

// The watch page in full screen: `inside` ids are the player's (the full-screen element's) controls; the rest of the page
// lies hidden behind it, where the arrows used to go.
function fullscreen(rects, inside, activeId, props = {}) {
    const doc = page(rects, activeId, props);
    const all = doc.querySelectorAll('*');
    const player = {
        id: 'player', tagName: 'DIV', getAttribute: () => null, matches: () => false,
        contains: (x) => x === player || inside.includes(x && x.id),
        querySelectorAll: () => all.filter((x) => inside.includes(x.id)),
        getBoundingClientRect: () => box(0, 0, 1920, 1080),
    };
    doc.fullscreenElement = player;
    doc.exits = 0;
    doc.exitFullscreen = () => { doc.exits++; return Promise.reject(new Error('the browser refused')); };
    return doc;
}
const tvPlayer = { play: box(10, 897, 40, 40), mute: box(54, 897, 40, 40), chatPeople: box(1773, 66, 40, 36), share: box(1130, 878, 110, 40) };

check('watch, full screen: the arrows stay on the player\'s controls; the page behind it is out of reach', () => {
    let doc = fullscreen(tvPlayer, ['play', 'mute'], 'play');
    tv.onKey(key('ArrowRight'), doc);
    assert.strictEqual(doc.activeElement.id, 'mute');
    const up = key('ArrowUp'); tv.onKey(up, doc);
    assert.strictEqual(doc.activeElement.id, 'mute', 'nothing of the player above: the hidden chat button is not taken');
    assert.ok(!up.prevented);
    doc = fullscreen(tvPlayer, ['play', 'mute'], null);
    tv.onKey(key('ArrowDown'), doc);
    assert.ok(['play', 'mute'].includes(doc.activeElement.id), `nothing focused: the first press lands on the player (${doc.activeElement.id})`);
    doc = fullscreen(tvPlayer, ['play', 'mute'], 'share');   // focus left behind the player when it went full screen
    tv.onKey(key('ArrowLeft'), doc);
    assert.ok(['play', 'mute'].includes(doc.activeElement.id), 'focus behind the player: the press starts on the player');
});

check('watch, full screen: Back leaves full screen and stays on the page; a second Back before it is out does not leave either', () => {
    const doc = fullscreen(tvPlayer, ['play', 'mute'], 'mute');
    let back = key('GoBack'); tv.onKey(back, doc);
    assert.ok(back.prevented && doc.exits === 1 && !doc.wentBack, 'out of full screen, the page stays');
    assert.strictEqual(doc.activeElement.id, 'mute', 'focus stays on the control');
    back = key('Unidentified', { keyCode: 461 }); tv.onKey(back, doc);   // pressed again while the browser is still leaving
    assert.ok(back.prevented && doc.exits === 2 && !doc.wentBack, 'still full screen: never a page back as well');
    doc.fullscreenElement = null;
    tv.onKey(key('GoBack'), doc);
    assert.ok(doc.wentBack, 'out of full screen, Back goes back a page');
    // Safari-era TV browsers (older Tizen) name it webkit…
    const old = fullscreen(tvPlayer, ['play', 'mute'], 'play');
    old.webkitFullscreenElement = old.fullscreenElement; old.fullscreenElement = undefined; delete old.exitFullscreen;
    old.webkitExitFullscreen = function () { this.webkitExits = (this.webkitExits || 0) + 1; };
    tv.onKey(key('XF86Back', { keyCode: 10009 }), old);
    assert.ok(old.webkitExits === 1 && !old.wentBack);
    // A sheet left open behind the player is out of sight: Back leaves full screen rather than closing it unseen.
    const behind = fullscreen(tvPlayer, ['play', 'mute'], 'play');
    behind.defaultView.KeyboardEvent = class { constructor(type, o) { Object.assign(this, o, { type }); } };
    const sheet = { tagName: 'DIV', getAttribute: (a) => (a === 'aria-modal' ? 'true' : null), getBoundingClientRect: () => box(400, 200, 600, 400),
        matches: () => false, hasAttribute: () => false, contains: () => false, dispatchEvent() { sheet.escaped = true; return true; } };
    const base = behind.querySelectorAll;
    behind.querySelectorAll = (sel) => (/aria-modal/.test(sel) ? [sheet] : base(sel));
    tv.onKey(key('GoBack'), behind);
    assert.ok(behind.exits === 1 && !sheet.escaped && !behind.wentBack);
});

check('watch: from the player\'s box the arrows go into its controls (none lay beyond the box that holds them)', () => {
    const rects = { box: box(0, 56, 1510, 849), play: box(10, 750, 40, 40), mute: box(54, 750, 40, 40), share: box(1130, 878 + 40, 110, 40) };
    const holds = { box: { tagName: 'DIV', attrs: { tabindex: '0' }, contains: (x) => ['box', 'play', 'mute'].includes(x && x.id) } };
    let doc = page(rects, 'box', holds);
    tv.onKey(key('ArrowRight'), doc);
    assert.strictEqual(doc.activeElement.id, 'play', 'Right: the first control from the left');
    doc = page(rects, 'box', holds);
    tv.onKey(key('ArrowDown'), doc);
    assert.ok(['play', 'mute'].includes(doc.activeElement.id), `Down: into the bar (${doc.activeElement.id})`);
    tv.onKey(key('ArrowDown'), doc);
    assert.strictEqual(doc.activeElement.id, 'share', 'and on out of it below');
    // A control (a card link) that happens to hold a button is not a region: Down goes past it as before.
    const card = page({ card: box(0, 0, 300, 200), inner: box(250, 10, 40, 40), below: box(0, 240, 300, 200) }, 'card',
        { card: { tagName: 'A', contains: (x) => ['card', 'inner'].includes(x && x.id) } });
    tv.onKey(key('ArrowDown'), card);
    assert.strictEqual(card.activeElement.id, 'below');
});

check('channel: nothing inside a closed <details> (the More menu) is a target, so Down from Share moves on', () => {
    const win = { getComputedStyle: () => ({ visibility: 'visible' }) };
    const menu = { tagName: 'DETAILS' };
    const at = (tagName, parentElement, extra = {}) => Object.assign({
        tagName, parentElement, getAttribute: () => null, matches: () => false, getBoundingClientRect: () => box(1291, 970, 196, 43),
        closest: (sel) => (/details/.test(sel) ? menu : null),
    }, extra);
    assert.ok(!tv.navigable(at('A', { tagName: 'DIV' }), win), 'an item in the shut menu');
    assert.ok(tv.navigable(at('SUMMARY', menu), win), 'the menu\'s own summary (its "More" button)');
    assert.ok(!tv.navigable(at('BUTTON', null, { closest: () => null, checkVisibility: () => false }), win), 'what the browser says is not drawn');
    const rects = { share: box(1130, 878, 110, 40), item: box(1291, 970, 196, 43), tab: box(1058, 1201, 151, 49) };
    const doc = page(rects, 'share', { item: { tagName: 'A', closest: (sel) => (/details/.test(sel) ? menu : null) } });
    tv.onKey(key('ArrowDown'), doc);
    assert.strictEqual(doc.activeElement.id, 'tab');
});

check('out of TV mode (?tv=0) the installed handler does nothing', () => {
    const doc = page(grid, 'r0c0', {}, false);
    const e = key('ArrowRight'); tv.onKey(e, doc);
    tv.onKey(key('GoBack'), doc);
    assert.strictEqual(doc.activeElement.id, 'r0c0'); assert.ok(!e.prevented && !doc.wentBack);
});

check('off by default: app.js loads the tv feature only after ?tv=1, and ?tv=0 ends it', () => {
    const app = fs.readFileSync(path.join(PUB, 'js', 'app.js'), 'utf8');
    const src = app.match(/\nfunction ovTvSync\(\) \{[\s\S]*?\n\}\n/);
    assert.ok(src, 'app.js has ovTvSync()');
    const route = app.match(/\nfunction routeFromURL\(\) \{[\s\S]*?\n\}\n/)[0];
    const labels = app.slice(app.indexOf('/* ── Content labels (L1)'), app.indexOf('/** The chips, in words'));
    assert.ok(labels.length > 0 && !labels.includes('ovTvSync') && !labels.includes('URLSearchParams'), 'TV mode is not inside the content-labels code (home-adult-gated runs that alone)');
    assert.match(route, /\n {4}ovTvSync\(\);/, 'every in-app move and Back (routeFromURL) re-reads ?tv');
    const store = new Map(), classes = new Set(), loads = [];
    const env = {
        location: { search: '' }, URLSearchParams,
        localStorage: { getItem: (k) => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k) },
        document: { documentElement: { classList: { toggle: (c, on) => (on ? classes.add(c) : classes.delete(c)) } } },
        window: { ov: { load: (n) => { loads.push(n); return Promise.resolve(); } } },
    };
    env.ov = env.window.ov;
    const sync = require('vm').runInNewContext(`${src[0]}; ovTvSync`, env);
    sync();
    assert.ok(!classes.has('ov-tv') && loads.length === 0, 'off by default: nothing loads');
    env.location.search = '?tv=1'; sync();
    assert.ok(classes.has('ov-tv') && store.get('ov_tv') === '1' && loads.join() === 'tv');
    env.location.search = '?q=x'; sync();
    assert.ok(classes.has('ov-tv'), 'remembered on the next page');
    env.location.search = '?tv=0'; sync();
    assert.ok(!classes.has('ov-tv') && !store.has('ov_tv'), 'an in-app ?tv=0 ends it without a reload');
    env.location.search = ''; sync();
    assert.ok(!classes.has('ov-tv'));
    const reg = JSON.parse(fs.readFileSync(path.join(PUB, 'features.json'), 'utf8'));
    assert.deepStrictEqual(reg.features.tv, { css: ['/css/tv.css'], js: ['/js/tv-nav.js', '/js/tv-handoff.js'] });
    for (const r of reg.routes) assert.ok(!r.features.includes('tv'), `route ${r.path} must not load TV mode for everyone`);
    const index = fs.readFileSync(path.join(PUB, 'index.html'), 'utf8');
    assert.ok(!index.includes('tv-nav.js') && !index.includes('/css/tv.css'), 'not an eager tag');
});

check('the TV look: every rule scoped to :root.ov-tv, theme tokens only, text scales with Display text size', () => {
    const css = fs.readFileSync(path.join(PUB, 'css', 'tv.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
    const selectors = [...css.matchAll(/([^{}@]+)\{[^{}]*\}/g)].map((m) => m[1].trim()).filter(Boolean);
    assert.ok(selectors.length >= 3);
    for (const s of selectors) for (const part of s.split(/,(?![^()]*\))/)) assert.ok(part.trim().startsWith(':root.ov-tv'), `unscoped: ${part.trim()}`);
    assert.ok(!/#[0-9a-f]{3,8}\b|rgba?\(|hsla?\(/i.test(css), 'colours come from theme tokens');
    assert.match(css, /font-size: calc\(\d+% \* var\(--ov-text-scale, 1\)\)/);
    assert.match(css, /:focus-visible \{[^}]*var\(--accent/);
});

check('the channel page\'s text is sized in rem, so TV mode (and Display text size) scales it; only icons keep px', () => {
    const css = fs.readFileSync(path.join(PUB, 'css', 'features', 'channel.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
    // Glyphs drawn to a fixed box: an icon (i, svg), an icon-only button or badge, and the invisible select over a picker.
    const ICON = /(?:\b(?:i|svg)\b[^,{]*$|\.fa-|\.vc-btn|\.staff-badge|\.ch-bot-icon|\.ch-last-hero-play|\.ch-ib-pick select)/;
    const fixed = [];
    for (const m of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
        if (!/font-size:\s*[\d.]+px/.test(m[2])) continue;
        const sel = m[1].trim();
        if (!sel.split(/,(?![^()]*\))/).every((part) => ICON.test(part.trim()))) fixed.push(sel);
    }
    assert.deepStrictEqual(fixed, [], 'text with a fixed px size does not grow in TV mode');
    for (const sel of ['#page-channel .ch-more-item', '#page-channel .ch-more-heading', '#page-channel.ch-is-live .ch-info-bar-top h2']) {
        const rule = css.slice(css.indexOf(`${sel} {`)).split('}')[0];
        assert.match(rule, /font-size: [\d.]+rem/, sel);
    }
});

console.log(`tv-mode: ${passed} passed`);
