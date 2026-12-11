/**
 * Across OpenVibe in "Since you were here" (server/home/digest.js pickAcross, render; the owner, 2026-12-11: "there's
 * not enough shit in there. It's like just one thing … not interactive enough, engaging enough … avoid …"):
 *   - Network's feed since the visit, Live and Report left out, newest first, one per site before any site's second,
 *     six at most; the frame's lists fill in; the same address once;
 *   - only OpenVibe's own https addresses, and a picture only from a host Live's img-src allows;
 *   - each card: the site and how many it had (on its first card), the title in whole words (never "…"), the time;
 *   - the last card opens the Feed in the menu.
 *
 *   node test/home-digest-across.test.js
 */
'use strict';
const assert = require('assert');
const { pickAcross, render } = require('../server/home/digest');

const now = Date.parse('2026-12-11T18:00:00Z');
const sinceMs = now - 6 * 3600000;
const at = (h) => new Date(now - h * 3600000).toISOString();
const feed = [
    { site: 'live', site_name: 'Live', title: 'A stream', url: 'https://openvibe.live/@alex', at: at(0.1) },
    { site: 'report', site_name: 'Report', title: 'Bots today', url: 'https://openvibe.report/traffic', at: at(0.2) },
    { site: 'design', site_name: 'Design', title: 'Every site, 4.402.0: no script runs twice', url: 'https://openvibe.design/changes/4.402.0', at: at(0.5) },
    { site: 'design', site_name: 'Design', title: 'Every site, 4.401.0: a camera comes back', url: 'https://openvibe.design/changes/4.401.0', at: at(1) },
    { site: 'design', site_name: 'Design', title: 'Every site, 4.400.0', url: 'https://openvibe.design/changes/4.400.0', at: at(2) },
    { site: 'deals', site_name: 'Deals', title: 'A GPU at half price', url: 'https://openvibe.deals/d/1', at: at(1.5), media: { thumb: 'https://images.example.com/gpu.jpg' } },
    { site: 'blog', site_name: 'Blog', title: 'Patch notes', url: 'https://openvibe.blog/p/1', at: at(3), media: { thumb: 'https://openvibe.media/t/blog-1.jpg' } },
    { site: 'quest', site_name: 'Quest', title: 'A new quest', url: 'https://openvibe.quest/q/1', at: at(4) },
    { site: 'work', site_name: 'Work', title: 'An old job', url: 'https://openvibe.work/j/1', at: at(9) },
    { site: 'evil', site_name: 'Evil', title: 'Elsewhere', url: 'https://example.com/x', at: at(1) },
    { site: 'blog', site_name: 'Blog', title: 'Plain http', url: 'http://openvibe.blog/p/2', at: at(1) },
];
const frame = [
    { id: 'top-stories', items: [{ title: 'SEC appoints Steven D. Laughton to second term on the board, the agency said on Thursday in a statement', url: 'https://openvibe.news/briefs/1', meta: 'AI brief · 2 reports · 55m ago' }] },
    { id: 'new-pages', items: [{ title: 'OpenVibe.Bot', url: 'https://openvibe.wiki/w/bot', meta: 'OpenVibe · 31d ago' }] },
    { id: 'hot-threads', items: [{ title: 'No age here', url: 'https://openvibe.community/t/1', meta: 'Maticus' }] },
];
const picks = pickAcross({ feed, frame, sinceMs, now });
assert.strictEqual(picks.length, 6, 'six at most');
assert.deepStrictEqual(picks.map((p) => p.siteId), ['design', 'news', 'design', 'deals', 'blog', 'quest'], 'newest first; one per site before a second; Live, Report, old, foreign and http left out');
assert.ok(!picks.some((p) => p.siteId === 'wiki' || p.siteId === 'community'), 'the frame counts only items newer than the visit and with an age');
assert.strictEqual(picks[0].n, 3, 'the site\'s count on its first card');
assert.strictEqual(picks[2].n, 0, 'not again on its second');
assert.strictEqual(picks.find((p) => p.siteId === 'deals').thumb, null, 'no picture from a host Live cannot show');
assert.strictEqual(picks.find((p) => p.siteId === 'blog').thumb, 'https://openvibe.media/t/blog-1.jpg', 'a picture OpenVibe hosts');
assert.deepStrictEqual(pickAcross({ feed: [...feed, feed[2]], frame: [], sinceMs, now }).filter((p) => p.url.endsWith('4.402.0')).length, 1, 'the same address once');
assert.deepStrictEqual(pickAcross({ feed: null, frame: null, sinceMs, now }), [], 'no sources: nothing');

const html = render({
    since: at(6), stats: { streams: 1, takes: 0, new_follows: 0, chat_lines: 0, new_members: 0 }, changes: { streams: 0, takes: 0, new_follows: 0, new_members: 0 },
    newPeople: [], liveNow: [], streamed: [], topics: [],
    across: picks,
});
const row = html.slice(html.indexOf('<section class="digest-section digest-across">'));
assert.ok(row.length > 0, 'the row is there');
assert.strictEqual((row.match(/<a class="dac/g) || []).length, 6, 'a card each');
assert.match(row, /<span class="dac-site"><i class="fa-solid fa-palette" aria-hidden="true"><\/i>Design<b>3 new<\/b><\/span>/);
assert.match(row, /<img src="https:\/\/openvibe\.media\/t\/blog-1\.jpg" alt="" loading="lazy" decoding="async">/);
assert.ok(!/…|\.\.\./.test(row), 'no ellipsis anywhere');
assert.match(row, /<span class="dac-title">SEC appoints Steven D\. Laughton to second term on the board<\/span>/, 'a long title ends where a phrase ends, in whole words');
assert.match(row, /<button type="button" class="dac dac-more" data-ov-menu="feed">/, 'the Feed one tap away');
console.log('home-digest-across: all checks passed');
