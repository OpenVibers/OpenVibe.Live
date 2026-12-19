'use strict';
// Run the actual home data entry point and countdown with a controllable DOM, clock and network.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const src = fs.readFileSync(path.join(__dirname, '../public/js/app-home.js'), 'utf8');
const copySource = fs.readFileSync(path.join(__dirname, '../public/js/home-slogans.js'), 'utf8');
const start = src.indexOf('let _heroView = null;');
const end = src.indexOf('function _homeAboutDefaultExpanded()', start);
assert.ok(start >= 0 && end > start);
const staticCopy = { slogans: { ai: false, audiences: ['static audience'], quips: ['static quip'], next_at: null, copy_state: 'cold', copy_revision: null } };
const reset = (revision) => ({ slogans: { ...staticCopy.slogans, copy_state: 'reset', copy_revision: revision } });
const unavailable = { slogans: { ...staticCopy.slogans, copy_state: 'unavailable' } };
const batch = (label, nextAt, revision = null) => ({ slogans: {
    ai: true, audiences: [`${label} audience`], quips: [`${label} quip`], updated_at: nextAt - 5000, next_at: nextAt, copy_state: 'ready', copy_revision: revision,
} });
function sharedStorage() {
    const entries = new Map(), subscribers = [], events = [];
    return {
        entries,
        versions: () => [...entries.keys()].filter((key) => key.startsWith('ov:hero-copy:1:')).map((key) => Number(key.split(':').at(-1))).sort((a, b) => a - b),
        flush() { while (events.length) events.shift()(); },
        open() {
            const tab = { onStorage: () => {} };
            subscribers.push(tab);
            const emit = (key, newValue) => {
                for (const other of subscribers) if (other !== tab) events.push(() => other.onStorage({ key, newValue }));
            };
            return {
                tab,
                storage: new Proxy({
                    getItem(key) { return entries.get(key) ?? null; },
                    setItem(key, value) { if (entries.get(key) !== value) { entries.set(key, value); emit(key, value); } },
                    removeItem(key) { if (entries.delete(key)) emit(key, null); },
                }, {
                    ownKeys: () => [...entries.keys()],
                    getOwnPropertyDescriptor: (_, key) => entries.has(key) ? { enumerable: true, configurable: true } : undefined,
                }),
            };
        },
    };
}
function fixture(origin = sharedStorage(), { delayFeature = false } = {}) {
    let id = 0, releaseFeature;
    const state = { now: 10_000, active: true, hidden: false, attached: true };
    const calls = [], headlines = [], writes = [], disposers = [], refreshes = [], arrivals = [], timers = new Map();
    const { tab, storage } = origin.open();
    const count = { textContent: '' };
    const timer = {
        aria: 'true', textContent: '', querySelector: () => count,
        get firstChild() { return this.textContent || this.innerHTML || null; },
        setAttribute(key, value) { assert.equal(key, 'aria-hidden'); this.aria = value; },
        getAttribute(key) { assert.equal(key, 'aria-hidden'); return this.aria; },
        hasAttribute(key) { return this.getAttribute(key) !== null; },
        removeAttribute(key) { this.setAttribute(key, null); },
    };
    const page = { classList: { contains: (className) => className === 'active' && state.active } };
    const schedule = (fn, delay, repeat) => (timers.set(++id, { fn, delay, repeat }), id);
    const ctx = vm.createContext({
        document: {
            get hidden() { return state.hidden; },
            getElementById: (key) => state.attached ? (key === 'page-home' ? page : timer) : null,
        },
        window: {
            ov: {
                scope: () => ({ onDispose: (dispose) => disposers.push(dispose) }),
                load(name) {
                    assert.equal(name, 'homeSlogans');
                    return new Promise((resolve) => { releaseFeature = resolve; });
                },
            },
            addEventListener: (name, fn) => { if (name === 'storage') tab.onStorage = fn; },
        },
        localStorage: storage,
        Date: { now: () => state.now },
        setTimeout: (fn, delay) => schedule(fn, delay, false),
        clearTimeout: (target) => timers.delete(target),
        setInterval: (fn, delay) => schedule(fn, delay, true),
        clearInterval: (target) => timers.delete(target),
        api: (url) => {
            assert.equal(url, '/home/hero');
            return new Promise((resolve, reject) => refreshes.push({ resolve, reject }));
        },
        apiSWR: (url, cb, opts) => {
            assert.equal(url, '/home/hero');
            return new Promise((resolve, reject) => arrivals.push({
                cached(data) { cb(data, true); },
                finish(data) {
                    const cacheData = opts.cacheData(data);
                    if (cacheData !== null) writes.push(cacheData);
                    cb(data, false);
                    opts.onFresh(data);
                    resolve();
                },
                reject,
            }));
        },
        _swrKey: (key) => key,
        _swrRemember: (key, data) => { assert.equal(key, '/home/hero'); writes.push(data); },
        _mountHeroCopy() {},
        _stopHeroView(view) { view.feature?.stop(); if (vm.runInContext('_heroView', ctx) === view) vm.runInContext('_heroView = null;', ctx); },
        _setHeroBatchCopy(_view, words, quips, withdrawn) {
            if (words.length || withdrawn) headlines.push(words[0] ?? null);
            if (quips.length || withdrawn) calls.push(quips[0] ?? null);
        },
    });
    vm.runInContext(src.slice(start, end), ctx);
    if (!delayFeature) vm.runInContext(copySource, ctx);
    return {
        releaseCopy() {
            assert.equal(typeof releaseFeature, 'function');
            vm.runInContext(copySource, ctx);
            releaseFeature();
        },
        state, calls, headlines, writes, refreshes, timer, count, origin,
        fire(delay) {
            const pending = [...timers].filter(([, t]) => t.delay === delay);
            assert.equal(pending.length, 1, `one active timer at ${delay} ms`);
            const [[key, task]] = pending;
            if (!task.repeat) timers.delete(key);
            return task.fn();
        },
        empty() { assert.equal(timers.size, 0); },
        waits() { return [...timers.values()].map((t) => t.delay); },
        load() { const settled = vm.runInContext('loadHeroData()', ctx); return { ...arrivals.shift(), settled }; },
        disposeOne() { disposers.shift()?.(); },
        dispose() { for (const d of disposers.splice(0)) d(); },
    };
}

(async () => {
    const cold = fixture();
    const loading = cold.load();
    loading.finish(staticCopy);
    await loading.settled;
    assert.equal((cold.timer.aria === 'true'), true);
    assert.deepEqual(cold.calls, [], 'a cold response cannot replace the authored first paint');
    cold.state.hidden = true;
    await cold.fire(60_000);
    assert.equal(cold.refreshes.length, 0, 'a background tab makes no recovery call');
    cold.state.hidden = false;
    let refresh = cold.fire(60_000);
    assert.deepEqual(cold.waits(), [], 'no second poll runs while a request is pending');
    cold.refreshes.shift().resolve(staticCopy);
    await refresh;
    refresh = cold.fire(120_000);
    cold.refreshes.shift().reject(new Error('temporarily unavailable'));
    await refresh;
    refresh = cold.fire(240_000);
    cold.refreshes.shift().resolve(staticCopy);
    await refresh;
    refresh = cold.fire(300_000);
    cold.refreshes.shift().resolve(batch('recovered', 20_000, 1));
    await refresh;
    assert.deepEqual(cold.calls, ['recovered quip'], 'the confirmed batch supplies the quip');
    assert.deepEqual(cold.headlines, ['recovered audience'], 'the same accepted revision supplies the AI headline');
    assert.equal((cold.timer.aria === 'true'), false, 'an open cold/static tab discovers its first working batch');
    assert.equal(cold.count.textContent, '00:00:10');
    assert.deepEqual(cold.waits(), [1000]);
    cold.state.now = 20_000;
    await cold.fire(1000);
    assert.equal((cold.timer.aria === 'true'), true, 'countdown hides when due without changing the rotating copy');
    assert.equal(cold.timer.textContent, '');
    refresh = cold.fire(60_000);
    cold.refreshes.shift().resolve(batch('late newer', 25_000, 2));
    cold.state.now = 28_000;
    await refresh;
    assert.equal((cold.timer.aria === 'true'), true, 'a newer but itself overdue batch does not show a broken timer');
    assert.deepEqual(cold.waits(), [60_000], 'a late newer batch maintains one replacement poll');

    const legacy = fixture();
    const legacyLoad = legacy.load();
    legacyLoad.finish(batch('legacy rolling deploy', 9000));
    await legacyLoad.settled;
    assert.equal(legacy.timer.aria, null, 'main retains the short grace for freshly confirmed legacy copy');
    assert.match(legacy.timer.innerHTML, /brewing fresh slogans/);
    assert.equal(legacy.calls.at(-1), 'legacy rolling deploy quip');
    legacy.state.now = 609_000;
    await legacy.fire(599_000);
    assert.equal(legacy.timer.aria, 'true', 'legacy grace is still bounded');

    const reordered = fixture();
    const swr = reordered.load();
    swr.cached(staticCopy);
    const viaRecovery = reordered.fire(60_000);
    reordered.refreshes.shift().resolve(batch('recovery before swr', 35_000));
    await viaRecovery;
    swr.finish(batch('older swr', 30_000));
    await swr.settled;
    assert.equal(reordered.calls.at(-1), 'recovery before swr quip');
    assert.deepEqual(reordered.waits(), [1000], 'slower same-render SWR cannot overwrite recovery');

    const overlap = fixture();
    const previousView = overlap.load();
    previousView.finish(staticCopy);
    await previousView.settled;
    const viewed = overlap.load();
    viewed.finish(batch('current after remount', 50_000, 1));
    await viewed.settled;
    overlap.disposeOne();
    assert.equal(overlap.timer.aria, null, 'a delayed old disposer cannot hide the new view’s timer on reused DOM');
    assert.deepEqual(overlap.waits(), [1000]);

    const newerView = fixture();
    const one = newerView.load();
    one.finish(staticCopy);
    await one.settled;
    const pending = newerView.fire(60_000);
    const slow = newerView.refreshes.shift();
    const two = newerView.load();
    two.finish(staticCopy);
    await two.settled;
    await newerView.fire(60_000);
    assert.equal(newerView.refreshes.length, 0, 're-render does not start a second concurrent recovery call');
    slow.resolve(batch('obsolete view', 40_000));
    await pending;
    assert.deepEqual(newerView.calls, [], 'neither cold copy nor an abandoned reply replaces the authored quip');
    assert.deepEqual(newerView.waits(), [60_000], 'only the current view re-arms');
    const active = newerView.fire(60_000);
    const detached = newerView.refreshes.shift();
    newerView.state.attached = false;
    newerView.dispose();
    detached.resolve(batch('unmounted view', 40_000));
    await active;
    assert.deepEqual(newerView.calls, [], 'neither cold copy nor an abandoned reply replaces the authored quip');
    newerView.empty();

    const confirming = fixture();
    confirming.origin.entries.set('ov:hero-copy:1:1', JSON.stringify(batch('previous', 9000, 1).slogans));
    const inFlight = confirming.load();
    inFlight.cached(batch('previous', 9000, 1));
    let check = confirming.fire(60_000);
    confirming.refreshes.shift().resolve(unavailable);
    await check;
    assert.equal(confirming.calls.at(-1), 'previous quip', 'temporary read failure does not clear a known batch');
    assert.deepEqual(confirming.writes, [], 'an unavailable recovery result is not cached');
    check = confirming.fire(120_000);
    confirming.refreshes.shift().resolve(reset(2));
    await check;
    assert.equal(confirming.calls.at(-1), 'static quip', 'a newer explicit reset clears copy on the already open page');
    assert.equal((confirming.timer.aria === 'true'), true);
    assert.deepEqual(confirming.origin.versions(), [2]);

    inFlight.finish(batch('slow before reset', 40_000, 1));
    await inFlight.settled;
    assert.equal(confirming.calls.at(-1), 'static quip');
    assert.deepEqual(confirming.origin.versions(), [2], 'a delayed response cannot replace the session reset');
    assert.equal(confirming.headlines.at(-1), null, 'neither reset fallback audiences nor late older responses can replace the authored headline');
    assert.ok(confirming.writes.every((payload) => !Object.hasOwn(payload, 'slogans')),
        'ordinary SWR cannot cache slogan copy on a stale reply');

    confirming.dispose();
    const laterView = confirming.load();
    laterView.cached(batch('stale local read', 40_000, 1));
    laterView.finish(batch('old deployment', 40_000));
    await laterView.settled;
    assert.equal(confirming.calls.at(-1), 'static quip', 'a new route cannot replay cached older or unversioned copy');
    check = confirming.fire(60_000);
    confirming.refreshes.shift().resolve(batch('confirmed new copy', 55_000, 3));
    await check;
    assert.equal(confirming.calls.at(-1), 'confirmed new copy quip');
    assert.deepEqual(confirming.origin.versions(), [2, 3]);

    const origin = sharedStorage();
    const tabA = fixture(origin);
    const a = tabA.load();
    a.cached(batch('obsolete from old SWR', 40_000, 1));
    const tabB = fixture(origin);
    const b = tabB.load();
    b.finish(reset(2));
    await b.settled;
    assert.deepEqual(origin.versions(), [2]);
    // Delay storage-event delivery: A must consult storage before accepting the in-flight reply,
    // and C must consult storage rather than trusting the obsolete full cache on its first paint.
    a.finish(batch('late from different tab', 40_000, 1));
    await a.settled;
    assert.equal(tabA.calls.at(-1), 'static quip');
    assert.deepEqual(origin.versions(), [2], 'stale writer cannot replace the only durable reset');
    const tabC = fixture(origin);
    const c = tabC.load();
    c.cached(batch('obsolete from old SWR', 40_000, 1));
    assert.equal(tabC.calls.at(-1), 'static quip', 'first paint consults the origin revision without waiting for fetch');
    c.finish(batch('stale response from another instance', 40_000, 1));
    await c.settled;
    assert.equal(tabC.calls.at(-1), 'static quip');

    const confirmsNew = tabB.load();
    confirmsNew.finish(batch('new shared copy', 55_000, 3));
    await confirmsNew.settled;
    origin.flush();
    assert.equal(tabA.calls.at(-1), 'new shared copy quip', 'an open sibling tab applies a newer revision from storage events');
    assert.equal(tabC.calls.at(-1), 'new shared copy quip');
    assert.deepEqual(origin.versions(), [2, 3]);

    const earlyLeave = fixture();
    const unresolved = earlyLeave.load();
    earlyLeave.dispose();
    unresolved.finish(batch('left during first fetch', 40_000));
    await unresolved.settled;
    assert.deepEqual(earlyLeave.calls, [], 'navigation invalidates initial render even when the same home DOM is still present');
    earlyLeave.empty();
    const beforeFeatureLeave = fixture(sharedStorage(), { delayFeature: true });
    const waiting = beforeFeatureLeave.load();
    waiting.finish(batch('abandoned feature load', 40_000, 1));
    beforeFeatureLeave.dispose();
    beforeFeatureLeave.releaseCopy();
    await waiting.settled;
    assert.deepEqual(beforeFeatureLeave.calls, [], 'late feature cannot paint an unmounted home');
    assert.deepEqual(beforeFeatureLeave.origin.versions(), [], 'abandoned data cannot advance the cross-tab floor');
    beforeFeatureLeave.empty();

    // The real motion renderer must clear even paused choices on a reset and
    // ignore a callback queued by the previously accepted revision.
    const rotatorSource = src.slice(src.indexOf('const HERO_AUTHORED_QUIP'), src.indexOf('// ── Hero stats bar'));
    const rotations = [];
    const quip = { textContent: '', animate() { return { cancel() {} }; } };
    const context = vm.createContext({
        document: { documentElement: { dataset: { ovMotion: 'full' } } },
        _heroViewCurrent: () => true,
        window: {},
        setInterval: (cb) => (rotations.push(cb), rotations.length),
        clearInterval() {},
        quip,
    });
    vm.runInContext(rotatorSource + `
        const track = { node: quip, values: [], interval: 5000, show(value) { quip.textContent = value; } };
        const view = { copy: { tracks: [track], quip: track, audience: { show() {} } } };
        _setHeroBatchCopy(view, [], ['old quip A', 'old quip B'], false);
        document.documentElement.dataset.ovMotion = 'off';
        _setHeroBatchCopy(view, [], ['queued quip'], false);
        if (quip.textContent !== 'old quip A') throw new Error('Motion Off replaced the visible line');
        _setHeroBatchCopy(view, [], ['static quip'], true);
        document.documentElement.dataset.ovMotion = 'full';
        _syncHeroCopy(view);
    `, context);
    for (const go of rotations.slice()) go();
    assert.equal(quip.textContent, 'static quip');
    console.log('D28 hero countdown: bounded recovery, versioned reset, and no stale cache/animation replay or unmounted re-arm');
})().catch((err) => { console.error(err); process.exitCode = 1; });
