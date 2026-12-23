'use strict';
// The live cards on the home page use the same view-store reference and public counts as the channel page and player
// (plan views-analytics-1216 §3 / open item 2): data-ov-view="live:stream:<id>" drives impressions and hover previews,
// the public views badge reads counts.views, and the /streams list attaches only public counts (never real numbers).
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const root = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');

// ovViewAttr: media VOD/clip refs unchanged, live streams get live:stream:<numeric id>, bad ids refused,
// and GPC / Do Not Track browsers stay unlinked (no view refs, no impression session).
const app = read('public/js/app.js');
const fn = /function ovViewAttr\(kind, id\) \{[\s\S]*?\n\}/.exec(app);
assert.ok(fn, 'app.js has ovViewAttr');
const ovViewAttrFor = (nav) => new Function('navigator', 'return (' + fn[0] + ')')(nav);
const ovViewAttr = ovViewAttrFor({});
assert.strictEqual(ovViewAttr('vod', 12), ' data-ov-view="media:vod:12"');
assert.strictEqual(ovViewAttr('clip', '7'), ' data-ov-view="media:clip:7"');
assert.strictEqual(ovViewAttr('stream', 9700), ' data-ov-view="live:stream:9700"');
assert.strictEqual(ovViewAttr('stream', 'abc'), '', 'non-numeric stream ids never make a ref');
assert.strictEqual(ovViewAttr('other', 1), '');
assert.strictEqual(ovViewAttrFor({ globalPrivacyControl: true })('stream', 9700), '', 'GPC leaves the live card unlinked');
assert.strictEqual(ovViewAttrFor({ doNotTrack: '1' })('vod', 12), '', 'DNT leaves VOD cards unlinked');
assert.ok(app.includes('function ovViewsOptedOut()') && app.includes('globalPrivacyControl === true') && app.includes("doNotTrack === '1'"), 'the shared opt-out check exists');

// Unknown counts draw no badge (never a zero dressed as a real count); a real zero still draws zero.
const badgeSrc = /function ovViewsBadge\(n\) \{[\s\S]*?\n\}/.exec(app);
assert.ok(badgeSrc, 'app.js has ovViewsBadge');
const ovViewsBadge = new Function('ovNumber', 'return (' + badgeSrc[0] + ')')((n) => String(n));
assert.strictEqual(ovViewsBadge(null), '', 'a missing count is not zero');
assert.strictEqual(ovViewsBadge(undefined), '');
assert.strictEqual(ovViewsBadge(''), '');
assert.match(ovViewsBadge(0), /<b>0<\/b>/, 'a real zero still shows 0');
assert.match(ovViewsBadge(64), /title="64 views"/);

// The actual home live card builder: the anchor carries the stream ref and the corner keeps its public views badge.
const home = read('public/js/app-home.js');
const start = home.indexOf('function streamCardHTML(');
assert.ok(start > 0);
const src = home.slice(start, home.indexOf('\n}', start) + 2);
const blank = () => '';
const deps = {
    channelPath: (name) => '/@' + name, _streamTopics: () => [], esc: String,
    ovLabelsAttr: blank, _thumbTint: blank, thumbImg: blank, _stageLive: blank, _liveBg: blank, _livePill: () => '<span class="stream-card-live"></span>',
    streamTypeBadge: blank, ovLabelChips: blank, _avatarSpan: blank, _ovNameAttr: blank,
    _cardAiHTML: blank, _catChipHtml: blank, _catInferred: blank, formatUptime: () => '0m', formatDuration: blank, timeAgo: blank, videoHref: blank,
    ovViewAttr: (kind, id) => kind === 'stream' ? ` data-ov-view="live:stream:${id}"` : '',
    cardViews: (it) => it.counts && it.counts.views != null ? it.counts.views : it.view_count,
    ovViewsBadge,
};
const streamCardHTML = new Function(...Object.keys(deps), src + '\nreturn streamCardHTML;')(...Object.values(deps));
const card = streamCardHTML({ id: 9700, username: 'alice', display_name: 'Alice', title: 'Live', started_at: '2026-12-19T00:00:00Z', counts: { views: 42 }, view_count: 7, preview_url: 'https://media.test/p.m3u8' }, true);
assert.match(card, /data-ov-view="live:stream:9700"/, 'the live card carries the view-store ref');
assert.match(card, /class="stream-card-viewers" title="42 views"/, 'the card shows the public views (counts.views), not the old visit counter');
assert.ok(!/counts\.real|views_real/.test(card), 'a public card never renders real numbers');
const noCountCard = streamCardHTML({ id: 9701, username: 'bob', display_name: 'Bob', title: 'Live', started_at: '2026-12-19T00:00:00Z', counts: null }, true);
assert.ok(!/stream-card-viewers/.test(noCountCard), 'a live card with no count shows no zero badge');

// The polling updater refreshes the views badge (42 -> 64) and leaves an unknown count alone, never writing 0.
const updStart = home.indexOf('function _updateLiveCard(');
assert.ok(updStart > 0);
const updSrc = home.slice(updStart, home.indexOf('\n}', updStart) + 2);
const badge = { outerHTML: '<span class="stream-card-viewers"><b>42</b></span>' };
const fakeCard = {
    dataset: {},
    querySelector(sel) {
        if (sel === '.stream-card-thumb > .stream-card-viewers') return badge;
        return null;
    },
};
const updateLiveCard = new Function('cardViews', 'ovViewsBadge', '_streamTopics', 'card', 's', updSrc + '\nreturn _updateLiveCard(card, s);');
const updateWith = (views) => updateLiveCard(() => views, ovViewsBadge, () => [], fakeCard, {});
updateWith(null);
assert.match(badge.outerHTML, /<b>42<\/b>/, 'an unknown poll count never turns the badge into zero');
updateWith(64);
assert.match(badge.outerHTML, /title="64 views"/, 'polling refreshes 42 -> 64');
assert.match(badge.outerHTML, /<b>64<\/b>/);

// Server: /streams attaches public counts for exactly the stream refs, and strips any real side.
const routes = read('server/streaming/routes.js');
const block = routes.slice(routes.indexOf('const countsByRef = {};'), routes.indexOf('// Agent streams are their own row'));
assert.ok(block.includes("service: 'live', kind: 'stream', id: String(x.id)"), 'the list asks for live:stream refs');
assert.ok(block.includes('publicCounts(c)'), 'the list keeps only the public shape');
assert.ok(!block.includes('real: 1') && !block.includes('real: true') && !block.includes('takeViews(c, { owner'), 'the public list never requests real numbers');
assert.ok(routes.includes("const { takeViews, viewTotal, publicCounts } = require('../media-proxy/views-shape');"));
// The featured home live card carries the same stream ref, and its route returns public counts only.
const featured = read('public/js/home-featured.js');
assert.ok(featured.includes("const viewAttr = typeof ovViewAttr === 'function' ? ovViewAttr('stream', s.id) : '';") && featured.includes('data-stream-id="${escText(s.id)}"${viewAttr}'), 'the featured live card carries the stream ref');
// The two counts never share a picture (the owner, 12-22: "why 2 view counters use same icon"): people = watching now, eye = views.
assert.ok(featured.includes('data-ov-icon="members"') && featured.includes('watching${ai > 0'), 'watching now: the people icon and the word');
assert.ok(featured.includes('data-ov-icon="eye" aria-hidden="true"></i> ${viewsText(n)}') && featured.includes('v.hidden = n == null'), 'views: the eye and the word, and an unknown count shows nothing');
assert.ok(/<button type="button" class="hf-viewers"/.test(featured) && featured.includes("ov.load('viewerPlaces')"), 'a tap on the count opens what both numbers mean');
assert.ok(!featured.includes('ovViewsBadge('), 'no second eye pill on the featured picture');
assert.ok(/function apply|updateCounts\(s\);/.test(featured) && (featured.match(/updateCounts\(s\);/g) || []).length >= 2, 'the first draw and every poll refresh both counts');
const featuredCss = read('public/css/features/featured.css');
assert.ok(/\.hf-top\s*\{[^}]*flex-wrap:\s*wrap/.test(featuredCss), 'featured top chips wrap instead of pushing the Hide button out of the preview');
assert.ok(/\.hf-top-end\s*\{[^}]*flex:\s*none/.test(featuredCss), 'featured action buttons never shrink out of hit targets');
const homeRoutes = read('server/home/routes.js');
const featuredBlock = homeRoutes.slice(homeRoutes.indexOf("// The featured live card's public views"), homeRoutes.indexOf('// Playback endpoint for the two protocols'));
assert.ok(featuredBlock.includes("service: 'live', kind: 'stream', id: String(pick.id)") && featuredBlock.includes('publicCounts(c)') && !featuredBlock.includes('real:'), 'the featured route attaches only public view counts');
assert.ok(featuredBlock.includes("require('../drill').enabled") && featuredBlock.includes('timeoutMs: VIEW_COUNTS_WAIT_MS'), 'featured counts skip the drill read and are bounded');

// The optional counts helper stops waiting past its deadline (a hanging Media call cannot hold the list).
const boundedSrc = /function _boundedCounts\(tasks, ms = VIEW_COUNTS_WAIT_MS\) \{[\s\S]*?\n\}/.exec(routes);
assert.ok(boundedSrc, 'routes.js has _boundedCounts');
let deadlineFn = null, deadlineMs = null, clearedTimer = null;
const fakeSetTimeout = (fn, ms) => { deadlineFn = fn; deadlineMs = ms; return 11; };
const fakeClearTimeout = (id) => { clearedTimer = id; };
const boundedCounts = new Function('setTimeout', 'clearTimeout', 'Promise', 'VIEW_COUNTS_WAIT_MS', 'return (' + boundedSrc[0] + ')')(fakeSetTimeout, fakeClearTimeout, Promise, 150);
(async () => {
    const hung = boundedCounts([new Promise(() => {})], 20);
    assert.strictEqual(deadlineMs, 45, 'the optional count wait is bounded by its deadline');
    deadlineFn();
    assert.deepStrictEqual(await hung, [], 'a hanging Media count returns by the deadline');
    assert.strictEqual(clearedTimer, 11, 'the deadline timer is cleared');
    deadlineFn = null; clearedTimer = null;
    assert.deepStrictEqual(await boundedCounts([Promise.resolve({ a: 1 })], 20), [{ a: 1 }]);
    assert.strictEqual(clearedTimer, 11, 'a fast Media answer clears the deadline');
    assert.ok(block.includes("require('../drill').enabled") && block.includes('timeoutMs: VIEW_COUNTS_WAIT_MS'), 'the streams list skips the drill read and is bounded');
    console.log('home live views: live:stream card refs, public views badge, GPC/DNT unlinked, polling refresh, /streams public counts');
})().catch((error) => { console.error(error); process.exit(1); });
