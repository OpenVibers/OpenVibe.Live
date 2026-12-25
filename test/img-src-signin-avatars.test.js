'use strict';
// Live's image policy lets the pictures of people who sign in with Google, GitHub or Twitch show: the shared bar (your own
// avatar), the Network's feed cards and the footer's online strip draw them directly from those hosts, and Live's
// img-src is a list, not https: (Codex's recheck of 12-09: four avatars.githubusercontent.com refusals on the home once
// the feed loaded; 12-23: a Twitch account's picture refused six times on the home). The Network keeps people's pictures on
// openvibe.media or where the account they sign in with has them.
//   node test/img-src-signin-avatars.test.js
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const index = fs.readFileSync(path.join(__dirname, '..', 'server', 'index.js'), 'utf8');
const img = (index.match(/imgSrc:\s*\[([^\]]*)\]/) || [])[1] || '';
assert.ok(img, 'Live has an image policy list');
assert.ok(img.includes('"https://lh3.googleusercontent.com"'), 'a Google account\'s picture shows');
assert.ok(img.includes('"https://avatars.githubusercontent.com"'), 'a GitHub account\'s picture shows');
assert.ok(img.includes('"https://static-cdn.jtvnw.net"'), 'a Twitch account\'s picture shows');
assert.ok(img.includes('"https://openvibe.media"'), 'pictures uploaded to OpenVibe show');
assert.ok(!/"https:"/.test(img), 'the list stays a list (other platforms\' pictures go through /api/img-proxy)');
console.log('img-src-signin-avatars: Google, GitHub and Twitch pictures allowed, the list kept: passed');
