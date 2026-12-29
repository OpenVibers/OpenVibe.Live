'use strict';
// The hero's AI line is styled from the first paint (12-22, the recheck of #1699). With a ready batch the server draws the
// "AI" mark, "new memes in …" and Pause (server/seo/pages.js _homeHero), but the home's blocking subset
// (critical-home.json) named only their hidden states: until the full home.css came, Pause was the browser's grey button
// with a 2 px border, 19 px wide, the box the owner asked to remove, and "AI" was plain grey text.
//   node test/home-hero-ai-line-first-paint.test.js
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const critical = require('../server/web/critical-css');

const root = path.join(__dirname, '..');
const pages = fs.readFileSync(path.join(root, 'server/seo/pages.js'), 'utf8');
// What the server reveals before any script: the AI card, the countdown and Pause.
assert.match(pages, /class="hero-say is-ai"/, 'the server marks the AI card');
assert.match(pages, /<div class="hero-slogan-timer" id="hero-slogan-timer" data-next-at=/, 'the server draws the countdown');
assert.match(pages, /aria-label="Pause hero text" aria-pressed="false"'/, 'the server shows Pause');

const classes = ['hero-say-ai', 'hero-slogan-timer', 'hero-copy-pause'];
const names = (sel) => classes.some((c) => new RegExp(`\\.${c}(?![\\w-])`).test(sel));
const wanted = new Set(JSON.parse(fs.readFileSync(critical.HOME_SELECTORS, 'utf8')).selectors);
const rules = [];
const walk = (nodes) => { for (const n of nodes) { if (n.type === 'rule') rules.push(n); else if (n.type === 'block') walk(n.children); } };
walk(critical.parse(fs.readFileSync(critical.HOME, 'utf8')));

const styling = rules.flatMap((r) => critical.splitSelectors(r.selector)).filter(names);
assert.ok(styling.length >= 8, `home.css styles the AI line (${styling.length} selectors)`);
const missing = styling.filter((s) => !wanted.has(s));
assert.deepEqual(missing, [], 'every home.css selector of the AI mark, the countdown and Pause is in the first paint');

const core = critical.subset('/css/features/home.core.css');
assert.ok(core && core.css.length > 1000, 'the home subset is built');
for (const r of rules.filter((x) => critical.splitSelectors(x.selector).some(names))) {
    assert.ok(core.css.includes(r.text.trim()), 'in the first paint: ' + r.selector.replace(/\s+/g, ' '));
}
// The look itself: a bare 44 px glyph button, not the browser's box.
assert.match(core.css, /\.hero-copy-pause \{[^}]*width: 44px; height: 44px;[^}]*border: 0;[^}]*background: transparent;/,
    'Pause paints as a 44 px glyph button from the first paint');
console.log(`home-hero-ai-line-first-paint: ${styling.length} AI line selectors in the home's first paint`);
