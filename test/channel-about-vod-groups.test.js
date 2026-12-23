'use strict';
/**
 * Latest videos groups a stream's recording parts into one item (12-20, the owner's phone note L5:
 * "don't separate VODs visually"): parts share stream_id (recorder rolls by stream), older rows without
 * one group by base title. The group card keeps every part linked inside it — none hidden — and a
 * single-part VOD renders exactly as its own card did.
 *
 *   node test/channel-about-vod-groups.test.js
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const root = path.join(__dirname, '..');
const src = fs.readFileSync(path.join(root, 'public', 'js', 'app-channel.js'), 'utf8');
function extract(name) {
    const m = new RegExp('(?:async )?function ' + name + '\\(').exec(src);
    assert.ok(m, name + '() must exist');
    let i = m.index + m[0].length;
    for (let parens = 1; parens; i++) { if (src[i] === '(') parens++; else if (src[i] === ')') parens--; }
    i = src.indexOf('{', i);
    for (let depth = 0; i < src.length; i++) {
        if (src[i] === '{') depth++;
        else if (src[i] === '}' && --depth === 0) return src.slice(m.index, i + 1);
    }
    throw new Error('unbalanced ' + name);
}

const host = { innerHTML: '' };
const ctx = {
    Math, Number, String, JSON,
    document: { getElementById: (id) => (id === 'ch-about-recent' ? host : null) },
    esc: (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'),
    timeAgo: () => '2d ago',
    formatDuration: (s) => `${Math.floor(Number(s) / 60)}:${String(Math.floor(Number(s) % 60)).padStart(2, '0')}`,
    cardViews: (it) => Number(it.views || 0),
    thumbImg: (url) => `<img src="${url || ''}">`,
    ovViewAttr: () => '',
    ovNumber: (n) => String(n),
    ownWatchedHTML: () => '',
    videoHref: (kind, id) => `/watch/${kind}/${id}`,
    currentChannelUsername: 'ana',
    _chIsTabbed: () => false,
};
vm.createContext(ctx);
vm.runInContext(['_vodPartInfo', '_groupAboutVods', '_aboutRowCard', '_aboutGroupCard', '_renderAboutRecent'].map(extract).join('\n'), ctx);

const joinedParts = [1, 2, 3, 4, 5].map((n) => ({
    id: 500 + n, stream_id: 77, recording: { recording_id: 900, seq: n, parts: 5, duration_ms: 8400000, first_vod_id: 501 },
    title: n === 1 ? 'Not Supreme' : `Not Supreme (Part ${n})`,
    duration_seconds: [1800, 1800, 1800, 1800, 1200][n - 1], views: 10, thumbnail_url: `https://img.test/${n}.jpg`,
    created_at: `2026-12-0${n}T20:00:00Z`,
}));
// The server attaches the authorized recording metadata: the listed first row reads whole
// (duration_seconds = the recording's, part_duration_seconds its own) and carries every part row.
const firstRow = { ...joinedParts[0], duration_seconds: 8400, part_duration_seconds: 1800, recording_parts: joinedParts };
const vods = [
    firstRow,
    { id: 663, stream_id: 66, title: 'Restart (Part 2)', duration_seconds: 300, views: 1, created_at: '2026-12-11T20:00:00Z' },
    { id: 601, stream_id: 88, title: 'Solo Stream', duration_seconds: 120, views: 3, created_at: '2026-12-06T20:00:00Z' },
    { id: 661, stream_id: 66, title: 'Restart (Part 1)', duration_seconds: 300, views: 1, created_at: '2026-12-01T20:00:00Z' },
    { id: 662, stream_id: 66, title: 'Restart (Part 1)', duration_seconds: 300, views: 1, created_at: '2026-12-10T20:00:00Z' },
    { id: 671, stream_id: 67, title: 'Old Name (Part 1)', duration_seconds: 100, views: 1, created_at: '2026-12-02T20:00:00Z' },
    { id: 672, stream_id: 67, title: 'New Name (Part 2)', duration_seconds: 100, views: 1, created_at: '2026-12-03T20:00:00Z' },
    { id: 702, title: 'Cooking (Part 2)', duration_seconds: 300, views: 1, created_at: '2026-12-04T20:00:00Z' },
    { id: 701, title: 'Cooking', duration_seconds: 300, views: 2, created_at: '2026-12-03T12:00:00Z' },
    // Summary-only fallback: recording metadata says 14 parts / 2h20m, enrichment unavailable.
    { id: 801, stream_id: 99, recording: { recording_id: 901, seq: 1, parts: 14, duration_ms: 8400000, first_vod_id: 801 }, title: 'Long Show', duration_seconds: 8400, part_duration_seconds: 600, views: 0, created_at: '2026-12-02T20:00:00Z' },
    // Same title as the joined recording but a different stream: never merged by title.
    { id: 802, stream_id: 78, title: 'Not Supreme', duration_seconds: 60, views: 0, created_at: '2026-12-01T12:00:00Z' },
];
vm.runInContext('var __group = _groupAboutVods', ctx);
const groups = JSON.parse(vm.runInContext(`JSON.stringify(__group(${JSON.stringify(vods)}))`, ctx));
assert.deepStrictEqual(groups.map((g) => g.parts.map((p) => p.it.id)), [[661, 662, 663], [601], [501, 502, 503, 504, 505], [702], [671, 672], [701], [801], [802]],
    'verified identity groups newest-first; chronology inside (restarted numbering safe); unidentified rows separate');
const joined = groups.find((g) => g.parts.some((p) => p.it.id === 501));
assert.deepStrictEqual([joined.base, joined.totalDuration, joined.views], ['Not Supreme', 8400, 50], 'joined recording: whole duration from metadata, base from first part');
const summaryOnly = groups.find((g) => g.partCount === 14);
assert.ok(summaryOnly && summaryOnly.parts.length === 1 && summaryOnly.totalDuration === 8400, 'summary-only recording keeps its true total and count');
const renamed = groups.find((g) => g.parts.some((p) => p.it.id === 671));
assert.ok(renamed && renamed.parts.length === 2, 'renamed parts of one stream still group by identity, not title');

vm.runInContext(`var _aboutRecent = { username: 'ana', vods: __group(${JSON.stringify(vods)}).slice(0, 8), clips: [] };`, ctx);
vm.runInContext('_renderAboutRecent()', ctx);
const html = host.innerHTML;
assert.ok(html.includes('Latest videos'), 'the row still renders');
assert.strictEqual((html.match(/ch-about-parts/g) || []).length, 4, 'multi-part groups (joined, restarted, renamed, summary-only) get a parts list');
for (const id of [501, 502, 503, 504, 505, 661, 662, 663, 671, 672]) assert.ok(html.includes(`/watch/vod/${id}`), `part ${id} linked inside its group (none hidden)`);
assert.ok(html.includes('5 parts') && html.includes('14 parts') && html.includes('3 parts'), 'group meta counts verified parts (summary count when unenriched)');
assert.ok(html.includes('140:00'), 'group cover carries the whole recording duration');
assert.ok(html.includes('ch-about-card-thumbwrap" href="/watch/vod/501"'), 'whole-recording cover links to first_vod_id, not the newest part');
assert.ok(html.includes('src="https://img.test/1.jpg"'), 'cover thumbnail comes from the first part');
{
    const partial = JSON.parse(vm.runInContext(`JSON.stringify(__group(${JSON.stringify([
        { id: 811, stream_id: 111, title: 'Partial Show', duration_seconds: 8400, part_duration_seconds: 1800, views: 2, created_at: '2026-12-05T20:00:00Z',
          recording: { recording_id: 955, parts: 5, duration_ms: 9000000, first_vod_id: 811 }, recording_parts_partial: true,
          recording_parts: [{ id: 811, stream_id: 111, title: 'Partial Show', duration_seconds: 8400, part_duration_seconds: 1800, created_at: '2026-12-05T20:00:00Z' }, { id: 812, stream_id: 111, title: 'Partial Show (Part 2)', duration_seconds: 1800, part_duration_seconds: 1800, created_at: '2026-12-06T20:00:00Z' }] },
    ])}))`, ctx));
    assert.strictEqual(partial[0].partial, true, 'partial enrichment is explicit');
    assert.strictEqual(partial[0].first.id, 811);
    vm.runInContext(`var _aboutRecent = { username: 'ana', vods: __group(${JSON.stringify([
        { id: 811, stream_id: 111, title: 'Partial Show', duration_seconds: 8400, part_duration_seconds: 1800, views: 2, created_at: '2026-12-05T20:00:00Z',
          recording: { recording_id: 955, parts: 5, duration_ms: 9000000, first_vod_id: 811 }, recording_parts_partial: true,
          recording_parts: [{ id: 811, stream_id: 111, title: 'Partial Show', duration_seconds: 8400, part_duration_seconds: 1800, created_at: '2026-12-05T20:00:00Z' }, { id: 812, stream_id: 111, title: 'Partial Show (Part 2)', duration_seconds: 1800, part_duration_seconds: 1800, created_at: '2026-12-06T20:00:00Z' }] },
    ])}), clips: [] }; _renderAboutRecent()`, ctx);
    assert.ok(host.innerHTML.includes('5 parts (2 of 5 shown)'), 'partial count is stated in the card');
}
assert.ok(!html.includes('(Part 5)'), 'no part is shown as a separate card title');
assert.ok(html.includes('Solo Stream') && html.includes('/watch/vod/601'), 'a single VOD still renders as its own card');
assert.ok(html.includes('Cooking (Part 2)') && html.includes('Cooking'), 'unidentified rows render separately, never title-merged');
{
    // Each part link is a touch target (review Live#1625: they were 29 px high at 390): at least 44 px
    // tall, and no later rule for the part links takes that away.
    const css = fs.readFileSync(path.join(root, 'public', 'css', 'features', 'channel.css'), 'utf8');
    const rules = [...css.matchAll(/(^|[}\s,])\.ch-about-part(?![\w-])[^{]*\{([^}]*)\}/g)].map((m) => m[2]);
    assert.ok(rules.length, 'the part links have a rule');
    const heights = rules.map((r) => /(?:^|;|\s)min-height:\s*(\d+)px/.exec(r)).filter(Boolean).map((m) => Number(m[1]));
    assert.ok(heights.length && heights.every((h) => h >= 44), `part links are at least 44 px tall (${heights.join(', ') || 'no min-height'})`);
    assert.ok(rules.every((r) => !/(?:^|[;\s])(?:max-)?height:\s*(?!auto)/.test(r)), 'no fixed height caps a part link');
}
console.log('channel-about-vod-groups: verified recording identity, chronology, every part inside — ok');
