'use strict';
// 18+ pastes (12-12, the owner: "18+ and mature should be the same shit"): a paste marked is_nsfw says 18+ (never NSFW)
// and is gated by Shared's one-time 18+ confirmation (ovMarkLabels → ov-labels → ov-gate), not by a screen of its own
// that asked again on every paste.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const read = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');
const pastes = read('public/js/pastes.js');
assert.ok(!/NSFW/.test(pastes.replace(/\/\/[^\n]*/g, '')), 'no NSFW wording on paste pages');
assert.ok(!pastes.includes('nsfw-continue-btn') && !pastes.includes('nsfw-ok-'), 'no screen of its own, no per-paste dismissal');
assert.ok(pastes.includes("ovMarkLabels(container, p, { opened: true })"), 'the paste is marked 18+ for the shared gate');
assert.ok((pastes.match(/title="For adults only">18\+</g) || []).length >= 2, 'the badges say 18+');
assert.ok(read('public/js/app.js').includes("if (item && (item.is_nsfw === true || Number(item.is_nsfw) === 1)) list.push('18+');"), 'is_nsfw is the 18+ label');
assert.ok(!/<\/span> NSFW/.test(read('public/index.html')), 'the new-paste switch says 18+');
assert.ok(read('public/js/content-feed.js').includes("text: '18+' }"), 'the feed\'s badge says 18+');
console.log('pastes-18-plus: 18+ in words, gated once by Shared, no screen of its own');
