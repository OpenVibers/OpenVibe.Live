'use strict';
// The home's link chips keep their icons visible on a light theme (12-15, the owner: "some icons are hard to see"; a scan of
// the sites in Gruvbox Light found GitHub's #e5e7eb at 1.08:1 and the Game's green at 1.46:1 against the cream): each chip
// takes a darker shade on a light page, from the first paint.
//   node test/home-chips-light.test.js
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const css = fs.readFileSync(path.join(__dirname, '../public/css/home-fx.css'), 'utf8');
const lum = (hex) => { const v = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4)); return 0.2126 * v[0] + 0.7152 * v[1] + 0.0722 * v[2]; };
const ratio = (a, b) => { const x = lum(a), y = lum(b); return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05); };
const CREAM = '#fbf1c7';   // Gruvbox Light's page
const core = require('../server/web/critical-css').subset('/css/home-fx.core.css');
const first = typeof core === 'string' ? core : (core && (core.css || core.body || core.text)) || '';
['tools', 'game', 'github', 'discord', 'vibe'].forEach((chip) => {
    const m = new RegExp(`html\\[data-theme-mode="light"\\] \\.hb-${chip} \\{ --c: (#[0-9a-f]{6}); \\}`).exec(css);
    assert.ok(m, `${chip}: a light shade`);
    assert.ok(ratio(m[1], CREAM) >= 4.5, `${chip}: ${m[1]} reads on a light page (${ratio(m[1], CREAM).toFixed(2)}:1)`);
    assert.ok(first.includes(`html[data-theme-mode="light"] .hb-${chip}`), `${chip}: from the first paint`);
});
console.log('home chips: every icon reads on a light page, from the first paint');
