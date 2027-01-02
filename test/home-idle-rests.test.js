/**
 * The home costs little while it sits still (2026-11-28; a tablet at 4x CPU, idle: 5.1 s of every 10 s on the main thread).
 *
 * - The Live Now dot's glow is a layer of its own that only fades (an animated drop-shadow filter re-layered the whole page
 *   every frame, 2.3 s of every 10 s); the dot itself only scales.
 * - The hero's row of apps is openvibe-shared's (ov-app-row.js), which stops when it is off screen or the tab is hidden.
 *
 *   node test/home-idle-rests.test.js
 */
'use strict';
require('./helpers/no-db-guard.js');
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'css', 'home-fx.css'), 'utf8');
const live = /@keyframes hfxLive \{([^\n]*)\}\n/.exec(css)[1];
assert.ok(!/filter|shadow/.test(live), `the dot only scales: ${live}`);
assert.ok(/@keyframes hfxLiveGlow \{ 0%,100% \{ opacity: 0; \} 50% \{ opacity: 1; \} \}/.test(css), 'its glow only fades');
assert.ok(/#page-home \.section-header h2 \.live-dot::after \{[^}]*animation: hfxLiveGlow [^;]* 7;/.test(css), 'the glow is the dot\'s own layer, and ends after seven beats (2027-01-01)');

assert.ok(!/hb(Wave|Pulse|Spark|Orbit)/.test(css), 'the five tiles and their waves are gone (12-21: one row of apps, which rests off screen)');
console.log('home-idle-rests: the live dot glows on its own layer');
