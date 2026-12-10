'use strict';
/**
 * Hangs and deaths in the real-user measurements (12-10: a viewer kept getting "Page Unresponsive" on /@alex/irl, and
 * nothing said what froze the page). Checked here:
 *   - a hang beacon (a frame of 2 s or more) is counted by page, device and the script that ran longest, with the
 *     worst, how many were live and the most style and layout; it adds no page-load sample;
 *   - a script name that is a path, a query or words is never kept ("?" instead); short frames are refused;
 *   - a death beacon is counted by page and device;
 *   - the visit's longest frame is a metric where 0 is real;
 *   - the gauges, the snapshot, and the state that survives a restart (junk in a saved state is left out);
 *   - ov-rum.js: in a sandbox with a fake long-animation-frame observer and sessionStorage, a 3 s frame sends one hang
 *     beacon naming "chat.js:render event-listener", a 1 s frame sends none, the fourth hang is not sent, a heartbeat
 *     is kept while visible and cleared on hide and pagehide, and a load that finds one reports a death.
 *
 *   node test/rum-hangs.test.js
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { createRum } = require('../server/web/rum');

// --- the server ---------------------------------------------------------------------------------------------------
{
    let t = 1e12;
    const rum = createRum({ now: () => t });
    const hang = (over) => rum.record(Object.assign({ kind: 'hang', path: '/@alex/irl', w: 390, hang: 3000, hang_on: 'chat.js:render event-listener', hang_layout: 900, hang_live: 1 }, over));
    assert.strictEqual(hang(), true);
    assert.strictEqual(hang({ hang: 5200, hang_layout: 4000, hang_live: 0 }), true);
    assert.strictEqual(hang({ hang: 1999 }), false, 'a frame under 2 s is not a hang');
    assert.strictEqual(hang({ hang: 700000 }), false, 'out of range');
    hang({ hang_on: '/js/chat.js?token=abc', path: '/' });
    hang({ hang_on: 'hello there, my name is', path: '/' });
    hang({ hang_on: 'event-listener', path: '/', w: 1400 });
    rum.record({ kind: 'died', path: '/@alex/irl', w: 390, died_live: 1 });
    rum.record({ kind: 'died', path: '/@alex/irl', w: 390 });
    rum.record({ kind: 'died', path: '/vod/3', w: 1400 });

    const snap = rum.snapshot();
    assert.ok(!snap.pages['channel|phone'], 'a hang beacon adds no page-load sample');
    const ch = snap.hangs.find((h) => h.page === 'channel');
    assert.deepStrictEqual(ch, { page: 'channel', device: 'phone', on: 'chat.js:render event-listener', count: 2, worst: 5200, live: 1, layout: 4000 });
    const home = snap.hangs.filter((h) => h.page === 'home');
    assert.deepStrictEqual(home.map((h) => [h.device, h.on, h.count]).sort(), [['desktop', 'event-listener', 1], ['phone', '?', 2]]);
    assert.deepStrictEqual(snap.died, [{ page: 'channel', device: 'phone', count: 2, live: 1 }, { page: 'vod', device: 'desktop', count: 1, live: 0 }]);
    assert.ok(rum.hangsGauge().some((g) => g.labels.on === 'chat.js:render event-listener' && g.value === 2));
    assert.ok(rum.diedGauge().some((g) => g.labels.page === 'channel' && g.value === 2));

    // The visit's longest frame: 0 is a real reading (no frame over 50 ms).
    for (let i = 0; i < 6; i++) rum.record({ path: '/@alex', w: 390, fcp: 900, hang: i < 4 ? 0 : 400 });
    const h = rum.snapshot().pages['channel|phone'].hang;
    assert.strictEqual(h.n, 6);
    assert.strictEqual(h.p50, 0);

    // Across a restart: put back, and junk left out.
    const saved = JSON.parse(JSON.stringify(rum.state()));
    saved.hangs.push(['channel|phone|/etc/passwd', 3, 3000, 0, 0], ['bad', 1, 1, 0, 0], ['channel|watch|x.js', 1, 3000, 0, 0]);
    saved.died.push(['channel|phone|extra', 4, 0]);
    const again = createRum({ now: () => t + 1000 });
    assert.strictEqual(again.restore(saved), true);
    const s2 = again.snapshot();
    assert.deepStrictEqual(s2.hangs.find((x) => x.page === 'channel'), ch);
    assert.strictEqual(s2.hangs.length, 3, 'nothing malformed came back');
    assert.deepStrictEqual(s2.died, snap.died);
}

// --- the page script ----------------------------------------------------------------------------------------------
function page({ beatBefore = null, discarded = false } = {}) {
    const sent = [];
    const listeners = {};
    const store = new Map(beatBefore ? [['ov_rum_beat', JSON.stringify(beatBefore)]] : []);
    const intervals = new Map();
    let nextId = 1;
    const observers = {};
    class PO {
        constructor(fn) { this.fn = fn; }
        observe(o) { observers[o.type] = this.fn; }
    }
    PO.supportedEntryTypes = ['paint', 'largest-contentful-paint', 'layout-shift', 'longtask', 'event', 'long-animation-frame'];
    const doc = {
        visibilityState: 'visible', wasDiscarded: discarded,
        getElementById: (id) => (id === 'page-channel' ? { classList: { contains: (c) => c === 'ch-is-live' } } : null),
    };
    const win = {
        PerformanceObserver: PO,
        navigator: { sendBeacon: (url, body) => { sent.push(JSON.parse(body)); return true; }, userAgent: 'Mozilla/5.0 (Linux; Android 14) Chrome/143 Mobile', webdriver: false },
        document: doc,
        location: { pathname: '/@alex/irl', href: 'https://openvibe.live/@alex/irl' },
        innerWidth: 390,
        performance: { now: () => 1000, getEntriesByType: () => [] },
        sessionStorage: { getItem: (k) => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k) },
        addEventListener: (type, fn) => { (listeners[type] = listeners[type] || []).push(fn); },
        setInterval: (fn, ms) => { const id = nextId++; intervals.set(id, { fn, ms }); return id; },
        clearInterval: (id) => intervals.delete(id),
        URL, JSON, Math, Date, Number, String, Array, Object, Infinity,
        __ovErrs: [],
    };
    win.window = win;
    vm.createContext(win);
    vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'ov-rum.js'), 'utf8'), win);
    const fire = (type, ev = {}) => (listeners[type] || []).forEach((fn) => fn(ev));
    const frame = (duration, scripts) => observers['long-animation-frame']({ getEntries: () => [{ duration, startTime: 5000, renderStart: 5000 + duration - 200, scripts }] });
    return { sent, store, intervals, fire, frame, doc };
}

{
    const p = page();
    // a heartbeat while visible
    const beat = JSON.parse(p.store.get('ov_rum_beat'));
    assert.strictEqual(beat.p, '/@alex/irl');
    assert.strictEqual(beat.l, 1);
    assert.strictEqual(p.intervals.size, 1);
    // a 3 s frame: one beacon naming the script that ran longest (file name only, no query)
    p.frame(3000, [
        { duration: 400, sourceURL: 'https://openvibe.live/js/app.js?h=abc', sourceFunctionName: 'tick', invokerType: 'user-callback', forcedStyleAndLayoutDuration: 100 },
        { duration: 2300, sourceURL: 'https://openvibe.live/js/chat.js?h=1f2e', sourceFunctionName: 'render', invokerType: 'event-listener', forcedStyleAndLayoutDuration: 1500 },
    ]);
    assert.strictEqual(p.sent.length, 1);
    assert.deepStrictEqual(p.sent[0], { kind: 'hang', path: '/@alex/irl', w: 390, hang: 3000, hang_layout: 1800, hang_live: 1, hang_on: 'chat.js:render event-listener' });
    // a 1 s frame is not sent on its own
    p.frame(1000, []);
    assert.strictEqual(p.sent.length, 1);
    // a name that is not a function name is left out; at most three hang beacons a page
    p.frame(2500, [{ duration: 2400, sourceURL: '', sourceFunctionName: 'oh no (words)', invokerType: 'classic-script' }]);
    assert.strictEqual(p.sent[1].hang_on, 'classic-script');
    p.frame(2600, [{ duration: 2000, sourceURL: 'https://openvibe.live/@alex/irl', sourceFunctionName: '', invokerType: 'classic-script' }]);
    assert.strictEqual(p.sent[2].hang_on, 'page classic-script', 'a script in the page itself is "page", never the channel path');
    p.frame(9000, []);
    assert.strictEqual(p.sent.length, 3, 'the fourth hang is not sent');
    // hidden: the heartbeat is cleared and stops; the page beacon carries the longest frame
    p.doc.visibilityState = 'hidden';
    p.fire('visibilitychange');
    assert.strictEqual(p.store.has('ov_rum_beat'), false);
    assert.strictEqual(p.intervals.size, 0);
    const main = p.sent[p.sent.length - 1];
    assert.strictEqual(main.kind, undefined);
    assert.strictEqual(main.hang, 9000);
    // visible again: beating; leaving the page clears it
    p.doc.visibilityState = 'visible';
    p.fire('visibilitychange');
    assert.strictEqual(p.store.has('ov_rum_beat'), true);
    p.fire('pagehide', {});
    assert.strictEqual(p.store.has('ov_rum_beat'), false);
    assert.strictEqual(p.intervals.size, 0);
}
{
    // the next load in a tab whose page died while showing reports it, once
    const p = page({ beatBefore: { t: Date.now() - 30000, p: '/@alex/irl', w: 412, l: 1 } });
    assert.deepStrictEqual(p.sent[0], { kind: 'died', path: '/@alex/irl', w: 412, died_live: 1 });
    // a tab the browser discarded is not a death; nor is an old heartbeat
    assert.strictEqual(page({ beatBefore: { t: Date.now() - 30000, p: '/', w: 390 }, discarded: true }).sent.length, 0);
    assert.strictEqual(page({ beatBefore: { t: Date.now() - 2 * 3600000, p: '/', w: 390 } }).sent.length, 0);
}

console.log('rum-hangs: hang and death beacons are counted, named safely, kept across restarts, and sent by the page: passed');
