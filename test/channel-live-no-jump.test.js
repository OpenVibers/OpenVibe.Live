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
console.log('channel live: the player overlays are placed at first paint, so the chat does not jump');
