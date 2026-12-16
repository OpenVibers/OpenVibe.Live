'use strict';
// The DMCA, Terms and Privacy pages' links read on their cards (12-16, Codex's UI note #1359: --accent measured 4.09:1 on
// the DMCA contact card, and one link fell back to the browser's blue at 2.07:1). Every link is --accent-l, at 4.5:1 or
// better on the page and on its cards.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const lum = (h) => { const c = h.replace('#', ''); const f = (v) => { const x = parseInt(v, 16) / 255; return x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4; }; return 0.2126 * f(c.slice(0, 2)) + 0.7152 * f(c.slice(2, 4)) + 0.0722 * f(c.slice(4, 6)); };
const ratio = (a, b) => { const x = lum(a), y = lum(b); return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05); };
for (const page of ['dmca', 'tos', 'privacy']) {
    const html = fs.readFileSync(path.join(__dirname, '..', 'public', `${page}.html`), 'utf8');
    const v = (name) => (new RegExp(`--${name}:\\s*(#[0-9a-f]{6})`, 'i').exec(html) || [])[1];
    assert.ok(/\n\s+a \{ color: var\(--accent-l\);/.test(html), `${page}: every link has the light accent`);
    assert.ok(!/a \{ color: var\(--accent\);/.test(html) && !/a \{ color: var\(--accent\); text-decoration/.test(html), `${page}: no link keeps the dark accent`);
    for (const bg of ['bg', 'surface']) assert.ok(ratio(v('accent-l'), v(bg)) >= 4.5, `${page}: links on --${bg} ${ratio(v('accent-l'), v(bg)).toFixed(2)}:1`);
}
console.log('legal-links-contrast: every link on the legal pages reads at 4.5:1 or better');
