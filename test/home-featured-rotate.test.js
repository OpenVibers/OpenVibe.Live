'use strict';
// The featured card rotates by itself (12-18, the owner: "auto scroll thru them"): with two or more streams live it moves
// on every 14 s of being watched, and never while it is off screen, hovered, focused, just touched, or playing sound.
const assert = require('assert'), fs = require('fs'), path = require('path');
const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'home-featured.js'), 'utf8');
const m = src.match(/\n {4}function rotatePaused\(\) \{[\s\S]*?\n {4}\}\n/);
assert.ok(m, 'home-featured.js has rotatePaused');
const make = (state, active = true, reduced = false) =>
    new Function('st', 'chatActive', 'rotationOff', 'reducedMotion', `${m[0]}; return rotatePaused;`)(
        state, () => active, () => state.userPaused || state.keyboardPaused, () => reduced);
const el = (focused) => ({ matches: (q) => q === ':focus-within' && focused });
const base = () => ({ count: 2, unmuted: false, hover: false, touchUntil: 0, el: el(false) });
assert.strictEqual(make(base())(), false, 'two live, on screen, untouched: it rotates');
assert.strictEqual(make({ ...base(), count: 1 })(), true, 'one stream live: nothing to rotate to');
assert.strictEqual(make(base(), false)(), true, 'off screen or tab hidden: paused');
assert.strictEqual(make({ ...base(), hover: true })(), true, 'a resting pointer pauses it');
assert.strictEqual(make({ ...base(), el: el(true) })(), true, 'a focused control inside pauses it');
assert.strictEqual(make({ ...base(), touchUntil: Date.now() + 5000 })(), true, 'a recent touch pauses it');
assert.strictEqual(make({ ...base(), unmuted: true })(), true, 'sound on pauses it');
assert.strictEqual(make({ ...base(), userPaused: true })(), true, 'explicit pause lasts beyond a mouse or focus change');
assert.strictEqual(make({ ...base(), keyboardPaused: true })(), true, 'keyboard focus stops rotation until a deliberate resume');
assert.strictEqual(make(base(), true, true)(), true, 'reduced motion keeps rotation off');
assert.ok(/const ROTATE_MS = 14000;/.test(src) && /armRotate\(d\);/.test(src) && /stopRotate\(\);/.test(src), 'every render starts a full turn; stop() ends it');
console.log('home-featured-rotate: rotates only while watched and untouched, with two or more live');
