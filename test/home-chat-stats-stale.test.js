'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { parseHTML } = require('linkedom');

const source = fs.readFileSync(require.resolve('../public/js/app-home.js'), 'utf8');
const CHAT_STATS = { weeklyActive: 0, prevWeeklyActive: null, chatMessages: null, users: 12 };

function chip(key, value) {
    const attrs = new Map([['aria-label', key + ' — show over time'], ['data-stat', key]]);
    const number = {
        dataset: value === '—' ? {} : { n: value }, textContent: value, classList: { remove() {} },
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
        querySelector(selector) { return this.querySelectorAll(selector)[0] || null; },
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

function mountedFixture() {
    const { document } = parseHTML(`<html data-ov-motion="off"><body>
        <section class="active" id="page-home"><div id="hero-stats">
        <div data-stat="weeklyActive"><span class="hero-stat-num" data-n="3">3</span></div>
        <div data-stat="chatMessages"><span class="hero-stat-num" data-n="7">7</span></div>
        </div></section></body></html>`);
    return { document, page: document.getElementById('page-home'), wrap: document.getElementById('hero-stats') };
}

(async () => {
    let home = fixture(), timer = 0, visible;
    const timers = new Map(), requests = [], storage = new Map();
    const ctx = vm.createContext({
        window: { matchMedia: () => ({ matches: false }), addEventListener() {}, removeEventListener() {} },
        document: {
            getElementById: name => name === 'page-home' ? home.page : name === 'hero-stats' ? home.wrap : null,
            get documentElement() { return home.document?.documentElement; },
            addEventListener(_, cb) { visible = cb; },
        },
        setTimeout(fn) { timers.set(++timer, fn); return timer; },
        clearTimeout(id) { timers.delete(id); },
        clearInterval() {},
        performance: { now: () => 0 },
        requestAnimationFrame() {},
        esc: value => String(value).replaceAll('&', '&amp;').replaceAll('"', '&quot;'),
        _fmtCount: value => String(value ?? 0),
        api: path => new Promise((resolve, reject) => requests.push({ path, resolve, reject })),
        localStorage: {
            get length() { return storage.size; },
            key: i => [...storage.keys()][i],
            getItem: k => storage.get(k),
            setItem: (k, v) => storage.set(k, v),
        },
    });
    // The board's cells and pills are home-hero-copy.js's (`board`), loaded before app-home.js as on the page.
    vm.runInContext(fs.readFileSync(require.resolve('../public/js/home-hero-copy.js'), 'utf8'), ctx);
    ctx.OVHomeHeroCopy = ctx.window.OVHomeHeroCopy;
    vm.runInContext(source, ctx);
    const renderHeroData = vm.runInContext('_renderHeroData', ctx);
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

    const outage = nextPoll();
    requests.shift().resolve({ ...CHAT_STATS, users: 13, chatCountOutages: ['chatMessages'] });
    await outage;
    assertState(home, ['0', '6', '13'], [false, true, false], 'HTTP 200 retains only the count affected by the Chat outage');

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

    ctx._renderHeroData = renderHeroData;
    const fullStats = { ...CHAT_STATS, weeklyActive: 23, chatMessages: 31, follows: 19 };
    // The full board is built on its first open; built here, after the polls, it shows what they wrote.
    const built = (root) => {
        const full = root.querySelector('#hero-stat-full');
        if (full && !full.dataset.built) ctx._buildHeroStatFull(full);
        return root;
    };
    const boardCounts = (root, key) => [...built(root).querySelectorAll(`[data-stat="${key}"] .hero-stat-num`)].map(el => el.textContent);
    home = mountedFixture();
    const initialOutage = run('loadHeroData()');
    requests.shift().resolve({ stats: { ...fullStats, chatMessages: null, chatCountOutages: ['chatMessages'] } });
    await initialOutage;
    assert.deepEqual(boardCounts(home.wrap, 'chatMessages'), ['7', '7'], 'first hydration retains the confirmed SSR count');
    assert.equal(built(home.wrap).querySelectorAll('[data-stat="chatMessages"][data-stat-stale]').length, 2);

    for (const order of ['poll first', 'full first']) {
        for (const outcome of ['available', 'partial outage', 'request failure']) {
            home = mountedFixture();
            const initialLoad = run('loadHeroData()');
            requests.shift().reject(Error('initial visit offline'));
            await initialLoad;
            home = mountedFixture();
            const returning = run('loadHeroData()');
            const fullRequest = requests.shift();
            const poll = nextPoll();
            const pollRequest = requests.shift();
            const finishFull = async () => {
                fullRequest.resolve({ stats: fullStats });
                await returning;
            };
            const finishPoll = async () => {
                if (outcome === 'request failure') pollRequest.reject(Error('poll offline'));
                else pollRequest.resolve({ ...CHAT_STATS, chatCountOutages: outcome === 'partial outage' ? ['chatMessages'] : [] });
                await poll;
            };
            if (order === 'poll first') {
                await finishPoll();
                await finishFull();
            } else {
                await finishFull();
                await finishPoll();
            }
            const label = `${order}, ${outcome}`;
            const showAll = home.wrap.querySelector('#hero-stat-more');
            assert.match(showAll?.textContent || '', /Show all \d+ stats/, label);
            assert.deepEqual(boardCounts(home.wrap, 'weeklyActive'), outcome === 'request failure' ? ['23', '23'] : ['0', '0'], label);
            assert.deepEqual(boardCounts(home.wrap, 'chatMessages'), outcome === 'available' ? ['—', '—'] : ['31', '31'], label);
            assert.equal(built(home.wrap).querySelectorAll('[data-stat-stale]').length, { available: 0, 'partial outage': 2, 'request failure': 4 }[outcome], label);
            showAll.click();
            assert.equal(showAll.getAttribute('aria-expanded'), 'true', label);
            assert.equal(home.wrap.querySelector('#hero-stat-full').hidden, false, label);
            assert.equal(home.wrap.querySelector('[data-metric="follows"] .hero-stat-num').textContent, '19', label);
        }
    }
    // A confirmed value can be zero, positive or explicitly unavailable. Two later
    // outages must retain it, even if the original full load has yet to mount the board.
    for (const fullFirst of [false, true]) {
        for (const count of [0, 42, null]) {
            home = mountedFixture();
            const returning = run('loadHeroData()');
            const full = requests.shift();
            if (fullFirst) {
                full.resolve({ stats: fullStats });
                await returning;
            }
            for (const answer of [{ chatMessages: count, weeklyActive: 8 }, { weeklyActive: 9 }, null]) {
                const poll = nextPoll();
                const live = requests.shift();
                if (answer) live.resolve(answer);
                else live.reject(Error('offline'));
                await poll;
            }
            if (!fullFirst) {
                full.resolve({ stats: fullStats });
                await returning;
            }
            const display = count === null ? '—' : String(count);
            assert.deepEqual(boardCounts(home.wrap, 'chatMessages'), [display, display], 'an older full response cannot overwrite a confirmed Message total');
            assert.deepEqual(boardCounts(home.wrap, 'weeklyActive'), ['9', '9'], 'a partial response confirms the fields it carries');
            assert.equal(built(home.wrap).querySelectorAll('[data-stat="chatMessages"][data-stat-stale]').length, count === null ? 0 : 2);
        }
    }

    home = mountedFixture();
    const messagesBoard = run('loadHeroData()');
    const recent = { messages: { w: 14, pw: 7 } };
    requests.shift().resolve({ stats: { ...fullStats, recent } });
    await messagesBoard;
    const messageDelta = () => [...built(home.wrap).querySelectorAll('[data-stat="chatMessages"] .hero-stat-pair')];
    assert.equal(messageDelta().length, 2);
    const messageOutage = nextPoll();
    requests.shift().resolve({ weeklyActive: 6, prevWeeklyActive: 4 });
    await messageOutage;
    assert.equal(messageDelta().length, 0);
    assert.equal(home.wrap.querySelectorAll('[data-stat="chatMessages"] .hero-stat-stale-note').length, 2);
    const messageRecovery = nextPoll();
    requests.shift().resolve({ ...fullStats, recent: { messages: { w: 20, pw: 10 } } });
    await messageRecovery;
    assert.deepEqual(messageDelta().map(delta => delta.querySelector('b')?.textContent), ['+20', '+20']);
    assert.equal(home.wrap.querySelectorAll('[data-stat="chatMessages"] .hero-stat-stale-note').length, 0);

    home = mountedFixture();
    const departed = run('loadHeroData()');
    const departedRequest = requests.shift();
    home = mountedFixture();
    const current = run('loadHeroData()');
    requests.shift().resolve({ stats: fullStats });
    await current;
    departedRequest.resolve({ stats: { ...fullStats, follows: 99, chatMessages: 99 } });
    await departed;
    assert.deepEqual(boardCounts(home.wrap, 'chatMessages'), ['31', '31']);
    assert.equal(home.wrap.querySelector('[data-metric="follows"] .hero-stat-num').textContent, '19');
    console.log('home chat stats: confirmed counts stay visible during outages and recover on the current view');
})().catch(error => { console.error(error); process.exitCode = 1; });
