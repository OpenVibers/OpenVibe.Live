'use strict';
// Content's filter chips on a phone (12-13, Codex's note #708): wrapped, AI Moments sat alone on a second line and pushed
// the first card down. In the phone block the chips are one rail that scrolls sideways (overflow-y hidden, no bar).
//   node test/content-chips-rail.test.js
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'css', 'features', 'content.css'), 'utf8');
assert.ok(/\.cf-chips \{ flex-wrap: nowrap; overflow-x: auto; overflow-y: hidden; scrollbar-width: none; position: relative; \}/.test(css), 'one rail on a phone');
assert.ok(/\.cf-chips::-webkit-scrollbar \{ display: none; \}/.test(css), 'no scrollbar drawn');
assert.ok(!/\.cf-chips \{ flex-wrap: wrap; \}\n\s*\.cf-chip \{ flex: none;/.test(css), 'the phone block no longer wraps them');
// 12-16 (UI note #1200, AI Moments in Bright at 390 px): Recaps was cut mid-word with nothing saying the row scrolls. Each
// page's rail asks the kit for its cue (the edge fades where more is hidden, kit.css 4.444.0, and one nudge on a phone),
// without the kit's bar under it; the feed loads the kit and enhances the rail whenever the page opens.
const read = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');
for (const page of ['moments', 'content']) {
    assert.ok(read(`public/fragments/${page}.html`).includes('<div class="cf-chips" role="group" aria-label="Show" data-ovk-scroll data-ovk-scroll-bar="off">'), `${page}: the rail asks for the kit's cue`);
}
const features = JSON.parse(read('public/features.json'));
const feeds = (features.features || features).feeds;
assert.deepStrictEqual(feeds.js, ['/shared/kit-web.js', '/js/card-preview-live.js', '/js/content-feed.js'], 'the feed loads the kit first');
assert.ok(/window\.OpenVibeKitWeb\.enhance\(wrap\)/.test(read('public/js/content-feed.js')), 'and enhances its rail when the page opens');
assert.ok(/\.cf-chips\.is-more-end \{ -webkit-mask-image: linear-gradient\(90deg, #000 calc\(100% - 32px\), transparent\)/.test(css), 'the edge fades where more is hidden');
assert.ok(/\.cf-chips\.is-more-start\.is-more-end \{/.test(css), 'both edges in the middle');
// 12-16 (UI note #1394, the recheck of #1200): a narrow phone still cut Recaps mid-word. Where the five chips do not fit
// one line they take two, three over two (never one alone, #708): a break before the fourth chip on each page.
assert.ok(read('public/fragments/moments.html').includes('<span class="cf-chip-break" aria-hidden="true"></span>\n            <button type="button" class="cf-chip" data-cf-type="recaps"'), 'moments: Recaps starts the second line');
assert.ok(read('public/fragments/content.html').includes('<span class="cf-chip-break cf-chip-break--narrow" aria-hidden="true"></span>\n            <button type="button" class="cf-chip" data-cf-type="pastes"'), 'content: Pastes starts the second line');
assert.ok(/\.cf-chip-break \{ display: none; \}/.test(css), 'the break is hidden where one line fits');
assert.ok(/@media \(max-width: 599px\) \{\n\s*\.cf-chips \{ flex-wrap: wrap;[^}]*mask-image: none !important; \}\n\s*\.cf-chip-break:not\(\.cf-chip-break--narrow\) \{ display: block; flex-basis: 100%; height: 0; \}/.test(css), 'under 600 px the chips wrap at the break, with no fade');
assert.ok(/@media \(max-width: 509px\) \{ \.cf-chip-break--narrow \{ display: block;/.test(css), 'content breaks under 510 px');
console.log('content-chips-rail: the filter chips are whole on a phone: two lines where one does not fit, a rail that says it scrolls between');
