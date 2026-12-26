'use strict';

const assert = require('node:assert/strict');

// Serialized as a new-document script; keep all its dependencies in the browser.
function recordBannedWidths(settleMs) {
    const result = window.__ovBannedWidths = {
        frames: 0, sawSlam: false, done: false,
        minViewport: Infinity, maxViewport: 0, maxScrollWidth: 0,
    };
    let loadedAt;
    const record = (now) => {
        if (document.documentElement) {
            result.frames++;
            result.minViewport = Math.min(result.minViewport, window.innerWidth);
            result.maxViewport = Math.max(result.maxViewport, window.innerWidth);
            result.maxScrollWidth = Math.max(result.maxScrollWidth, document.documentElement.scrollWidth);
            if (!result.sawSlam) {
                result.sawSlam = document.querySelector('.stamp')?.getAnimations().some(
                    (animation) => animation.animationName === 'slam'
                        && (animation.pending || animation.playState === 'running'),
                ) ?? false;
            }
        }
        if (document.readyState === 'complete') loadedAt ??= now;
        if (loadedAt !== undefined && now - loadedAt >= settleMs) result.done = true;
        else requestAnimationFrame(record);
    };
    requestAnimationFrame(record);
}

function assertBannedWidths(at, width, result) {
    assert.ok(result?.done && result.frames >= 2 && result.sawSlam,
        `${at}: sampled the stamp from navigation through settle (${JSON.stringify(result)})`);
    assert.ok(result.minViewport === width && result.maxViewport === width,
        `${at}: layout viewport stays ${width}px (saw ${result.minViewport}–${result.maxViewport}px)`);
    assert.ok(result.maxScrollWidth <= width,
        `${at}: no sideways overflow on a render frame (scrollWidth ${result.maxScrollWidth}px)`);
}

module.exports = { recordBannedWidths, assertBannedWidths };
