'use strict';
/**
 * The stats panel says how many AI viewers the Watching number counts (12-31, the owner). A streamer can leave their AI
 * viewers out of the count; the panel said "current count includes N AI viewers" with every AI viewer anyway. Now it
 * says it the way the home's Watching title does: "includes N", "includes X of N" or "N AI viewers not counted".
 * The real home board (app-home.js) is drawn from an answer shaped like production's, then the real stats panel
 * (stats-nerds.js) is opened on its Watching chip. (The server-drawn first board has no chart chips; the browser's
 * board replaces it.)
 *
 *   node test/stats-nerds-ai-counted.test.js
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

const BASE = {
    liveNow: 2, viewersNow: 8, aiViewersNow: 12, viewersAnalyticsNow: 20, weeklyActive: 40, prevWeeklyActive: 30,
    anons: 100, users: 50, chatMessages: 900, paymentsOpen: false, concurrency: { viewersAvg24h: 9, viewersPeak24h: 20 },
    recent: {},
};
// A week of hourly readings; aiHist gives the recorded samples an AI part.
const series = (aiHist) => ({
    kind: 'reading', bucket: 'hour', coverage: 100, avg: 9, peak: 20,
    ...(aiHist ? { ai_avg: 5, ai_peak: 12 } : { ai_avg: null, ai_peak: null }),
    points: Array.from({ length: 6 }, (_, i) => ({ t: `2026-12-31T0${i}:00:00Z`, value: 8 + i, peak: 10 + i, ...(aiHist ? { ai_avg: 5, ai_peak: 12 } : {}) })),
});

function page(aiHist, held = null) {
    const { window, document } = parseHTML(`<!doctype html><html data-ov-motion="off"><head></head><body>
        <section id="page-home" class="active"><div class="hero-stats" id="hero-stats" aria-label="Site stats"></div></section></body></html>`);
    window.requestAnimationFrame = () => 0;
    window.matchMedia = () => ({ matches: false, addEventListener() {} });
    window.scrollTo = () => {};
    const ctx = vm.createContext({
        window, document, console, Number, String, JSON, Math, Date, Object, Array, Set, Map, Promise, Intl,
        setTimeout: () => 0, clearTimeout() {}, setInterval: () => 0, clearInterval() {},
        requestAnimationFrame: () => 0, cancelAnimationFrame() {}, performance: { now: () => 0 },
        ResizeObserver: class { observe() {} disconnect() {} },
        localStorage: { getItem: () => null, setItem() {}, removeItem() {}, key: () => null, length: 0 },
        esc: (v) => String(v == null ? '' : v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])),
        _fmtCount: (n) => String(Number(n) || 0),
        api: async (url) => { if (String(url).startsWith('/home/stats/series/')) return held ? held.then(() => series(aiHist)) : series(aiHist); return new Promise(() => {}); },
    });
    ctx.globalThis = ctx;
    window.api = ctx.api;
    // The board's cells are home-hero-copy.js's (`board`), loaded before app-home.js as on the page.
    vm.runInContext(js('home-hero-copy.js'), ctx, { filename: 'home-hero-copy.js' });
    ctx.OVHomeHeroCopy = window.OVHomeHeroCopy;
    vm.runInContext(js('app-home.js'), ctx, { filename: 'app-home.js' });
    vm.runInContext(js('stats-nerds.js'), ctx, { filename: 'stats-nerds.js' });
    ctx.openStatsNerds = window.openStatsNerds;
    return { ctx, document };
}

async function noteFor(stats, { aiHist = false, poll = null } = {}) {
    const { ctx, document } = page(aiHist);
    vm.runInContext('_renderHeroStats', ctx)(stats);
    const wrap = document.getElementById('hero-stats');
    if (poll) vm.runInContext('_applyHeroStatsLive', ctx)(wrap, { chatCounts: {}, chatCountOutages: [], recentMessages: undefined }, { ...stats, ...poll });
    const chip = wrap.querySelector('.hero-stat[data-metric="viewersNow"]');
    assert.ok(chip, 'the board has a Watching chip');
    ctx.openStatsNerds(chip);
    for (let i = 0; i < 5; i++) await new Promise((ok) => setImmediate(ok));
    const note = document.querySelector('.sn-note');
    assert.ok(note, 'the stats panel is open');
    return note.textContent;
}

const ticks = async () => { for (let i = 0; i < 5; i++) await new Promise((ok) => setImmediate(ok)); };
const POLL_VIEW = { chatCounts: {}, chatCountOutages: [], recentMessages: undefined };

/** The panel is opened first, then the poll lands: before the series paints (held) or after it (painted). */
async function pollDuringOpen(stats, poll, { aiHist = false, hold = true } = {}) {
    let release = null;
    const held = hold ? new Promise((ok) => { release = ok; }) : null;
    const { ctx, document } = page(aiHist, held);
    vm.runInContext('_renderHeroStats', ctx)(stats);
    const wrap = document.getElementById('hero-stats');
    ctx.openStatsNerds(wrap.querySelector('.hero-stat[data-metric="viewersNow"]'));
    await ticks();
    vm.runInContext('_applyHeroStatsLive', ctx)(wrap, POLL_VIEW, { ...stats, ...poll });
    if (release) release();
    await ticks();
    const chipTitle = JSON.parse(wrap.querySelector('.hero-stat[data-metric="viewersNow"]').dataset.tip).title;
    return { note: document.querySelector('.sn-note').textContent, desc: document.querySelector('.sn-desc').textContent, chipTitle,
        now: document.querySelector('.sn-tile-value').textContent };
}

(async () => {
    // poll-during-open: the panel is open on Watching, its series is still loading (no AI history), and the poll says
    // none of the 12 are counted now. The panel paints what the chip says, not its opening snapshot.
    let got = await pollDuringOpen({ ...BASE, aiViewersIncludedNow: 12 }, { aiViewersIncludedNow: 0 });
    assert.match(got.chipTitle, /12 AI viewers not counted/, got.chipTitle);
    assert.match(got.note, /current count 12 AI viewers not counted/, got.note);
    assert.doesNotMatch(got.note, /includes 12 AI viewers/, got.note);
    assert.equal(got.desc, got.chipTitle, 'the panel description follows the chip title');
    // The same poll after the series painted repaints the panel; the history note is the series's own.
    got = await pollDuringOpen({ ...BASE, aiViewersIncludedNow: 12 }, { aiViewersIncludedNow: 0, viewersNow: 9 }, { hold: false, aiHist: true });
    assert.match(got.note, /total includes AI viewers \(AI average 5, separate AI peak 12\)/, got.note);
    assert.match(got.note, /current count 12 AI viewers not counted/, got.note);
    assert.match(got.desc, /12 AI viewers not counted/, got.desc);
    assert.equal(got.now, '9', 'the Right now tile follows the poll');
    // A poll that leaves the count as it was says what it said.
    got = await pollDuringOpen({ ...BASE, aiViewersIncludedNow: 12 }, { aiViewersIncludedNow: 12 });
    assert.match(got.note, /current count includes 12 AI viewers/, got.note);

    // A streamer left all 12 out: the panel must not say they are included.
    let text = await noteFor({ ...BASE, aiViewersIncludedNow: 0 });
    assert.match(text, /current count 12 AI viewers not counted/, text);
    assert.doesNotMatch(text, /includes 12 AI viewers/, text);

    // Some left out: say how many are counted.
    text = await noteFor({ ...BASE, aiViewersIncludedNow: 4 });
    assert.match(text, /current count includes 4 of 12 AI viewers/, text);

    // All counted: as before.
    text = await noteFor({ ...BASE, aiViewersIncludedNow: 12 });
    assert.match(text, /current count includes 12 AI viewers/, text);

    // A server from before the included count: every AI viewer was counted then, so all are said to be.
    const { aiViewersIncludedNow: _drop, ...old } = { ...BASE };
    text = await noteFor(old);
    assert.match(text, /current count includes 12 AI viewers/, text);

    // The 10-second poll changes the counted part (a streamer flipped the switch): the panel follows the poll,
    // not the first paint.
    text = await noteFor({ ...BASE, aiViewersIncludedNow: 12 }, { poll: { aiViewersIncludedNow: 0 } });
    assert.match(text, /current count 12 AI viewers not counted/, text);

    // Recorded samples hold every AI viewer: the history part stays, and the current part is said when some are left out.
    text = await noteFor({ ...BASE, aiViewersIncludedNow: 0 }, { aiHist: true });
    assert.match(text, /total includes AI viewers \(AI average 5, separate AI peak 12\)/, text);
    assert.match(text, /current count 12 AI viewers not counted/, text);
    text = await noteFor({ ...BASE, aiViewersIncludedNow: 12 }, { aiHist: true });
    assert.doesNotMatch(text, /current count/, 'all counted with AI history: the history note alone, as before');

    // No AI viewers now: nothing about the current count.
    text = await noteFor({ ...BASE, aiViewersNow: 0, aiViewersIncludedNow: 0 });
    assert.doesNotMatch(text, /AI/, text);

    console.log('stats-nerds-ai-counted: the stats panel says how many AI viewers are counted, on the board, after a poll and from an older server');
})().catch((e) => { console.error(e); process.exit(1); });
