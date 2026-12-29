/* player-live-captions (M30 step 4): the live player's caption-cue handling — OVCaptions
 * (M25) attaches lazily on the first cue and only when the Shared pin carries it, pushes are
 * clamped, and captions can never throw into playback. */
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'stream-player.js'), 'utf8');
function extract(name) {
    const m = new RegExp(`(?:async )?function ${name}\\(`).exec(src);
    assert.ok(m, `${name}() must exist`);
    let i = m.index + m[0].length;
    for (let parens = 1; parens; i++) { if (src[i] === '(') parens++; else if (src[i] === ')') parens--; }
    i = src.indexOf('{', i);
    for (let depth = 0; i < src.length; i++) {
        if (src[i] === '{') depth++; else if (src[i] === '}') { depth--; if (depth === 0) return src.slice(m.index, i + 1); }
    }
    throw new Error(`unbalanced ${name}`);
}

const container = { id: 'video-container' };
const scriptLoads = [];
const ctx = {
    console, Math, Number, String,
    setTimeout,
    document: {
        getElementById: (id) => (id === 'video-container' ? container : null),
        createElement: () => { const el = { src: '', onload: null, onerror: null }; scriptLoads.push(el); return el; },
        head: { appendChild: (el) => { queueMicrotask(() => { if (el.onload) el.onload(); }); } },
    },
    window: {},
};
vm.createContext(ctx);
vm.runInContext(extract('_ensureCaptionAssets') + '\nlet _captionAssetsPromise = null;\n' + extract('_pushLiveCaption') + '\n' + extract('_renderLiveCaption') + '\nvar player = null;', ctx);
const push = (msg) => vm.runInContext(`_pushLiveCaption(${JSON.stringify(msg)})`, ctx);
const setPlayer = (v) => vm.runInContext(`player = ${v === null ? 'null' : JSON.stringify(v)};`, ctx);

// No player, no text, no OVCaptions: silent no-ops.
push({ text: 'hello' });
setPlayer({});
push({ text: 'hello', t0_ms: 0, t1_ms: 1000 });
assert.strictEqual(vm.runInContext('player._ovCaptions', ctx), undefined, 'no attach without OVCaptions (pre-pin)');
assert.ok(scriptLoads.length >= 1, 'the first cue kicks the lazy asset load');

// With OVCaptions: attaches once to #video-container as live, pushes clamped durations.
const attaches = [];
const pushes = [];
ctx.window.OVPlayerPrefs = {};
ctx.window.OVCaptions = {
    attach(box, opts) { attaches.push([box === container, opts]); return { push: (c) => pushes.push(c), destroy() {} }; },
};
push({ text: 'first words', t0_ms: 0, t1_ms: 3000 });
push({ text: 'second', t0_ms: 3000, t1_ms: 3000 });
push({ text: 'long span', t0_ms: 0, t1_ms: 60000 });
push({ text: '   ', t0_ms: 0, t1_ms: 1000 });
assert.deepEqual(attaches, [[true, { live: true }]], 'attached once, live, to the video container');
assert.deepEqual(pushes.map((c) => [c.text, c.durMs]), [['first words', 3000], ['second', 4000], ['long span', 8000]], 'durations clamped (span, default 4 s, cap 8 s); blank text skipped');

// The words' language (reviews of Live #1711): each cue's verified tag rides on that cue's own card, so a screen
// reader voices Spanish as Spanish and the Japanese line after it as Japanese. The pinned renderer repaints its
// cards from cues it keeps without a tag (it shows the previous cue next to the current one), so a tag on the
// shared caption region retagged the previous, other-language line. No tag or a junk one is lang="" (unknown).
{
    // A stand-in for the pinned renderer's live path: push keeps a copy without `lang`, every paint rebuilds the
    // cards (the previous cue and the current one) untagged and fires the page's MutationObserver.
    const observers = [];
    ctx.MutationObserver = class { constructor(fn) { this.fn = fn; observers.push(this); } observe(node) { this.node = node; } };
    const lines = { children: [] };
    let cues = [];
    const paint = () => {
        lines.children = cues.slice(-2).map((c) => ({ textContent: c.text, lang: undefined }));
        for (const o of observers) if (o.node === lines) o.fn();
    };
    const element = { querySelector: (sel) => (sel === '.ovc-lines' ? lines : null) };
    ctx.window.OVCaptions = { attach() { return { element, push: (c) => { cues.push({ text: String(c.text) }); paint(); }, cues: () => cues, destroy() {} }; } };
    setPlayer({});
    const shown = () => lines.children.map((c) => [c.textContent, c.lang]);
    push({ text: 'Hola a todos', t0_ms: 0, t1_ms: 2000, lang: 'es' });
    assert.deepEqual(shown(), [['Hola a todos', 'es']], 'the first card carries its language');
    push({ text: 'こんにちは', t0_ms: 2000, t1_ms: 4000, lang: 'JA' });
    assert.deepEqual(shown(), [['Hola a todos', 'es'], ['こんにちは', 'ja']], 'mixed languages: the previous Spanish line stays Spanish next to the Japanese one');
    push({ text: 'no tag at all', t0_ms: 4000, t1_ms: 6000 });
    assert.deepEqual(shown(), [['こんにちは', 'ja'], ['no tag at all', '']], 'an untagged cue is unknown and does not retag the Japanese line');
    push({ text: 'junk tag', t0_ms: 6000, t1_ms: 8000, lang: 'x"><img' });
    assert.deepEqual(shown(), [['no tag at all', ''], ['junk tag', '']], 'a junk tag is unknown');
    push({ text: 'ok', t0_ms: 8000, t1_ms: 9000, lang: 'pt-BR' });
    push({ text: 'ok', t0_ms: 9000, t1_ms: 10000, lang: 'en' });
    assert.deepEqual(shown(), [['ok', ''], ['ok', '']], 'one text in two languages cannot be told apart: unknown, never a guess');
    paint();
    assert.deepEqual(shown(), [['ok', ''], ['ok', '']], 'a later repaint is tagged again');
    assert.strictEqual(observers.length, 1, 'one observer per caption control');
}

console.log('player-live-captions: pre-pin no-op, lazy live attach once, clamped pushes, blank skipped, each cue\'s language on its own card');
