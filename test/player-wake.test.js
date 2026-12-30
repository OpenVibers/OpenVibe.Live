'use strict';
/**
 * Live video is back at once after the phone or the tab slept (12-29: after a 20 s freeze the WebRTC picture stood
 * still 18 s, waiting for its transport to fail; scripts/playback-rig-webrtc.js freeze row).
 *
 *   A. OVPlaybackLife.wakeAction, the rule a wake follows: awake and arriving, awake and silent, not looked yet, a
 *      transport lost with its socket or not connected, hidden with sound, paused, the past (DVR), ended.
 *   B. A sleep with no event: a gap between two ticks much longer than asked calls onWake once; not while hidden, not
 *      for an ordinary tick, not for the time away a return already told, not after detach.
 *   C. The WebRTC viewer uses it: its wakes look, its focus does not, and a socket's close marks its transport lost;
 *      a wake left alone sends nothing, and a transport a media plane may hold back is only asked back (12-30).
 *   D. OVWake.arrived, the stats reading of a look: decoded frames when there is a picture, packets when only sound.
 *   E. The embed and the popout: ov-wake.js alone (no life module) tells the player of a wake as the site's page does.
 *
 *   node test/player-wake.test.js
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const root = path.join(__dirname, '..', 'public', 'js');
const wakeSrc = fs.readFileSync(path.join(root, 'ov-wake.js'), 'utf8');
const src = fs.readFileSync(path.join(root, 'ov-playback-life.js'), 'utf8');

// alone: ov-wake.js without the life module, as the embed and the popout load it.
function load({ alone = false } = {}) {
    const doc = {}, win = {};
    const on = (bag) => (t, f) => { (bag[t] ||= []).push(f); };
    const fire = (bag, t, e = {}) => (bag[t] || []).forEach((f) => f(e));
    const timers = [];
    let clock = 1000;
    const document = { visibilityState: 'visible', addEventListener: on(doc) };
    const window = { addEventListener: on(win), performance: { now: () => clock } };
    window.window = window;
    const sandbox = {
        window, document, navigator: {}, console: { log() {}, warn() {} },
        setTimeout: (f, ms) => { timers.push({ f, at: clock + ms }); return timers.length; },
        clearTimeout: (id) => { if (timers[id - 1]) timers[id - 1].f = null; },
        Date: { now: () => clock }, Math, JSON, Object, Array, String, Number,
    };
    vm.createContext(sandbox);
    vm.runInContext(wakeSrc, sandbox, { filename: 'ov-wake.js' });
    if (!alone) vm.runInContext(src, sandbox, { filename: 'ov-playback-life.js' });
    // Time passes with the timers running (awake), or all at once with nothing running (asleep).
    const advance = (ms) => {
        const end = clock + ms;
        for (;;) {
            const next = timers.filter((t) => t.f && t.at <= end).sort((a, b) => a.at - b.at)[0];
            if (!next) break;
            clock = Math.max(clock, next.at); const f = next.f; next.f = null; f();
        }
        clock = end;
    };
    const sleep = (ms) => { clock += ms; advance(0); };
    return {
        L: alone ? window.OVWake : window.OVPlaybackLife, W: window.OVWake, advance, sleep, online: () => fire(win, 'online'),
        resume: () => fire(doc, 'resume'), freeze: () => fire(doc, 'freeze'),
        hide: () => { document.visibilityState = 'hidden'; fire(doc, 'visibilitychange'); },
        show: () => { document.visibilityState = 'visible'; fire(doc, 'visibilitychange'); },
    };
}
function adapter() {
    const calls = { show: [], wake: [], net: 0 };
    return { calls, a: { kind: 'webrtc', media: null, audible: () => false, onHide() {}, onShow: (away) => calls.show.push(away),
        onWake: (away, why) => calls.wake.push([away, why]), onNetwork: () => { calls.net++; }, play() {}, pause() {} } };
}

let failures = 0;
function check(name, fn) {
    try { fn(); console.log('  ✓', name); }
    catch (e) { failures++; console.log('  ✗', name, '\n     ', e.message); }
}

const { L } = load();
const awake = { live: true, hidden: false, paused: false, past: false, ended: false, transport: 'connected', lost: false };

check('A1 awake and arriving: nothing is done', () => {
    assert.equal(L.wakeAction({ ...awake, arriving: true }), 'none');
});
check('A2 awake and silent for 1 s: the player reconnects', () => {
    assert.equal(L.wakeAction({ ...awake, arriving: false }), 'reconnect');
});
check('A3 awake on a transport that says connected: look first (about 1 s)', () => {
    assert.equal(L.wakeAction(awake), 'look');
    assert.equal(L.wakeAction({ ...awake, arriving: null }), 'look');
});
check('A4 a transport lost with its socket, or not connected: reconnect without waiting', () => {
    assert.equal(L.wakeAction({ ...awake, lost: true }), 'reconnect');
    for (const transport of ['disconnected', 'failed', 'closed', 'none']) assert.equal(L.wakeAction({ ...awake, transport }), 'reconnect', transport);
});
check('A5 hidden and playing sound (background listening): left alone, even silent or lost', () => {
    assert.equal(L.wakeAction({ ...awake, hidden: true, arriving: true }), 'none');
    assert.equal(L.wakeAction({ ...awake, hidden: true, arriving: false }), 'none');
    assert.equal(L.wakeAction({ ...awake, hidden: true, lost: true }), 'none');
});
check('A6 paused by the viewer: left alone', () => {
    assert.equal(L.wakeAction({ ...awake, paused: true, arriving: false }), 'none');
    assert.equal(L.wakeAction({ ...awake, paused: true, transport: 'failed' }), 'none');
});
check('A7 watching the past (DVR): left alone', () => {
    assert.equal(L.wakeAction({ ...awake, past: true, arriving: false }), 'none');
});
check('A8 the stream ended, or no live session: left alone', () => {
    assert.equal(L.wakeAction({ ...awake, ended: true, lost: true }), 'none');
    assert.equal(L.wakeAction({ ...awake, live: false, arriving: false }), 'none');
    assert.equal(L.wakeAction(), 'none');
});

check('A9 lost with its socket but held by a media plane: only the take-back, never a watch beside it', () => {
    assert.equal(L.wakeAction({ ...awake, lost: true, held: true }), 'take-back');
    assert.equal(L.wakeAction({ ...awake, lost: true, held: true, transport: 'failed' }), 'reconnect', 'a transport that is down is not asked back');
    assert.equal(L.wakeAction({ ...awake, lost: false, held: true }), 'look', 'held and not lost: the usual look');
    assert.equal(L.wakeAction({ ...awake, lost: true, held: true, paused: true }), 'none');
});

check('B1 a sleep with no event: one onWake with how long it slept', () => {
    const t = load(); const { a, calls } = adapter();
    t.L.attach(a);
    t.advance(10000);
    assert.deepStrictEqual(calls.wake, [], 'ordinary ticks are no wake');
    t.sleep(30000);
    assert.equal(calls.wake.length, 1);
    assert.ok(calls.wake[0][0] >= 30000 && calls.wake[0][0] < 34000, String(calls.wake[0][0]));
    assert.equal(calls.wake[0][1], 'gap');
    t.advance(10000);
    assert.equal(calls.wake.length, 1, 'one call a sleep');
});
check('B2 hidden, a slowed timer is no wake; the return is told once, by onShow', () => {
    const t = load(); const { a, calls } = adapter();
    t.L.attach(a);
    t.hide();
    t.sleep(60000);
    t.show();
    t.advance(10000);
    assert.deepStrictEqual(calls.wake, []);
    assert.deepStrictEqual(calls.show, [60000]);
});
check('B3 after detach nothing ticks', () => {
    const t = load(); const { a, calls } = adapter();
    t.L.attach(a);
    t.L.detach(a);
    t.sleep(30000);
    t.advance(10000);
    assert.deepStrictEqual(calls.wake, []);
});

const player = fs.readFileSync(path.join(root, 'stream-player.js'), 'utf8');
check('C1 the WebRTC viewer: its wakes look, its focus does not', () => {
    const life = player.slice(player.indexOf("kind: 'webrtc'"), player.indexOf('lifeHost.attach(life)'));
    assert.match(life, /onShow: \(away\) => _resumeIfNeeded\([^\n]*, true\)/);
    assert.match(life, /onWake: \(away\) => _resumeIfNeeded\([^\n]*, true\)/);
    assert.match(life, /onNetwork: \(\) => _resumeIfNeeded\([^\n]*, true\)/);
    assert.match(player, /const _onPageShow = \(\) => _resumeIfNeeded\('the page was shown again'\);/);
    assert.match(player, /window\.OVWake \? window\.OVWake\.wakeAction\(_wakeFacts\(arriving\)\)/);
    assert.match(player, /const lifeHost = window\.OVPlaybackLife \|\| window\.OVWake;\n\s*if \(lifeHost\) \{/, 'the embed attaches to OVWake');
});
check('C2 a socket that closes marks its transport lost (the server drops it with the socket)', () => {
    const close = player.slice(player.indexOf('ws.onclose = (ev) => {'), player.indexOf('_reconnectSignaling(delay);'));
    assert.match(close, /player\._sfuLostWith = player\._sfuRecvTransport/);
    assert.match(player, /lost: !!player\?\._sfuRecvTransport && player\._sfuLostWith === player\._sfuRecvTransport/);
});

check('C3 a transport the server handed back after a restart is no longer lost: the next wake looks, not rebuilds', () => {
    const resumed = player.slice(player.indexOf("case 'sfu-viewer-resumed':"), player.indexOf("case 'broadcaster-ready':"));
    const ok = resumed.slice(resumed.indexOf('if (msg.ok) {'), resumed.indexOf('_watchAgainNow('));
    assert.match(ok, /if \(player\._sfuLostWith === player\._sfuRecvTransport\) player\._sfuLostWith = null;/);
    // the not-kept branch stays lost (it watches again and builds a new transport, which has no mark)
    assert.doesNotMatch(resumed.slice(resumed.indexOf('_watchAgainNow(')), /_sfuLostWith = null/);
    const t = load();
    const base = { live: true, transport: 'connected', arriving: undefined };
    assert.strictEqual(t.L.wakeAction({ ...base, lost: true }), 'reconnect');
    assert.strictEqual(t.L.wakeAction({ ...base, lost: false }), 'look');
});

check('C4 a wake left alone sends nothing, and one a media plane may hold back leaves it to the take-back', () => {
    const fn = player.slice(player.indexOf('const _resumeIfNeeded = (why, wake = false) => {'), player.indexOf('const _playIfBrowserPaused'));
    const stop = fn.indexOf("if (wake && (action === 'none' || action === 'take-back')) return;");
    assert.ok(stop > 0, 'the early return is there');
    const before = fn.slice(0, stop).replace(/\/\/[^\n]*/g, '');   // the code, not its comments
    assert.ok(!/_watchAgain\(|_lookAfterWake\(|watchSent|type: 'watch'|poll\(\)/.test(before), 'nothing asks or looks before it');
    assert.ok(before.includes('if (wsDead) _reconnectSignaling(0);'), 'a dead socket still opens again (it carries the take-back, and a paused viewer\'s play later)');
    assert.ok(fn.indexOf('_watchAgain(') > stop && fn.indexOf('_lookAfterWake(') > stop);
    // the fact the rule reads, and the take-back reads the same one
    assert.match(player, /held: _takeBackDue\(\)/);
    assert.match(player, /const _takeBackSfuViewer = \(\) => \{\n\s*const held = player && player\._sfuResume;\n\s*if \(!_takeBackDue\(\) \|\| held\.ws === player\.ws\) return false;/);
});

const report = (rows) => ({ forEach: (f) => rows.forEach(f) });
const rtp = (kind, packetsReceived, framesDecoded) => ({ type: 'inbound-rtp', kind, packetsReceived, ...(kind === 'video' ? { framesDecoded } : {}) });
check('D1 a picture: decoded frames decide; a frozen picture with its sound going on is not arriving', () => {
    const t = load();
    const before = t.W.arrived(report([rtp('video', 900, 300), rtp('audio', 500)]));
    const soundOnly = t.W.arrived(report([rtp('video', 900, 300), rtp('audio', 560)]));
    const moving = t.W.arrived(report([rtp('video', 960, 318), rtp('audio', 560)]));
    assert.equal(before, 300);
    assert.equal(soundOnly > before, false, 'the sound went on, the picture did not');
    assert.equal(L.wakeAction({ ...awake, arriving: soundOnly > before }), 'reconnect');
    assert.equal(moving > before, true);
    assert.equal(L.wakeAction({ ...awake, arriving: moving > before }), 'none');
    // packets of a picture that are not decoded are no picture either
    assert.equal(t.W.arrived(report([rtp('video', 990, 300)])), 300);
});
check('D2 only sound: its packets decide; the camera paused: the sound decides too', () => {
    const t = load();
    assert.equal(t.W.arrived(report([rtp('audio', 500)])), 500);
    assert.equal(t.W.arrived(report([{ type: 'inbound-rtp', mediaType: 'audio', packetsReceived: 7 }])), 7, 'an older browser says mediaType');
    assert.equal(t.W.arrived(report([rtp('video', 900, 300), rtp('audio', 560)]), true), 560, 'soundOnly: the camera paused');
    assert.equal(t.W.arrived(report([{ type: 'outbound-rtp', kind: 'video', framesDecoded: 99 }, { type: 'codec' }])), 0, 'only what comes in counts');
    assert.equal(t.W.arrived({ forEach() { throw new Error('closed'); } }), null, 'a report that cannot be read says nothing');
    assert.equal(t.W.arrived(null), null);
    assert.match(player, /window\.OVWake\.arrived\(await transport\.getStats\(\), !!player\._sourcePaused\)/, 'the look reads it, the camera pause included');
});

check('E1 ov-wake.js alone, as the embed and the popout load it: a sleep, a return and the network reach the player', () => {
    const t = load({ alone: true }); const { a, calls } = adapter();
    assert.equal(t.L, t.W);
    t.L.attach(a);
    t.advance(10000);
    t.sleep(30000);
    assert.equal(calls.wake.length, 1, 'a sleep with no event');
    t.hide(); t.freeze(); t.advance(20000); t.resume(); t.show();
    assert.deepStrictEqual(calls.show, [20000], 'a frozen tab back in front: once');
    t.online();
    assert.equal(calls.net, 1);
    assert.equal(t.L.wakeAction({ ...awake, lost: true }), 'reconnect', 'the same rule: a transport lost with its socket');
    t.L.detach(a);
    t.sleep(30000); t.advance(10000);
    assert.equal(calls.wake.length, 1, 'nothing after detach');
});
check('E2 the embed and the popout load ov-wake.js before the player, and not the life module', () => {
    const embed = require('../server/streaming/channel-embed');
    for (const page of [embed.html(), embed.popoutHtml({ username: 'alice' })]) {
        const loaded = [...page.matchAll(/<script src="([^"]+)"/g)].map((m) => m[1]);
        assert.ok(loaded.indexOf('/js/ov-wake.js') >= 0 && loaded.indexOf('/js/ov-wake.js') < loaded.indexOf('/js/stream-player.js'), loaded.join(', '));
        assert.ok(!loaded.includes('/js/ov-playback-life.js'), 'the phone controls stay out of the embed budget');
    }
    const features = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'public', 'features.json'), 'utf8'));
    const lists = JSON.stringify(features);
    assert.ok(lists.indexOf('"/js/ov-wake.js","/js/ov-playback-life.js"') > 0, 'the site loads it first, then the life module');
});

if (failures) { console.log(`\n${failures} failed`); process.exit(1); }
console.log('\nplayer-wake: all passed');
