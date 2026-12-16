'use strict';
// The feed's glimpse on the home (2026-11-20; plan §V.1 guests, the owner's #800: "a glimpse into the feed … on the
// homepage that shows the beginning and then opens … the feed"):
//   - the section sits under Live Now (after the agents live), before For you;
//   - openvibe-shared's ov-home.js is never part of the first paint: it is asked for when the section comes near;
//   - a Shared without the glimpse (OpenVibeHome.glimpse !== true) would draw the whole endless feed: the section goes;
//   - Show more opens the menu's Feed; a feed that does not answer takes the section away.
//   node test/home-feed-glimpse.test.js
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const root = path.join(__dirname, '..');
const html = fs.readFileSync(path.join(root, 'public/fragments/home.html'), 'utf8');
const js = fs.readFileSync(path.join(root, 'public/js/app-home.js'), 'utf8');

const at = (s) => html.indexOf(s);
assert.ok(at('id="home-feed-glimpse"') > at('id="stream-grid-live"'), 'under Live Now');
assert.ok(at('id="home-feed-glimpse"') > at('id="home-agents"'), 'after the agents live');
assert.ok(at('id="home-feed-glimpse"') < at('data-part="foryou"'), 'before For you');
assert.ok(!/ov-home\.js/.test(html), 'no ov-home.js in the first paint');

const fn = js.slice(js.indexOf('function loadHomeFeedGlimpse()'), js.indexOf('/* ── Community pulse'));
assert.ok(fn.length > 200, 'the loader is there');
assert.match(fn, /new IntersectionObserver\([\s\S]*rootMargin: '800px 0px'/, 'asked for when it comes near');
assert.match(fn, /sc\.src = \(window\.ov && ov\.url\) \? ov\.url\('\/shared\/ov-home\.js'\)/, 'by its content hash (12-12)');
assert.match(fn, /if \(OpenVibeHome\.glimpse !== true\) \{ section\.hidden = true; return; \}/, 'an older Shared draws nothing');
// 11-23 (the owner: "fade out really early and bring people to the actual feed menu"): a peek that fades out, and two
// ways into the menu's Feed: the button over the fade, and the fade itself.
// 11-23 night (the owner, desktop: "this looks retarded"): the peek takes the home row's whole width (not the menu's
// 720 px column), a column per card (4 from 1100 px, 3 from 700 px), no empty filter bar, one "Open the feed".
// 12-15 (the owner, 1550 px: "WASTED EMPTY SPACE … consider stackability … a lil bigger height"): the cards stack in
// columns, about two a column: 12 from 1500 px, 8 from 1100 px, 6 from 700 px, 2 on a phone.
assert.match(fn, /return mq\('\(min-width: 1500px\)'\) \? 12 : mq\('\(min-width: 1100px\)'\) \? 8 : mq\('\(min-width: 700px\)'\) \? 6 : 2;/);
// 12-16 (the owner: "a better grid"): on a wide screen the cards pack like bricks (openvibe-shared o.masonry), the newest
// along the top row; columns of 280 px or more keep each card's site badge (Shared hides it under about 300 px).
assert.match(fn, /masonry: !!\(window\.matchMedia && window\.matchMedia\('\(min-width: 700px\)'\)\.matches\) && 280,/, 'packed on a wide screen only');
assert.match(fn, /onMore: openHomeFeed/);
assert.match(fn, /openHomeFeed\(\); \}\s*\}, true\)/, 'a tap on the faded part opens the Feed');
assert.match(js, /function openHomeFeed\(\) \{[\s\S]{0,120}OpenVibeNavbar\.openSearch\('', 'feed'\)/, 'Open the feed opens the menu\'s Feed');
// 12-15 (the owner: "improve button design, adjust positioning and make it more content aware so it fits in this on-page
// feed section better"): on a wide screen the way in is the header's action, like every section's See all, and the pill
// under the columns goes; a phone keeps the pill on its fade (one of the two shows at each width).
assert.match(html, /<a href="https:\/\/openvibe\.network\/feed" class="section-action home-feed-open" onclick="openHomeFeed\(\); return false;">Open the feed<\/a>/);
assert.doesNotMatch(html, /data-open-feed/);
const css = require('fs').readFileSync(require('path').join(__dirname, '..', 'public', 'css', 'features', 'home.css'), 'utf8');
assert.match(css, /with openvibe-shared's packed grid \(app-home\.js masonry: 280\)/, 'the columns stay only as the fallback');
assert.match(css, /\.home-feed-glimpse-list \.ovfd-list \{[^}]*max-height: 340px;[^}]*mask-image: linear-gradient\(to bottom/, 'the peek fades out');
assert.match(css, /\.home-feed-glimpse-list\.ovfd \{ max-width: none; margin-inline: 0; \}/, 'the whole row, not the menu\'s 720 px column');
assert.match(css, /\.home-feed-glimpse-list \.ovfd-chips \{ display: none; \}/, 'no empty filter bar');
assert.match(css, /\.home-feed-glimpse-list \.ovfd-list \{\s*display: block; columns: 3 220px; column-gap: 14px;\s*max-height: 600px;/, 'stacked in columns, taller before the fade');
assert.match(css, /\.home-feed-glimpse-list \.ovfd-list > \* \{ break-inside: avoid; margin: 0 0 14px; \}/, 'a card never splits across columns');
assert.match(css, /@media \(min-width: 1500px\) \{ \.home-feed-glimpse-list \.ovfd-list \{ columns: 5 220px;/);
// Tall cards stop at 380 px with a fade (12-15: "letting taller items fade out and get cut off so theres more content").
assert.match(css, /\.home-feed-open \{ display: none; \}\s*@media \(min-width: 700px\) \{\s*\.home-feed-open \{ display: inline-flex; \}\s*\.home-feed-glimpse-list \.ovfd-more \{ display: none; \}\s*\.home-feed-glimpse-list \.ovfd-list > \.is-cut \{ max-height: 380px; overflow: hidden;/);
assert.match(fn, /list\.querySelectorAll\('\.ovfd-list > :not\(\.is-cut\)'\)\.forEach\(\(c\) => \{ if \(c\.scrollHeight > 400\) c\.classList\.add\('is-cut'\); \}\);/);
assert.match(fn, /list\.addEventListener\('load', soon, true\);/, 'a picture that arrives late counts too');
assert.match(fn, /feedMissing: \(\) => \{ section\.hidden = true; \}/, 'a dead feed takes the section away');
assert.match(js, /\n {4}loadHomeFeedGlimpse\(\);/, 'the home starts it');
console.log('home-feed-glimpse: under Live Now, loaded when near, never an older Shared\'s whole feed, a peek that fades into the menu\'s Feed');
