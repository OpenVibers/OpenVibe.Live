'use strict';
// The chips under a channel's name (the alert bell, the game badge, the links) stay 36 px to look at and take a 44 px
// press on a touch screen (the 44 px rule; the 11-29 audit at 390 px found them at 36).
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'css', 'features', 'channel.css'), 'utf8');
const at = css.indexOf('@media (pointer: coarse) {\n    #page-channel :is(.ch-info-bar, .ch-offline-header) :is(a.ch-alert-chip');
assert.ok(at > 0, 'a touch-only rule covers the chips');
const block = css.slice(at, css.indexOf('\n}\n', at));
assert.match(block, /:is\(a\.ch-alert-chip, a\.ch-game-badge, a\.ch-social-pill, \.ch-social-more\) \{ position: relative; \}/);
const inset = /::after \{ content: ""; position: absolute; inset: -(\d+)px -(\d+)px; \}/.exec(block);
assert.ok(inset, 'the press area is a box around the chip');
const look = /\.ch-meta > :is\([^)]*\) \{\s*display: inline-flex; align-items: center; min-height: (\d+)px/.exec(css);
assert.ok(look, 'the chips have their look height');
assert.ok(Number(look[1]) + 2 * Number(inset[1]) >= 44, `the press reaches 44 px (${look[1]} + 2 x ${inset[1]})`);
console.log('channel chips: 36 px to look at, a 44 px press on touch');
