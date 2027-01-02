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
 * - At most 30 frames a second, and a third fewer sparks on a phone (12-29: at 60 the worker took 2.8 s of a phone's
 *   processor in the home's first 8 s, 4x slower).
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
Object.assign(ctx, { setTransform() {}, clearRect: () => calls.clear++, beginPath() {}, arc: () => calls.arc++, fill() {}, globalAlpha: 1, shadowBlur: 0, fillStyle: '', shadowColor: '' });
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
assert.deepStrictEqual([ctx.canvas.width, ctx.canvas.height], [400, 250], 'a resize sizes its canvas: half the hero, a quarter of the pixels (2027-01-01)');
assert.ok(!/shadowBlur|shadowColor/.test(loopSrc), 'the glow is a fainter spark, not a blur on every frame');

// At most 30 frames a second (12-29): a 60 Hz screen's frames draw every other one, a 120 Hz screen's every fourth, and
// the drift is by time, so a spark goes as far in a second either way.
function drawsPerSecond(hz) {
    const c = { clear: 0 }, q = [];
    const cx = Object.assign({ canvas: { width: 0, height: 0 } }, { setTransform() {}, clearRect: () => c.clear++, beginPath() {}, arc() {}, fill() {}, globalAlpha: 1, shadowBlur: 0, fillStyle: '', shadowColor: '' });
    const l = sandbox.sparkLoop(cx, { w: 390, h: 800, glow: 0, colors: ['1,2,3'] }, (f) => { q.push(f); return q.length; }, () => {});
    l.run(true);
    for (let i = 0; i < hz && q.length; i++) q.shift()(1000 + (i * 1000) / hz);
    l.stop();
    return c.clear;
}
for (const hz of [60, 120]) { const n = drawsPerSecond(hz); assert.ok(n >= 28 && n <= 31, `${hz} Hz: ${n} frames drawn in a second`); }
// The page's count of sparks (fewer on a phone) is the one drawn.
const few = { n: 0 };
Object.assign(ctx, { arc: () => few.n++ });
const phone = sandbox.sparkLoop(ctx, { w: 390, h: 2000, glow: 0, colors: ['1,2,3'], n: 15 }, (f) => { frames.push(f); return frames.length; }, () => {});
phone.run(true);
frames.shift()(9000);
phone.stop();
assert.ok(few.n > 0 && few.n <= 15, `a phone draws the page's count (${few.n} of 15)`);
assert.ok(/n: COARSE \? Math\.min\(46, Math\.max\(12, Math\.round\(w \/ 26\)\)\) : 0/.test(src), 'a phone asks for a third fewer (15 on a 390 px hero, 22 before)');

assert.ok(src.includes('const sparkLoop = ${sparkLoop.toString()};'), 'the worker runs sparkLoop\'s own source');
assert.ok(src.includes("canvas.transferControlToOffscreen()") && src.includes("worker.postMessage({ type: 'init', canvas: off, ...opts }, [off]);"), 'the page hands the canvas to the worker');
assert.ok(src.includes("control = sparkLoop(canvas.getContext('2d'), opts,"), 'without OffscreenCanvas it draws here, as before');
assert.ok(src.includes("const sync = () => control && control.run(!document.hidden && heroOnScreen && !scrolling && !hero.hasAttribute('data-fx-rest'));"), 'off screen, hidden, while the page scrolls or at rest: no drawing, either way');
// The hero's size from a ResizeObserver (12-29): read right after the canvas went in, it forced a restyle and layout of the whole page.
const sparks = src.slice(src.indexOf('function startSparks'), src.indexOf('// ── Cursor spotlight'));
const observed = sparks.slice(0, sparks.indexOf('// Older engines also lack OffscreenCanvas.'));
assert.ok(observed.includes("if (typeof ResizeObserver === 'function')") && observed.includes('const ro = new ResizeObserver((entries) => {') && observed.includes('if (control) control.size(w, h); else { begin(w, h); sync(); }') && !/getBoundingClientRect|offsetWidth|offsetHeight/.test(observed), 'with a ResizeObserver the sparks read no layout: the size comes from its report');
assert.ok(sparks.includes("window.addEventListener('resize', measure)") && sparks.includes("window.removeEventListener('resize', measure)") && sparks.includes('stopSize();'), 'the older engine measures on resize and removes the listener when sparks stop');
assert.ok(src.includes("hero.addEventListener('hfx-rest', sync);") && src.includes("hero.removeEventListener('hfx-rest', sync);"), 'the hero resting or waking draws again or stops (attachHeroRest)');
console.log('home-sparks-worker: the sparks draw in a worker where they can, the same drawing on the page where not');
