'use strict';
// The look before first paint (openvibe-shared 4.64.0 look-boot, plan L42; the owner, 10-31: seasonal turned off on
// Network was still on, and orange, on Live). theme-loader.js loads with defer here, so the document's head carries
// look-boot: the look this browser last painted on Live (ov_paint), or the one a link from another OpenVibe page just
// carried (?ov_look=), with the display settings. It sits above every stylesheet, and the marker never reaches a page.
const assert = require('assert');
const assets = require('../server/web/assets');
const { BOOT } = require('openvibe-shared/look-boot');

const doc = assets.document('index.html').html;
// Since openvibe-shared 4.576.0 the same code is a small file, theme-first.js, right after the season's sheet and first in
// <head> (server/web/theme-paint.js); with an older openvibe-shared it stays inline.
const pair = require('../server/web/theme-paint').urls();
const boot = pair ? `<script src="${pair.js}"></script>` : BOOT;
const at = doc.indexOf(boot);
assert.ok(at > 0, 'the head carries look-boot');
assert.ok(!pair || !doc.includes(BOOT), 'as a file it is not inline as well');
assert.ok(!doc.includes('<!--ov:look-boot-->'), 'the marker is replaced');
const sheets = [...doc.matchAll(/<link[^>]+rel="stylesheet"[^>]*>/g)].filter((m) => !pair || !m[0].includes(pair.css));
const firstSheet = sheets[0].index;
assert.ok(firstSheet > 0 && at < firstSheet, 'it paints before any stylesheet of the page');
assert.ok(!pair || (doc.indexOf(pair.css) > 0 && doc.indexOf(pair.css) < at), "the season's sheet, which a kept look goes over, comes before it");
assert.ok(at < doc.indexOf('/shared/theme-loader.js'), 'and before the loader');
assert.strictEqual(doc.split(boot).length, 2, 'once');
// A browser from before look-boot (ov_theme only) is painted once from its theme, colours only.
const legacy = doc.slice(at, firstSheet);
assert.match(legacy, /if \(localStorage\.getItem\('ov_paint'\)\) return;/);
assert.match(legacy, /!\/url\|expression\/i\.test/);
// Every route's document keeps it (renderRoute works on the same base).
assert.ok(assets.renderRoute(doc, '/@someone').includes(boot), 'a channel page too');
console.log('look boot: the head paints the kept or carried look before any stylesheet, once, on every route');
