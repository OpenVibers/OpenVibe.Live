/**
 * The home page's row of OpenVibe apps (12-21, the owner: "take on the app style view that all the other domains have"): in the
 * page the server sends, so every link works before any script; the same row for someone who arrives from another page; and none
 * of the five tiles or the line of site names left behind.
 *
 *   node test/home-app-row.test.js
 */
'use strict';
require('./helpers/no-db-guard.js');
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const row = require('../server/web/home-app-row');
const assets = require('../server/web/assets');

const html = row.row();
const names = [...html.matchAll(/ov-row-name[^>]*>([^<]+)</g)].map((m) => m[1]);
assert.deepStrictEqual(names.slice(0, 4), ['Chat', 'Games', 'Tools', 'Build &amp; Mod'], 'what the tiles opened comes first');
for (const n of ['GitHub', 'Discord', 'All apps', 'Video', 'Community']) assert.ok(names.includes(n), `${n} is in the row`);
assert.strictEqual(new Set(names).size, names.length, 'no app is there twice');
assert.ok(!names.includes('Live'), 'the site you are on is not an app to open');
const links = [...html.matchAll(/<a\b[^>]*\bhref="([^"]+)"/g)].map((m) => m[1]);
assert.ok(links.length >= 12 && links.every((u) => /^(https:\/\/|\/)/.test(u)), 'each one is a real link');
assert.ok(links.includes('/documentation'), 'Build & Mod opens the open API');

// Every icon reads on a light page too (12-15, the owner: "some icons are hard to see"). A tile brings its own ground, so its
// drawing is measured against that; an app icon has its own shades for a light page, measured against both ends of its ground.
const lum = (rgb) => { const v = rgb.map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4)); return 0.2126 * v[0] + 0.7152 * v[1] + 0.0722 * v[2]; };
const hex = (c) => [1, 3, 5].map((i) => parseInt(c.slice(i, i + 2), 16) / 255);
const hsl = (h, s, l) => [0, 8, 4].map((n) => { const k = (n + h / 30) % 12; return l - s * Math.min(l, 1 - l) * Math.max(-1, Math.min(k - 3, 9 - k, 1)); });
const ratio = (a, b) => { const x = lum(a), y = lum(b); return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05); };
const icons = fs.readFileSync(path.join(require('openvibe-shared/files').dir, 'ov-icons.css'), 'utf8');
const shade = (rule, prop) => {
    const css = icons.split('\n').find((l) => l.startsWith(`:root[data-theme-mode="light"] ${rule}{`));
    assert.ok(css, `${rule} has a light shade`);
    return [...css.slice(css.indexOf(prop)).matchAll(/hsl\(var\(--ova-h\) (\d+)% (\d+)%\)/g)].map((m) => [m[1] / 100, m[2] / 100]);
};
const [ink] = shade('.ov-appicon>.ov-icon', 'color:'), ground = shade('.ov-appicon', 'linear-gradient').slice(0, 2);
assert.strictEqual(ground.length, 2, 'the app icon\'s light ground has two ends');
let measured = 0;
for (const a of html.split('<a ').slice(1)) {
    const name = (/ov-row-name[^>]*>([^<]+)</.exec(a) || [])[1];
    const hue = /class="ov-appicon[^>]*--ova-h:(\d+)/.exec(a), tile = /--row-color:(#[0-9a-f]{6});--row-ink:(#[0-9a-f]{6})/.exec(a);
    assert.ok(hue || tile, `${name}: a drawing with its own ground`);
    const pairs = hue ? ground.map((g) => [hsl(+hue[1], ...ink), hsl(+hue[1], ...g)]) : [[hex(tile[2]), hex(tile[1])]];
    for (const [front, back] of pairs) assert.ok(ratio(front, back) >= 3, `${name}: its icon reads on a light page (${ratio(front, back).toFixed(2)}:1)`);
    measured += 1;
}
assert.strictEqual(measured, names.length, 'every app in the row was measured');

const page = assets.fragment('home');
assert.ok(page.includes('data-filled>' + html.slice(0, 60)), 'the server draws the row into the home page');
assert.ok(!/hero-net|hero-links|hb-(tools|game|vibe|github|discord)/.test(page), 'the old line and tiles are gone');

let sent = null, head = {};
row.serve({}, { set: (k, v) => { head[k] = v; }, type() { return this; }, send: (b) => { sent = b; } });
assert.strictEqual(sent, html, 'someone who comes from another page gets the same row');
assert.match(head['Cache-Control'], /^public, max-age=/);
const js = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'app-home.js'), 'utf8');
assert.ok(js.includes("fetch('/fragments/home-app-row.html')") && js.includes('window.OVAppRow?.mount('), 'and the page mounts it');
const f = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'public', 'features.json'), 'utf8')).features.home;
// Its styles come inside the home page's one first-paint file; the two full files follow without holding the page up.
const first = require('../server/web/critical-css').subset('/css/features/home.core.css').css;
for (const [a, sel] of [['/shared/ov-app-row.css', '.ov-row-tile'], ['/shared/ov-icons.css', '.ov-appicon']]) {
    assert.ok(first.includes(sel), `${sel} is styled in the first paint`);
    assert.ok(f.css.includes(a) && f.deferCss.includes(a), `${a} follows without blocking`);
}
assert.ok(f.js.includes('/shared/ov-app-row.js'));
console.log(`home-app-row: ${names.length} apps, in the page and by request`);
