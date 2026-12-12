/**
 * The phone studio's "Watch as a viewer" and "Full page" (12-12, Maticus's GrassBot stream: "watch as viewer looks
 * bad", "full page is broken").
 *
 * Watch as a viewer played the whole channel page inside the studio, a second chat and composer in it; it now plays the
 * stream's own player (/@user[/slot]/popout) in a 16:9 card and says it costs battery. The popout's waiting screen has
 * its own few styles (no channel.css there): a title and a line, no engine steps. Leaving for the full page, and opening
 * the preview, take the "You're live" card away (it stayed over the page).
 *
 *   node test/studio-viewer-preview.test.js
 */
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const read = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');
const bc = read('public/js/broadcast.js');
const studio = read('public/js/broadcast-studio.js');
const css = read('public/css/features/broadcast.css');
const embed = read('server/streaming/channel-embed.js');

assert.match(bc, /const player = currentUser\?\.username \? `\/@\$\{encodeURIComponent\(currentUser\.username\)\}\$\{slot != null \? `\/\$\{encodeURIComponent\(slot\)\}` : ''\}\/popout` : url;\n\s+return bcStudio\.showViewer\(player\);/, 'the player only');
assert.match(studio, /function showViewer\(url\) \{\n\s+closeViewer\(\);\n\s+document\.querySelectorAll\('\.bcs-livecard'\)\.forEach\(\(n\) => n\.remove\(\)\);/);
assert.match(studio, /It plays your stream a second time: close it to save battery\./);
assert.match(studio, /function leave\(target\) \{\n\s+st\.dismissedFor = activeId\(\);\n(?:\s+\/\/.*\n)+\s+document\.querySelectorAll\('\.bcs-livecard'\)\.forEach\(\(n\) => n\.remove\(\)\);/, 'leaving takes the card along');
assert.match(css, /\.bcs-viewer \{ height: auto; \}\n\.bcs-viewer-frame \{ flex: none; aspect-ratio: 16 \/ 9; height: auto; \}/);
assert.match(embed, /\.player-loader-shell\{position:absolute;inset:0;display:grid;place-content:center;/);
assert.match(embed, /\.player-loader-visual,\.player-loader-steps,[^{]*\.player-loader-diagnostics[^{]*\{display:none!important\}/, 'no engine steps in a player alone');
console.log('studio preview: the player alone, 16:9, a quiet wait; the live card goes with the studio');
