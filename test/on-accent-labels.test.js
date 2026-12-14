'use strict';
// Words on the theme's accent use the theme's own ink (12-13, Codex's Abyss sweep: Stream chat's "Watch" and "Read" buttons
// were white on Abyss's white accent, 1:1, and 16 more rules drew #fff on var(--accent)). The theme loader derives
// --on-accent for every theme (dark ink on a light accent, white on a dark one); a rule that paints var(--accent) behind its
// words colours them var(--on-accent, #fff), never a fixed white. Every stylesheet Live serves, its pages, and chat.js's
// event card styles.
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const files = [];
const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) { if (!/node_modules|vendor/.test(p)) walk(p); } else if (/\.(css|html)$/.test(e.name)) files.push(p);
    }
};
walk(path.join(root, 'public'));
const rule = /([^{}]*)\{([^{}]*?)\}/gs;
const accentBg = /background(?:-color)?\s*:\s*var\(--(?:accent|ov-accent)\b/i;
const fixedWhite = /(?<![-\w])color\s*:\s*(?:#fff\b|#ffffff\b|white\b)/i;
const bad = [];
for (const f of files) {
    const css = fs.readFileSync(f, 'utf8');
    for (const m of css.matchAll(rule)) if (accentBg.test(m[2]) && fixedWhite.test(m[2])) bad.push(`${path.relative(root, f)}: ${m[1].trim().slice(-60)}`);
}
assert.deepStrictEqual(bad, [], `white words on the accent:\n${bad.join('\n')}`);

const chat = fs.readFileSync(path.join(root, 'public/js/chat.js'), 'utf8');
assert.ok(/\.chat-ev\{--ev:var\(--accent,#3b82f6\);--ev-ink:var\(--on-accent,#fff\);/.test(chat), 'an event card\'s ink follows the theme');
assert.ok(/\.chat-ev-cta\{[^}]*color:var\(--ev-ink,#fff\)/.test(chat), 'its button words use that ink');
assert.ok(/\.chat-ev--live\{--ev-ink:#fff;/.test(chat), 'the red live card keeps white words');
console.log(`on-accent-labels: ${files.length} stylesheets and pages, no white words on the accent; chat event buttons follow the theme`);
