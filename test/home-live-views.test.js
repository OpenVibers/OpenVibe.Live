'use strict';
// The live cards on the home page use the same view-store reference and public counts as the channel page and player
// (plan views-analytics-1216 §3 / open item 2): data-ov-view="live:stream:<id>" drives impressions and hover previews,
// the public views badge reads counts.views, and the /streams list attaches only public counts (never real numbers).
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const root = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');

// ovViewAttr: media VOD/clip refs unchanged, live streams get live:stream:<numeric id>, bad ids refused.
const app = read('public/js/app.js');
const fn = /function ovViewAttr\(kind, id\) \{[\s\S]*?\n\}/.exec(app);
assert.ok(fn, 'app.js has ovViewAttr');
const ovViewAttr = new Function('return ' + fn[0])();
assert.strictEqual(ovViewAttr('vod', 12), ' data-ov-view="media:vod:12"');
assert.strictEqual(ovViewAttr('clip', '7'), ' data-ov-view="media:clip:7"');
assert.strictEqual(ovViewAttr('stream', 9700), ' data-ov-view="live:stream:9700"');
assert.strictEqual(ovViewAttr('stream', 'abc'), '', 'non-numeric stream ids never make a ref');
assert.strictEqual(ovViewAttr('other', 1), '');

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
    ovViewsBadge: (n) => `<span class="stream-card-viewers" title="${n} views"><i></i><b>${n}</b></span>`,
};
const streamCardHTML = new Function(...Object.keys(deps), src + '\nreturn streamCardHTML;')(...Object.values(deps));
const card = streamCardHTML({ id: 9700, username: 'alice', display_name: 'Alice', title: 'Live', started_at: '2026-12-19T00:00:00Z', counts: { views: 42 }, view_count: 7, preview_url: 'https://media.test/p.m3u8' }, true);
assert.match(card, /data-ov-view="live:stream:9700"/, 'the live card carries the view-store ref');
assert.match(card, /class="stream-card-viewers" title="42 views"/, 'the card shows the public views (counts.views), not the old visit counter');
assert.ok(!/counts\.real|views_real/.test(card), 'a public card never renders real numbers');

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
const homeRoutes = read('server/home/routes.js');
const featuredBlock = homeRoutes.slice(homeRoutes.indexOf("// The featured live card's public views"), homeRoutes.indexOf('// Playback endpoint for the two protocols'));
assert.ok(featuredBlock.includes("service: 'live', kind: 'stream', id: String(pick.id)") && featuredBlock.includes('publicCounts(c)') && !featuredBlock.includes('real:'), 'the featured route attaches only public view counts');
console.log('home live views: live:stream card refs, public views badge, /streams public counts');
