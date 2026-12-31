/**
 * The home stat board is drawn by one module (public/js/home-hero-copy.js `board`) on both sides: the server's first
 * paint (server/seo/pages.js) and the browser's board (public/js/app-home.js) that replaces it. Two copies drifted
 * once: the server drew an older board and every load redrew it in another shape. Here the real page the server sends
 * and the real board the browser draws, for the same answer, are the same strip once the browser's own additions
 * (tooltips, chart buttons) are taken out; numbers read the same in a browser set to another language; and neither
 * file keeps a copy of the cells' markup.
 *
 *   node test/home-stat-board-shared.test.js
 */
'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { drawBoard } = require('./helpers/home-stat-page');

const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
const homeSrc = read('public/js/app-home.js');
const pages = require('../server/seo/pages');

/** The strip in the page the server sends for the home with `stats`. */
function serverStrip(stats) {
    const html = pages.render({ liveNow: 0, homeStats: stats, routePath: '/', canonicalPath: '/' }, '/');
    const m = html && html.match(/<div class="hero-stats" id="hero-stats" aria-label="Site stats">(<div class="hero-stat-strip hsd">[\s\S]*?<\/section><\/div>)/);
    assert.ok(m, 'the server draws the strip into the home page');
    return m[1];
}

/** The strip the browser draws for `stats`, in a browser set to `locale`. */
const browserStrip = (stats, locale) => drawBoard(stats, { locale });

/** The browser's strip without what only the browser adds: tooltips, and the chart button on a cell with a series. */
const withoutBrowserParts = (html) => html
    .replace(/ data-tip="[^"]*"/g, '').replace(/ data-metric="[^"]*"/g, '').replace(/ data-days="1"/g, '')
    .replace(/ role="button" tabindex="0" aria-label="[^"]*— show over time"/g, '')
    .replace(/ hero-stat--clickable/g, '')
    .replace(/ <i class="fa-solid fa-chart-line hero-stat-chart-hint" aria-hidden="true"><\/i>/g, '');

const day = { w: 12, pw: 8, d: 2, m: 40 };
const base = {
    liveNow: 2, viewersNow: 14, viewersAnalyticsNow: 15, aiViewersNow: 3, aiViewersIncludedNow: 2, weeklyActive: 1234, prevWeeklyActive: 995,
    anons: 98765, users: 4321, streamers: 210, follows: 1500, chatMessages: 1234567, hoursWatched: 812.4, liveSessions: 640,
    vods: 300, clips: 95, aiMemories: 4000, streamHours: 1999, pointsEarned: 50000, coinsEarned: null, paymentsOpen: false,
    concurrency: { liveAvg24h: 1.5, livePeak24h: 4, viewersAvg24h: 12.4, viewersPeak24h: 30 },
    recent: { anons: day, users: day, streamers: { w: 0, pw: 3 }, follows: day, messages: day, hoursWatched: { w: 30, pw: 30 }, sessions: day, vods: day, clips: { w: 2, pw: 0 }, aiMoments: day, hours: day, points: day },
    viewerTrend: [3, 8, 14, 9, 21, 17].map((viewers, i) => ({ viewers, ai_viewers: i === 5 ? 2 : 0 })),
};
const quiet = { live: 0, chatted: 41, last: { username: 'maya', display_name: 'Maya <b>', title: 'Late build', when: { iso: '2026-12-31T08:00:00Z', text: '3 hours ago', ago: true } }, next: null };
const cases = {
    'live, with AI viewers and the viewers line': base,
    'nobody live, the quiet panel': { ...base, liveNow: 0, viewersNow: 0, aiViewersNow: 0, viewerTrend: [], quiet },
    'Chat unreadable': { ...base, chatMessages: null, weeklyActive: null, prevWeeklyActive: null },
    'payments open with tips': { ...base, paymentsOpen: true, vibesTipped: 2500, recent: { ...base.recent, vibes: day } },
    'tips while payments are closed: coins instead': { ...base, paymentsOpen: false, vibesTipped: 2500, coinsEarned: 7000, coinsCirculating: 6000, recent: { ...base.recent, coinsEarned: day } },
    'no coins, no points': { ...base, coinsEarned: null, pointsEarned: null },
    'an answer from before the board knew the quiet facts': { liveNow: 0, viewersNow: 0, recent: {}, concurrency: {} },
};

for (const [name, stats] of Object.entries(cases)) {
    const server = serverStrip(stats);
    const { strip, ctx } = browserStrip(stats, 'de-DE');
    assert.equal(withoutBrowserParts(strip), server, `${name}: the browser draws the server's strip`);
    // The browser's own parts are there: every cell has its tooltip, every cell with a series opens its chart.
    const cellCount = (server.match(/<div class="hero-stat[ "]/g) || []).length;
    assert.equal((strip.match(/<div class="hero-stat[^"]*"[^>]* data-tip="/g) || []).length, cellCount, `${name}: every browser cell has its tooltip`);
    assert.ok(!/data-tip=|role="button"/.test(server), `${name}: the server sends no tooltip or button that waits for the page's scripts`);
    // The poller's in-place pill is the one the board drew, so rewriting it with the same answer changes nothing.
    if (Number.isFinite(stats.weeklyActive)) {
        const pill = vm.runInContext('_heroWindowDeltaHTML', ctx)(stats.weeklyActive, stats.prevWeeklyActive);
        assert.ok(pill && server.includes(pill), `${name}: the poller's Chatted pill is the drawn one`);
    }
}

// Numbers read the same everywhere: a browser in German wrote "1.234" where the server wrote "1,234", and the board
// changed under the reader when the browser took over.
const live = serverStrip(base);
assert.match(live, /data-stat="weeklyActive"[^]*?<span class="hero-stat-num" data-n="1234">1,234<\/span>/, 'the server writes 1,234');
assert.match(browserStrip(base, 'de-DE').strip, /data-stat="weeklyActive"[^]*?>1,234<\/span>/, 'a German browser writes 1,234 too');
assert.match(live, /data-stat="anons"[^]*?>98,765</, 'under 100k a total is written out');
assert.match(live, /data-stat="chatMessages"[^]*?>1\.2M</, 'a million is 1.2M');
assert.match(serverStrip(cases['Chat unreadable']), /data-stat="chatMessages"[^]*?aria-label="Unavailable">—<\/span><span class="hero-stat-label">Messages<\/span><\/div><\/div>/, 'an unreadable Chat count is a dash with no pill, never a zero');
assert.ok(serverStrip(cases['nobody live, the quiet panel']).includes('Maya &lt;b&gt;'), 'a name in the quiet panel is escaped');
// The Watching cell carries the counted part of its AI viewers beside the raw share (the stats panel says "2 of 3"),
// on both sides; an answer without the counted part counts them all.
for (const [side, draw] of [['server', serverStrip], ['browser', (st) => browserStrip(st, 'en-US').strip]]) {
    assert.match(draw(base), /<span class="hero-stat-ai" data-ai="3" data-ai-included="2">· 3 AI<\/span>/, `${side}: the Watching cell carries the counted part`);
    const { aiViewersIncludedNow, ...older } = base;
    assert.match(draw(older), /data-ai="3" data-ai-included="3"/, `${side}: no counted part from the server counts all AI viewers`);
}

// One copy: neither side draws a cell or a pill of its own any more.
for (const [file, src] of [['server/seo/pages.js', read('server/seo/pages.js')], ['public/js/app-home.js', homeSrc]]) {
    assert.ok(!src.includes('hero-stat-delta hero-stat-pair'), `${file} draws no pill of its own`);
    assert.ok(!/<div class="hero-stat \$\{/.test(src), `${file} draws no stat cell of its own`);
    assert.ok(!src.includes('hero-stat--spark'), `${file} draws no viewers line of its own`);
}

console.log(`home stat board shared: the server and the browser draw the same strip in ${Object.keys(cases).length} cases`);
