'use strict';
// "While Alex is away" is one compact row on a wide page (12-16, the owner: "on wider viewports you could move the text
// to the right of the header and make this a bit more compact and shorter"). Measured on production's /@alex with this
// markup and CSS: 44 px tall at 1280 and 1920 (was 59), the line beside the heading; a phone keeps two lines.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const js = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'context-cards.js'), 'utf8');
assert.ok(js.includes("${events} new on OpenVibe this week` : 'The rest of OpenVibe is right here'} · follow for a ping when they're back</small>"), 'the shorter line');
assert.ok(!/things? happened on OpenVibe this week/.test(js), 'not the long one');
const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'css', 'features', 'channel.css'), 'utf8');
assert.match(css, /@container chmain \(min-width: 720px\) \{\s*#ch-discover \.dsc-toggle \{ min-height: 44px; padding: 6px 12px; \}/);
assert.match(css, /#ch-discover \.dsc-toggle-text \{ display: flex; align-items: baseline; gap: 12px; \}/);
console.log('away-bar-compact: one compact row on a wide page');
