'use strict';
// A person's display name where a name is shown (the owner, 12-13: "Why is my username still lowercase in some places
// that it shouldn't be": the home page's Star of the day said "@alex" where Who streamed said "Alex"). The @handle is a
// link's address, never the bold name: the Star card, the moments and the menu's live, star and people cards.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const read = (f) => fs.readFileSync(path.join(__dirname, '..', 'public', 'js', f), 'utf8');
const home = read('app-home.js');
const cards = read('context-cards.js');
assert.match(home, /<h3 class="star-name"><a [^>]*>\$\{name\}<\/a>/, 'the Star card shows its name');
assert.match(home, /const name = esc\(s\.display_name \|\| s\.username\);/);
assert.ok(!/esc\('@' \+ s\.username\)/.test(home), 'never @handle as the Star\'s name');
assert.match(home, /<div class="moment-user">\$\{esc\(m\.display_name \|\| m\.username\)\}<\/div>/);
assert.ok(!/esc\('@' \+ \((s|p|d\.star)\.username/.test(cards), 'the menu cards show names, not @handles');
assert.strictEqual((cards.match(/display_name \|\| (s|p|d\.star)\.username/g) || []).length, 3);
console.log('display names, not handles: the Star card, moments and the menu cards');
