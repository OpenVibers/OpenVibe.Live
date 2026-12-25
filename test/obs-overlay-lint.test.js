'use strict';
// The overlay lint (OpenVibe.Design scripts/overlay-lint.js, plan 288) on Live's own /obs/scene and /obs/alerts, in
// every built-in theme. Each text part the lint names is read from the page's own CSS in the colours the page really
// paints (theme-loader's table, which the page applies by ?theme=) over its backgrounds. A see-through bottom sits on a
// stream nobody knows, so it is laid over the lint's stand-in frames (black, white, grey, a green field, a bright sky)
// and the weakest frame counts: 4.5:1, or 3:1 for large text. Then the motion budget: a loop takes 4 s or more and
// moves only transform and opacity, a one-shot settles in time, and the network's Off switch stills the page.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { BUILTIN_THEMES, contrast } = require('openvibe-shared/builtin-themes');
const { parseColor } = require('openvibe-shared/tokens');

const ROOT = path.join(__dirname, '..');
const loaderSrc = fs.readFileSync(require.resolve('openvibe-shared/theme-loader'), 'utf8');
const table = loaderSrc.slice(loaderSrc.indexOf('// THEMES:BEGIN'), loaderSrc.indexOf('const SEASONS'));
const THEMES = vm.runInNewContext(`${table}; THEMES`);

// The lint's synthetic scene and budgets (Design server/overlays/lint.js).
const FRAMES = { black: '#000000', white: '#ffffff', grey: '#808080', grass: '#3a7d2c', sky: '#7ec8f0' };
const SETTLE = { scene: 2500, alert: 2000 };
// The text parts the lint reads on these pages (Design scripts/overlay-lint.js PARTS); the heading is gradient text,
// read by eye.
const PARTS = {
    scene: [
        { label: 'the line under the heading', text: '.sc-sub', on: ['body'] },
        { label: 'the name pill', text: 'body', on: ['.sc-who', 'body'] },
        { label: 'the countdown', text: 'body', on: ['.sc-chip', 'body'] },
        { label: 'the footer', text: '.sc-foot', on: ['body'] },
    ],
    alert: [
        { label: 'what happened', text: '.al-what', on: ['.al', 'body'] },
        { label: 'the amount in it', text: '.al-what em', on: ['.al', 'body'] },
        { label: 'the message', text: '.al-msg', on: ['.al', 'body'] },
        { label: 'the name', text: 'body', on: ['.al', 'body'] },
    ],
};

/** The page's <style>: rules as { sels, decls } (a @media or @keyframes block is kept apart). */
function sheet(file) {
    const html = fs.readFileSync(path.join(ROOT, 'public/obs', file), 'utf8');
    const css = /<style>([\s\S]*?)<\/style>/.exec(html)[1].replace(/\/\*[\s\S]*?\*\//g, '');
    const rules = [], keyframes = {};
    for (const m of css.matchAll(/([^{}]+)\{([^{}]*(?:\{[^{}]*\}[^{}]*)*)\}/g)) {
        const prelude = m[1].trim(), body = m[2];
        const kf = /^@keyframes\s+([\w-]+)/.exec(prelude);
        if (kf) { keyframes[kf[1]] = [...body.matchAll(/([a-z-]+)\s*:/g)].map((x) => x[1]); continue; }
        if (prelude.startsWith('@')) continue;
        const decls = body.split(';').map((d) => d.split(/:(.*)/s)).filter((d) => d.length > 1).map(([p, v]) => [p.trim(), v.replace(/!important/, '').trim()]);
        rules.push({ sels: prelude.split(',').map((s) => s.trim()), decls });
    }
    return { rules, keyframes, css };
}
const last = (s, sel, props) => {
    let out = null;
    for (const r of s.rules) if (r.sels.includes(sel)) for (const [p, v] of r.decls) if (props.includes(p)) out = v;
    return out;
};
function colour(v, vars) {
    v = String(v || '').trim();
    const ref = /^var\(\s*(--[\w-]+)\s*(?:,([\s\S]*))?\)$/.exec(v);
    if (ref) return colour(vars[ref[1]] != null ? vars[ref[1]] : ref[2], vars);
    if (v === 'transparent') return { r: 0, g: 0, b: 0, a: 0 };
    const mix = /^color-mix\(in srgb,\s*(.+?)\s+([\d.]+)%,\s*transparent\)$/.exec(v);
    if (mix) { const c = colour(mix[1], vars); return { ...c, a: c.a * mix[2] / 100 }; }
    const c = parseColor(v);
    assert.ok(c, `a colour the test can read: ${v}`);
    return c;
}
const over = (top, under) => ['r', 'g', 'b'].map((k, i) => top[k] * top.a + (Array.isArray(under) ? under[i] : under[k]) * (1 - top.a));

function contrastOf(s, part, vars) {
    const fg = colour(last(s, part.text, ['color']), vars);
    const layers = [];
    for (const sel of part.on) {
        const bg = last(s, sel, ['background', 'background-color']);
        if (bg == null) continue;
        assert.doesNotMatch(bg, /gradient|url\(/, `${part.label} sits on one colour`);
        const c = colour(bg, vars);
        layers.push(c);
        if (c.a >= 1) break;
    }
    const solid = layers.length && layers[layers.length - 1].a >= 1;
    const grounds = solid ? [['the page', null]] : Object.entries(FRAMES).map(([id, hex]) => [id, parseColor(hex)]);
    let low = Infinity, on = null;
    for (const [id, frame] of grounds) {
        let under = frame ? [frame.r, frame.g, frame.b] : null;
        for (const l of layers.slice().reverse()) under = under ? over(l, under) : [l.r, l.g, l.b];
        const r = contrast(over(fg, under), under);
        if (r < low) { low = r; on = id; }
    }
    return { ratio: low, on };
}

const PAGES = { scene: sheet('scene.html'), alert: sheet('alerts.html') };

// ── Every built-in theme is one the pages can paint ──
assert.ok(BUILTIN_THEMES.length >= 40, 'the network\'s built-in themes');
for (const t of BUILTIN_THEMES) assert.ok(THEMES[t.id], `theme-loader paints ${t.id}`);

// ── Contrast, in every built-in theme ──
const failures = [];
for (const t of BUILTIN_THEMES) {
    for (const [kind, s] of Object.entries(PAGES)) {
        // The page's own variables (--o, --v) under the theme's.
        const vars = { ...Object.fromEntries(last(s, 'body', ['--o']) ? [['--o', last(s, 'body', ['--o'])], ['--v', last(s, 'body', ['--v'])]] : []), ...THEMES[t.id] };
        for (const part of PARTS[kind]) {
            const { ratio, on } = contrastOf(s, part, vars);
            if (ratio < (part.large ? 3 : 4.5)) failures.push(`${t.id} ${kind}: ${part.label} ${ratio.toFixed(2)}:1 on ${on}`);
        }
    }
}
assert.deepStrictEqual(failures, [], 'every text part reads in every built-in theme');

// The case that started it: Paper's amount over a black frame (4.2:1 on the old 88 % card).
const paperAmount = contrastOf(PAGES.alert, PARTS.alert[1], THEMES.paper);
assert.ok(paperAmount.ratio >= 4.5, `Paper's alert amount reads (${paperAmount.ratio.toFixed(2)}:1 on ${paperAmount.on})`);
assert.match(last(PAGES.alert, 'body', ['background']), /transparent/, 'the alerts still sit on the stream');
assert.match(last(PAGES.scene, '.sc-h', ['background']), /gradient/, 'the scene heading is gradient text (read by eye)');

// ── Motion budget ──
const ms = (x) => (/ms$/.test(x) ? parseFloat(x) : parseFloat(x) * 1000);
for (const [kind, s] of Object.entries(PAGES)) {
    let longest = 0, latest = 0;
    for (const r of s.rules) for (const [p, v] of r.decls) {
        if (p === 'animation-delay') latest = Math.max(latest, ms(v));
        if (p !== 'animation') continue;
        const times = [...v.matchAll(/var\(--ov-dur-\d+,\s*([\d.]+m?s)\)|(?:^|\s)([\d.]+m?s)/g)].map((m) => ms(m[1] || m[2]));
        const name = v.split(/\s+/)[0];
        assert.ok(s.keyframes[name], `${kind}: ${name} is in the page`);
        if (/infinite/.test(v)) {
            assert.ok(times[0] >= 4000, `${kind}: the ${name} loop takes 4 s or more`);
            for (const prop of s.keyframes[name]) assert.match(prop, /^(transform|opacity)$/, `${kind}: the ${name} loop only moves transform and opacity`);
        } else longest = Math.max(longest, (times[0] || 0) + (times[1] || 0));
    }
    assert.ok(longest + latest <= SETTLE[kind], `${kind}: settles within ${SETTLE[kind]} ms (${longest + latest} ms)`);
    assert.match(s.css, /html\[data-ov-motion=off\]/, `${kind}: the network's Off switch stills it`);
}

console.log(`obs overlay lint: ${BUILTIN_THEMES.length} themes × /obs/scene and /obs/alerts read, motion in budget`);
