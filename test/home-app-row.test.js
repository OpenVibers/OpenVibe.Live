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
