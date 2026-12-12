'use strict';
// /chat reaches the bottom of the screen (12-12, the owner's Global screenshot: "chat doesnt reach to bottom"). The page
// was 100dvh − navbar − 48 px: a 48 px band under the frame on a desktop, 10 px under the app bar on a phone. It takes
// Shared's measured bottom (--ovb-dock, else --ovnav-appbar-h) instead of a guess.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const css = fs.readFileSync(path.join(__dirname, '..', 'public/css/features/chatpage.css'), 'utf8');
assert.ok(!/- 48px\)/.test(css), 'no fixed 48 px under the chat');
const fill = /height: calc\(100dvh - var\(--navbar-h, 56px\) - var\(--ovb-dock, var\(--ovnav-appbar-h, 0px\)\)\);/g;
assert.strictEqual((css.match(fill) || []).length, 2, 'desktop and phone both fill to the bar or the foot');
console.log('chatpage-fills-height: /chat fills from the navbar to the app bar or the screen foot');
