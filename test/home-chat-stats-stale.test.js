'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const source = fs.readFileSync(require.resolve('../public/js/app-home.js'), 'utf8');
const CHAT_STATS = { weeklyActive: 0, prevWeeklyActive: null, chatMessages: null, users: 12 };

function chip(key, value) {
    const attrs = new Map([['aria-label', key + ' — show over time']]);
    const number = {
        dataset: {}, textContent: value, classList: { remove() {} },
        setAttribute() {}, removeAttribute() {}, closest: () => result,
    };
    const result = {
        key, number, attrs, badge: null,
        hasAttribute: name => attrs.has(name),
        getAttribute: name => attrs.get(name),
        setAttribute: (name, val) => attrs.set(name, val),
        toggleAttribute: (name, on) => on ? attrs.set(name, '') : attrs.delete(name),
        querySelector: selector => {
            if (selector === '.hero-stat-num') return number;
            if (selector === '.hero-stat-stale-note') return result.badge;
            return null;
        },
        insertAdjacentHTML: (_, html) => {
            assert.match(html, />Stale</);
            result.badge = { remove() { result.badge = null; } };
        },
    };
    return result;
}

function fixture(weekly = '0', messages = '—') {
    const chips = [chip('weeklyActive', weekly), chip('chatMessages', messages), chip('users', '12')];
    const wrap = {
        querySelectorAll(selector) {
            if (selector === '[data-stat="weeklyActive"], [data-stat="chatMessages"]') return chips.slice(0, 2);
            const match = selector.match(/^\[data-stat="(\w+)"\]( .hero-stat-num)?$/);
            const stat = match && chips.find(chip => chip.key === match[1]);
            return stat ? [match[2] ? stat.number : stat] : [];
        },
    };
    const page = { classList: { contains: () => true }, querySelector: s => s === '#hero-stats' ? wrap : chips[0].number };
    return { chips, wrap, page };
}

(async () => {
    let home = fixture(), timer = 0, visible;
    const timers = new Map(), requests = [], storage = new Map();
    const ctx = vm.createContext({
        window: { matchMedia: () => ({ matches: false }), removeEventListener() {} },
        document: {
            getElementById: name => name === 'page-home' ? home.page : name === 'hero-stats' ? home.wrap : null,
            addEventListener(_, cb) { visible = cb; },
        },
        setTimeout(fn) { timers.set(++timer, fn); return timer; },
        clearTimeout(id) { timers.delete(id); },
        clearInterval() {},
        api: path => new Promise((resolve, reject) => requests.push({ path, resolve, reject })),
        localStorage: {
            get length() { return storage.size; },
            key: i => [...storage.keys()][i],
            getItem: k => storage.get(k),
            setItem: (k, v) => storage.set(k, v),
        },
    });
    vm.runInContext(source, ctx);
    vm.runInContext(`
        _mountHeroCopy = view => { view.copy = {}; };
        _stopHeroCopyTimers = startSloganCountdown = _applyHeroSlogans = () => {};
        _renderHeroData = () => {};
    `, ctx);

    const run = code => vm.runInContext(code, ctx);
    const nextPoll = () => timers.get(timer)();
    const assertState = (fixture, counts, marks, why) => {
        assert.deepEqual(fixture.chips.map(c => c.number.textContent), counts, why);
        assert.deepEqual(fixture.chips.map(c => c.attrs.has('data-stat-stale')), marks, why);
        assert.deepEqual(fixture.chips.map(c => !!c.badge), marks, why);
    };

    storage.set('ovswr:0:/home/hero', JSON.stringify({ v: 2, at: Date.now(), d: { media: [], stats: { chatMessages: 99 } } }));
    const first = run('loadHeroData()');
    assert.equal(requests[0].path, '/home/hero?chat=fresh');
    requests.shift().reject(Error('offline'));
    await first;
    assertState(home, ['0', '—', '12'], [true, false, false], 'initial outage marks the SSR zero, without resurrecting the cached 99');
    assert.match(home.chips[0].attrs.get('aria-label'), /last confirmed count/);

    const recovered = nextPoll();
    assert.equal(requests[0].path, '/home/stats-live?chat=fresh');
    requests.shift().resolve({ ...CHAT_STATS, chatMessages: 5 });
    await recovered;
    assertState(home, ['0', '5', '12'], [false, false, false], 'poll recovery clears stale, updating only the new count');
    assert.equal(home.chips[0].attrs.get('aria-label'), 'weeklyActive — show over time');

    const olderFailure = nextPoll();
    visible();
    const newerSuccess = nextPoll();
    requests.pop().resolve({ ...CHAT_STATS, weeklyActive: 8, chatMessages: 6 });
    await newerSuccess;
    requests.shift().reject(Error('older failed'));
    await olderFailure;
    assertState(home, ['8', '6', '12'], [false, false, false], 'an older failure cannot mark a newer confirmed result stale');

    const olderSuccess = nextPoll();
    visible();
    const newerFailure = nextPoll();
    requests.pop().reject(Error('newer failed'));
    await newerFailure;
    requests.shift().resolve({ ...CHAT_STATS, weeklyActive: 42, chatMessages: 42 });
    await olderSuccess;
    assertState(home, ['8', '6', '12'], [true, true, false], 'an older success cannot clear a newer failure or replace the retained counts');

    const partial = nextPoll();
    requests.shift().resolve(CHAT_STATS);
    await partial;
    assertState(home, ['0', '—', '12'], [false, false, false], 'a partial response preserves confirmed zero and explicitly unavailable counts');

    const oldPage = home;
    const oldPoll = nextPoll();
    home = fixture('3', '7');
    const newLoad = run('loadHeroData()');
    requests.pop().resolve({ stats: { ...CHAT_STATS, weeklyActive: 3, chatMessages: 7 } });
    await newLoad;
    requests.shift().reject(Error('previous page failed'));
    await oldPoll;
    assertState(home, ['3', '7', '12'], [false, false, false], 'the previous view cannot mark the new page stale');
    assertState(oldPage, ['0', '—', '12'], [false, false, false], 'the previous view is no longer updated');
    console.log('home chat stats: confirmed counts stay visible during outages and recover on the current view');
})().catch(error => { console.error(error); process.exitCode = 1; });
