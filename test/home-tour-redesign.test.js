'use strict';
// "One stream. Everywhere." redrawn (12-15, the owner's shot): less padding over the heading and a heading that grows
// with the screen; the ways in as one square that turns through them; the sites as a grid that says the same stream
// plays on all of them at once, carried by openre.stream with your OpenVibe account, and that keeps working with many
// more sites; the features as tiles; the sign-up card without "opens up", "ten seconds" or a second list of the same
// features ("kinda cluttered and could use an overall revamp / creativity spark").
// Seen on a local server at 1440 and 390 (live-phone-harness/homeshot.js).
//   node test/home-tour-redesign.test.js
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { parseHTML } = require('linkedom');

const root = path.join(__dirname, '..');
const tourJs = fs.readFileSync(path.join(root, 'public/js/home-tour.js'), 'utf8');
const css = fs.readFileSync(path.join(root, 'public/css/home-tour.css'), 'utf8');
const guides = fs.readFileSync(path.join(root, 'public/js/guides-live.js'), 'utf8');

// The tour, drawn into a page.
const { window, document } = parseHTML('<!doctype html><html><body><div id="home-tour-mount"></div></body></html>');
const ctx = { window, document, setTimeout: () => 0, setInterval: () => 0, clearInterval() {}, Date, Number, String };
vm.createContext(ctx);
vm.runInContext(tourJs, ctx);
const tour = window.OVHomeTour;
assert.ok(tour && document.querySelector('.tour'), 'mounted');
assert.ok(/One stream\. <span class="tour-every">Everywhere\.<\/span>/.test(document.querySelector('.tour-head h2').innerHTML));

// 1. One square turning through every way in, a button for each.
assert.strictEqual(document.querySelectorAll('.tour-in-face').length, tour.SRC.length);
assert.strictEqual(document.querySelectorAll('.tour-in-face.is-on').length, 1, 'one way in at a time');
assert.strictEqual(document.querySelectorAll('.tour-in-pick').length, tour.SRC.length);
assert.ok(!document.querySelector('.tour-node'), 'no list of rows');

// 3. Every site OpenRestream streams to (its server/ui/platforms.js), as tiles in a grid that wraps.
const sites = [...document.querySelectorAll('.tour-site')].map((li) => li.dataset.node);
for (const id of ['twitch', 'youtube', 'kick', 'x', 'facebook', 'tiktok', 'linkedin']) assert.ok(sites.includes(id), `${id} is a tile`);
assert.ok(sites.includes('rtmp'), 'and any RTMP server');
assert.match(css, /\.tour-sites \{[^}]*grid-template-columns: repeat\(auto-fill, minmax\(108px, 1fr\)\)/, 'more sites are more tiles');
assert.ok(/It plays on all of them at once/.test(document.querySelector('.tour-out .tour-step').textContent));
const note = document.querySelector('.tour-out-note');
assert.ok(note && note.querySelector('a[href="https://openre.stream"]') && /your OpenVibe account/.test(note.textContent), 'carried by openre.stream with your account');
assert.ok(!document.querySelector('#tour-wires'), 'no measured SVG wires: nothing to lay out');

// Features: tiles, and restreaming is not said again under the diagram that shows it.
assert.ok(!/Restream everywhere at once/.test(document.querySelector('.tour-features').textContent));
assert.match(css, /\.tour-features \{ list-style: none;[^}]*display: grid; grid-template-columns: repeat\(auto-fill, minmax\(min\(100%, 178px\), 1fr\)\)/);

// Less room above the heading; the heading's size follows the screen.
assert.match(css, /\.tour \{\s*position: relative; border-radius: 22px; padding: 18px clamp\(14px, 3vw, 28px\) 20px;/);
assert.match(css, /\.tour-head h2 \{ margin: 0 0 6px; font-size: clamp\(1\.6rem, 1\.1rem \+ 2\.6vw, 2\.7rem\);/);
// Motion only on screen, only the tour's own (the join card below is gated by home-fx.js and froze when paused here).
assert.ok(/\.tour:not\(\.is-on\) :is\(\.tour-beam i, \.tour-in-scan, \.tour-site-pic/.test(css) && !/\.tour:not\(\.is-on\) \*/.test(css));
assert.ok(/html\[data-ov-motion=off\] \.tour-beam i, html\[data-ov-motion=off\] \.tour-in-scan \{ display: none; \}/.test(css), 'Off holds still');

// The sign-up card: one idea, one button; no "opens up", no "ten seconds", not the features again.
const join = guides.slice(guides.indexOf('function renderJoin('), guides.indexOf('function claimTyping('));
assert.ok(/<h3>Claim your channel<\/h3>/.test(join));
assert.ok(!/opens up|ten seconds|What each of these means/.test(join), 'none of the old lines on the card');
assert.ok(!/Restream everywhere at once|One chat, every platform|Clips and VODs cut for you/.test(guides.slice(guides.indexOf('const PERKS = ['), guides.indexOf('const CLAIM_NAMES'))), 'perks the tour has not said');
assert.ok(/class="ovg-join-addr"><span class="ovg-join-host">openvibe\.live\/@<\/span>/.test(join), 'the address you are about to have');
assert.ok(/data-ov-motion'\) === 'off'/.test(guides.slice(guides.indexOf('function claimTyping('))), 'the typing holds still under Off');
console.log('home tour: the square, the hub, the grid of sites, feature tiles and a card that claims a channel');
