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

// Serialized into the actual legal page. Footers are normally below the fold:
// test whether they render, not whether they intersect the initial viewport.
function measureLegalTargets() {
    function measure(element) {
        const rect = element?.getBoundingClientRect();
        return {
            height: rect?.height ?? 0,
            visible: Boolean(rect?.width && rect.height && element.checkVisibility({
                opacityProperty: true, visibilityProperty: true,
            })),
        };
    }
    return {
        brand: measure(document.querySelector('.topbar-brand')),
        links: [...document.querySelectorAll('.page-footer a')].map((link) => ({
            label: link.textContent.replace(/\s+/g, ' ').trim(),
            ...measure(link),
        })),
    };
}

const EXPECTED_LINKS = {
    '/dmca': ['OpenVibe.Live', 'Terms of Service', 'DMCA Policy', 'Open Source', 'Discord'],
    '/tos': ['OpenVibe.Live', 'Terms of Service', 'DMCA Policy', 'Open Source', 'Discord'],
    '/privacy': ['OpenVibe.Live', 'Terms of Service', 'Privacy Policy', 'DMCA Policy', 'Open Source', 'Discord'],
};

function assertLegalTargets(at, route, { brand, links }) {
    assert.ok(brand.visible && brand.height >= 44, `${at}: topbar brand visible and >=44px (got ${brand.height})`);
    for (const label of EXPECTED_LINKS[route]) {
        const link = links.find((entry) => entry.label === label);
        assert.ok(link?.visible, `${at}: footer link "${label}" present and visible`);
    }
    for (const { label, height, visible } of links) {
        if (visible) assert.ok(height >= 44, `${at}: footer link "${label}" >=44px (got ${height})`);
    }
}

module.exports = { recordBannedWidths, assertBannedWidths, measureLegalTargets, assertLegalTargets };
