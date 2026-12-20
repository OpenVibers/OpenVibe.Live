'use strict';
// Words on the theme's accent use the theme's own ink (12-13, Codex's Abyss sweep: Stream chat's "Watch" and "Read" buttons
// were white on Abyss's white accent, 1:1, and 16 more rules drew #fff on var(--accent)). The theme loader derives
// --on-accent for every theme (dark ink on a light accent, white on a dark one); a rule that paints var(--accent) behind its
// words colours them var(--on-accent, #fff), never a fixed white. Every stylesheet Live serves, its pages, and chat.js's
// event card styles.
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const files = [];
const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) { if (!/node_modules|vendor/.test(p)) walk(p); } else if (/\.(css|html)$/.test(e.name)) files.push(p);
    }
};
walk(path.join(root, 'public'));
const accentBg = /background(?:-color)?\s*:\s*var\(--(?:accent|ov-accent)\b/i;
const fixedWhite = /(?<![-\w])color\s*:\s*(?:#fff\b|#ffffff\b|white\b)/i;
// Linear selector{body} scan (MU-T1): the old /([^{}]*)\\{([^{}]*?)\\}/gs matchAll backtracked
// quadratically on brace-sparse HTML fragments (~4 s each on home.html/channel.html under load).
// Pairs are the same: text after the last '}' up to '{', body to the next '}'.
function eachRule(css, fn) {
    // Replicates the regex exactly: a body never contains '{' (the old pattern's [^{}] classes), so an
    // opener whose next '{' precedes its next '}' (a @media/@keyframes wrapper) is skipped and the inner
    // rule pairs instead; a stray '}' before an opener moves the selector start past it.
    // Follow-up on #1588: every search moves forward only, one pass over the text. The next '{' found
    // while probing a wrapper (or a just-emitted rule) is reused as the next opener instead of being
    // searched again, and stray '}'s are walked forward from the segment start (segments are disjoint,
    // so the walks sum to a single pass) instead of lastIndexOf walking backwards from each opener.
    let seg = 0;
    let scan = 0;
    let knownOpen = -1;
    for (;;) {
        const open = knownOpen >= scan ? knownOpen : css.indexOf('{', scan);
        if (open === -1) return;
        const close = css.indexOf('}', open + 1);
        if (close === -1) return;
        const nextOpen = css.indexOf('{', open + 1);
        if (nextOpen !== -1 && nextOpen < close) { seg = open + 1; scan = open + 1; knownOpen = nextOpen; continue; }
        let selStart = seg;
        for (let p = css.indexOf('}', seg); p !== -1 && p < open; p = css.indexOf('}', p + 1)) selStart = p + 1;
        fn(css.slice(selStart, open), css.slice(open + 1, close));
        seg = close + 1;
        scan = close + 1;
        knownOpen = nextOpen;
    }
}
const bad = [];
// Call the scanner only where it can match (follow-up on #1588): a bad rule's body paints
// var(--accent)/var(--ov-accent), so a file without either substring cannot produce one.
const accentUse = /var\(--(?:accent|ov-accent)\b/i;
for (const f of files) {
    const css = fs.readFileSync(f, 'utf8');
    if (!accentUse.test(css)) continue;
    eachRule(css, (selector, body) => { if (accentBg.test(body) && fixedWhite.test(body)) bad.push(`${path.relative(root, f)}: ${selector.trim().slice(-60)}`); });
}
assert.deepStrictEqual(bad, [], `white words on the accent:\n${bad.join('\n')}`);

const chat = fs.readFileSync(path.join(root, 'public/js/chat.js'), 'utf8');
assert.ok(/\.chat-ev\{--ev:var\(--accent,#3b82f6\);--ev-ink:var\(--on-accent,#fff\);/.test(chat), 'an event card\'s ink follows the theme');
assert.ok(/\.chat-ev-cta\{[^}]*color:var\(--ev-ink,#fff\)/.test(chat), 'its button words use that ink');
assert.ok(/\.chat-ev--live\{--ev-ink:#fff;/.test(chat), 'the red live card keeps white words');
console.log(`on-accent-labels: ${files.length} stylesheets and pages, no white words on the accent; chat event buttons follow the theme`);
