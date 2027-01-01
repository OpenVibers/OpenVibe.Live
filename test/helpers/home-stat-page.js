'use strict';
/**
 * The home stat board as the browser draws it: public/js/home-hero-copy.js, then public/js/app-home.js, in a stand-in
 * page whose window is its global (as in a real page), with app.js's two globals the board uses. `locale` is the
 * browser's language: Number#toLocaleString() with no locale answers in it.
 * → { strip, full, ctx }: the strip's markup, the full board's (built on its first open), and the page's context.
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const read = (file) => fs.readFileSync(path.join(__dirname, '..', '..', 'public', 'js', file), 'utf8');

function drawBoard(stats, { locale = 'en-US' } = {}) {
    const el = () => ({
        innerHTML: '', hidden: true, style: {}, dataset: {}, textContent: '', offsetHeight: 0,
        classList: { add() {}, remove() {}, toggle() {}, contains() { return false; } },
        querySelector: () => el(), querySelectorAll: () => [], addEventListener() {}, setAttribute() {}, getAttribute() { return null; },
    });
    const wrap = el();
    const document = { getElementById: (id) => (id === 'hero-stats' ? wrap : null), querySelector: () => null, querySelectorAll: () => [], addEventListener() {}, documentElement: el(), body: el(), readyState: 'complete' };
    const ctx = vm.createContext({ document, console, matchMedia: () => ({ matches: true, addEventListener() {} }), addEventListener() {}, location: { pathname: '/' },
        requestAnimationFrame: () => {}, setTimeout: () => 0, clearTimeout() {}, setInterval: () => 0, clearInterval() {}, localStorage: { getItem: () => null, setItem() {} }, navigator: {},
        esc: (v) => String(v == null ? '' : v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])),
        _fmtCount: (n) => String(Number(n) || 0) });
    ctx.window = ctx;
    vm.runInContext(`{ const own = Number.prototype.toLocaleString; Number.prototype.toLocaleString = function (l, o) { return own.call(this, l || ${JSON.stringify(locale)}, o); }; }`, ctx);
    vm.runInContext(read('home-hero-copy.js'), ctx, { filename: 'home-hero-copy.js' });
    vm.runInContext(read('app-home.js'), ctx, { filename: 'app-home.js' });
    vm.runInContext('_renderHeroStats', ctx)(stats);
    const strip = wrap.innerHTML.match(/<div class="hero-stat-strip hsd">[\s\S]*?<\/section><\/div>/);
    assert.ok(strip, 'the browser draws the strip');
    return { strip: strip[0], full: vm.runInContext('_heroStatFullHTML', ctx), ctx };
}

module.exports = { drawBoard };
