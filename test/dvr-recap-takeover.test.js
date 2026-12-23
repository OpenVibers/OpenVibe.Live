'use strict';
// The "While you were away" recap reel hands the player back to the viewer: pressing LIVE, seeking on the bar or
// stepping a highlight during the reel stops it there (it never rewinds them again 6 s later), and the panel uses the
// theme's colours with 44 px buttons on touch.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const root = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');

function load() {
    const start = 1_000_000;
    const env = { nowMs: start + 600 * 1000, timers: [], goCalls: [], liveJumps: 0, storage: new Map(), docListeners: {} };
    const makeEl = (tag) => ({
        tagName: String(tag).toUpperCase(), id: '', className: '', hidden: false, textContent: '', disabled: false,
        type: '', children: [], parentNode: null, _listeners: {},
        setAttribute() {},
        addEventListener(type, fn) { this._listeners[type] = fn; },
        appendChild(child) { this.children.push(child); child.parentNode = this; return child; },
        querySelector() { return null; },
    });
    const box = makeEl('div'); box.id = 'video-container';
    const document = {
        hidden: false,
        getElementById(id) { return id === 'video-container' ? box : box.children.find((c) => c.id === id) || null; },
        createElement: makeEl,
        addEventListener(type, fn) { (env.docListeners[type] = env.docListeners[type] || []).push(fn); },
    };
    const rows = [100, 200, 300, 400, 500].map((s) => ({
        id: 'm' + s, streamSec: s, localSec: s, recordingId: 'rec1', revision: 1, partVodId: 11, label: 'moment ' + s,
    }));
    const dvrState = {
        active: true, markers: rows, streamStartTime: start, streamId: 's1', epoch: 1, serverNow: 0, serverNowAt: 0,
        markerObjectId: 'rec1', markerRevision: 1, activeAt: start, vodId: 11, hlsUrl: 'https://media.local/a.m3u8', isLive: true,
    };
    const ctx = {
        Number, Math, String, Array, Object, JSON, decodeURIComponent, console,
        currentChannelUsername: 'alex', currentPage: 'channel',
        location: { pathname: '/@alex' },
        dvrState, document,
        window: { addEventListener() {} },
        localStorage: { getItem: (k) => (env.storage.has(k) ? env.storage.get(k) : null), setItem: (k, v) => env.storage.set(k, String(v)) },
        _dvrLiveEdge: () => (env.nowMs - start) / 1000,
        _dvrModel: () => ({ resolve: (sec) => ({ streamSec: sec, local: sec, toLive: false, pending: false, partRef: { vodId: 11 } }) }),
        _dvrMarkerRows: () => rows.slice(),
        _dvrRecordingReady: () => true,
        _dvrGo: (m, r) => { env.goCalls.push(r.streamSec); dvrState.isLive = false; },
        jumpToLive: () => { env.liveJumps++; dvrState.isLive = true; },
        setTimeout: (fn) => { env.timers.push(fn); return env.timers.length; },
        clearTimeout: () => {},
        setInterval: () => 1,
        clearInterval: () => {},
    };
    vm.createContext(ctx);
    vm.runInContext(read('public/js/dvr-recap.js'), ctx);
    vm.runInContext('this.api = { _dvrRecapShow, _dvrRecapPlay, dvrRecapState };', ctx);
    env.api = ctx.api;
    env.dvrState = dvrState;
    env.rows = rows;
    env.panel = box.children.find((c) => c.id === 'dvr-recap');
    env.runNextTimer = () => { const fn = env.timers.shift(); if (fn) fn(); };
    env.click = (selectorHit) => {
        const target = { closest: (sel) => (String(sel).split(',').map((x) => x.trim()).includes(selectorHit) ? {} : null) };
        for (const fn of env.docListeners.click || []) fn({ target });
    };
    return env;
}

// Pressing LIVE during the reel: the next step does not rewind the viewer again.
{
    const env = load();
    assert.ok(env.api._dvrRecapShow(env.rows), 'the recap is offered');
    env.api._dvrRecapPlay();
    assert.deepStrictEqual(env.goCalls, [100], 'the reel seeks to the first highlight');
    env.dvrState.isLive = true; // the player's own LIVE button (jumpToLive) while the reel is on
    env.runNextTimer();
    assert.deepStrictEqual(env.goCalls, [100], 'after the viewer went live the reel never seeks back into the past');
    assert.strictEqual(env.api.dvrRecapState.playing, false, 'the reel stops');
    assert.strictEqual(env.panel.hidden, true, 'the recap closes');
    assert.ok(env.storage.get('ov.dvr.lastSeen:alex'), 'the recap counts as seen');
}

// Clicking the bar or a player control during the reel hands the player back where the viewer put it.
for (const control of ['#dvr-progress-wrap', '.video-controls']) {
    const env = load();
    env.api._dvrRecapShow(env.rows);
    env.api._dvrRecapPlay();
    env.click(control);
    assert.strictEqual(env.api.dvrRecapState.playing, false, `a click in ${control} stops the reel`);
    assert.strictEqual(env.panel.hidden, true, `a click in ${control} closes the recap`);
    env.runNextTimer();
    assert.deepStrictEqual(env.goCalls, [100], `no recap seek after a click in ${control}`);
    assert.strictEqual(env.liveJumps, 0, `the viewer's own seek is not undone by a jump to live (${control})`);
}

// A click elsewhere (the recap's own buttons, the chat) does not stop the reel; a click with no reel does nothing.
{
    const env = load();
    env.api._dvrRecapShow(env.rows);
    env.click('#dvr-recap');
    assert.strictEqual(env.panel.hidden, false, 'a click while only offered leaves the offer up');
    env.api._dvrRecapPlay();
    env.click('.chat-sidebar');
    assert.strictEqual(env.api.dvrRecapState.playing, true, 'a click outside the player controls keeps the reel');
    env.runNextTimer();
    assert.deepStrictEqual(env.goCalls, [100, 200], 'the reel goes on to the next highlight');
}

// The panel follows the theme (light and dark) and has 44 px buttons on touch.
{
    const css = read('public/css/features/channel.css');
    const a = css.indexOf('/* While you were away return recap');
    assert.ok(a >= 0, 'the recap styles are there');
    const block = css.slice(a, css.indexOf('\n}\n', css.indexOf('@media (max-width: 480px)', a)) + 3);
    assert.ok(!/#[0-9a-f]{3,8}\b|rgba?\(/i.test(block), 'the recap uses theme tokens, no fixed colours');
    for (const token of ['--bg-card', '--text-primary', '--border', '--accent', '--on-accent']) {
        assert.ok(block.includes(`var(${token})`), `the recap uses ${token}`);
    }
    assert.match(block, /@media \(pointer: coarse\) \{ \.dvr-recap-actions button \{ min-height: 44px;/,
        'the recap buttons are 44 px tall on touch');
}

console.log('dvr-recap-takeover: ok');
