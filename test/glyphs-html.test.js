'use strict';
// Icons drawn on the server (plan L49 step 2, L54 K4: Font Awesome out of Live). Live's own HTML arrives with the
// OpenVibe glyphs already drawn, exactly as ov-glyphs.js draws them, so the first paint has the network's icons; what
// the browser must handle (brands, moving icons, unknown names, icons with content) is left to it.
const assert = require('assert');
const glyphs = require('openvibe-shared/glyphs');
const { render, STYLE } = require('../server/web/glyphs-html');

const one = (html) => render(html);

// A known name becomes its glyph, line and (where it has one) solid, keeping its classes and safe attributes.
const live = one('<i class="fa-solid fa-tower-broadcast" aria-hidden="true"></i>');
assert.ok(live.startsWith('<i class="fa-solid fa-tower-broadcast ovg" data-ovg="live" data-ovg-fa="fa-tower-broadcast" aria-hidden="true"><svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"'), live);
assert.ok(live.includes(glyphs.path('live')), 'the line drawing');
if (glyphs.solid('live')) assert.ok(live.includes('class="has-s"') && live.includes('<g class="ovg-s">'), 'and the solid one');
assert.ok(live.endsWith('</svg></i>'));

// An icon without aria-hidden gets it (it is decoration beside its label).
assert.match(one('<i class="fa-solid fa-house"></i>'), /data-ovg-fa="fa-house" aria-hidden="true">/);

// Left to the browser: brands, moving icons, unknown names, two names, icons already drawn, icons with content.
for (const keep of [
    '<i class="fa-brands fa-discord"></i>',
    '<i class="fa-solid fa-spinner fa-spin"></i>',
    '<i class="fa-solid fa-not-a-glyph-name"></i>',
    '<i class="fa-solid fa-house fa-video"></i>',
    '<i class="fa-solid fa-house ovg" data-ovg="home"></i>',
    '<i class="fa-solid fa-house">x</i>',
    '<i class="fa-solid fa-house" title="Home"></i>',
]) assert.strictEqual(one(keep), keep, keep);

// Idempotent: drawing twice changes nothing.
const page = '<p><i class="fa-solid fa-scissors"></i> Clips</p><p><i class="fa-solid fa-video"></i> VODs</p>';
assert.strictEqual(render(render(page)), render(page));
assert.strictEqual((render(page).match(/ ovg" data-ovg=/g) || []).length, 2);

// OpenVibe's own markup (12-23, Ask 23): <i data-ov-icon="…"> is drawn as ov-glyphs.js's drawNative draws it, so the
// home's five ways to go live and the channel's chat bubble paint with their icons. Its classes stay, then ovg.
const way = one('<i data-ov-icon="window" aria-hidden="true"></i>');
assert.ok(way.startsWith('<i data-ov-icon="window" aria-hidden="true" class="ovg" data-ovg="window"><svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"'), way);
assert.ok(way.includes(glyphs.path('window')) && way.endsWith('</svg></i>'));
const face = one('<i data-ov-icon="members" class="ovg-solid"></i>');
assert.ok(face.startsWith('<i data-ov-icon="members" class="ovg-solid ovg" data-ovg="members" aria-hidden="true"><svg'), face);
// ov-glyphs.js leaves an element alone when data-ovg is its name and it has a child: the server's drawing is kept.
assert.match(require('fs').readFileSync(require('path').join(__dirname, '..', 'node_modules', 'openvibe-shared', 'ov-glyphs.js'), 'utf8'), /if \(el\.dataset\.ovg === g && el\.firstChild\)/);
for (const keep of [
    '<i data-ov-icon="busy"></i>',                       // moving dots: the browser's
    '<i data-ov-icon="not-a-glyph-name"></i>',
    '<i data-ov-icon="live" title="Live now"></i>',      // a title names the icon: the browser makes it an image
    '<i data-ov-icon="live">x</i>',
    '<i data-ov-icon="live" class="ovg" data-ovg="live"></i>',
    '<i data-ov-icon="live" class="fa-solid"></i>',
    '<link rel="icon" type="image/svg+xml" data-ov-icon="live" href="/assets/logo.svg">',
]) assert.strictEqual(one(keep), keep, keep);
assert.strictEqual(render(way), way, 'drawn once');
assert.strictEqual(render(face), face, 'drawn once');

// Text with no icon is returned as it is.
assert.strictEqual(render('<p>no icons</p>'), '<p>no icons</p>');

// The first-paint rules: the size, the optical switch, and the person's icon style (openvibe-shared 4.71.0).
assert.ok(STYLE.includes('.ovg::before,.ovg::after{content:none!important'), 'Font Awesome\'s glyph never shows');
assert.ok(STYLE.includes('html[data-ov-icons=solid]{--ovg-pref:99999px}html[data-ov-icons=line]{--ovg-pref:0px}'), 'the person\'s preference');
assert.ok(STYLE.includes('var(--ovg-pref, var(--ovg-solid-below, 18.4px))'), 'wins over the switch point');
// The weights and sizes are in the first-paint rules, the same as openvibe-shared's glyph look (2026-11-28: a fa-3x
// icon painted at 1em until that sheet arrived, then tripled; Shared #813 moved the rules into the sibling
// ov-glyphs.css, so read both files like Design #582).
{
    const dir = require('path').join(__dirname, '..', 'node_modules', 'openvibe-shared');
    const shared = ['ov-glyphs.js', 'ov-glyphs.css'].map((f) => require('fs').readFileSync(require('path').join(dir, f), 'utf8')).join('\n');
    const rules = shared.match(/\.ovg\.fa-(?:thin|light|solid|\d*x[sl]?|xs|sm|lg|xl)\{[^}]*\}/g) || [];
    assert.ok(rules.length >= 19, `openvibe-shared names the weights and sizes (${rules.length})`);
    rules.forEach((r) => assert.ok(STYLE.includes(r), `first paint has ${r}`));
    const own = shared.match(/\.ovg\.ovg-(?:solid|fill)[^{]*\{[^}]*\}/g) || [];
    assert.ok(own.length >= 3, `openvibe-shared draws ovg-solid and ovg-fill (${own.length})`);
    own.forEach((r) => assert.ok(STYLE.includes(r), `first paint has ${r}`));
}

// assets.rewriteHtml draws them and adds the rules once.
const assets = require('../server/web/assets');
if (typeof assets.rewriteHtml === 'function') {
    const out = assets.rewriteHtml('<html><head><title>t</title></head><body><i class="fa-solid fa-house"></i></body></html>');
    assert.ok(out.includes(' ovg" data-ovg="home"'), 'the page\'s icons are drawn');
    assert.strictEqual((out.match(/id="ov-glyphs-first"/g) || []).length, 1, 'the first-paint rules, once');
    const own = assets.rewriteHtml('<html><head><title>t</title></head><body><i data-ov-icon="live" aria-hidden="true"></i></body></html>');
    assert.ok(own.includes('class="ovg" data-ovg="live"') && own.includes('id="ov-glyphs-first"'), 'a page with only OpenVibe markup gets its rules too');
}

console.log('glyphs-html: known names (fa- and data-ov-icon) drawn on the server (line and solid), the rest left to the browser, idempotent, first-paint rules');
