'use strict';
// The home page's endless decorations are drawn by the graphics chip: they change transform, opacity or filter and nothing
// else. One growing box-shadow is enough to restyle and repaint the page sixty times a second for as long as it is open:
// on 2026-12-22 a phone (4x slower CPU) spent 85 % of its main thread on a home page nobody touched, off-screen dots
// included. Here, by reading home.css: an endless animation uses only those three.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const css = fs.readFileSync(path.join(__dirname, '..', 'public/css/features/home.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
const CHIP = new Set(['transform', 'opacity', 'filter', 'translate', 'scale', 'rotate', 'animation-timing-function']);
// Only while a Star of the week is on the card, and paused off screen (theme-loader's offscreenLoops).
const KNOWN = { starSweep: 'a registered angle: the border turns in its own shape', starSheen: 'the Watch button\'s sheen' };
const frames = {};
for (const [, name, body] of css.matchAll(/@keyframes ([\w-]+)\s*\{((?:[^{}]*\{[^{}]*\})*)/g)) frames[name] = [...new Set([...body.matchAll(/(?:^|[;{\s])(--[\w-]+|[a-z-]+)\s*:/g)].map((m) => m[1]))];
let endless = 0;
for (const [, sel, body] of css.matchAll(/([^{}]+)\{([^{}]*animation:[^{};]*infinite[^{}]*)\}/g)) {
    for (const name of (/animation:([^;]*)/.exec(body)[1].match(/[\w-]+/g) || []).filter((n) => frames[n])) {
        endless += 1;
        if (KNOWN[name]) continue;
        const costly = frames[name].filter((p) => !CHIP.has(p));
        assert.deepStrictEqual(costly, [], `${sel.trim().split('\n').pop()} runs ${name} for ever, which changes ${costly.join(', ')}: draw it with transform and opacity (a pseudo-element that grows and fades)`);
    }
}
assert.ok(endless >= 4, `the endless animations were found (${endless})`);
// Pictures at the size they are shown, and the whole one once when that size does not come.
const home = fs.readFileSync(path.join(__dirname, '..', 'public/js/app-home.js'), 'utf8');
assert.match(home, /: ovImgW\(avatar, 96\);/, "a fact's face");
assert.match(home, /img\.src = ovImgW\(s\.avatar_url, 160\)/, "a recent streamer's face");
const fn = new Function('ovImgW', `${/function _wholeOnce\(img, url\) \{[\s\S]*?\n\}/.exec(home)[0]} return _wholeOnce;`)((u, w) => (/media\/o\//.test(u) ? `${u}?w=${w}` : u));
const img = { dataset: {}, src: 'https://openvibe.media/o/med_1?w=96' };
assert.strictEqual(fn(img, 'https://openvibe.media/o/med_1'), true); assert.strictEqual(img.src, 'https://openvibe.media/o/med_1');
assert.strictEqual(fn(img, 'https://openvibe.media/o/med_1'), false, 'once');
assert.strictEqual(fn({ dataset: {} }, 'https://example.com/a.png'), false, 'another host has one size');
console.log(`home-endless-motion: ${endless} endless animations, none that restyles the page; faces at their shown size`);
