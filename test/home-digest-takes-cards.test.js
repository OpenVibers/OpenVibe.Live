'use strict';
/**
 * H2 "Since you were here" redesign (12-18, the owner): each streamer row stays compact (face, name, status line,
 * play + Rundown), with their takes as small cards in one horizontal row under it: topic chip, headline (two lines),
 * when; three at most, then a "+N more" chip to /rundown. No indented rule line; 12/16 px spacing.
 *   node test/home-digest-takes-cards.test.js
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { render, selectTopics } = require('../server/home/digest');

const ago = (m) => new Date(Date.now() - m * 60000).toISOString();
const take = (id, topic, headline, kind = 'games', said = 30) => ({
    id, stream_id: 88, topic, kind, headline, quote: headline, text: headline,
    said_at: ago(said), username: 'alex', display_name: 'Alex',
});
const topics = [
    take(11, 'Shrimp farming', 'Warm water is the whole trick', 'games', 10),
    take(12, 'Desk lighting', 'Soft light behind the monitor', 'tech', 20),
    take(13, 'Night streams', 'The quiet hours are the best', 'culture', 30),
    take(14, 'Budget keyboards', 'A good switch beats a brand', 'tech', 40),
];

const html = render({
    since: ago(360), stats: { streams: 2, takes: 4, new_follows: 0, chat_lines: 0, new_members: 0 }, changes: {},
    newPeople: [], liveNow: [], streamed: [{ username: 'alex', display_name: 'Alex', sessions: 1, hours: 1, peak_viewers: 12 }],
    topics,
});
assert.ok(/<div class="digest-person">/.test(html), 'the compact streamer row');
assert.ok(/<img class="digest-avatar"|class="digest-avatar digest-avatar--initial"/.test(html), 'the streamer row has the avatar');
assert.ok(html.includes('Streamed once · 60 min · peak 12'), 'the status line');
assert.ok(/digest-person-actions/.test(html) && html.includes('href="/rundown/alex"'), 'the Rundown button stays on the row');
const cards = [...html.matchAll(/<a class="digest-topic-row digest-take-card" href="([^"]+)">/g)];
assert.strictEqual(cards.length, 3, 'four takes show three small cards');
assert.ok(cards.every((m) => /^\/rundown\/e\/88#rd-take-(11|12|13)$/.test(m[1])), 'each card opens its take');
assert.ok(/<span class="digest-topic-chip digest-topic-chip--(games|tech|culture)">[^<]+<\/span><strong>[^<]+<\/strong><small>[^<]+<\/small>/.test(html), 'a card is topic chip, headline and when');
assert.ok(/class="digest-take-cards"/.test(html), 'the cards sit in their horizontal row');
assert.ok(/class="digest-take-more" href="\/rundown">\+1 more/.test(html), 'the fourth take becomes +1 more to /rundown');
assert.ok(!html.includes('<q>'), 'no take quote paragraphs in the row');

const exactlyThree = render({
    since: ago(360), stats: { streams: 1, takes: 3, new_follows: 0, chat_lines: 0, new_members: 0 }, changes: {},
    newPeople: [], liveNow: [], streamed: [{ username: 'alex', display_name: 'Alex', sessions: 1, hours: 0.5, peak_viewers: 3 }],
    topics: topics.slice(0, 3),
});
assert.strictEqual((exactlyThree.match(/class="digest-topic-row digest-take-card"/g) || []).length, 3, 'three takes are three cards');
assert.ok(!exactlyThree.includes('digest-take-more'), 'nothing to overflow with three takes');

const liveRow = render({
    since: ago(360), stats: { streams: 1, takes: 1, new_follows: 0, chat_lines: 0, new_members: 0 }, changes: {},
    newPeople: [], streamed: [], liveNow: [{ username: 'alex', display_name: 'Alex', title: 'Building keyboards', viewer_count: 5 }],
    topics: [topics[0]],
});
assert.ok(/class="is-go" href="\/@alex"/.test(liveRow), 'a live streamer row still has the play button');

const picked = selectTopics([1, 2, 3, 4, 5].map((id) => ({ id, stream_id: 88, username: 'alex', topic: `Topic ${id}`, title: `Take ${id}`, quotes_json: '[]', said_at: ago(id) })));
assert.strictEqual(picked.length, 5, 'selectTopics keeps 4+ takes so the row can count the rest');

const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'css', 'features', 'home.css'), 'utf8');
const takesCss = css.slice(css.indexOf('/* Who was on, each compact row'), css.indexOf('/* A section header'));
assert.match(takesCss, /\.digest-on-list \{[^}]*gap: 16px;/, '16 px between people');
assert.match(takesCss, /\.digest-takes \{ margin: 12px 0 0;/);
assert.match(takesCss, /\.digest-take-cards \{ display: grid; grid-template-columns: repeat\(3, minmax\(0, 1fr\)\); gap: 12px; \}/, 'three small cards in one row, 12 px apart');
assert.ok(!takesCss.includes('38px') && !takesCss.includes('border-left'), 'no indented rule line under the row');
assert.match(css, /\.digest-take-card strong \{[^}]*display: -webkit-box; -webkit-line-clamp: 2;/, 'the headline clamps to two lines');
console.log('home digest takes cards: compact streamer row, three horizontal small cards, +N more to /rundown, 12/16 spacing');
