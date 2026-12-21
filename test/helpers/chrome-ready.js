'use strict';

const assert = require('node:assert/strict');
const h = require('openvibe-shared/browser-harness');

// These fixture pages live on one loopback origin. Do not let their unrelated
// production assets or long polls gate a local assertion (or touch a live service).
const localChromeArgs = ['--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'];

async function gotoReady(page, url, { timeout = 15000, canonicalPath, mounted } = {}) {
    const target = new URL(url);
    assert.ok(target.protocol === 'http:' && target.hostname === '127.0.0.1', 'only a loopback HTTP fixture');
    page.state.doc = null;
    const result = await page.send('Page.navigate', { url });
    assert.ok(!result.errorText, result.errorText);
    // A route may switch to its exact canonical URL with replaceState after the same document responds.
    // Accept that only with an explicit mounted control, not an arbitrary redirect or a preloaded fragment.
    const urls = [target.href];
    if (canonicalPath) {
        const canonical = new URL(canonicalPath, target);
        assert.ok(canonical.origin === target.origin && mounted, 'a canonical fixture path requires a same-origin URL and a mounted control');
        urls.push(canonical.href);
    }
    const ready = '(() => { const routes = ' + JSON.stringify(urls) + ', sel = ' + JSON.stringify(mounted || null) + ';' +
        'const el = sel && document.querySelector(sel); return routes.includes(location.href) && ' +
        '(document.readyState === "complete" || performance.getEntriesByType("navigation")[0]?.domContentLoadedEventEnd > 0) && ' +
        '(!sel || !!el?.getClientRects().length && getComputedStyle(el).visibility === "visible"); })()';
    await h.eventually(async () => {
        assert.strictEqual(page.state.doc?.url, url, 'the requested fixture document responded');
        assert.strictEqual(page.state.doc?.status, 200, 'the real fixture page returned 200');
        assert.ok(await page.evaluate(ready), 'the new document reached DOMContentLoaded');
    }, { timeout, every: 25 });
}

// Layout can follow a synchronous state change one paint later. Wait for its
// own finite transitions (not a spinner, player or unrelated CDN script).
async function afterPaint(page, selectors = []) {
    const paint = 'new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))';
    await page.evaluate(paint);
    const snapshot = JSON.stringify(selectors);
    await page.evaluate('(async () => {' +
        'const relevant = ' + snapshot + '.flatMap(s => [...document.querySelectorAll(s)]);' +
        'const running = relevant.flatMap(el => el.getAnimations()).filter(a => ' +
        '(a.playState === "running" || a.pending) && Number.isFinite(a.effect?.getComputedTiming().endTime));' +
        'await Promise.all(running.map(a => a.finished.catch(() => {})));' +
        'await ' + paint + ';' +
    '})()');
}

// Drive one active, real timer callback without changing the clocks of CSS,
// media, requests, or unrelated timers. A consumed timeout never fires twice.
async function captureTimer(page, spec) {
    await page.send('Page.addScriptToEvaluateOnNewDocument', { source: '(' + (({ kind, name, contains, period, manual }) => {
        const single = kind === 'timeout';
        const setter = single ? 'setTimeout' : 'setInterval', clearer = single ? 'clearTimeout' : 'clearInterval';
        const set = window[setter].bind(window), clear = window[clearer].bind(window);
        let active = null;
        window[setter] = (fn, ms, ...args) => {
            if (typeof fn !== 'function' || ms !== period || (name && fn.name !== name)
                || (contains && !Function.prototype.toString.call(fn).includes(contains))) return set(fn, ms, ...args);
            const call = () => {
                if (single && active?.id === id) active = null;
                return fn.apply(window, args);
            };
            // For phase-controlled fixtures keep a cancellable native handle,
            // but let the test consume the matched production timeout explicitly.
            const id = set(call, single && manual ? 0x7fffffff : ms);
            active = { id, call };
            return id;
        };
        window[clearer] = (id) => {
            if (active?.id === id) active = null;
            return clear(id);
        };
        window.advanceFixtureTimer = async () => {
            if (!active) return false;
            const { id, call } = active;
            if (single) clear(id);
            await call();
            return true;
        };
    }).toString() + ')(' + JSON.stringify(spec) + ')' });
}

module.exports = { afterPaint, captureTimer, gotoReady, localChromeArgs };
