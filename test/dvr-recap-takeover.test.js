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
    // A target inside the given ancestors (itself first), as public/fragments/channel.html nests them.
    env.fire = (type, chain, extra = {}) => {
        const target = { closest: (sel) => (String(sel).split(',').map((x) => x.trim()).some((x) => chain.includes(x)) ? {} : null) };
        for (const fn of env.docListeners[type] || []) fn({ type, target, ...extra });
    };
    env.click = (selectorHit) => env.fire('click', [selectorHit]);
    return env;
}

// Where the player's parts sit (public/fragments/channel.html).
const PLAYER = ['.video-overlay', '#video-container'];
const BAR = ['#dvr-progress-bar', '#dvr-progress-wrap', ...PLAYER];
const CONTROL = (id) => ['#' + id, '.vc-btn', '.video-controls', ...PLAYER];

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

// Clicking the bar, a highlight step, play/pause or LIVE during the reel hands the player back where the viewer put it.
for (const [name, chain] of [
    ['the bar', BAR],
    ['next highlight', ['#dvr-next-marker', '.dvr-step-btn', '#dvr-progress-wrap', ...PLAYER]],
    ['play/pause', CONTROL('btn-play-pause')],
    ['LIVE', ['#dvr-live-btn', '.dvr-live-btn', '.vc-btn', '.video-controls', ...PLAYER]],
]) {
    const env = load();
    env.api._dvrRecapShow(env.rows);
    env.api._dvrRecapPlay();
    env.fire('click', chain);
    assert.strictEqual(env.api.dvrRecapState.playing, false, `a click on ${name} stops the reel`);
    assert.strictEqual(env.panel.hidden, true, `a click on ${name} closes the recap`);
    env.runNextTimer();
    assert.deepStrictEqual(env.goCalls, [100], `no recap seek after a click on ${name}`);
    assert.strictEqual(env.liveJumps, 0, `the viewer's own seek is not undone by a jump to live (${name})`);
}

// A touch seek on the bar sends no click (stream-player.js cancels touchstart), and a mouse drag released off the bar
// clicks somewhere else: the press itself hands the player back. Before, 6 s later the reel seeked to the next highlight.
{
    const env = load();
    env.api._dvrRecapShow(env.rows);
    env.api._dvrRecapPlay();
    env.fire('pointerdown', BAR, { pointerType: 'touch' });
    assert.strictEqual(env.api.dvrRecapState.playing, false, 'a press on the bar stops the reel');
    env.runNextTimer();
    assert.deepStrictEqual(env.goCalls, [100], 'the reel never seeks away from where the viewer scrubbed');
    assert.ok(env.storage.get('ov.dvr.lastSeen:alex'), 'the recap counts as seen');
}

// The player's seek keys (ArrowLeft / ArrowRight on #video-container, stream-player.js) hand the player back too.
for (const key of ['ArrowLeft', 'ArrowRight']) {
    const env = load();
    env.api._dvrRecapShow(env.rows);
    env.api._dvrRecapPlay();
    env.fire('keydown', ['#video-container'], { key });
    assert.strictEqual(env.api.dvrRecapState.playing, false, `${key} in the player stops the reel`);
    env.runNextTimer();
    assert.deepStrictEqual(env.goCalls, [100], `no recap seek after ${key}`);
}

// What does not move the picture leaves the reel playing: turning the sound on to hear it, the volume slider,
// fullscreen, chat, stats, clip, the moment's share link, a press on a highlight step (its click counts), other keys.
for (const [name, type, chain, extra] of [
    ['Mute/Unmute', 'click', CONTROL('btn-volume')],
    ['the volume slider', 'click', ['#volume-slider', '.vc-volume-group', '.video-controls', ...PLAYER]],
    ['the volume slider press', 'pointerdown', ['#volume-slider', '.vc-volume-group', '.video-controls', ...PLAYER]],
    ['Fullscreen', 'click', CONTROL('btn-fullscreen')],
    ['Chat', 'click', CONTROL('btn-fs-chat')],
    ['Stream stats', 'click', CONTROL('btn-stats')],
    ['Create clip', 'click', CONTROL('btn-clip')],
    ['the viewer count', 'click', ['#viewer-count-badge', '.video-controls', ...PLAYER]],
    ['Copy link to this moment', 'click', ['#dvr-share-btn', '.dvr-share-btn', '#dvr-progress-wrap', ...PLAYER]],
    ['Copy link press', 'pointerdown', ['#dvr-share-btn', '.dvr-share-btn', '#dvr-progress-wrap', ...PLAYER]],
    ['a highlight step press', 'pointerdown', ['#dvr-next-marker', '.dvr-step-btn', '#dvr-progress-wrap', ...PLAYER]],
    ['a key outside the player', 'keydown', ['.chat-input'], { key: 'ArrowLeft' }],
    ['another key in the player', 'keydown', ['#video-container'], { key: 'm' }],
]) {
    const env = load();
    env.api._dvrRecapShow(env.rows);
    env.api._dvrRecapPlay();
    env.fire(type, chain, extra || {});
    assert.strictEqual(env.api.dvrRecapState.playing, true, `${name} keeps the reel playing`);
    assert.strictEqual(env.panel.hidden, false, `${name} keeps the recap open`);
    env.runNextTimer();
    assert.deepStrictEqual(env.goCalls, [100, 200], `the reel goes on to the next highlight after ${name}`);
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

    // "Play recap" is 0.82rem semi-bold, normal text: its label reads at 4.5:1 in every built-in theme, its hover too.
    // (White on --accent was 3.68:1 in the default Vibe and under 4.5 in 8 of the 50 themes; the old hover 2.68.)
    const { BUILTIN_THEMES } = require('openvibe-shared/builtin-themes');
    const rgb = (h) => { const m = /^#([0-9a-f]{6})$/i.exec(String(h).trim()); assert.ok(m, `a hex colour: ${h}`); return [0, 2, 4].map((i) => parseInt(m[1].slice(i, i + 2), 16)); };
    const lum = (c) => { const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); }; return 0.2126 * f(c[0]) + 0.7152 * f(c[1]) + 0.0722 * f(c[2]); };
    const ratio = (a, b) => { const [x, y] = [lum(a), lum(b)]; return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05); };
    // var(--a, var(--b)) and var(--a, var(--b, x)) as the browser resolves them against a theme's variables.
    const resolve = (expr, vars) => {
        const m = /^var\((--[\w-]+)(?:,\s*(.+))?\)$/.exec(expr.trim());
        if (!m) return expr.trim();
        return vars[m[1]] != null ? vars[m[1]] : resolve(m[2] || '', vars);
    };
    const decl = (rule, prop) => {
        const body = (new RegExp(rule.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\s*\\{([^}]*)\\}').exec(block) || [])[1] || '';
        const d = new RegExp('(?:^|;)\\s*' + prop + ':\\s*([^;]+)').exec(body);
        assert.ok(d, `${rule} sets ${prop}`);
        return d[1].trim();
    };
    const bgExpr = decl('.dvr-recap-actions .dvr-recap-primary', 'background');
    const fgExpr = decl('.dvr-recap-actions .dvr-recap-primary', 'color');
    const hoverExpr = decl('.dvr-recap-actions .dvr-recap-primary:hover', 'background');
    const hover = /^color-mix\(in srgb, (var\(.+\)) (\d+)%, black\)$/.exec(hoverExpr);
    assert.ok(hover, 'the hover darkens the fill (mixes it with black)');
    assert.strictEqual(BUILTIN_THEMES.length >= 50, true, 'every built-in theme is checked');
    for (const t of BUILTIN_THEMES) {
        const bg = rgb(resolve(bgExpr, t.variables));
        const fg = rgb(resolve(fgExpr, t.variables));
        assert.ok(ratio(fg, bg) >= 4.5, `Play recap reads at 4.5:1 in ${t.id} (${ratio(fg, bg).toFixed(2)})`);
        const k = Number(hover[2]) / 100;
        const hbg = rgb(resolve(hover[1], t.variables)).map((v) => v * k);
        assert.ok(ratio(fg, hbg) >= 4.5, `Play recap's hover reads at 4.5:1 in ${t.id} (${ratio(fg, hbg).toFixed(2)})`);
    }

    // The panel stays above the player's bar: the DVR bar's press row (50 px with its highlight steps, 54 px on
    // touch) over the controls (54 px), as test/dvr-recap-chrome.test.js measures them. Over it, the panel took the
    // presses meant for the bar (on a phone the whole bar).
    const bottomOf = (body) => Number((/(?:^|[;{\s])bottom:\s*(\d+)px/.exec(body) || [])[1]);
    const base = bottomOf('bottom: ' + decl('.dvr-recap', 'bottom'));
    assert.ok(base >= 50 + 54, `the recap sits above the bar (bottom ${base}px)`);
    const phone = block.slice(block.indexOf('@media (max-width: 480px)'));
    const phoneBottom = bottomOf((/\.dvr-recap \{([^}]*)\}/.exec(phone) || [])[1] || '');
    assert.ok(phoneBottom >= 54 + 54, `on a phone the recap sits above the bar (bottom ${phoneBottom}px)`);
    // A phone's 16:9 player is 180 px tall at 320 px: one line of status (a long highlight label too), and on the
    // narrowest phones that line and the buttons share a row, so the panel fits between the picture's top and the bar.
    assert.match(phone, /\.dvr-recap-sub \{[^}]*white-space: nowrap;[^}]*text-overflow: ellipsis;/, 'one line of status on a phone');
    assert.match(phone, /\.dvr-recap-title \{ display: none; \}/, 'no title line on a phone');
    assert.match(css.slice(css.indexOf('@media (max-width: 359px)')), /^@media \(max-width: 359px\) \{\s*\/\*[^*]*\*\/\s*\.dvr-recap \{ display: flex;/, 'one row on the narrowest phones');
}

console.log('dvr-recap-takeover: ok');
