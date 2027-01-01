'use strict';
/**
 * The home's stat board is built from far fewer elements, looking the same (12-29, measured at 390 px on openvibe.live:
 * the hero held 2,067 elements and the stat board 1,488 of them). Every rolling number was ~62 elements at rest (a strip
 * of ten digits per digit), and the full board, closed, was built with the page (504). Now a number at rest is its text,
 * the strips exist only while it rolls where somebody can see it, and the full board is built when it is first opened.
 * The board is rendered here from an answer shaped like production's, with the real odometer.
 *
 *   node test/home-hero-elements.test.js
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function loadLinkedom() {
    try { return require('linkedom'); }
    catch { return require(require.resolve('linkedom', { paths: [path.dirname(require.resolve('openvibe-shared/package.json'))] })); }
}
const { parseHTML } = loadLinkedom();
const js = (file) => fs.readFileSync(path.join(__dirname, '..', 'public', 'js', file), 'utf8');

const day = (w, pw) => ({ d: Math.round(w / 7), w, m: w * 4, pw });
const STATS = {
    liveNow: 2, viewersNow: 14, aiViewersNow: 3, viewersAnalyticsNow: 14, weeklyActive: 412, prevWeeklyActive: 380, streamedWeek: 9, prevStreamedWeek: 7,
    anons: 70172, users: 1834, streamers: 240, follows: 3120, chatMessages: 512345, hoursWatched: 18034, liveSessions: 5402,
    vods: 4210, clips: 2301, streamHours: 9012, aiMemories: 61233, pastes: 812, pasteText: 700, pasteImages: 112,
    coinsEarned: 912000, coinsSpent: 41000, coinsCirculating: 870000, coinHolders: 830, pointsEarned: 120400, pointsSpent: 30100,
    paymentsOpen: false, concurrency: { liveAvg24h: 1.4, livePeak24h: 4, viewersAvg24h: 9, viewersPeak24h: 31 },
    viewerTrend: Array.from({ length: 288 }, (_, i) => ({ viewers: 5 + (i % 17), ai_viewers: i % 3 })),
    recent: Object.fromEntries(['anons', 'users', 'streamers', 'follows', 'messages', 'hoursWatched', 'sessions', 'vods', 'clips', 'hours', 'aiMoments', 'pastes']
        .map((k, i) => [k, day(40 + i * 13, 30 + i * 11)])),
};

const { window, document } = parseHTML(`<!doctype html><html data-ov-motion="off"><head></head><body>
    <section id="page-home" class="active"><div class="hero-stats" id="hero-stats" aria-label="Site stats"></div></section></body></html>`);
const timers = [];
const frames = [];
window.requestAnimationFrame = (fn) => frames.push(fn);
window.matchMedia = () => ({ matches: false, addEventListener() {} });
const ctx = vm.createContext({
    window, document, console, Number, String, JSON, Math, Date, Object, Array,
    setTimeout: (fn, ms) => timers.push({ fn, ms }), clearTimeout() {}, setInterval: () => 0, clearInterval() {},
    requestAnimationFrame: window.requestAnimationFrame, performance: { now: () => 0 },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {}, key: () => null, length: 0 },
    esc: (v) => String(v == null ? '' : v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])),
    _fmtCount: (n) => String(Number(n) || 0), api: () => new Promise(() => {}),
});
vm.runInContext(js('ov-odometer.js'), ctx, { filename: 'ov-odometer.js' });
ctx.OVNum = window.OVNum;
// The board's cells and pills are home-hero-copy.js's (`board`), loaded before app-home.js as on the page.
vm.runInContext(js('home-hero-copy.js'), ctx, { filename: 'home-hero-copy.js' });
ctx.OVHomeHeroCopy = window.OVHomeHeroCopy;
vm.runInContext(js('app-home.js'), ctx, { filename: 'app-home.js' });
const flush = () => { while (frames.length) frames.shift()(); };
const later = () => { const due = timers.splice(0); due.forEach((t) => t.fn()); };

vm.runInContext('_renderHeroStats', ctx)(STATS);
const wrap = document.getElementById('hero-stats');
const full = document.getElementById('hero-stat-full');
const count = (el) => el.querySelectorAll('*').length;
const board = count(wrap);
// With these numbers the board is 189 elements (it was 1,088: the closed full board 225 of them, the rest mostly strips).
assert.ok(board <= 240, `the stat board is at most 240 elements, it is ${board}`);
assert.equal(wrap.querySelectorAll('.ovnum-digit, .ovnum-track').length, 0, 'no number at rest is a strip of digits');
assert.equal(count(full), 0, 'the closed full board is not built');
assert.equal(full.hidden, true, 'and stays closed');
const anons = wrap.querySelector('.hsd-grid [data-stat="anons"] .hero-stat-num');
assert.equal(anons.textContent, '70,172', 'a number at rest is its text');
assert.equal(anons.children.length, 0, 'and nothing else');

// A change somebody can see rolls: the strips are built standing on the old value, roll, and go when the roll ends.
window.OVNum.set(anons, 70173);
assert.equal(anons.querySelectorAll('.ovnum-digit').length, 5, 'the strips are there while it rolls');
assert.equal(anons.querySelector('.ovnum-sr').textContent, '70,173', 'a screen reader has the new value at once');
assert.equal(anons.querySelectorAll('.ovnum-digit')[4].firstElementChild.style.transform, 'translateY(calc(-2 * var(--ovnum-h)))', 'it starts on the old value');
flush();
assert.equal(anons.querySelectorAll('.ovnum-digit')[4].firstElementChild.style.transform, 'translateY(calc(-3 * var(--ovnum-h)))', 'and rolls to the new one');
assert.deepEqual([...anons.querySelectorAll('.ovnum-digit.changed')].map((d) => d.dataset.v), ['3'], 'only the digit that changed moves');
later();
assert.equal(anons.textContent, '70,173', 'the roll over, it is text again');
assert.equal(anons.children.length, 0, 'with no strip left');
assert.equal(count(wrap), board, 'and the board is back to its size');

// A number the board takes over mid-roll (unavailable: "—") is not written back when the roll ends.
window.OVNum.set(anons, 70174);
delete anons.dataset.n;
anons.textContent = '—';
flush();
later();
assert.equal(anons.textContent, '—', 'the end of an old roll leaves a number it no longer owns alone');

// Opening builds the full board, once.
document.getElementById('hero-stat-more').click();
assert.equal(full.hidden, false, 'Show all opens it');
const opened = count(full);
assert.ok(opened > 100, `the full board is built when it is opened (${opened} elements)`);
assert.ok(full.querySelector('[data-metric="follows"]'), 'with every number on it');
document.getElementById('hero-stat-more').click();
document.getElementById('hero-stat-more').click();
assert.equal(count(full), opened, 'built once, not on every open');
console.log(`home hero elements: the stat board is ${board} elements at rest, the full board ${opened} once opened`);
