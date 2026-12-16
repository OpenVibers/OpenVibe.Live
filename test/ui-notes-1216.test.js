'use strict';
// UI notes fixed on 12-16 (Live):
//   #976, #1231  "Skip to content" lands on the page that is showing: Live's pages are sections and none is #main, so
//                Enter added #main, focus stayed on the link and the next Tab went back to the bar;
//   #873, #874   the "From X's stream" and Global badges read on a light theme (2.36:1 and 2.11:1 on Bright's chat):
//                their words take the page's text colour into the hue, darker still on a light theme;
//   #1250        guests read "Sign in for your Rundown", so the public stories stay plainly public.
//   node test/ui-notes-1216.test.js
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');

const app = read('public/js/app.js');
const skip = app.slice(app.indexOf("e.target.closest('a.ovnav-skip')") - 200, app.indexOf("window.addEventListener('popstate'"));
assert.ok(/document\.querySelector\('\.page\.active'\)/.test(skip), 'the page that is showing');
assert.ok(/e\.preventDefault\(\);[\s\S]*page\.setAttribute\('tabindex', '-1'\)[\s\S]*page\.focus\(/.test(skip), 'takes the focus');
assert.ok(/\}, true\);\s*$/.test(skip.trim() + '\n') || /\}, true\);/.test(skip), 'before anything else hears the click');

const css = read('public/css/style.css');
assert.match(css, /\.chat-crossfeed-global \{\s*background: rgba\(99, 179, 237, 0\.18\); color: color-mix\(in srgb, #63b3ed 55%, var\(--text-primary/);
assert.match(css, /\.chat-crossfeed-stream \{\s*background: rgba\(237, 137, 54, 0\.18\); color: color-mix\(in srgb, #ed8936 55%, var\(--text-primary/);
assert.match(css, /html\[data-theme-mode="light"\] \.chat-crossfeed-global \{ color: color-mix\(in srgb, #1d6fa5 70%/);
assert.match(css, /\.page\.is-skip-target:focus \{ outline: none; \}/);

const rd = read('public/js/rundown.js');
assert.ok(rd.includes('<a href="/api/auth/sso/login?next=%2Frundown">Sign in for your Rundown</a>'), 'guests read what it does');
console.log('ui-notes-1216: skip lands on the page, source badges read on light themes, the Rundown says Sign in');
