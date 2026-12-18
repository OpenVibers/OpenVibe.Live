'use strict';
// "Since you were here" in one sentence (12-12, the owner's shot: "seems redundant or something idk improve these its
// confusing as heck as is"): the four tiles of numbers with day-over-day changes (0 −23 Rundown takes) are one row of
// plain chips that name only what happened, the new faces after them; the other sites' news is the feed strip above it
// (Shared's OpenVibeHome.feed), not a second set of cards in here ("use the shared system"). The feed strip's "Open the
// feed" sits under the row on a wide screen, never on the cards.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { render } = require('../server/home/digest');
const at = (h) => new Date(Date.now() - h * 3600000).toISOString();
const base = { since: at(6), changes: { streams: 17, takes: -23, new_follows: 0, new_members: 3 }, liveNow: [], streamed: [], topics: [] };

const html = render({ ...base, stats: { streams: 1, takes: 0, new_follows: 0, chat_lines: 0, new_members: 2 },
    newPeople: [{ username: 'sam', display_name: 'Sam' }, { username: 'ria', display_name: 'Ria' }] });
// Each count a way in (12-15, the owner: "make these into links"): no one on the list, so the streams lead to the replays;
// the newcomers to the newest.
assert.match(html, /<p class="digest-summary"><a class="digest-bit" href="\/content\?type=vods" title="The replays">1 stream<\/a><a class="digest-bit" href="\/@sam" title="Newest: Sam">2 people joined<\/a><span class="digest-new-faces">/, 'what happened, in words, each a link');
const more = render({ ...base, stats: { streams: 2, takes: 3, new_follows: 4, chat_lines: 0, new_members: 0 }, newPeople: [], mostFollowed: { username: 'alex', display_name: 'Alex' },
    streamed: [{ username: 'alex', display_name: 'Alex', sessions: 2, hours: 1.5, peak_viewers: 4 }] });
assert.ok(more.includes('<a class="digest-bit" href="#digest-on" title="Who was on">2 streams</a>'), 'the streams to who was on, just below');
assert.ok(more.includes('<a class="digest-bit" href="/rundown"'), 'the takes to the Rundown');
assert.ok(more.includes('<a class="digest-bit" href="/@alex" title="Followed most: Alex">4 new follows</a>'), 'the follows to the channel followed most');
assert.ok(render({ ...base, stats: { streams: 0, takes: 0, new_follows: 2, chat_lines: 0, new_members: 0 }, newPeople: [] }).includes('<span>2 new follows</span>'), 'nowhere to go: words');
assert.ok(!/Rundown take|new follow/.test(html), 'nothing said about what did not happen');
assert.ok(!/digest-tile|digest-delta|−23|\+17|±0/.test(html), 'no tiles, no changes against yesterday');
assert.ok(!/Across OpenVibe|digest-across|class="dac/.test(html), 'no second feed inside the digest');
assert.match(html, /Since you were here <span>· 6 h ago<\/span>/);

const many = render({ ...base, stats: { streams: 3, takes: 12, new_follows: 1, chat_lines: 0, new_members: 1 }, newPeople: [] });
// The order holds; a count with somewhere to go is a link, the rest stay words (no faces, no channel followed most here).
assert.match(many, />3 streams<\/a><a class="digest-bit" href="\/rundown"[^>]*>12 Rundown takes<\/a><span>1 new follow<\/span><span>1 person joined<\/span><\/p>/);

const quiet = render({ ...base, stats: { streams: 0, takes: 0, new_follows: 0, chat_lines: 0, new_members: 0 }, newPeople: [] });
assert.match(quiet, /Nothing new since 6 h ago/);

// The server no longer reads Network's feed and frame for its own cards.
const routes = fs.readFileSync(path.join(__dirname, '..', 'server/home/routes.js'), 'utf8');
assert.ok(!/acrossOpenVibe|loadAcross|api\/v1\/feed\?limit=40/.test(routes), 'no cross-site fetch for the digest');

// The feed strip on a wide screen (12-18 H1): 6 cards in two columns, the Open the feed pill under them, never on a card.
const css = fs.readFileSync(path.join(__dirname, '..', 'public/css/features/home.css'), 'utf8');
assert.match(css, /@media \(min-width: 700px\) \{\s*\.home-fg-list \{ grid-template-columns: repeat\(2, minmax\(0, 1fr\)\); gap: 14px 16px; \}/, 'two columns on a computer');
assert.match(css, /\.home-feed-glimpse-list\.is-ready \{ display: flex; flex-direction: column; gap: 14px; min-height: 0; \}/, 'the pill sits under the cards');
console.log('home-digest-summary: one sentence of what happened, no tiles or deltas, no second feed, the feed pill under the row');
