'use strict';
require('./helpers/no-db-guard.js');
// The feed's glimpse on the home (2026-11-20; plan §V.1 guests, the owner's #800; 12-18 H1 "Show more of feed on home"):
//   - the section sits under Live Now (after the agents live), before For you;
//   - the network feed is read only when the section comes near (800 px): no feed script or request in the first paint;
//   - 3 cards on a phone, 6 in two columns on a computer, newest first, following feed pages until filled (at most four);
//   - each card keeps its own site identity; no card is dropped for variety beyond what the feed pages return;
//   - "Open the feed" is the last item; a feed that does not answer takes the section away.
//   node test/home-feed-glimpse.test.js
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const root = path.join(__dirname, '..');
const html = fs.readFileSync(path.join(root, 'public/fragments/home.html'), 'utf8');
const js = fs.readFileSync(path.join(root, 'public/js/app-home.js'), 'utf8');
const css = fs.readFileSync(path.join(root, 'public/css/features/home.css'), 'utf8');

const at = (s) => html.indexOf(s);
assert.ok(at('id="home-feed-glimpse"') > at('id="stream-grid-live"'), 'under Live Now');
assert.ok(at('id="home-feed-glimpse"') > at('id="home-agents"'), 'after the agents live');
assert.ok(at('id="home-feed-glimpse"') < at('data-part="foryou"'), 'before For you');
assert.ok(!/ov-home\.js/.test(html), 'no ov-home.js in the first paint');
assert.ok(!/ov-home\.js/.test(js), 'the glimpse reads the feed itself, no Shared feed bundle');
assert.doesNotMatch(html, /home-feed-open/, 'one way into the Feed, at the end of the glimpse');

const fn = js.slice(js.indexOf('let _feedGlimpseOn = false;'), js.indexOf('/* ── Community pulse'));
assert.ok(fn.length > 500, 'the loader is there');
assert.match(fn, /https:\/\/openvibe\.network\/api\/frame\/feed/, 'reads the network feed');
assert.match(fn, /new IntersectionObserver\([\s\S]*rootMargin: '800px 0px'/, 'asked for when it comes near');
assert.match(fn, /matchMedia\('\(min-width: 700px\)'\)[\s\S]{0,80}matches\) \? 6 : 3;/, '6 cards on a computer, 3 on a phone');
assert.match(fn, /return tb - ta;/, 'newest first');
assert.match(fn, /while \(!done && pages < 4 && got\.length < wanted\(\)\)/, 'follows feed pages until filled, bounded at four');
assert.match(fn, /addEventListener\('change', onWidthChange\)/, 'follows the viewport: 3 on a phone, 6 on a computer, live');
assert.match(fn, /const raw = String\(value == null \? '' : value\)\.trim\(\);[\s\S]{0,40}if \(!raw\) return '';/, 'blank URLs are rejected, never resolved to the Network homepage');
assert.match(fn, /HOME_FEED_TIMEOUT_MS = 8000/, 'the feed fetch is bounded');
assert.match(fn, /AbortController[\s\S]*Promise\.race[\s\S]*feed timed out/, 'a hung page times out instead of stranding the skeleton');
assert.match(fn, /more\.className = 'home-fg-more'; more\.textContent = 'Open the feed'/, 'Open the feed is a real action');
assert.match(fn, /list\.append\(grid, more\)/, 'Open the feed comes after the cards, as the last item');
assert.match(fn, /feedMissing|section\.hidden = true/, 'a feed that does not answer takes the section away');
assert.match(fn, /onclick|openHomeFeed/, 'Open the feed opens the menu\'s Feed');
assert.match(js, /function openHomeFeed\(\) \{[\s\S]{0,120}OpenVibeNavbar\.openSearch\('', 'feed'\)/, 'Open the feed opens the menu\'s Feed');

assert.match(css, /\.home-fg-list \{ display: grid; grid-template-columns: minmax\(0, 1fr\); gap: 12px; \}/, 'one column of cards on a phone');
assert.match(css, /@media \(min-width: 700px\) \{\s*\.home-fg-list \{ grid-template-columns: repeat\(2, minmax\(0, 1fr\)\); gap: 14px 16px; \}/, 'two columns on a computer');
assert.match(css, /\.home-fg-card \{[\s\S]*?background: var\(--bg-card\);/, 'cards are cards');
assert.match(css, /\.home-fg-more \{[\s\S]*?min-height: 44px;/, 'a 44 px way into the Feed');
assert.match(js, /\n {4}loadHomeFeedGlimpse\(\);/, 'the home starts it');
console.log('home-feed-glimpse: under Live Now, loaded when near, 3/6 cards newest first in 1/2 columns, Open the feed last');
