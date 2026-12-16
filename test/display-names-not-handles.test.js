'use strict';
// A person's name where a name is shown (the owner, 12-13: "Why is my username still lowercase in some places that it
// shouldn't be": the home page's Star of the day said "@alex" where Who streamed said "Alex"). The display name in bold,
// and the @handle beside it only when it is not the same name (the 11-10 rule, test/at-handle.test.js, keeps a card from
// reading as someone else).
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const read = (f) => fs.readFileSync(path.join(__dirname, '..', 'public', 'js', f), 'utf8');
const home = read('app-home.js');
const cards = read('context-cards.js');
assert.ok(home.includes('<h3 class="star-name"><a href="${esc(path)}" onclick="return handleLinkClick(event, \'${esc(path)}\')"><span${nameAttr}>${name}</span>${s.username && s.display_name && s.display_name.trim().toLowerCase() !== String(s.username).toLowerCase() ?'),
    'the Star card: the name, the handle only when it is a different name');
assert.ok(home.includes('const name = esc(s.display_name || s.username);'));
assert.ok(!home.includes("esc('@' + s.username)"), 'never the @handle as the Star card name');
// AI Moments (built from nodes since 12-15): the picks and the feed's moments both name the person, not the handle.
assert.ok(home.includes('who: m.display_name || m.username'), 'a pick shows the display name');
assert.ok(home.includes('who: i.channel && (i.channel.display_name || i.channel.username)'), 'a feed moment too');
assert.strictEqual((cards.match(/<b>\$\{nameTag\((s|p|d\.star)\)\}/g) || []).length, 3, 'the menu cards use nameTag');
assert.ok(!/esc\('@' \+ \((s|p|d\.star)\.username/.test(cards));
console.log('display names, not handles: the Star card, moments and the menu cards');
