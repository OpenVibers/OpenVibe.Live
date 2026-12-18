'use strict';
/**
 * Since you were here (12-11, the owner on a phone: "one of the avatars is offset and not aligned with the others …
 * stacked", "What they talked about … improve the layout and styling … avoid those dots at the end. Make it show a
 * little more info"): faces in one row with +N, a take as the person, the whole topic, its headline and their own words,
 * text that ends where a thought ends (never "…"), and what each person streamed.
 */
const assert = require('assert');
const { render } = require('../server/home/digest');

const ago = (m) => new Date(Date.now() - m * 60000).toISOString();
const long = 'The shrimp only grow if you keep the water warm. That is the whole trick, and everyone who tried it the cold way lost the whole tank in a week, which is why I keep two heaters running all night long and check them every hour, even on the nights when the whole stream is asleep and nobody is watching the tank at all';
const html = render({
    since: ago(360), stats: { streams: 10, takes: 8, new_follows: 0, chat_lines: 0, new_members: 7 },
    changes: { streams: 6, takes: 0, new_follows: 0, new_members: -4 },
    newPeople: [{ username: 'kiwi', display_name: 'Kiwi' }, { username: 'maru', display_name: 'Maru' }, { username: 'teddy', display_name: 'Teddy' }],
    topics: [
        { id: 1, stream_id: 3289, topic: 'Spending time with the people you love', kind: 'culture', headline: 'You choose how long you stay', quote: 'You want to choose how long you spend with someone.', text: 'x', said_at: ago(60), username: 'alex', display_name: 'Alex' },
        { id: 2, stream_id: 3279, topic: 'Shrimp farming', kind: 'games', headline: null, quote: long, text: long, said_at: ago(200), username: 'Maticus', display_name: 'Maticus' },
    ],
    liveNow: [{ user_id: 1, username: 'AlaBen', display_name: 'AlaBen', title: 'Stoon: classic cartoons', viewer_count: 1 }],
    streamed: [{ user_id: 3, username: 'Wojciech_Kura', display_name: 'Wojciech Kuraś', sessions: 1, hours: 0.03, peak_viewers: 2, last_title: "Wojciech Kuraś's stream" }],
    across: [],
});

assert.ok(!html.includes('…') && !html.includes('...'), 'no dots at the end of anything');
assert.ok(html.includes('Spending time with the people you love'), 'the whole topic');
assert.ok(html.includes('<strong>You choose how long you stay</strong>'), "the take's headline");
assert.ok(!html.includes('<q>'), 'the small take card shows the headline, not a quote paragraph');
const cardHeads = [...html.matchAll(/<a class="digest-topic-row digest-take-card" href="[^"]*"><span class="digest-topic-chip[^>]*>[^<]*<\/span><strong>([^<]*)<\/strong><small>[^<]*<\/small><\/a>/g)].map((m) => m[1]);
assert.strictEqual(cardHeads.length, 2, 'one small card a take');
assert.ok(cardHeads[1].length <= 140 && long.startsWith(cardHeads[1]) && /^[,.;!?]/.test(long.slice(cardHeads[1].length)), 'a long headline falls back to their words, ending where a clause ends: ' + cardHeads[1]);
assert.ok(/class="digest-new-more is-wide"[^>]*>\+4</.test(html), 'three faces and +4 for the rest');
assert.ok(!/is-narrow/.test(html), 'three faces need no phone count');
// Five faces (12-11): a phone shows three and the count of the rest for its width; the wide count stays for a computer.
const five = render({ since: ago(360), stats: { streams: 1, takes: 0, new_follows: 0, chat_lines: 0, new_members: 12 }, changes: {},
    newPeople: ['a', 'b', 'c', 'd', 'e'].map((u) => ({ username: u, display_name: u.toUpperCase() })), topics: [], liveNow: [], streamed: [], across: [] });
assert.ok(/class="digest-new-more is-wide"[^>]*>\+7</.test(five) && /class="digest-new-more is-narrow"[^>]*>\+9</.test(five), 'twelve new, five faces: +7 wide, +9 on a phone');
assert.ok(html.includes('Stoon: classic cartoons'), 'what a live person streams');
assert.ok(!html.includes("Wojciech Kuraś's stream"), 'a default title says nothing the name does not');
// A first visit (no since from the browser): the last two days, not "since you were here" (12-11).
assert.ok(html.includes('Since you were here'), 'a returning visit says since you were here');
const first = render({ since: ago(2880), first: true, stats: { streams: 0, takes: 0, new_follows: 0, chat_lines: 0, new_members: 0 }, changes: {}, newPeople: [], topics: [], liveNow: [], streamed: [], across: [] });
assert.ok(first.includes('The last two days') && !first.includes('Since you were here'), first.slice(0, 200));
assert.ok(first.includes('Nothing new in the last two days'), 'and says nothing came in the same words');
console.log('digest rows: whole words, faces with +N, a take with its headline and quote, what each streamed');
