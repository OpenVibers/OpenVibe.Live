'use strict';
/**
 * People's name colours in Live's chat read at 4.5:1 on the surface they are shown on (12-10, UI note #443: on light
 * chat surfaces #8155e4 was 4.14:1, #8d6e44 4.05:1, #4c7f98 3.76:1: the old rule judged brightness against pure white).
 * ensureReadableColor (run as written) is checked for:
 *   - the colours Codex measured, on white and on light chat surfaces: 4.5:1 or more, and their hue kept;
 *   - dark colours on dark surfaces (the chat, the fullscreen overlay): lightened to 4.5:1;
 *   - a colour that already reads is left as it is; a colour it cannot parse is returned untouched (never refused);
 *   - the chat's own surface is read from the list's background (a transparent list: its first painted ancestor);
 *   - the fullscreen overlay is judged on its own dark surface in every theme.
 *
 *   node test/chat-name-contrast.test.js
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'chat.js'), 'utf8');
const from = src.indexOf('const _readableNames = new Map();');
const fnAt = src.indexOf('function ensureReadableColor(hex, surface) {');
const code = src.slice(from, src.indexOf('\n}\n', fnAt) + 3);
assert.ok(from > 0 && fnAt > from, 'found the readable-name block');
assert.match(src, /function buildFullscreenChatEntry\(msg\) \{[\s\S]{0,400}nameColor = ensureReadableColor\(nameColor, \[12, 15, 24\]\);/, 'the fullscreen overlay is judged on its own dark surface');

function load({ light = true, dom = null } = {}) {
    const ctx = {
        Map, Math, Date, String, Number, parseInt, parseFloat,
        _chatLightTheme: () => light,
        document: dom || { getElementById: () => null },
        getComputedStyle: (el) => ({ backgroundColor: el._bg }),
    };
    vm.createContext(ctx);
    vm.runInContext(`${code}\nthis.fix = ensureReadableColor; this.rgb = _rgbOfCss; this.ratio = _contrastRatio;`, ctx);
    return ctx;
}
const c = load();
const ratioOn = (hex, bg) => c.ratio(c.rgb(hex).slice(0, 3), bg);

// Codex's colours on white and on light chat surfaces
const lightSurfaces = [[255, 255, 255], [248, 250, 252], [241, 243, 247], [236, 239, 244]];
for (const hex of ['#8155e4', '#8d6e44', '#4c7f98', '#f8e71c', '#7ed321', '#ff9ff3', '#00ffff']) {
    for (const bg of lightSurfaces) {
        const out = c.fix(hex, bg);
        const r = ratioOn(out, bg);
        assert.ok(r >= 4.5, `${hex} on rgb(${bg}) → ${out} is ${r.toFixed(2)}:1`);
        const [a, b2, d] = c.rgb(hex), [x, y, z] = c.rgb(out);
        // darkening toward black keeps the channels' order (the hue family)
        assert.ok((a >= b2) === (x >= y) || Math.abs(a - b2) < 3, `${hex} keeps its hue (${out})`);
        assert.ok((b2 >= d) === (y >= z) || Math.abs(b2 - d) < 3, `${hex} keeps its hue (${out})`);
    }
}
// dark colours on dark surfaces: the chat and the fullscreen overlay
for (const hex of ['#1e3a8a', '#5b21b6', '#7f1d1d', '#333333', '#0000ff']) {
    for (const bg of [[16, 20, 29], [12, 15, 24]]) {
        const out = c.fix(hex, bg);
        assert.ok(ratioOn(out, bg) >= 4.5, `${hex} on dark rgb(${bg}) → ${out}`);
    }
}
// already readable: unchanged; the least change otherwise (not black)
assert.strictEqual(c.fix('#1d4ed8', [255, 255, 255]), '#1d4ed8', 'a colour that reads stays');
assert.strictEqual(c.fix('#fbbf24', [16, 20, 29]), '#fbbf24', 'a colour that reads on dark stays');
const v = c.fix('#8155e4', [255, 255, 255]);
assert.ok(ratioOn(v, [255, 255, 255]) < 5.2, `#8155e4 is darkened only as much as needed (${v})`);
// never refused: what it cannot read comes back as it was
assert.strictEqual(c.fix('var(--accent)', [255, 255, 255]), 'var(--accent)');
assert.strictEqual(c.fix('hsl(270 70% 60%)', [255, 255, 255]), 'hsl(270 70% 60%)');
// short and long hex, rgb()
assert.ok(ratioOn(c.fix('#ff0', [255, 255, 255]), [255, 255, 255]) >= 4.5);
assert.ok(ratioOn(c.fix('rgb(129, 85, 228)', [255, 255, 255]), [255, 255, 255]) >= 4.5);

// the chat's own surface: a transparent list takes its first painted ancestor
const parent = { nodeType: 1, _bg: 'rgb(241, 243, 247)', parentElement: null };
const list = { nodeType: 1, isConnected: true, _bg: 'rgba(0, 0, 0, 0)', parentElement: parent, getClientRects: () => [{}] };
const d = load({ dom: { getElementById: (id) => (id === 'chat-messages' ? list : null) } });
const out = d.fix('#4c7f98');
assert.ok(d.ratio(d.rgb(out).slice(0, 3), [241, 243, 247]) >= 4.5, `judged on the list's painted ancestor (${out})`);
// 12-13 (note #443 again): a hidden list first in the order (the live chat's, on an offline channel page) is passed over
// for the one on screen, the Cloud surface #e8eef8 where #8155e4 was 4.14:1 and #4c7f98 3.76:1
const white = { nodeType: 1, _bg: 'rgb(255, 255, 255)', parentElement: null };
const hidden = { nodeType: 1, isConnected: true, _bg: 'rgba(0, 0, 0, 0)', parentElement: white, getClientRects: () => [] };
const cloud = { nodeType: 1, isConnected: true, _bg: 'rgb(232, 238, 248)', parentElement: white, getClientRects: () => [{}] };
const two = load({ dom: { getElementById: (id) => (id === 'chat-messages' ? hidden : id === 'offline-chat-messages' ? cloud : null) } });
for (const hex of ['#8155e4', '#4c7f98', '#8d6e44']) {
    const fixed = two.fix(hex);
    assert.ok(two.ratio(two.rgb(fixed).slice(0, 3), [232, 238, 248]) >= 4.5, `${hex} judged on the visible Cloud surface (${fixed})`);
}
// no chat on the page: white in a light theme, the dark chat in a dark one
const none = load({ light: false });
assert.ok(none.ratio(none.rgb(none.fix('#1e3a8a')).slice(0, 3), [16, 20, 29]) >= 4.5, 'a dark theme without a list: the dark default');

console.log('chat-name-contrast: every name colour reads at 4.5:1 on its own surface, hue kept, never refused: passed');
