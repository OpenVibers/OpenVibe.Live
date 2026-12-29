/**
 * The hero's sparks draw off the main thread where the browser can (2026-11-28): drawn on the page, every frame of the
 * drift went through the page's style, paint and layer work (a tablet's idle home at 4x CPU: ~200 frames, 0.8 s of style
 * and long frames a tap waited behind, per 10 s). On an OffscreenCanvas in a worker the frames never touch the page
 * (idle 2.46 -> 1.54 s per 10 s). Without OffscreenCanvas, the same drawing runs on the page as before.
 *
 * - sparkLoop is self-contained (no outside names), so the worker can run its source; run/size/stop drive it.
 * - The worker source is built from sparkLoop itself, so the two never drift apart.
 * - The page hands the canvas over (transferControlToOffscreen) and only posts run/size/stop; the hero off screen or the
 *   tab hidden stops the drawing either way, and so does the hero resting while nobody is there (12-28: the last frame holds).
 *
 *   node test/home-sparks-worker.test.js
 */
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'home-fx.js'), 'utf8');
const a = src.indexOf('    function sparkLoop(ctx, o, raf, caf) {');
const b = src.indexOf('    // The worker: sparkLoop on the canvas', a);
assert.ok(a > 0 && b > a, 'sparkLoop is one function');
const loopSrc = src.slice(a, b);

// It runs on a fake canvas with nothing from outside: draws while running, stops when told, resizes its canvas.
const ctx = { vm: 0, canvas: { width: 0, height: 0 } };
const calls = { arc: 0, clear: 0 };
Object.assign(ctx, { clearRect: () => calls.clear++, beginPath() {}, arc: () => calls.arc++, fill() {}, globalAlpha: 1, shadowBlur: 0, fillStyle: '', shadowColor: '' });
const frames = [];
const sandbox = { Math };
vm.createContext(sandbox);
vm.runInContext(loopSrc + '\nthis.sparkLoop = sparkLoop;', sandbox);
const loop = sandbox.sparkLoop(ctx, { w: 400, h: 300, glow: 0, colors: ['1,2,3'] }, (f) => { frames.push(f); return frames.length; }, () => {});
loop.run(true);
for (let t = 0; t < 10 && frames.length; t++) frames.shift()(1000 + t * 20);
assert.ok(calls.clear >= 5 && calls.arc > 0, `it draws while running (${calls.clear} frames, ${calls.arc} sparks)`);
loop.run(false);
const before = calls.clear;
while (frames.length) frames.shift()(5000);
assert.strictEqual(calls.clear, before, 'stopped: no more frames drawn');
loop.size(800, 500);
assert.deepStrictEqual([ctx.canvas.width, ctx.canvas.height], [800, 500], 'a resize sizes its canvas');

assert.ok(src.includes('const sparkLoop = ${sparkLoop.toString()};'), 'the worker runs sparkLoop\'s own source');
assert.ok(src.includes("canvas.transferControlToOffscreen()") && src.includes("worker.postMessage({ type: 'init', canvas: off, ...opts }, [off]);"), 'the page hands the canvas to the worker');
assert.ok(src.includes("control = sparkLoop(canvas.getContext('2d'), opts,"), 'without OffscreenCanvas it draws here, as before');
assert.ok(src.includes("const sync = () => control.run(!document.hidden && heroOnScreen && !hero.hasAttribute('data-fx-rest'));"), 'off screen, hidden or at rest: no drawing, either way');
assert.ok(src.includes("hero.addEventListener('hfx-rest', sync);") && src.includes("hero.removeEventListener('hfx-rest', sync);"), 'the hero resting or waking draws again or stops (attachHeroRest)');
console.log('home-sparks-worker: the sparks draw in a worker where they can, the same drawing on the page where not');
