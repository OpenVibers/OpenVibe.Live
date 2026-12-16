'use strict';
// Go live's "Live at <address>" line is easy to tap on a phone (12-16, Codex's UI note #1444: the link was 243 × 21
// and Copy 40 × 40). On a coarse pointer the link's hit area is 44 px tall (padding given back by a negative margin, so
// the line does not move) and Copy is 44 × 44. Measured in the local Go Live harness at 390 px: link 190 × 45, Copy 44.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'css', 'features', 'broadcast.css'), 'utf8');
const block = /@media \(pointer: coarse\) \{\s*\.gl-live-at-a \{ padding-block: 12px; margin-block: -12px; \}\s*\.gl-live-at-copy \{ width: 44px; height: 44px; \}\s*\}/;
assert.match(css, block, 'the address and its Copy are 44 px on touch');
console.log('live-at-touch: the stream address is easy to tap on a phone');
