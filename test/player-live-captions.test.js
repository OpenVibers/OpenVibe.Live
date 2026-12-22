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

// The words' language (review of Live #1711): the server's verified tag reaches the caption region, so a
// screen reader voices Spanish, Japanese or Arabic in that language, not the page's English. No tag or a
// junk one is lang="" (unknown), never the previous cue's language.
{
    const lines = { attrs: {}, setAttribute(k, v) { this.attrs[k] = String(v); } };
    const element = { querySelector: (sel) => (sel === '.ovc-lines' ? lines : null) };
    const tagged = [];
    ctx.window.OVCaptions = { attach() { return { element, push: (c) => tagged.push(c), destroy() {} }; } };
    setPlayer({});
    const seen = [];
    for (const lang of ['es', 'ja', 'AR', 'pt-br', undefined, 'x"><img', 'es']) {
        push({ text: 'words', t0_ms: 0, t1_ms: 2000, ...(lang === undefined ? {} : { lang }) });
        seen.push(lines.attrs.lang);
    }
    assert.deepEqual(seen, ['es', 'ja', 'ar', 'pt-br', '', '', 'es'], 'the caption region carries each cue\'s verified language, unknown otherwise');
    assert.deepEqual(tagged.map((c) => c.lang), ['es', 'ja', 'ar', 'pt-br', undefined, undefined, 'es'], 'the renderer is handed the same tag');
}

console.log('player-live-captions: pre-pin no-op, lazy live attach once, clamped pushes, blank skipped, cue language on the caption region');
