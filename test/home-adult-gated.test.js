'use strict';
// 18+ shown and gated (12-12, the owner: "It should show 18+ streams on homepage and elsewhere btw just blur thumbnail
// if user hasn't confirmed they are 18 before and have a one time confirmation upon opening something 18+ which saves
// to your account and local device … modular and reusable"): Live lists 18+ streams like any other; their cards and
// the player carry the 18+ label (the older Mature switch too); Shared's ov-gate.js (4.418.0, through ov-labels) blurs
// them and asks once; Live keeps no prompt, count or blur of its own, only the first-paint blur until ov-gate runs.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const root = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');

// The server lists them, and says nothing about leaving any out.
const routes = read('server/streaming/routes.js');
assert.ok(!/labels\.includes\('18\+'\)\)/.test(routes.slice(routes.indexOf('const withMediaNow'), routes.indexOf('const withMediaNow') + 600)), 'no 18+ filter on the stream list');
assert.ok(!/left_out|leftOutAdult/.test(routes), 'no "left out" count');
const home = read('server/home/routes.js');
assert.ok(!/NOT \(s\.content_labels->'labels' @> '\["18\+"\]'::jsonb\)/.test(home), 'the digest names 18+ streamers too');

// The page: no "left out" line, no card blur or prompt of Live's own.
assert.ok(!read('public/fragments/home.html').includes('live-left-out'));
const appHome = read('public/js/app-home.js');
assert.ok(!/_homeLeftOut|stream-card-nsfw-blur|class="stream-card-nsfw"/.test(appHome), 'the gate draws the cover and the badge');
const channel = read('public/js/app-channel.js');
assert.ok(!/nsfw-ok-stream-|stream-nsfw-gate-overlay'\)|I'm 18\+ - Continue/.test(channel), 'no per-tab prompt of our own');

// The label: content labels, and the older Mature switch as 18+.
const app = read('public/js/app.js');
const start = app.indexOf('const OV_LABEL_NAMES');
const end = app.indexOf('/** The chips, in words');
const ctx = { esc: (s) => String(s), currentUser: null, localStorage: { getItem: () => null }, document: { documentElement: { classList: { add() {} } } }, JSON };
vm.createContext(ctx);
vm.runInContext(app.slice(app.indexOf('// A device that confirmed 18+ before'), end) + '\nthis.ovLabelsAttr = ovLabelsAttr;', ctx);
void start;
assert.strictEqual(ctx.ovLabelsAttr({ username: 'sam', content_labels: { labels: ['18+'] } }), ' data-ov-labels="18+" data-ov-labels-all="18+" data-ov-labels-owner="@sam"');
assert.strictEqual(ctx.ovLabelsAttr({ username: 'sam', is_nsfw: 1 }), ' data-ov-labels="18+" data-ov-labels-all="18+" data-ov-labels-owner="@sam"', 'Mature is 18+');
assert.strictEqual(ctx.ovLabelsAttr({ username: 'sam', is_nsfw: true, content_labels: '{"labels":["nudity","18+"]}' }), ' data-ov-labels="nudity,18+" data-ov-labels-all="nudity,18+" data-ov-labels-owner="@sam"', 'never twice');
assert.strictEqual(ctx.ovLabelsAttr({ username: 'sam' }), '');

// The first paint: blurred on a device that has not confirmed, until ov-gate owns it.
assert.match(read('public/css/style.css'), /html:not\(\.ov-adult-ok\) \[data-ov-labels\*="18\+"\]:not\(\[data-ov-gate-state="open"\]\) \[data-ov-labels-media\] > :not\(\.ov-gate-cover\) \{ filter: blur\(24px\)/);
assert.match(app, /if \(g && g\.adult\) document\.documentElement\.classList\.add\('ov-adult-ok'\)/);

// The gate itself comes with openvibe-shared 4.418.0 or later.
const pin = JSON.parse(read('package.json')).dependencies['openvibe-shared'];
const v = (/v(\d+)\.(\d+)\.(\d+)/.exec(pin) || []).slice(1).map(Number);
assert.ok(v.length === 3 && (v[0] > 4 || (v[0] === 4 && v[1] >= 418)), `openvibe-shared ${pin} has ov-gate (4.418.0 or later)`);
console.log('home-adult-gated: 18+ listed, labelled (Mature too), gated by Shared, blurred at first paint, no prompt or count of our own');
