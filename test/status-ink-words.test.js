'use strict';
// Words in a status colour wear the theme's ink, not its fill (12-13, Codex's Bright and Gruvbox Light sweeps: green
// "done"/"up" and red "failed"/"error" words in --success/--danger, the colours made for fills and dots, read 2.1:1 to
// 3.5:1 on light pages). Every theme sets --success-text, --danger-text and --warning-text to read at 4.5:1 on its page
// and cards (openvibe-shared 4.433.0 did the same in the shared components). A rule that colours words takes the ink and
// keeps the fill as its fallback: var(--success-text, var(--success, #…)). Borders, backgrounds and dots keep the fill.
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const files = [];
const walk = (dir) => {
    if (!fs.existsSync(dir)) return;
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        if (e.name.startsWith('.') || /^(node_modules|vendor|coverage|dist|build)$/.test(e.name)) continue;
        const p = path.join(dir, e.name);
        if (e.isDirectory()) walk(p); else if (/\.(css|js|mjs|html)$/.test(e.name) && !/\.min\.|\.test\./.test(e.name)) files.push(p);
    }
};
for (const d of ['public', 'server', 'src', 'apps', 'views']) walk(path.join(root, d));
const fill = /(?<![-\w])color:\s*var\(--(success|danger|warning|error)(?=[,)])/g;
const bad = [];
for (const f of files) {
    const src = fs.readFileSync(f, 'utf8');
    for (const m of src.matchAll(fill)) bad.push(`${path.relative(root, f)}: …${src.slice(Math.max(0, m.index - 50), m.index + 40).replace(/\s+/g, ' ')}`);
}
assert.deepStrictEqual(bad, [], `words in a status fill colour:\n${bad.slice(0, 20).join('\n')}`);
console.log(`status ink words: ${files.length} files colour no words in a status fill`);
