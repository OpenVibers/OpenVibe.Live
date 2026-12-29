'use strict';
/**
 * A browser with the network's Frame cached (openvibe-shared's ov_frame_v2, Network's sites ranked by use) took over the
 * server's footer in the Frame's order, not the server's: Chat and Community traded places under the reader (the review
 * of #2032, x 335 → 429 and 458 → 335 at 1280 px). footer-live.js's first init() now draws the order the server printed,
 * and the Frame's ranking comes in at the first route change to another page.
 *
 *   node test/footer-warm-frame.test.js
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const footer = require('openvibe-shared/footer');
const siteFooter = require('../server/web/site-footer');

const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'footer-live.js'), 'utf8');
const SITES = JSON.parse(fs.readFileSync(path.join(require('openvibe-shared/files').dir, 'crawl-sites.json'), 'utf8')).sites;
const order = (html) => [...String(html).matchAll(/data-ovf-site="([^"]+)"/g)].map((m) => m[1]);

// The server's footer for the home: openvibe-shared's directory order, Community before Chat.
const serverOrder = order(siteFooter.footerFor('/'));
assert.ok(serverOrder.length >= SITES.length, 'the server prints the directory');
assert.ok(serverOrder.indexOf('community') < serverOrder.indexOf('chat'), 'the server prints Community before Chat');

// A warm Frame in this browser (the shape Network's /api/frame answers, ranked: Chat before Community).
const ranked = SITES.map((s) => ({ id: s.id, name: s.name, url: s.url, icon: s.id, tagline: '', group: s.group }));
const ci = ranked.findIndex((s) => s.id === 'chat'), mi = ranked.findIndex((s) => s.id === 'community');
[ranked[ci], ranked[mi]] = [ranked[mi], ranked[ci]];
const warm = { at: Date.now(), host: 'openvibe.live', data: { nav: ranked, groups: [], soon: [], footer: { blurb: '', discover: [], popular: [], legal: null }, cards: [], next: null, discover_ids: [], menu: null } };

/** openvibe-shared's buildHTML as a browser on openvibe.live with that Frame cached runs it. */
function drawWarm(cfg) {
    const store = { ov_frame_v2: JSON.stringify(warm) };
    const had = { localStorage: Object.getOwnPropertyDescriptor(globalThis, 'localStorage'), location: Object.getOwnPropertyDescriptor(globalThis, 'location') };
    Object.defineProperty(globalThis, 'localStorage', { configurable: true, writable: true, value: { getItem: (k) => (k in store ? store[k] : null), setItem() {} } });
    Object.defineProperty(globalThis, 'location', { configurable: true, writable: true, value: { hostname: 'openvibe.live', pathname: '/', origin: 'https://openvibe.live' } });
    try { return footer.buildHTML(cfg); } finally {
        for (const [k, d] of Object.entries(had)) { if (d) Object.defineProperty(globalThis, k, d); else delete globalThis[k]; }
    }
}
// The case itself: the Frame, when it is used, really does swap them.
{
    const ranks = order(drawWarm({ service: 'live' }));
    assert.ok(ranks.indexOf('chat') < ranks.indexOf('community'), 'the warm Frame ranks Chat first');
}

/** The options a second init() leaves, merged as openvibe-shared's init() merges them (4.556.0, withDefaults): a key
 *  passed as undefined keeps the value it had, so only null (or a value) replaces it. */
function initMerge(had, given) {
    const out = { ...had };
    for (const [k, v] of Object.entries(given || {})) if (v !== undefined) out[k] = v;
    return out;
}

/** footer-live.js run as the browser runs it, against a footer that records each init(). */
function boot({ drawn, pathname = '/' }) {
    const inits = [], later = [];
    const loc = { pathname, origin: 'https://openvibe.live', hostname: 'openvibe.live' };
    const listeners = {};
    const window = {
        OpenVibeFooter: { init(cfg) { inits.push(cfg); }, setVariant() {}, claim() { return () => {}; } },
        addEventListener(type, fn) { listeners[type] = fn; },
    };
    const history = { pushState(state, title, url) { loc.pathname = String(url).split(/[?#]/)[0]; } };
    const ctx = vm.createContext({
        window,
        OpenVibeFooter: window.OpenVibeFooter,
        location: loc,
        history,
        document: { readyState: 'complete', addEventListener() {}, querySelector: (sel) => (drawn && sel === '#ov-footer [data-ovf-site]' ? {} : null) },
        setTimeout: (fn) => { later.push(fn); },
    });
    vm.runInContext(src, ctx);
    const flush = () => { while (later.length) later.shift()(); };
    return { inits, history, loc, listeners, flush };
}

// warm-frame-takeover: the server drew the footer, so the first init() draws the server's order over it.
{
    const b = boot({ drawn: true });
    assert.strictEqual(b.inits.length, 1, 'footer-live initialized the footer');
    const first = b.inits[0];
    const got = order(drawWarm({ ...first }));
    assert.deepStrictEqual(got, serverOrder, 'the first takeover keeps the server\'s order, with a warm Frame cached');
    const hrefs = (html) => [...String(html).matchAll(/<a\b[^>]*\bhref="([^"]+)"/g)].map((m) => m[1]);
    assert.deepStrictEqual(hrefs(drawWarm({ ...first })), hrefs(siteFooter.footerFor('/')), 'the first takeover draws the server\'s links, in its order');

    // The same page (a query, a menu's own history step): still the server's order.
    b.history.pushState({}, '', '/?q=1');
    b.flush();
    assert.strictEqual(b.inits.length, 1, 'a step at the same path does not redraw the footer');

    // Another page: the Frame ranks the sites, now that the page above is new.
    b.history.pushState({}, '', '/vods');
    b.flush();
    assert.strictEqual(b.inits.length, 2, 'the first route change to another page draws the footer again');
    const next = b.inits[1];
    assert.ok('_frame' in next && next._frame === null, 'the route change lets the cached Frame rank the sites');
    const ranks = order(drawWarm(initMerge(first, next)));
    assert.ok(ranks.indexOf('chat') < ranks.indexOf('community'), 'from the next page on, the Frame\'s ranking shows');

    b.history.pushState({}, '', '/content');
    b.flush();
    assert.strictEqual(b.inits.length, 2, 'the ranking is applied once; later routes only swap the variant');
}

// The server sent the empty element (its footer could not be printed): nothing to keep, the Frame ranks at once.
{
    const b = boot({ drawn: false });
    assert.strictEqual(b.inits.length, 1);
    assert.ok(!b.inits[0]._frame, 'with no server footer the first init uses the Frame as before');
    const ranks = order(drawWarm({ ...b.inits[0] }));
    assert.ok(ranks.indexOf('chat') < ranks.indexOf('community'), 'the Frame ranks the script\'s own footer');
}

console.log('footer warm frame: the first takeover keeps the server\'s order; the Frame ranks from the next page on');
