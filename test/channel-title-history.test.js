/**
 * A stream's titles over time on the channel's timeline (public/js/app-channel.js _aiTlTitlesBySession,
 * _aiTlTitlesHTML; the owner, 2026-12-11, on Auto title: the titles over time are kept and shown on the timeline).
 *   - the history (GET /api/streams/channel/:username/titles, newest first) is grouped by stream, oldest first;
 *   - a stream that kept one title shows nothing more;
 *   - each row: the time into the stream, the title (escaped), AI on the ones Auto title chose, and a link into the
 *     replay at that moment when there is one;
 *   - the timeline loads the history with its first page, and a failure leaves the timeline as it was.
 *
 *   node test/channel-title-history.test.js
 */
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'app-channel.js'), 'utf8');
const fn = (name) => {
    const start = src.search(new RegExp(`(async )?function ${name}\\(`));
    assert.ok(start >= 0, name);
    let i = src.indexOf('{', src.indexOf(')', start)), depth = 0;
    for (; i < src.length; i++) { if (src[i] === '{') depth++; else if (src[i] === '}' && --depth === 0) break; }
    return src.slice(start, i + 1);
};

const env = {
    _aiTl: null,
    esc: (v) => String(v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;'),
    videoHref: (kind, id, t) => `https://openvibe.video/${kind}/${id}${t ? `?t=${t}` : ''}`,
};
vm.createContext(env);
vm.runInContext(`${fn('_aiTimeFmt')}\n${fn('_aiTlTitlesBySession')}\n${fn('_aiTlTitlesHTML')}\nthis.bySession = _aiTlTitlesBySession; this.html = _aiTlTitlesHTML;`, env);

const rows = [
    { title: 'Third <b>bold</b>', source: 'auto', at: '2026-12-11T15:54:40Z', stream_id: 10 },
    { title: 'Only one here', source: 'streamer', at: '2026-12-11T14:00:00Z', stream_id: 11 },
    { title: 'Second', source: 'start', at: '2026-12-11T15:46:10Z', stream_id: 10 },
    { title: 'First', source: 'streamer', at: '2026-12-11T15:45:30Z', stream_id: 10 },
    { title: '', source: 'auto', at: '2026-12-11T15:50:00Z', stream_id: 10 },
    { title: 'No stream', source: 'streamer', at: '2026-12-11T15:50:00Z', stream_id: null },
];
const grouped = env.bySession(rows);
assert.deepStrictEqual(JSON.parse(JSON.stringify(Object.keys(grouped).sort())), ['10', '11'], 'grouped by stream; rows without a stream or a title are left out');
assert.deepStrictEqual(JSON.parse(JSON.stringify(grouped[10].map((r) => r.title))), ['First', 'Second', 'Third <b>bold</b>'], 'oldest first');
assert.deepStrictEqual(JSON.parse(JSON.stringify(env.bySession(null))), {}, 'no history: nothing');

env._aiTl = { titlesBySid: grouped };
const withVod = env.html({ id: 10, vod_id: 77 }, '2026-12-11T15:45:27Z');
assert.match(withVod, /3 titles/, 'how many');
const items = withVod.split('<li>').slice(1);
assert.strictEqual(items.length, 3);
assert.match(items[0], /<span class="ai-tl-ts">0:03<\/span>.*First/, 'the time into the stream');
assert.match(items[2], /9:13/, 'minutes and seconds');
assert.ok(!/ai-tl-title-ai/.test(items[0]), 'the streamer\'s own title has no AI mark');
assert.match(items[1], /ai-tl-title-ai/, 'Auto title\'s first title is marked AI');
assert.match(items[2], /ai-tl-title-ai/, 'and its later ones');
assert.match(items[1], /href="https:\/\/openvibe\.video\/vod\/77\?t=43"/, 'a link into the replay at that moment');
assert.match(items[2], /Third &lt;b&gt;bold&lt;\/b&gt;/, 'the title is escaped');
assert.ok(!/<b>bold/.test(withVod), 'no markup from a title');

const noVod = env.html({ id: 10, vod_id: null }, '2026-12-11 15:45:27');
assert.ok(!/href=/.test(noVod), 'no replay: no links');
assert.match(noVod, /0:03/, 'a SQL-style start time works too');

assert.strictEqual(env.html({ id: 11, vod_id: 5 }, '2026-12-11T13:59:00Z'), '', 'one title: nothing more on the card');
assert.strictEqual(env.html({ id: 12, vod_id: 5 }, '2026-12-11T13:59:00Z'), '', 'no history for the stream: nothing');
env._aiTl = null;
assert.strictEqual(env.html({ id: 10 }, '2026-12-11T15:45:27Z'), '', 'before the timeline loads: nothing');

// Loaded with the timeline's first page; a failed history leaves the timeline as it was.
const load = fn('loadChannelAiTimeline');
assert.match(load, /\/streams\/channel\/\$\{encodeURIComponent\(username\)\}\/titles\?limit=200`\)\.catch\(\(\) => null\)/, 'the history loads with the timeline, and its failure is not the timeline\'s');
assert.match(fn('_aiTimelineSessionHTML'), /_aiTlTitlesHTML\(s, when\)/, 'every session card can show its titles');

console.log('channel-title-history: all checks passed');
