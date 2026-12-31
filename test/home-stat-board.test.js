/**
 * The home page's stat board (public/js/app-home.js, its cells and pills from public/js/home-hero-copy.js `board`) and its charts (public/js/stats-nerds.js), after the 2026-10-27
 * review: every number appears once, a seven-day figure's pill is only its comparison with the week before, and a
 * daily headcount's chart has no running total.
 *
 *   node test/home-stat-board.test.js
 */
'use strict';
require('./helpers/no-db-guard.js');
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const { drawBoard } = require('./helpers/home-stat-page');

const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'app-home.js'), 'utf8');
const { board: B } = require('../public/js/home-hero-copy');
const windowDelta = B.week;
const recentDelta = B.recent;
const baseline = B.baseline;
const halves = (html) => [...html.matchAll(/<span class="hsp ([a-z-]+)">(.*?)<\/span>/g)].map((m) => `${m[1]}:${m[2].replace(/<[^>]+>/g, '')}`);

// 12-11, the owner: "1.1k what? … these percentages look weird … fill up the bottom space half and half … make it all
// consistent". Every tile ends in two equal halves: what happened, and how it compares.
// A seven-day figure (Chatted): "7 days" and the change, never its own number again.
const pill = windowDelta(66, 68);
assert.deepStrictEqual(halves(pill), ['is-flat:7 days', 'is-down:3%']);
assert.ok(!/66/.test(halves(pill).join()), 'the week\'s own number is not repeated');
assert.match(pill, /title="66 in the last 7 days, against 68 the seven days before"/);
assert.deepStrictEqual(halves(windowDelta(5, 0)), ['is-flat:7 days', 'is-new:new'], 'nothing the week before: new');
assert.strictEqual(windowDelta(5, undefined), '', 'no previous week: no pill');
assert.deepStrictEqual(halves(windowDelta(4, 4)), ['is-flat:7 days', 'is-flat:0%']);
// A running total (Messages): the 7 days' gain, and how it compares with the 7 days before.
assert.deepStrictEqual(halves(recentDelta({ w: 1100, pw: 2750 })), ['is-up:+1.1k', 'is-down:60%']);
assert.match(recentDelta({ w: 1100, pw: 2750 }), /title="1.1k in the last 7 days, against 2.8k the seven days before"/);
assert.deepStrictEqual(halves(recentDelta({ w: 123, pw: 112 }, 'h')), ['is-up:+123h', 'is-up:10%'], 'hours keep their unit');
assert.deepStrictEqual(halves(recentDelta({ w: 4 })), ['is-up:+4'], 'no week before: the gain alone');
assert.strictEqual(recentDelta({ w: 0 }), '', 'nothing and no week before: no pill');
// Live and Watching: the 24-hour average, and now against it; nobody now is "quiet", not -100%.
assert.deepStrictEqual(halves(baseline(0, 0.4, 3)), ['is-flat:avg 0.4', 'is-flat:quiet']);
assert.deepStrictEqual(halves(baseline(3, 2, 5)), ['is-flat:avg 2', 'is-up:50%']);
assert.deepStrictEqual(halves(baseline(2, 0, 0)), ['is-flat:24 h', 'is-up:first']);
// One builder for the board and the poller, and a legend in words.
assert.match(src, /function _heroRecentDeltaHTML\(rec, u = ''\) \{ return _heroBoard\(\)\.recent\(rec, u\); \}/, 'the poller uses the board builder');
assert.match(src, /const html = _heroRecentDeltaHTML\(rec, key === 'hoursWatched' \? 'h' : ''\);/, 'the poller rebuilds the same pair');
// The key (12-12, the owner: "key cards … match the things they represent"): the tiles' own pills, each with its meaning.
assert.match(src, /<div class="hero-stat-legend hero-stat-key" role="list" aria-label="What the small numbers mean">/);
// 12-19 (the owner: "remove the numbers from the key … put a number sign there"): the key is written in symbols
assert.match(src, /<span class="hsk" role="listitem" title="New in the last 7 days"><span class="hsp is-up"><b>\+#<\/b><\/span><span class="hsk-t">new this week<\/span><\/span>/);
assert.match(src, /<span class="hsp is-up"><i><\/i>%<\/span><span class="hsk-t">vs the week before<\/span>/);
assert.match(src, /<span class="hsp is-flat">avg #<\/span><span class="hsk-t">a day<\/span>/);
assert.ok(!/<b>\+\d+<\/b><\/span><span class="hsk-t">|>\d+%<\/span><span class="hsk-t">|avg \d/.test(src.slice(src.indexOf('hero-stat-key'), src.indexOf('hero-stat-key') + 2000)), 'no example numbers in the key');
assert.match(src, /<span class="hsp is-flat">quiet<\/span><span class="hsk-t">none right now<\/span>/, '"quiet" is explained too');

// The board: each chart metric once, and visitors are one chip (the same table was "Visitors" and "Anons").
// (The 24-hour viewers line opens the Watching chart too: it is a picture of that metric, not another number.)
const day = { d: 1, w: 9, m: 30, pw: 7 };
const drawn = drawBoard({
    liveNow: 1, viewersNow: 4, aiViewersNow: 1, weeklyActive: 40, prevWeeklyActive: 30, streamedWeek: 5, prevStreamedWeek: 4,
    anons: 900, users: 80, streamers: 20, follows: 70, chatMessages: 5000, hoursWatched: 300, liveSessions: 120, vods: 60, clips: 30,
    streamHours: 200, aiMemories: 900, pastes: 12, pasteText: 10, pasteImages: 2, emotes: 14, coinsEarned: 5000, coinsSpent: 300,
    coinHolders: 20, pointsEarned: 7000, pointsSpent: 100, redemptions: 3, paymentsOpen: false, concurrency: {},
    recent: { anons: day, users: day, streamers: day, follows: day, messages: day, hoursWatched: day, sessions: day, vods: day, clips: day, hours: day, aiMoments: day },
    viewerTrend: [{ viewers: 2 }, { viewers: 4 }],
});
const cellMetrics = (html) => [...html.matchAll(/<div class="hero-stat(?![^"]*hero-stat--spark)[^"]*"[^>]*? data-metric="([a-zA-Z]+)"/g)].map((m) => m[1]);
const metrics = cellMetrics(drawn.full);
assert.ok(metrics.length >= 15, `the full board's charts are read (${metrics.length})`);
const twice = metrics.filter((m, i) => metrics.indexOf(m) !== i);
assert.deepStrictEqual(twice, [], `each metric once on the board (twice: ${twice.join(', ')})`);
assert.ok(metrics.includes('visitors') && !metrics.includes('anons'), 'one visitors chip');
assert.ok(!/Coins held/i.test(drawn.full), 'coins held was coins earned less 50: gone');
assert.ok(drawn.full.includes('hero-stat-label">Hours watched ') && drawn.full.includes('hero-stat-label">Hours archived '), 'the two hours say which');
const stripMetrics = cellMetrics(drawn.strip);
assert.ok(stripMetrics.length >= 14, `the strip's charts are read (${stripMetrics.length})`);
assert.strictEqual(new Set(stripMetrics).size, stripMetrics.length, 'the strip shows each metric once');
assert.strictEqual((drawn.strip.match(/<div class="hero-stat[ "](?![^>]*hero-stat--spark)/g) || []).length, 15, 'the strip: three right now, twelve totals');
// Every site's numbers (openvibe.network/stats, Network#359) under the board and in the chart dialog.
assert.ok(src.includes('<a class="hero-stat-all-sites" href="https://openvibe.network/stats">'), 'the board links every site\'s numbers');

// The chart dialog: daily headcounts have no running total, and an error answer is never redrawn.
const nerds = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'stats-nerds.js'), 'utf8');
assert.ok(/const DISTINCT = new Set\(\['active', 'supporters'\]\)/.test(nerds));
assert.ok(nerds.includes("DISTINCT.has(m.metric) ? [['daily', 'Per day']]"), 'a headcount offers only per day');
assert.ok(nerds.includes('if (state.data?.points && !state.table) drawChart();'), 'a resize never redraws an error answer');
assert.ok(nerds.includes('const asked = Number(chip?.dataset?.days);'), 'the 24-hour line opens its own 24 hours');
assert.ok(nerds.includes('<a class="sn-all" href="https://openvibe.network/stats">'), 'and the dialog links them too');
console.log('home stat board: all checks passed');
