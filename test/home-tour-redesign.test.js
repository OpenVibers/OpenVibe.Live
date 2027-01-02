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

// 12-16 (the owner: "the connecting pieces … the animations and effects … try again", the ways in "need labels", the
// sizing "feels off", the words "show off cool ass features"; then on a phone: "less square … less background … the lines
// connect directly to the branding of each platform … more fluid and connected"): many in, one hub, many out, every
// one a round mark with no box. The drawing and the light are checked in real Chrome (home-tour-flow-chrome); here, what
// the markup and styles promise.
// 1. Every way in as a labelled button; one live at a time.
const picks = [...document.querySelectorAll('.tour-in-pick')];
assert.strictEqual(picks.length, tour.SRC.length);
assert.ok(picks.every((b) => b.querySelector('b') && b.querySelector('b').textContent.trim() && b.hasAttribute('aria-pressed')), 'each says what it is');
assert.strictEqual(document.querySelectorAll('.tour-in-pick.is-on').length, 1, 'one way in at a time');
assert.ok(!document.querySelector('.tour-in-face'), 'no turning square of unlabelled icons');
assert.ok(picks.every((b) => b.querySelector('.tour-in-ico')), 'each ends in its mark, where its wire leaves');
// A robot, any robot (the owner: "doesn't have to be a Pi! We may even sell kits one day!").
assert.ok(!/\bPi\b/.test(tourJs.slice(tourJs.indexOf('const SRC'), tourJs.indexOf('const DST'))), 'not only a Pi');

// 2. The hub says what it does; 3. every site OpenRestream streams to (its server/ui/platforms.js), as rows.
assert.match(document.querySelector('.tour-core small').textContent, /^one stream in, eight out$/);
const sites = [...document.querySelectorAll('.tour-site')].map((li) => li.dataset.node);
for (const id of ['twitch', 'youtube', 'kick', 'x', 'facebook', 'tiktok', 'linkedin']) assert.ok(sites.includes(id), `${id} is a mark`);
assert.ok([...document.querySelectorAll('.tour-site')].every((li) => li.querySelector('.tour-site-ico .tour-site-ring') && li.querySelector('.tour-site-ico .tour-site-live')), 'each mark rings and has its live dot');
assert.match(css, /\.tour-in-ico, \.tour-site-ico \{[^}]*border-radius: 50%/, 'round marks');
assert.ok(!/\.tour-site \{[^}]*background:/.test(css), 'no box behind a site');
assert.ok(sites.includes('rtmp'), 'and any RTMP server');
assert.ok(/Everywhere at once/.test(document.querySelector('.tour-out .tour-step').textContent));
const note = document.querySelector('.tour-out-note');
assert.ok(note && note.querySelector('a[href="https://openre.stream"]') && /your OpenVibe account/.test(note.textContent), 'powered by openre.stream with your account');
assert.ok(document.querySelector('svg.tour-wires') && document.querySelector('.tour-pkts'), 'the wires and the light have their layers');

// The light: Web Animations of transform and opacity only (every keyframe the script writes), off under Off and rs-lite.
const frames = tourJs.match(/\{ offset: [^}]*\}/g) || [];
assert.ok(frames.length > 6 && frames.every((f) => !/(box-shadow|filter|left|top|width|height|stroke)\s*:/.test(f)), 'keyframes move and fade, nothing else');
assert.ok(/const still = \(\) => motion\(\) === 'off' \|\| document\.documentElement\.classList\.contains\('rs-lite'\)/.test(tourJs), 'Off and rs-lite hold still');
assert.ok(/html\[data-ov-motion=off\] \.tour-pkts \{ display: none; \}/.test(css) && /\.rs-lite \.tour::before, \.rs-lite \.tour-pkts \{ display: none; \}/.test(css));
assert.ok(/\.tour:not\(\.is-on\) \.tour-feat \{ animation-play-state: paused; \}/.test(css) && !/\.tour:not\(\.is-on\) \*/.test(css), 'still off screen, only the tour\'s own');
assert.ok(/\.tour\.is-on \.tour-core-spin \{ animation: tourSpin/.test(css) && /\.tour\.is-on \.tour-in-pick\.is-on \.tour-in-ico::after \{ animation: tourHalo/.test(css), 'the turning arc and the halo only on screen');
assert.ok(!/@keyframes tour\w+ \{[^\n]*(box-shadow|background-position)/.test(css), 'no repainting loops');

// Features: tiles in their own colours, short enough for one line of title, and restreaming is not said again.
assert.strictEqual(document.querySelectorAll('.tour-feat').length, 10);
assert.ok(tour.FEATURES.every(([, t, s]) => t.length <= 16 && s.length <= 36), 'titles fit one line, lines fit two');
assert.ok(!/Restream everywhere at once/.test(document.querySelector('.tour-features').textContent));
assert.match(css, /\.tour-features \{ list-style: none;[^}]*display: grid; grid-template-columns: repeat\(auto-fill, minmax\(min\(100%, 184px\), 1fr\)\)/);

// The heading's size follows the screen; a kicker says what this is.
assert.match(css, /\.tour-head h2 \{ margin: 0 0 8px; font-size: clamp\(1\.7rem, 1\.1rem \+ 2\.8vw, 2\.9rem\);/);
assert.ok(/Restreaming, built in/.test(document.querySelector('.tour-kicker').textContent));

// The sign-up card: one idea, one button; no "opens up", no "ten seconds", not the features again.
const join = guides.slice(guides.indexOf('function renderJoin('), guides.indexOf('function claimTyping('));
assert.ok(/<h3>Claim your channel<\/h3>/.test(join));
assert.ok(!/opens up|ten seconds|What each of these means/.test(join), 'none of the old lines on the card');
assert.ok(!/Restream everywhere at once|One chat, every platform|Clips and VODs cut for you/.test(guides.slice(guides.indexOf('const PERKS = ['), guides.indexOf('const CLAIM_NAMES'))), 'perks the tour has not said');
assert.ok(/class="ovg-join-addr"><span class="ovg-join-host">openvibe\.live\/@<\/span>/.test(join), 'the address you are about to have');
assert.ok(/data-ov-motion'\) === 'off'/.test(guides.slice(guides.indexOf('function claimTyping('))), 'the typing holds still under Off');
console.log('home tour: labelled ways in, the hub, every site, the light on the compositor, feature tiles and a card that claims a channel');
