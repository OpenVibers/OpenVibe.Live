'use strict';
require('./helpers/no-db-guard.js');
// A home section off the screen pauses its animations by naming each animated element by a class it carries (12-29).
// Written as "every element and both its pseudo-elements" ([data-fx-viewport]:not(.fx-live) *, *::before, *::after), the
// pause was the costliest rule on the page: tried on all ~1,300 elements at every restyle, with a ::before and ::after
// style for each of the 11,000 matches (390 px, processor slowed 4x: the home restyled 3.8 s in its first 8 s).
//   - the pause rule in style.css has no selector that is tried on every element (none ends in * or a bare pseudo);
//   - every animation the home's styles start is in it, gated on .fx-live itself, or started by a pointer or a click
//     on something on the screen, so a new effect cannot be forgotten (the reason the old rule was written for all);
//   - the pause is not in the first-paint subset of style.css (style.core.css, from critical-selectors.json): it matters
//     only once a section has been on the screen, the full style.css follows the first paint, and the home's blocking
//     styles stay in their size budget.
//   node test/home-fx-pause-named.test.js
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { parse, splitSelectors } = require('../server/web/critical-css');

const root = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
const rules = (css) => {
    const out = [];
    const walk = (list) => { for (const n of list) { if (n.type === 'rule') out.push(n); else if (n.type === 'block') walk(n.children); } };
    walk(parse(css));
    return out;
};
const PREFIX = '[data-fx-viewport]:not(.fx-live)';

// The pause rule: the one whose body is animation-play-state: paused !important under PREFIX.
const style = read('public/css/style.css');
const pause = rules(style).filter((r) => r.selector.includes(PREFIX) && /animation-play-state:\s*paused\s*!important/.test(r.text));
assert.strictEqual(pause.length, 1, 'one pause rule');
const named = splitSelectors(pause[0].selector);
assert.ok(named.length > 20, `the pause names the animated elements (${named.length})`);
for (const s of named) {
    assert.ok(s.startsWith(PREFIX), `${s}: under an off-screen section`);
    const rest = s.slice(PREFIX.length);
    // The section itself and its own ::before are matched by their attribute; anything inside it by a class, or a tag under a class.
    if (rest === '' || rest === '::before') continue;
    const last = rest.trim().split(/\s*[\s>+~]\s*/).pop();
    assert.ok(!/^\*|^::/.test(last), `${s}: not tried on every element`);
    assert.ok(/^\.[\w-]+(::(before|after))?$/.test(last) || /^(i|span)$/.test(last), `${s}: ends in one class (or a tag under one)`);
}

// Every animation the home's own styles start. Shared files the home loads are included; style.css only for the home's parts.
const FILES = ['public/css/features/home.css', 'public/css/home-fx.css', 'public/css/home-tour.css', 'public/css/i18n-star.css',
    'node_modules/openvibe-shared/ov-app-row.css', 'node_modules/openvibe-shared/ov-icons.css', 'public/css/style.css'];
const features = JSON.parse(read('public/features.json')).features;
// Compare in both directions: a later feature stylesheet must not escape the checker. style.css is the shared base.
const listed = FILES.slice(0, -1).map((f) => f.replace('public', '').replace('node_modules/openvibe-shared', '/shared'));
assert.deepStrictEqual(listed.sort(), [...features.home.css].sort(), 'the home animation checker lists exactly the home feature styles');
const texts = FILES.map(read);
const keyframes = new Set(texts.flatMap((t) => [...t.matchAll(/@keyframes\s+([\w-]+)/g)].map((m) => m[1])));
// Not paused, and why: none of these runs in an off-screen section on its own.
const OUTSIDE = [
    [/\.fx-live\b/, 'starts only while its section is live'],
    [/:hover|:focus/, 'under a pointer or the focus, so on the screen'],
    [/\.about-opening\b/, 'the About panel opening after a click, on the screen'],
    [/\.ov-icon\b/, "an icon's busy, done or error state after a press, on the screen"],
    [/\.chat-translat/, "chat's translation line, not on the home's sections"],
    [/\.ovnav-orb\b/, 'the navigation bar, not a home section'],
    [/^\.ovnet::before$/, 'the OpenVibe section itself: its own ::before is the section rule'],
    // openvibe-shared v4.588.0: the app row's first pose (in the hero, before ov-app-row.js mounts it) is given back after 8 s by
    // a 0 s animation of --row-pose, for a script that never comes. It draws no frames, so off screen it costs nothing; paused
    // in a hero that is not .fx-live (home-fx.js did not run either), it would hold the clipped row and its dead buttons for good.
    [/^\.ov-app-row\[data-pose\]:not\(\[data-mounted\]\)$/, "the app row's 8 s way back from its first pose: no frames, and it must run without scripts"],
];
// That way back stays a timer with no frames: a real animation there would need its place in the pause rule.
{
    const unpose = rules(texts[FILES.indexOf('node_modules/openvibe-shared/ov-app-row.css')]).filter((r) => /\banimation(?:-name)?\s*:[^;}]*\bov-row-unpose\b/.test(r.text));
    assert.ok(unpose.length > 0, 'ov-app-row.css still gives the first pose back by its ov-row-unpose timer');
    for (const r of unpose) {
        assert.strictEqual(r.selector, '.ov-app-row[data-pose]:not([data-mounted])', `${r.selector}: the only element the timer runs on`);
        assert.match(r.text, /animation\s*:\s*ov-row-unpose\s+0s\s/, `${r.selector}: a 0 s animation, no frames`);
    }
    assert.ok(/@keyframes\s+ov-row-unpose\s*\{\s*to\s*\{\s*--row-pose:\s*0\s*\}\s*\}/.test(texts[FILES.indexOf('node_modules/openvibe-shared/ov-app-row.css')]), 'it sets only --row-pose');
}
const covers = (sel) => {
    const pseudo = (sel.match(/::(before|after)$/) || [''])[0];
    const last = sel.replace(/::(before|after)$/, '').split(/\s*[\s>+~]\s*/).pop();
    const classes = last.match(/\.[\w-]+/g) || [];
    return named.some((p) => {
        const n = p.slice(PREFIX.length).trim();
        if (!n) return false;
        if (sel.endsWith(n)) return true;
        const m = n.match(/^\.([\w-]+)(::(?:before|after))?$/);
        return m && classes.includes('.' + m[1]) && (m[2] || '') === pseudo;
    });
};
const missing = [];
let checked = 0;
FILES.forEach((f, i) => {
    for (const r of rules(texts[i])) {
        const decl = (r.text.match(/\banimation(?:-name)?\s*:\s*([^;}]+)/) || [])[1];
        if (!decl || !decl.split(/[\s,]+/).some((w) => keyframes.has(w))) continue;
        for (const sel of splitSelectors(r.selector)) {
            if (f.endsWith('style.css') && !/\.(hero|cta-|home-cta|star-|tour|ovnet|ovg-)/.test(sel)) continue;
            checked++;
            if (OUTSIDE.some(([re]) => re.test(sel)) || covers(sel)) continue;
            missing.push(`${f.split('/').pop()}: ${sel}`);
        }
    }
});
assert.ok(checked > 40, `the home's animations were found (${checked})`);
assert.deepStrictEqual(missing, [], 'an animation in the home\'s styles that an off-screen section would not pause: add its class to the pause rule in style.css');

// Not in the first-paint subset of style.css, old or new.
const critical = JSON.parse(read('public/css/critical-selectors.json')).selectors;
assert.deepStrictEqual(critical.filter((s) => s.includes('[data-fx-viewport]')), [], 'critical-selectors.json lists no pause');
assert.ok(!rules(style).some((r) => splitSelectors(r.selector).some((x) => x.startsWith(`${PREFIX} *`))), 'no pause tried on every element');
console.log(`home-fx pause: ${named.length} named elements, ${checked} home animations each paused off screen or never off screen`);
