'use strict';
const assert = require('node:assert/strict');
const { test } = require('node:test');
const vm = require('node:vm');
const { recordBannedWidths, assertBannedWidths, measureLegalTargets, assertLegalTargets } =
    require('./helpers/live-polish-probes');

function replayFrames(width, changes = {}, { beforeDone } = {}) {
    let next, frame;
    const window = { get innerWidth() { return frame.viewport; } };
    const document = {
        get documentElement() { return frame.hasRoot ? { scrollWidth: frame.scroll } : null; },
        get readyState() { return frame.loaded ? 'complete' : 'loading'; },
        querySelector() {
            return frame.hasStamp ? { getAnimations: () => [{ animationName: 'slam', playState: frame.slam }] } : null;
        },
    };
    vm.runInNewContext(`(${recordBannedWidths})(100)`, {
        window, document, requestAnimationFrame: (record) => { next = record; },
    });
    // 60Hz; rendered times include 16 and 33ms, not just the 25ms timer ticks.
    for (const now of [0, 16, 33, 50, 67, 83, 100, 117, 133, 150, 167, 183, 200]) {
        frame = {
            viewport: width, scroll: width, hasRoot: now > 0, hasStamp: now >= 16,
            slam: now < 67 ? 'running' : 'finished', loaded: now >= 67,
            ...changes[now],
        };
        const run = next;
        assert.equal(typeof run, 'function');
        next = undefined;
        run(now);
        if (now === 150) beforeDone?.(window.__ovBannedWidths);
        if (window.__ovBannedWidths.done) break;
    }
    assert.equal(next, undefined, 'probe stops requesting frames after settle');
    return window.__ovBannedWidths;
}

test('sampled render frames detect a single transient width change, even before load', () => {
    for (const width of [390, 1280]) {
        const check = (state) => assertBannedWidths(`banned @${width}`, width, state);
        check(replayFrames(width, {}, { beforeDone: (state) => assert.equal(state.done, false) }));
        assert.throws(() => check(replayFrames(width, { 16: { viewport: width === 390 ? 669 : 2078 } })),
            /layout viewport stays/);
        assert.throws(() => check(replayFrames(width, { 33: { scroll: width === 390 ? 669 : 2078 } })),
            /sideways overflow/);
        assert.throws(() => check(replayFrames(width, { 167: { scroll: width + 1 } })), /sideways overflow/);
        const state = replayFrames(width);
        assert.throws(() => check({ ...state, sawSlam: false }), /sampled the stamp/);
        assert.throws(() => check({ ...state, done: false }), /through settle/);
    }
});

function measureTargets(route, { brand, footer, missing } = {}) {
    const control = (textContent, change) => ({
        textContent,
        getBoundingClientRect() { return { width: 55, height: 44, ...change }; },
        checkVisibility({ opacityProperty, visibilityProperty }) {
            assert.equal(opacityProperty, true, 'check rendered opacity including ancestors');
            assert.equal(visibilityProperty, true, 'check rendered CSS visibility');
            return !(change?.transparent || change?.ancestorTransparent || change?.hidden);
        },
    });
    const names = ['OpenVibe.Live', 'Terms of Service', 'DMCA Policy', 'Open Source', 'Discord'];
    if (route === '/privacy') names.push('Privacy Policy');
    const document = {
        querySelector: () => control('OpenVibe.Live', brand),
        querySelectorAll: () => names.filter((name) => name !== missing).map((name) =>
            control(name, name === 'DMCA Policy' ? footer : null)),
    };
    return vm.runInNewContext(`(${measureLegalTargets})()`, { document });
}

test('legal geometry requires expected visible 44px targets without rounding', () => {
    for (const route of ['/tos', '/dmca', '/privacy']) {
        const check = (change) => assertLegalTargets(route, route, measureTargets(route, change));
        check();
        for (const change of [{ transparent: true }, { ancestorTransparent: true }, { hidden: true }, { width: 0 }]) {
            assert.throws(() => check({ brand: change }), /topbar brand visible/);
            assert.throws(() => check({ footer: change }), /present and visible/);
        }
        assert.throws(() => check({ brand: { height: 43.594 } }), /topbar brand visible/);
        assert.throws(() => check({ footer: { height: 43.594 } }), />=44px/);
        assert.throws(() => check({ missing: 'Discord' }), /present and visible/);
        if (route === '/privacy') assert.throws(() => check({ missing: 'Privacy Policy' }), /present and visible/);
    }
});
