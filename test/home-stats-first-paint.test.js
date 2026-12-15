'use strict';
// The home's stats keep their height from the first paint (12-15; real-user numbers: the hero's words and everything
// under them moved as the stats grew 120 -> 188 px at 1280+, 204 -> 254 / 284 on tablets and 256 -> 356 on a phone). The
// heights were measured and written on 12-12 as `#page-home .hero-stats` rules, but the home's first-paint subset
// (critical-home.json) named only `#page-home .hero .hero-stats`, so they waited for the full home.css. The subset now
// carries every one of them, in order, inside their media blocks.
//   node test/home-stats-first-paint.test.js
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const list = JSON.parse(fs.readFileSync(path.join(__dirname, '../public/css/critical-home.json'), 'utf8'));
assert.ok(list.selectors.includes('#page-home .hero-stats'), 'the first paint names the rules that keep the height');
const critical = require('../server/web/critical-css');
const out = critical.subset('/css/features/home.core.css');
const css = typeof out === 'string' ? out : (out && (out.css || out.body || out.text)) || '';
assert.ok(css.length > 1000, 'the subset is built');
const full = fs.readFileSync(path.join(__dirname, '../public/css/features/home.css'), 'utf8');
const want = full.match(/#page-home \.hero-stats \{ min-height: \d+px; \}/g) || [];
const got = css.match(/#page-home \.hero-stats \{ min-height: \d+px; \}/g) || [];
assert.ok(want.length >= 8, `home.css keeps a height per width (${want.length})`);
assert.deepEqual(got, want, 'every height is in the first paint, in the same order');
for (const [q, h] of [['(min-width: 1280px)', 188], ['(min-width: 1024px) and (max-width: 1279px)', 254], ['(min-width: 700px) and (max-width: 1023px)', 284]]) {
    assert.ok(new RegExp(`@media ${q.replace(/[()]/g, '\\$&')} \\{\\s*#page-home \\.hero-stats \\{ min-height: ${h}px; \\}`).test(css), `${q}: ${h} px from the first paint`);
}
console.log(`home-stats-first-paint: ${got.length} stats heights in the home's first paint`);
