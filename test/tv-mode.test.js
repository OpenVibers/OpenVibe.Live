'use strict';
/**
 * TV mode (plan 178): on a TV the remote's arrows move focus to the nearest control that way, Back goes back, text
 * fields keep their arrows, and the text is larger. It is opt-in (?tv=1, remembered; ?tv=0 ends it): public/js/app.js
 * loads the "tv" feature only then, so phones and desktops get none of it.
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

check('text fields, lists, sliders and players keep their arrows; buttons and links do not', () => {
    const el = (tagName, extra = {}) => Object.assign({ tagName, getAttribute: (k) => (extra.attrs || {})[k] || null }, extra);
    for (const e of [el('TEXTAREA'), el('SELECT'), el('VIDEO'), el('INPUT'), el('INPUT', { type: 'search' }), el('INPUT', { type: 'range' }),
        el('INPUT', { type: 'radio' }), el('DIV', { isContentEditable: true }), el('DIV', { attrs: { role: 'slider' } }), el('DIV', { attrs: { role: 'combobox' } })]) {
        assert.strictEqual(tv.ownsArrows(e), true, `${e.tagName} ${e.type || ''} ${(e.attrs || {}).role || ''}`);
    }
    for (const e of [el('A'), el('BUTTON'), el('SUMMARY'), el('INPUT', { type: 'checkbox' }), el('INPUT', { type: 'submit' }), el('DIV', { attrs: { role: 'button' } })]) {
        assert.strictEqual(tv.ownsArrows(e), false, `${e.tagName} ${e.type || ''}`);
    }
});

check('a TV remote\'s Back button is known by name and by the webOS and Tizen codes; Escape and BrowserBack are not taken', () => {
    assert.ok(tv.isBackKey({ key: 'GoBack' }));
    assert.ok(tv.isBackKey({ key: 'Unidentified', keyCode: 461 }));
    assert.ok(tv.isBackKey({ key: 'XF86Back', keyCode: 10009 }));
    assert.ok(!tv.isBackKey({ key: 'Escape', keyCode: 27 }));
    assert.ok(!tv.isBackKey({ key: 'BrowserBack', keyCode: 166 }));
});

// A small page for the key handler: elements with rects, focus, and a document that hands out the focusable ones.
function page(rects, activeId) {
    const els = {};
    const doc = {
        body: { id: 'body' },
        defaultView: { getComputedStyle: () => ({ visibility: 'visible' }), history: { length: 3, back() { doc.wentBack = true; } } },
        querySelectorAll: (sel) => (/dialog/.test(sel) ? [] : Object.values(els)),
    };
    for (const [id, r] of Object.entries(rects)) {
        els[id] = {
            id, tagName: 'BUTTON', getAttribute: () => null, contains: (x) => x === els[id], closest: () => null,
            getBoundingClientRect: () => r, focus() { doc.activeElement = els[id]; },
        };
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

check('off by default: app.js loads the tv feature only after ?tv=1, and ?tv=0 ends it', () => {
    const app = fs.readFileSync(path.join(PUB, 'js', 'app.js'), 'utf8');
    assert.match(app, /if \(tv === '1'\) localStorage\.setItem\('ov_tv', '1'\); else if \(tv === '0'\) localStorage\.removeItem\('ov_tv'\);/);
    assert.match(app, /if \(localStorage\.getItem\('ov_tv'\) === '1' && window\.ov && ov\.load\) \{ document\.documentElement\.classList\.add\('ov-tv'\); ov\.load\('tv'\)/);
    const reg = JSON.parse(fs.readFileSync(path.join(PUB, 'features.json'), 'utf8'));
    assert.deepStrictEqual(reg.features.tv, { css: ['/css/tv.css'], js: ['/js/tv-nav.js'] });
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

console.log(`tv-mode: ${passed} passed`);
