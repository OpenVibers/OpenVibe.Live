'use strict';

/**
 * The owner's phone screenshots of 12-14 (Go Live, the live studio, and a viewer watching his phone stream):
 * - Go Live: "reduce the amount of wasted or empty spaces" under Delete this slot, the bar over the footer, "too much pad
 *   top" in the Test privately / Go Live bar, and "Camera on" over "The camera did not open";
 * - the studio: "it says the stream's black when it isn't … after I flipped camera", and its foot, where the black note,
 *   the chat, the box and More lay over each other ("improve design");
 * - a viewer: "page very broken … missing all the old components and chat": a portrait stream's chat was not drawn.
 * Each was reproduced on a local server in headless Chrome at 360 px before the change (the chat: 14 messages laid out,
 * none painted, until the fade mask came off).
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const read = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');
const bcss = read('public/css/features/broadcast.css');
const ccss = read('public/css/features/channel.css');
const ws = read('public/js/broadcast-workspace.js');
const bjs = read('public/js/broadcast.js');

// ── Go Live on a phone: one scroll, the bar's room kept once, at the document's end ──
assert.ok(!/#page-broadcast \.gl \{ padding-bottom: (92|72)px; \}/.test(bcss), 'no bar clearance inside the card');
assert.ok(!/\.gl-folds \{ padding-bottom: 76px; \}/.test(bcss), 'no second clearance under the folds');
assert.ok(bcss.includes('body:not(.bc-studio-on) #page-broadcast .broadcast-layout:has(#bc-stream-manager:not([style*="display: none"])) { height: auto; min-height: 0; overflow: visible; }'),
    'setting up, the layout is not a screen-high box');
// 12-15: and the whole width (in a phone held sideways the layout is a row, where flex: none shrank it to 349 px).
assert.ok(bcss.includes('body:not(.bc-studio-on) #page-broadcast .broadcast-main:has(> #bc-stream-manager:not([style*="display: none"])) { flex: none; overflow: visible; padding-bottom: 0; width: 100%; }'),
    'setting up, the page scrolls, not a box inside it');
assert.ok(/body:not\(\.bc-studio-on\):not\(\.bc-testing\):has\(#page-broadcast\.active #gl-go-bar\) \{ padding-bottom: calc\(var\(--ovnav-appbar-h, 0px\) \+ 69px/.test(bcss),
    'the room for the bar is at the end of the document, under the footer');
// The bar: its buttons bring no margins of their own, and 8 px above them.
assert.ok(bcss.includes('#page-broadcast .gl-go-bar > * { margin: 0; }'), 'no margins on the bar\'s buttons');
assert.ok(/#page-broadcast \.gl-go-bar \{\s*position: fixed;[\s\S]*?padding: 8px max\(14px/.test(bcss), '8 px above the buttons');
// "Camera on" only over a picture; a camera that did not open says so alone.
assert.ok(bcss.includes('.gl-preview.is-allowed[data-state="on"]::before { content: \'● Camera on\';') && !bcss.includes('.gl-preview.is-allowed::before'),
    'Camera on only while the camera is on');
assert.ok(/_glPv\.failed = key;\s*const failedBox = document\.getElementById\('gl-preview'\);\s*if \(failedBox\) failedBox\.dataset\.state = 'failed';/.test(ws),
    'a failed camera leaves the on state');
// The address is a link, the copy button turns into a tick.
assert.ok(/\.gl-live-at-a \{[^}]*text-decoration: underline/.test(bcss), 'the address looks like a link');
assert.ok(/ic\.className = 'fa-solid fa-check'/.test(ws), 'copying shows a tick on the button');

// ── The studio: the black note follows the camera, not the stream ──
assert.ok(/const track = stream && stream\.getVideoTracks\(\)\[0\];/.test(bjs), 'the watch reads the current camera track');
assert.ok(bjs.includes("if (ss._lightStream === stream && ss._lightTrack === track && ss._lightSource === source && track.readyState === 'live') return;"),
    'a flipped (new or ended) track, or a preview that came or went, starts a new watch');
assert.ok(!/if \(ss\._lightStream === stream\) return;/.test(bjs), 'the old stream-only key is gone');
assert.ok(bjs.includes('ss._lightTrack = null;'), 'a stopped watch forgets its track');
// Its words at the top under the studio's bar, not at the foot among the chat, the box and More.
// 12-14: the notes are one stack (the camera note and the recording offer), and the stack sits there.
assert.ok(/body\.bc-studio-on \.bc-notes \{\s*position: fixed; z-index: 1216; top: calc\(64px \+ env\(safe-area-inset-top, 0px\)\); bottom: auto;/.test(bcss),
    'the studio\'s camera note sits at the top');
assert.ok(/const box = _bcNotes\(true\);[\s\S]{0,400}box\.prepend\(note\);/.test(bjs), 'the camera note goes into the stack');
// The composer is one pill: no darker box inside it.
assert.ok(bcss.includes('body.bc-studio-on #bc-chat-sidebar form.ovc-v2 #bc-chat-input { background: transparent; border: 0; border-radius: 0; }'),
    'the studio\'s box has no box of its own inside the pill');

// ── A viewer on a phone, a portrait stream: the chat over the picture is drawn ──
const portrait = ccss.slice(ccss.indexOf('/* ── A portrait stream: the picture is the screen ── */'), ccss.indexOf('/* ── Sections, not tabs'));
assert.ok(portrait.length > 1000, 'the portrait block is found');
assert.ok(!/mask-image:(?!\s*none)/.test(portrait), 'no mask over a playing picture (it took the chat out of the picture)');
assert.ok(/> \.chat-sidebar \.chat-msg \{\s*width: fit-content;[^}]*background: rgba\(0, 0, 0, \.42\);/.test(portrait), 'each line on its own shade');
assert.ok(portrait.includes('> .chat-sidebar form.ovc-v2 :is(textarea, input) { background: transparent; border: 0; }'), 'the box is one pill');
// Nothing else on the live watch screen masks over the video either.
const watch = ccss.slice(ccss.indexOf('/* ── Watching on a phone (2026-10-31)'), ccss.indexOf('/* ── Sections, not tabs'));
assert.ok(!/mask-image:(?!\s*none)/.test(watch), 'no mask anywhere on the phone watch screen');

console.log('phone-golive-studio-watch: ok');
