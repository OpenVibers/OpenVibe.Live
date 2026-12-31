'use strict';

// Deliberately no frame, device, or service: check only the style projection.
const assert = require('node:assert/strict');
const { applyClip, clipPathFor } = require('../public/js/bot-embed.js');
const frame = { style: {} };
const overlay = (hit) => ({ mode: 'overlay', hit });
const one = [{ x: 10, y: 20, w: 44, h: 44 }];

applyClip(frame, overlay(one));
assert.equal(frame.style.clipPath, clipPathFor(one), 'a shown rectangle stays clipped as before');
applyClip(frame, overlay([]));
assert.equal(frame.style.clipPath, 'path("M0 0 Z")', 'an explicitly empty overlay keeps an empty clip');
applyClip(frame, overlay(one));
assert.equal(frame.style.clipPath, clipPathFor(one), 'a later nonempty overlay replaces the empty clip');
applyClip(frame, overlay([]));
assert.equal(frame.style.clipPath, 'path("M0 0 Z")', 'the next empty overlay remains empty');
applyClip(frame, null);
assert.equal(frame.style.clipPath, '', 'leaving overlay mode clears the old clip');
applyClip(frame, overlay(undefined));
assert.equal(frame.style.clipPath, '', 'a legacy missing list keeps its existing meaning');
applyClip(frame, { mode: 'panel', hit: [] });
assert.equal(frame.style.clipPath, '', 'a non-overlay message is not clipped');
assert.equal(clipPathFor([]), null, 'the existing geometry helper is unchanged');
console.log('bot-empty-overlay-clip: 8 assertions passed');
