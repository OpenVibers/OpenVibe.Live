'use strict';
// Content labels (L1, plan 387): the streamer's own content always shows to them, decided by the exact @name, and it
// stays right when the account arrives, leaves or changes after the cards and the player were drawn (a silent sign-in,
// a refreshed token, a sign-out, a switch). Runs Live's real helpers from app.js against a small DOM.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
const app = read('public/js/app.js');
const from = app.indexOf('const OV_LABEL_NAMES = ');
const to = app.indexOf('\n', app.indexOf("window.addEventListener('openvibe-auth-changed', () => { try { ovSyncLabelOwners(); }"));
assert.ok(from > 0 && to > from, 'app.js has the label helpers and their sign-in listener');

class ClassList {
    constructor() { this.set = new Set(); }
    add(...c) { c.forEach((x) => this.set.add(x)); }
    remove(...c) { c.forEach((x) => this.set.delete(x)); }
    contains(c) { return this.set.has(c); }
}
class El {
    constructor(attrs = {}, { media, children = [] } = {}) {
        this.attrs = new Map(Object.entries(attrs));
        this.classList = new ClassList();
        this.media = media || null;
        this.children = children;
        this.removed = false;
    }
    getAttribute(n) { return this.attrs.has(n) ? this.attrs.get(n) : null; }
    setAttribute(n, v) { this.attrs.set(n, String(v)); }
    removeAttribute(n) { this.attrs.delete(n); }
    hasAttribute(n) { return this.attrs.has(n); }
    toggleAttribute(n, on) { if (on) this.attrs.set(n, ''); else this.attrs.delete(n); return on; }
    querySelector(sel) {
        if (sel === '[data-ov-labels-media]') return this.media;
        if (sel === ':scope > .ov-labels-gate') return this.children.find((c) => !c.removed && c.classList.contains('ov-labels-gate')) || null;
        throw new Error(`unexpected selector ${sel}`);
    }
    remove() { this.removed = true; }
}
// A card as the home draws it: ovLabelsAttr's attributes on the <a>, the picture inside is what a cover covers.
function card(attrHtml) {
    const attrs = {};
    for (const m of attrHtml.matchAll(/ ([a-z-]+)="([^"]*)"/g)) attrs[m[1]] = m[2];
    return new El(attrs, { media: new El() });
}
// What Shared puts on a marked 18+ thing for a viewer who blurs it (ov-labels.js cover + gateFor, ov-gate.js state).
function sharedCovers(el) {
    el.setAttribute('data-ov-labels-state', 'blur');
    el.setAttribute('data-ov-gate', 'adult');
    el.setAttribute('data-ov-gate-state', 'locked');
    const media = el.media || el;
    media.classList.add('ov-labels-cover', 'ov-gate-wait');
    const gate = new El();
    gate.classList.add('ov-labels-gate');
    media.children.push(gate);
    return gate;
}

const listeners = {};
const page = [];
const applied = { labels: [], gate: [] };
const ctx = {
    currentUser: null,
    JSON,
    esc: (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])),
    localStorage: { getItem: () => null },
    document: {
        documentElement: { classList: { add() {} } },
        querySelectorAll: (sel) => { assert.strictEqual(sel, '[data-ov-labels-all]'); return page.filter((e) => e.hasAttribute('data-ov-labels-all')); },
    },
    window: {
        addEventListener: (type, fn) => { (listeners[type] = listeners[type] || []).push(fn); },
        OVLabels: { apply: (el) => applied.labels.push(el) },
        OVGate: { apply: (el) => applied.gate.push(el) },
    },
};
vm.createContext(ctx);
vm.runInContext(app.slice(from, to) + '\n;this.h = { ovLabelsAttr, ovIsMine, ovMarkLabels };', ctx);
const { ovLabelsAttr, ovIsMine, ovMarkLabels } = ctx.h;
const signIn = (user) => { ctx.currentUser = user; (listeners['openvibe-auth-changed'] || []).forEach((fn) => fn()); };
assert.strictEqual((listeners['openvibe-auth-changed'] || []).length, 1, 'the labels follow every account change');

// The exact @name: not a part of it, not a missing one, not bare text.
const carols = { username: 'Carol', content_labels: { labels: ['language', '18+'] } };
ctx.currentUser = { username: 'carol' };
assert.strictEqual(ovIsMine(carols), true, 'the same name, any case');
ctx.currentUser = { username: 'caro' };
assert.strictEqual(ovIsMine(carols), false, 'a shorter name is someone else');
ctx.currentUser = {};
assert.strictEqual(ovIsMine({ username: 'undefined', content_labels: { labels: ['18+'] } }), false, 'an account without a name owns nothing');
ctx.currentUser = { username: 'carol' };
assert.strictEqual(ovIsMine({ content_labels: { labels: ['18+'] } }), false, 'a thing without a poster is nobody\'s');
assert.ok(!ovLabelsAttr({ content_labels: { labels: ['18+'] } }).includes('data-ov-labels-by'), 'and carries no owner');
assert.ok(ovLabelsAttr({ username: 'a"b', content_labels: { labels: ['18+'] } }).includes('data-ov-labels-by="@a&quot;b"'), 'the name is escaped');

// 1. Drawn for a guest, then the streamer signs in late: her own card loses its label and every cover on it.
ctx.currentUser = null;
const hers = card(ovLabelsAttr(carols));
assert.strictEqual(hers.getAttribute('data-ov-labels'), 'language,18+', 'a guest gets the label');
assert.strictEqual(hers.getAttribute('data-ov-labels-by'), '@carol', 'with the exact owner marker, Live\'s own');
assert.strictEqual(hers.hasAttribute('data-ov-labels-owner'), false, 'not Shared\'s, which keeps the account it loaded with (labels-signout-shared)');
const someoneElse = card(ovLabelsAttr({ username: 'dave', content_labels: { labels: ['graphic'] } }));
page.push(hers, someoneElse);
const gate = sharedCovers(hers);
sharedCovers(someoneElse);
signIn({ username: 'carol' });
assert.strictEqual(hers.hasAttribute('data-ov-labels'), false, 'her own card is no longer marked');
assert.strictEqual(hers.hasAttribute('data-ov-labels-state'), false);
assert.strictEqual(hers.getAttribute('data-ov-gate'), '', 'the 18+ gate ov-labels added is gone, so ov-gate opens it');
assert.ok(applied.gate.includes(hers), 'and ov-gate looks at it again now');
assert.ok(!hers.media.classList.contains('ov-labels-cover') && !hers.media.classList.contains('ov-gate-wait'), 'its picture is clear');
assert.strictEqual(gate.removed, true, 'the Show button is gone');
assert.strictEqual(someoneElse.getAttribute('data-ov-labels'), 'graphic', 'someone else\'s card keeps its label');
assert.strictEqual(someoneElse.getAttribute('data-ov-gate'), 'adult', 'and its covers');
assert.ok(applied.labels.length, 'Shared applies the viewer\'s choices again');

// 2. She signs out (or another account takes the device): her card is marked again for whoever is here now.
signIn(null);
assert.strictEqual(hers.getAttribute('data-ov-labels'), 'language,18+', 'a guest on the same device gets the label back');
signIn({ username: 'carol' });
signIn({ username: 'dave' });
assert.strictEqual(hers.getAttribute('data-ov-labels'), 'language,18+', 'so does the next account');
assert.strictEqual(someoneElse.hasAttribute('data-ov-labels'), false, 'and dave\'s own card is released for dave');

// 3. A gate the page set for another reason stays.
ctx.currentUser = null;
const flashing = card(ovLabelsAttr({ username: 'carol', content_labels: { labels: ['18+', 'flashing'] } }));
page.push(flashing);
flashing.setAttribute('data-ov-gate', 'adult,flashing');
signIn({ username: 'carol' });
assert.strictEqual(flashing.getAttribute('data-ov-gate'), 'flashing', 'only the 18+ gate the label brought comes off');

// 4. The channel's player (its own page): drawn as hers, then she signs out, then it moves to an unlabelled stream.
ctx.currentUser = { username: 'carol' };
const player = new El();
page.push(player);
ovMarkLabels(player, carols, { opened: true });
assert.strictEqual(player.hasAttribute('data-ov-labels'), false, 'her own player is not marked for her');
assert.strictEqual(player.getAttribute('data-ov-labels-all'), 'language,18+');
assert.strictEqual(player.hasAttribute('data-ov-labels-opened'), true);
signIn(null);
assert.strictEqual(player.getAttribute('data-ov-labels'), 'language,18+', 'signed out, the player is marked');
assert.strictEqual(player.hasAttribute('data-ov-gate-opened'), true, 'and on its own page the 18+ question is asked at once');
sharedCovers(player);
ovMarkLabels(player, { username: 'carol', content_labels: { labels: [] } }, { opened: true });
assert.strictEqual(player.hasAttribute('data-ov-labels'), false, 'an unlabelled stream is not marked');
assert.strictEqual(player.getAttribute('data-ov-gate'), '', 'and is not left behind the last stream\'s 18+ gate');
assert.strictEqual(player.hasAttribute('data-ov-labels-all'), false);
assert.strictEqual(player.hasAttribute('data-ov-labels-opened'), false);
ovMarkLabels(player, carols, { opened: true });
signIn({ username: 'carol' });
assert.strictEqual(player.hasAttribute('data-ov-labels'), false, 'signed in again, it is hers again');
assert.strictEqual(player.hasAttribute('data-ov-gate-opened'), false);

// The names of Shared's covers this releases are the ones Shared uses (openvibe-shared ov-labels.js, ov-gate.js).
const shared = read('node_modules/openvibe-shared/ov-labels.js');
for (const word of ["media.classList.add('ov-labels-cover')", "gate.className = 'ov-labels-gate'", "classList.add('ov-gate-wait')", "kinds.push('adult')"]) {
    assert.ok(shared.includes(word), `Shared ov-labels.js still has ${word}`);
}
assert.ok(read('node_modules/openvibe-shared/ov-gate.js').includes("const SEL = '[data-ov-gate]'"), 'ov-gate still looks at every [data-ov-gate]');

// The featured card's player waits on its marking and follows it when it is marked again later.
const featured = read('public/js/home-featured.js');
assert.ok(featured.includes("!(card.hasAttribute('data-ov-labels-all') || card.hasAttribute('data-ov-labels'))"), 'the featured card watches a card that carries labels, its own included, and one the previous release marked');
assert.ok(featured.includes("attributeFilter: ['data-ov-labels', 'data-ov-labels-state', 'data-ov-gate', 'data-ov-gate-state']"), 'and sees it marked again');
console.log('labels-own-content: all passed');
