'use strict';
// A live channel on a phone does not jump when the full stylesheet arrives (12-15). RUM: the phone channel page's CLS p75
// was 0.329, its biggest mover #chat-sidebar in 192 visits (always live, 1.2-5.3 s in, 140-200 px up). Reproduced on a
// local server (live-phone-harness/livecls.js, a fake-camera broadcaster, a 390 px viewer at 4x CPU and 150 ms): the
// player's three overlays are positioned only by style.css, which a public page loads after the first paint, so until
// it came (4.6 s in) they sat in the flow, the 16:9 box grew to 356 px for them, and the chat jumped 137 px when it
// came (0.349 a visit). Their rules are in the first-paint subset now: 0.37 -> 0.01 in three runs.
//   node test/channel-live-no-jump.test.js
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const OVERLAYS = ['.video-overlay', '.fullscreen-chat-overlay', '.stream-switch-overlay'];
const list = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'public', 'css', 'critical-selectors.json'), 'utf8')).selectors;
OVERLAYS.forEach((s) => assert.ok(list.includes(s), `${s} is in the first-paint list`));
// And the subset the server builds from it carries their placement (out of the flow) before style.css comes.
const made = require('../server/web/critical-css').core();
assert.ok(made && made.css, 'the first-paint subset builds');
OVERLAYS.forEach((s) => assert.ok(new RegExp(`${s.replace('.', '\\.')} \\{[^}]*position: absolute`).test(made.css), `${s} is out of the flow at first paint`));
// 12-15, desktop (livecls-desk.js, 1440 px, 4x CPU): the player's loading overlay (Shared loading.js, absolute, inset 0)
// mounts about 3 s in; its host .video-placeholder was placed only by style.css, and so was the box it sits in
// (.video-container, sized by channel.css but positioned by style.css), so the overlay covered the whole app
// (1440 x 1037-2235) and snapped into the 632 px player when style.css came: 0.416 a visit (RUM: div.ovld-poster,
// 29 desktop visits, worst 0.413). Both are placed at first paint now: 0.45 -> 0.03 in four runs, the phone unchanged.
for (const s of ['.video-placeholder', '.video-container']) assert.ok(list.includes(s), `${s} is in the first-paint list`);
assert.ok(/\.video-placeholder \{[^}]*position: absolute;[^}]*inset: 0/.test(made.css), 'the loader\'s host covers the player, not the page, at first paint');
assert.ok(/\.video-container \{[^}]*position: relative/.test(made.css), 'and the player box is what it is placed against');
// And a live channel's own first view, measured (critical-css.js's coverage on a local live stream): the info bar's row
// (its text sat under the avatar until style.css came) and the player's controls. 0.45 -> 0.003 a desktop visit.
for (const s of ['.ch-info-bar-left', '.ch-info-bar-text', '.video-controls', '.vc-btn']) assert.ok(list.includes(s), `${s} is in the first-paint list`);
assert.ok(/\.ch-info-bar-left \{[^}]*display: flex/.test(made.css), 'the info bar is a row at first paint');
console.log('channel live: the player overlays, the loader and the info bar are placed at first paint, so nothing jumps');
