'use strict';
// Live looks live (plan ask 286, the owner: "when they're live … sets the background based on … their thumbnail …
// modern, stand out, unique"): a live card wears its own frame as a soft backdrop, a LIVE pill and the ring; an NSFW card
// keeps no backdrop; the backdrop is drawn small once, never blurred on every frame; a phone's centred card comes alive like a
// hovered one. The functions are public/js/app-home.js's own, run here.
//   node test/live-card.test.js
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'app-home.js'), 'utf8');
const body = /function _liveBack\(img\) \{[\s\S]*?\n\}\n/.exec(src);
assert.ok(body, 'app-home.js has _liveBack');
// The function itself on a small stand-in for the page: one canvas 48 px wide, drawn from the picture, used again.
{
    const drawn = [], canvas = () => ({ setAttribute() {}, getContext: () => ({ drawImage: (from, x, y, w, h) => drawn.push([from, w, h]) }) });
    const _liveBack = new Function('document', `${body[0]}; return _liveBack;`)({ createElement: canvas });
    let back = null;
    const card = { querySelector: () => back, prepend: (c) => { back = c; } };
    const img = (inCard, inThumb, w = 320) => ({ naturalWidth: w, closest: (q) => (/^\.stream-card\.is-live:not\(\[data-no-back\]\)$/.test(q) ? inCard : q === '.stream-card-thumb' ? inThumb : null) });
    _liveBack(img(null, {})); _liveBack(img(card, null)); _liveBack(img(card, {}, 0));
    assert.strictEqual(drawn.length, 0, 'no backdrop outside a live card, from another picture, or from one that failed');
    const pic = img(card, {});
    _liveBack(pic);
    assert.deepStrictEqual([back.className, back.width, back.height], ['live-back', 48, 27]);
    assert.ok(drawn[0][0] === pic && drawn[0][1] <= 16 && drawn[1][0] !== pic && drawn[1][1] === 48, 'small, then smooth');
    const first = back; _liveBack(pic);
    assert.ok(back === first && drawn.length === 4, 'the next frame is drawn into the same one');
}

assert.match(src, /<a class="stream-card\$\{isLive \? ' is-live' : ''\}"\$\{isLive && s\.is_nsfw \? ' data-no-back' : ''\}/, 'a live card is marked; an NSFW one keeps no backdrop');
assert.match(src, /\$\{isLive \? _livePill\(s\) : ''\}/, 'the live pill in the corner');
// §H.13: the corner says how many are watching with the live dot, not a word; the meta row no longer repeats it.
const pillSrc = /function _liveWatching[\s\S]*?\nfunction _livePill\(s\) \{[\s\S]*?\n\}\n/.exec(src);
assert.ok(pillSrc, 'app-home.js has _livePill');
const _livePill = new Function('ovNumber', `${pillSrc[0]}; return _livePill;`)((n) => String(n));
const pill = _livePill({ total_viewer_count: 12 });
assert.match(pill, /<b class="stream-card-vcount">12<\/b>/, 'the count is what the pill shows');
assert.match(pill, /fa-user-group/, 'people, not the eye the views badge wears');
assert.match(pill, /aria-label="Live, 12 watching"/, 'a screen reader hears live and the count');
assert.ok(!/>Live</.test(pill), 'no word in the corner');
assert.match(_livePill({ viewer_count: 'x' }), /aria-label="Live, 0 watching"/, 'a missing count reads 0');
assert.ok(!/stream-card-metaright">[\s\S]{0,400}stream-card-vcount/.test(src), 'the meta row does not repeat the count');
assert.match(src, /document\.addEventListener\('load', .*_liveBack\(e\.target\).*, true\);/, 'the backdrop follows the newest frame');
assert.match(src, /if \(isLive\) _liveCentreWatch\(c\);/, 'a phone watches which live card is centred');

const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'css', 'style.css'), 'utf8');
assert.match(css, /\.stream-card\.is-live > \.live-back \{[^}]*z-index: -2/, 'the frame, soft, behind the card');
assert.ok(!/\.stream-card\.is-live[^{]*\{[^}]*filter:/.test(css), 'and no blur to work out on every frame');
assert.match(css, /\.stream-card\.is-live::after \{[^}]*linear-gradient\([^}]*var\(--bg-card\)/, 'a scrim of the card colour, so words stay readable');
assert.match(css, /\.stream-card\.is-live:hover \.stream-card-thumb img, \.stream-card\.is-live\.is-centred \.stream-card-thumb img \{ transform: scale\(1\.07\); \}/, 'hovered or centred, the frame drifts closer');
assert.match(css, /\.stream-card\.is-live \.stream-card-avatar \{ box-shadow: 0 0 0 2px var\(--live-red\)/, 'the live ring on the face');
assert.match(css, /html\[data-ov-motion=off\] \.stream-card\.is-live \.stream-card-thumb img \{ transition: none; transform: none; \}/, 'Motion Off keeps it still');
console.log('live card: our-own backdrops only, NSFW without one, the pill, the ring, centred on a phone, Motion Off');
