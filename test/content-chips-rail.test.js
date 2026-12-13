'use strict';
// Content's filter chips on a phone (12-13, Codex's note #708): wrapped, AI Moments sat alone on a second line and pushed
// the first card down. In the phone block the chips are one rail that scrolls sideways (overflow-y hidden, no bar).
//   node test/content-chips-rail.test.js
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'css', 'features', 'content.css'), 'utf8');
assert.ok(/\.cf-chips \{ flex-wrap: nowrap; overflow-x: auto; overflow-y: hidden; scrollbar-width: none; position: relative; \}/.test(css), 'one rail on a phone');
assert.ok(/\.cf-chips::-webkit-scrollbar \{ display: none; \}/.test(css), 'no scrollbar drawn');
assert.ok(!/\.cf-chips \{ flex-wrap: wrap; \}\n\s*\.cf-chip \{ flex: none;/.test(css), 'the phone block no longer wraps them');
console.log('content-chips-rail: the filter chips are one sideways rail on a phone');
