'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const src = fs.readFileSync(path.join(__dirname, '../public/js/stream-player.js'), 'utf8');
const start = src.indexOf('(function ovControlsWake()');
assert.notEqual(start, -1);
const guard = src.slice(start, src.indexOf('})();', start) + 5);

function setup(opacity = 0) {
    let now = 400, drag = false, seeks = 0, timerId = 0;
    const listeners = {}, timers = new Map();
    const player = { id: 'video-container', classList: { contains: () => false } };
    const overlay = { style: {}, closest: () => player };
    const bar = { closest: () => overlay };
    vm.runInNewContext(guard, { document: { addEventListener(type, fn) { listeners[type] = fn; } },
        performance: { now: () => now }, getComputedStyle: () => ({ opacity: overlay.style.opacity || opacity }),
        clearTimeout: id => timers.delete(id), setTimeout: (fn, delay) => { timers.set(++timerId, [now + delay, fn]); return timerId; } });
    return {
        enter() { this.fire('pointerenter', { target: player }); },
        show(value) { opacity = value; },
        pinned() { player.classList.contains = name => name === 'always-show-controls'; },
        tick(ms) { now += ms; for (const [id, [at, fn]] of timers) if (now >= at) { timers.delete(id); fn(); } },
        fire(type, options = {}) {
            let stopped = false;
            listeners[type]?.({ type, pointerId: 3, pointerType: 'mouse', detail: 1, target: bar,
                preventDefault() {}, stopImmediatePropagation() { stopped = true; }, ...options });
            if (stopped) return false;
            if (type === 'mousedown' || type === 'touchstart') drag = true;
            if (type === 'mousemove' && drag) seeks++;
            if (type === 'mouseup' || type === 'touchend') drag = false;
            if (type === 'click') seeks++;
            return true;
        },
        snap: () => [drag, seeks, overlay.style.opacity],
    };
}
function rejected(s, type, cancel = false) {
    const mouse = type === 'mouse';
    const opts = { pointerType: type };
    assert.equal(s.fire('pointerdown', opts), false, 'wake press cannot reach the player');
    assert.equal(s.fire(mouse ? 'mousedown' : 'touchstart', opts), false);
    s.fire('mousemove', opts);
    assert.deepEqual(s.snap(), [false, 0, '1'], 'controls woke without a drag or seek');
    s.fire(cancel ? 'pointercancel' : 'pointerup', opts);
    s.fire(cancel ? 'touchcancel' : mouse ? 'mouseup' : 'touchend', opts);
    if (!cancel) assert.equal(s.fire('click', opts), false, 'its release click cannot seek');
    assert.deepEqual(s.snap(), [false, 0, '1']);
    assert.equal(s.fire('click', { detail: 0 }), true, 'an independent keyboard activation still works');
    s.tick(125);
    assert.equal(s.fire('pointerdown', opts), true, 'a fresh visible press works');
    assert.equal(s.fire(mouse ? 'mousedown' : 'touchstart', opts), true);
    assert.equal(s.snap()[0], true, 'a visible press starts the ordinary drag');
    s.fire('pointerup', opts); s.fire(mouse ? 'mouseup' : 'touchend', opts); s.fire('click', opts);
    assert.equal(s.snap()[1], 2, 'one keyboard and one fresh pointer activation');
}

// With Motion Off a hover flips computed opacity before the first mouse press, even though it only just woke.
{ const s = setup(0); s.enter(); s.show(1); rejected(s, 'mouse'); }
{ const s = setup(0.5); s.enter(); rejected(s, 'mouse'); }
rejected(setup(0), 'touch');
rejected(setup(0), 'touch', true);
{ const s = setup(1); s.enter(); s.tick(125); assert.equal(s.fire('pointerdown'), true); }
{ const s = setup(1); s.pinned(); s.enter(); assert.equal(s.fire('pointerdown'), true); }
console.log('controls-wake: Motion Off, fading, touch, cancel, keyboard and visible pointer pass');
