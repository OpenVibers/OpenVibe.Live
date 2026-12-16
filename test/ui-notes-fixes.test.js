'use strict';
// UI-note rechecks (12-16, Codex's recheck): the Rundown's callout links (How it works, Your Rundown, Follow topics)
// are 44 px touch targets (#1674), with the tap reaching out above and below so nothing moves.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'css', 'features', 'rundown.css'), 'utf8');
assert.match(css, /@media \(pointer: coarse\) \{\s*#rundown-root \.rd-how-actions a \{ position: relative; \}\s*#rundown-root \.rd-how-actions a::after \{ content: ''; position: absolute; left: 0; right: 0; top: -4px; bottom: -4px; \}\s*\}/);
console.log('ui-notes-fixes: Rundown callout links are 44 px touch targets: ok');
