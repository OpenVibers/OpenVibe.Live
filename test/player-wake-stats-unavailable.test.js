'use strict';
// A wake's look distinguishes known silence from an unavailable reading. Run
// the actual decision functions in a VM with invented reports, an immediate
// clock and counters for the two possible next steps. No actual player, media,
// network, signaling, or health monitor is started.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const root = path.join(__dirname, '..', 'public', 'js');
const playerSrc = fs.readFileSync(path.join(root, 'stream-player.js'), 'utf8');
const wakeSrc = fs.readFileSync(path.join(root, 'ov-wake.js'), 'utf8');

function section(source, from, to) {
    const a = source.indexOf(from), b = source.indexOf(to, a + from.length);
    assert.ok(a >= 0 && b > a, 'find the real decision functions');
    return source.slice(a, b);
}
const wakeDecisions = section(wakeSrc, '    function wakeAction(f)', '    window.OVWake = {');
const statsDecision = section(playerSrc, '        const _wakeFacts =', '        const _watchAgain =');
const lookDecision = section(playerSrc, '        const _lookAfterWake =', '        const _playIfBrowserPaused =');
const report = n => ({ forEach: f => f({ type: 'inbound-rtp', kind: 'video', framesDecoded: n }) });

async function look(readings, { hasHealth = true, changeAt = -1, change = () => {}, wake = true, lost = false } = {}) {
    let at = 0;
    const seen = { reads: 0, delays: [], poll: 0, rewatch: 0, playCheck: 0, signal: 0 };
    const document = { visibilityState: 'visible' };
    // The two next steps and every data input are only local counters or dummy
    // values. The actual rewatch and health functions are deliberately absent.
    const transport = {
        connectionState: 'connected',
        async getStats() {
            assert.ok(at < readings.length, 'the look stopped when expected');
            const value = readings[at++];
            seen.reads++;
            if (at === changeAt) change({ player, document });
            if (value === 'reject') throw new Error('stats unavailable');
            return value === null ? null : report(value);
        },
    };
    const player = { _sfuRecvTransport: transport, _sfuLostWith: lost ? transport : null,
        ws: { readyState: 1 }, _viewerHealth: hasHealth ? { poll: () => seen.poll++ } : null };
    const sandbox = {
        player, document, window: {}, _sessionEnded: false, _myGen: 1, _playerGen: 1, _viewerIntentionalClose: false,
        viewerWantsPaused: () => false, dvrState: { active: false }, _takeBackDue: () => false,
        _wakeLookAt: 0, Date: { now: () => 10000 }, WebSocket: { OPEN: 1, CLOSING: 2 },
        _playIfBrowserPaused: () => { seen.playCheck++; }, _reconnectSignaling: () => { seen.signal++; },
        setTimeout: (f, ms) => { seen.delays.push(ms); f(); },
        _watchAgain: () => { seen.rewatch++; },
    };
    vm.createContext(sandbox);
    vm.runInContext(wakeDecisions + '\nwindow.OVWake = { wakeAction, arrived };\n' + statsDecision +
        '\n' + lookDecision + '\nthis.resume = _resumeIfNeeded;', sandbox);
    sandbox.resume('synthetic wake', wake);
    // The real entry starts its look asynchronously. All dummy reads and clock
    // waits resolve immediately, so drain the microtasks before observing them.
    await new Promise(resolve => setImmediate(resolve));
    return seen;
}

const cases = [];
const add = (name, readings, poll, rewatch, options) => cases.push({ name, readings, poll, rewatch, options });
for (const absent of [null, 'reject']) {
    const name = absent === null ? 'missing report' : 'rejected read';
    add(name + ' at first read', [absent], 1, 0);
    for (let read = 2; read <= 5; read++) {
        add(name + ' at read ' + read, [...Array(read - 1).fill(30), absent], 1, 0);
    }
}
// Opposite controls: five known stationary readings really are silence;
// a positive step at any position stops the look without another action.
add('five stationary readings', [30, 30, 30, 30, 30], 0, 1);
add('five stationary zero readings', [0, 0, 0, 0, 0], 0, 1);
for (let read = 2; read <= 5; read++) {
    add('arrival at read ' + read, [...Array(read - 1).fill(30), 31], 0, 0);
}
add('arrival from zero', [0, 1], 0, 0);
// C1-C3 decision controls: focus only polls, a marked-lost dummy gets a
// different intent, and a cleared mark uses the actual wake look again.
add('focus is not a wake', [], 1, 0, { wake: false });
add('marked lost at wake', [], 0, 1, { lost: true });
add('restored at wake, now arriving', [30, 31], 0, 0, { lost: false });
add('missing mid-look, health not available', [30, null], 0, 0, { hasHealth: false });
add('old look replaced', [30, null], 0, 0, {
    changeAt: 2, change: ({ player }) => { player._sfuRecvTransport = {}; },
});
add('ordinary hidden-state control', [30, 30, 30, 30, 30], 0, 0, {
    changeAt: 5, change: ({ document }) => { document.visibilityState = 'hidden'; },
});

(async () => {
    const failures = [];
    for (const c of cases) {
        const got = await look(c.readings, c.options);
        try {
            assert.deepEqual(got, {
                reads: c.readings.length, delays: Array(Math.max(0, c.readings.length - 1)).fill(250),
                poll: c.poll, rewatch: c.rewatch, playCheck: 1, signal: 0,
            }, c.name);
            console.log('pass: ' + c.name);
        } catch (error) {
            failures.push(c.name);
            console.error('fail: ' + c.name + ': ' + JSON.stringify(got) + ' expected poll=' + c.poll + ', rewatch=' + c.rewatch);
        }
    }
    assert.deepEqual(failures, [], failures.length + ' failed wake decisions of ' + cases.length);
    console.log('player-wake-stats-unavailable: ' + cases.length + ' decisions passed');
})().catch(error => { console.error(error); process.exitCode = 1; });
