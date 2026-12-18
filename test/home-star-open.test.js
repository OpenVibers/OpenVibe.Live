'use strict';
require('./helpers/no-db-guard.js');
// The open Star of OpenVibe card (12-15, the owner's shot: "make overall better use of space and redesign nicer … i dont
// really like the two rect bgs inside eachother here", and the actions alone at the bottom: "move" to the empty top
// right). Seen on production's data with these files at 1440 and 390 (live-phone-harness/homeshot.js): the card a third
// shorter, the actions where they were before the click.
//   node test/home-star-open.test.js
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'css', 'features', 'home.css'), 'utf8');
const js = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'app-home.js'), 'utf8');

// Avatar, who they are, the actions; then the detail across the card. Wide: the actions on the right of the first line.
assert.match(css, /\.star-card:not\(\.is-compact\) \{ grid-template-areas: "avatar text" "actions actions" "more more"; \}/, 'the actions before the detail');
assert.match(css, /@media \(min-width: 820px\) \{\s*\.star-card:not\(\.is-compact\) \{ grid-template-columns: auto minmax\(0, 1fr\) auto; grid-template-areas: "avatar text actions" "more more more";/, 'wide: on the right, as when closed');
// One box: the detail has no panel of its own, the gold reason is the box.
assert.match(css, /\.star-card:not\(\.is-compact\) > \.star-more \{ grid-area: more;[^}]*padding: 0; border: 0; border-radius: 0; background: none; \}/, 'no panel around the reason');
// When they were last live rides the reason's meta line, never a row of its own beside it.
assert.ok(/const lastLive = !s\.live && s\.last_live_at \?/.test(js) && /\$\{lastLive\}<\/div><\/div>`/.test(js), 'last live on the meta line');
assert.ok(/const offline = !isLive && s\.last_live_at && !why \?/.test(js), 'its own line only when there is no reason to show');
console.log('home star: the open card keeps its shape, one box, last live on the meta line');
