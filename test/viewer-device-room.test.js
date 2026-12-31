'use strict';
/**
 * A stream on a weak device (12-30): "nothing arrives" and "it arrives but is not drawn" are told apart.
 *
 * Production, 2026-12-30: one viewer of an OBS stream (H264, about 3 Mbit/s, 30 a second) froze again and again for more
 * than an hour although everything arrived: packetsLost=0 framesReceived=11254 framesDecoded=5235 framesDropped=2214
 * rttMs=60. The player asked for keyframes and fresh transports, which cannot help a device that cannot keep up.
 *
 *   A. deviceCase, with invented numbers (the ones above among them).
 *   B. The monitor: a device that does not draw asks for no keyframe and no transport, and says cause=device; a network
 *      that loses packets still gets today's cure; a device that keeps up sees nothing change.
 *   C. The room: one step at a time, ten seconds apart, kept for this visit, given back after five well minutes.
 *   D. The page's steps: Calm and lite on this page only (the person's setting stays), other muted videos pause.
 *   E. The server: a device freeze is named (cause=device) and not counted as ours.
 *   F. A fresh transport the player got for its own reasons (#2171's review): the monitor asks the new transport whether
 *      its video is on screen, a fresh transport without a frame is not cause=device, and the well minutes are watched;
 *      a step of room does not start the stall clock again; a start-up freeze keeps the cause it began with.
 *
 *   node test/viewer-device-room.test.js
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

// ── a page just big enough for the steps ─────────────────────────────────────────────────────────
function fakeElement(tag) {
    const attrs = new Map(), classes = new Set();
    return {
        tagName: String(tag || '').toUpperCase(), children: [],
        style: { getPropertyValue: () => '', setProperty() {}, removeProperty() {} },
        getAttribute: (n) => (attrs.has(n) ? attrs.get(n) : null),
        setAttribute: (n, v) => attrs.set(n, String(v)),
        removeAttribute: (n) => attrs.delete(n),
        hasAttribute: (n) => attrs.has(n),
        classList: { add: (c) => classes.add(c), remove: (c) => classes.delete(c), contains: (c) => classes.has(c) },
        appendChild(c) { this.children.push(c); return c; },
    };
}
function fakeVideo({ muted = true, paused = false } = {}) {
    const v = fakeElement('video');
    Object.assign(v, { muted, paused, isConnected: true, plays: 0, pauses: 0 });
    v.pause = () => { v.paused = true; v.pauses++; };
    v.play = () => { v.paused = false; v.plays++; return Promise.resolve(); };
    return v;
}
const page = { videos: [], listeners: [] };
const document = {
    documentElement: fakeElement('html'),
    head: fakeElement('head'),
    visibilityState: 'visible',
    createElement: fakeElement,
    querySelectorAll: (sel) => (sel === 'video' ? page.videos.slice() : []),
    addEventListener: (type, fn) => page.listeners.push({ type, fn }),
    removeEventListener: (type, fn) => { page.listeners = page.listeners.filter((l) => l.type !== type || l.fn !== fn); },
};
function fakeStore() {
    const m = new Map();
    return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k), map: m };
}

const src = fs.readFileSync(path.join(__dirname, '../public/js/ov-viewer-health.js'), 'utf8');
const sandbox = {
    window: {}, document, sessionStorage: fakeStore(), console,
    setTimeout, clearTimeout, setInterval, clearInterval,
    Date, Math, JSON, Object, Array, String, Number, isFinite, parseInt, Promise, Map, Set,
};
sandbox.window.window = sandbox.window;
vm.createContext(sandbox);
vm.runInContext(src, sandbox, { filename: 'ov-viewer-health.js' });
const VH = sandbox.window.OVViewerHealth;

let failures = 0;
async function check(name, fn) {
    try { await fn(); console.log('  ✓', name); }
    catch (e) { failures++; console.log('  ✗', name, '\n     ', e && e.stack ? e.stack.split('\n').slice(0, 3).join('\n      ') : e); }
}
const at = (t, framesReceived, framesDecoded, framesDropped, packetsLost) => ({ at: t, framesReceived, framesDecoded, framesDropped, packetsLost });

(async () => {
    // ── A ──
    await check('A1 the production numbers: everything arrives, most is not drawn → the device', () => {
        assert.equal(VH.deviceCase([at(0, 0, 0, 0, 0), at(10000, 11254, 5235, 2214, 0)]), 'device');
    });
    await check('A2 ten seconds at its rate: 300 arrive, 140 decoded, 59 dropped, none lost → the device', () => {
        assert.equal(VH.deviceCase([at(0, 9000, 4200, 1770, 0), at(5000, 9150, 4270, 1800, 0), at(10000, 9300, 4340, 1829, 0)]), 'device');
    });
    await check('A3 a device that keeps up: 300 arrive, 299 decoded, 2 dropped → ok', () => {
        assert.equal(VH.deviceCase([at(0, 0, 0, 0, 0), at(10000, 300, 299, 2, 0)]), 'ok');
    });
    await check('A4 exactly a third not drawn is not above a third → ok', () => {
        assert.equal(VH.deviceCase([at(0, 0, 0, 0, 0), at(10000, 300, 200, 0, 0)]), 'ok');
        assert.equal(VH.deviceCase([at(0, 0, 0, 0, 0), at(10000, 300, 300, 100, 0)]), 'ok');
        assert.equal(VH.deviceCase([at(0, 0, 0, 0, 0), at(10000, 300, 300, 101, 0)]), 'device', 'decoded but dropped counts too');
    });
    await check('A4b the dropped are among the undecoded (Chrome drops before the decoder): never counted twice', () => {
        // 60 not decoded, 60 dropped: the same 60 pictures, a fifth of them, not two fifths.
        assert.equal(VH.deviceCase([at(0, 0, 0, 0, 0), at(10000, 300, 240, 60, 0)]), 'ok');
        assert.equal(VH.deviceCase([at(0, 0, 0, 0, 0), at(10000, 300, 199, 60, 0)]), 'device', 'more than a third not decoded');
        assert.equal(VH.deviceCase([at(0, 0, 0, 0, 0), at(10000, 300, 250, 101, 0)]), 'device', 'or more than a third dropped');
    });
    await check('A5 the same undrawn share with a packet lost is the network (today\'s cure)', () => {
        assert.equal(VH.deviceCase([at(0, 0, 0, 0, 0), at(10000, 300, 140, 59, 1)]), 'network');
    });
    await check('A6 nothing arrives → the network', () => {
        assert.equal(VH.deviceCase([at(0, 500, 480, 0, 0), at(10000, 500, 480, 0, 0)]), 'network');
    });
    await check('A7 under ten seconds or no counts → not enough to say', () => {
        assert.equal(VH.deviceCase([at(0, 0, 0, 0, 0), at(9000, 300, 100, 50, 0)]), '');
        assert.equal(VH.deviceCase([]), '');
        assert.equal(VH.deviceCase([at(0, null, 0, 0, 0), at(10000, null, 100, 0, 0)]), '', 'a browser without framesReceived');
        assert.equal(VH.deviceCase([at(0, 0, 0, 0, 0), at(9000, 300, 0, 0, 0)]), '', 'nothing decoded, but under ten seconds');
    });
    await check('A8 ten whole seconds with nothing decoded while everything arrives → stuck, not a slow device', () => {
        assert.equal(VH.deviceCase([at(0, 0, 0, 0, 0), at(10000, 300, 0, 0, 0)]), 'stuck');
        assert.equal(VH.deviceCase([at(0, 9000, 4200, 1770, 0), at(10000, 9300, 4200, 1800, 0)]), 'stuck', 'a device that drew before');
    });

    // ── B: the monitor, one poll a second ──
    // received: 30 a second. decoded: what the device draws each second (an array, one per second, repeating).
    const rig = ({ drawn, dropped = 0, lost = 0, store = fakeStore(), steps, onScreen = () => true, isHidden = () => false } = {}) => {
        const r = { t: 0, received: 0, decoded: 0, dropped: 0, lost: 0, packets: 0, sent: [], restarts: 0, rebuilds: 0, repaints: 0, stages: [], n: 0 };
        const made = steps || [0, 1].map((i) => ({ on: () => r.stages.push(`on${i}`), off: () => r.stages.push(`off${i}`) }));
        sandbox.sessionStorage = store;
        r.store = store;
        r.mon = VH.createMonitor({
            now: () => r.t,
            isHidden,
            onScreen,
            getReceiver: () => ({ getStats: async () => new Map([['v', { type: 'inbound-rtp', kind: 'video', packetsReceived: r.packets,
                framesReceived: r.received, framesDecoded: r.decoded, framesDropped: r.dropped, packetsLost: r.lost }]]) }),
            send: (m) => r.sent.push(m),
            restartTransport: () => { r.restarts++; },
            rebuild: () => { r.rebuilds++; },
            repaint: () => { r.repaints++; },
            roomSteps: made,
        });
        r.second = async () => {
            r.t += 1000; r.packets += 300; r.received += 30; r.dropped += dropped; r.lost += lost;
            r.decoded += drawn[r.n++ % drawn.length];
            await r.mon.poll();
        };
        r.run = async (s) => { for (let i = 0; i < s; i++) await r.second(); };
        r.asks = () => r.sent.filter((m) => m.type === 'sfu-viewer-keyframe').length;
        r.telemetry = () => r.sent.filter((m) => m.type === 'sfu-viewer-telemetry');
        return r;
    };
    // A device that draws in bursts: 3 seconds at 30, then 4 seconds of nothing (a still picture), and drops 6 a second
    // (among the undecoded, as Chrome counts them). Any ten seconds of it decode 90 to 180 of 300: always over a third undrawn.
    const weak = [30, 30, 30, 0, 0, 0, 0];
    await check('B1 a weak device: no keyframe ask, no new transport, no new session; telemetry says cause=device', async () => {
        const r = rig({ drawn: weak, dropped: 6 });
        await r.run(11);
        assert.equal(r.mon.ladder.device, true, 'after ten seconds of counts the monitor knows it is the device');
        const before = { asks: r.asks(), restarts: r.restarts };   // the first ten seconds are judged as today
        await r.run(60);
        assert.equal(r.mon.ladder.device, true);
        assert.equal(r.asks(), before.asks, 'no keyframe ask from then on');
        assert.equal(r.restarts, before.restarts, 'no new transport');
        assert.equal(r.rebuilds + r.repaints, 0, 'no new session, no re-attach');
        assert.ok(r.mon.ladder.freezeCount > 0, 'a still picture is still a freeze, counted');
        const last = r.telemetry().pop();
        assert.equal(last.data.cause, 'device');
    });
    await check('B1b the verdict belongs to the device: a fresh transport does not start the asks again', async () => {
        const r = rig({ drawn: weak, dropped: 6 });
        await r.run(11);
        assert.equal(r.mon.ladder.device, true);
        r.mon.retarget({ codec: 'video/H264' });
        r.received = r.decoded = r.dropped = r.packets = 0;   // the new receiver counts from zero
        const asks = r.asks();
        await r.run(40);
        assert.equal(r.mon.ladder.device, true);
        assert.equal(r.asks(), asks, 'no keyframe ask on the new transport either');
        assert.equal(r.restarts, 0);
    });
    await check('B1c a weak device whose decoding then stops entirely (nothing lost): the latch lets go, the ladder recovers', async () => {
        const r = rig({ drawn: weak, dropped: 6 });
        await r.run(11);
        assert.equal(r.mon.ladder.device, true);
        const before = { asks: r.asks(), restarts: r.restarts };
        // A lost reference: everything arrives, nothing more is decoded until a keyframe comes.
        r.second = async () => { r.t += 1000; r.packets += 300; r.received += 30; await r.mon.poll(); };
        await r.run(60);
        assert.equal(r.mon.ladder.device, false, 'ten seconds of nothing decoded is not a slow device');
        assert.ok(r.asks() > before.asks, 'keyframe asks again');
        assert.ok(r.asks() + r.restarts + r.rebuilds > before.asks + before.restarts, 'the ladder climbs');
        assert.equal(r.telemetry().pop().data.cause, '', 'no longer cause=device');
        assert.ok(String(r.mon.report()).includes('none is decoded'), 'the steps say why');
    });
    await check('B2 the same stalls with packets lost: today\'s cure, keyframes first', async () => {
        const r = rig({ drawn: weak, dropped: 6, lost: 3 });
        await r.run(30);
        assert.equal(r.mon.ladder.device, false);
        assert.ok(r.asks() > 0, 'a lossy network still gets its keyframe asks');
        assert.equal(r.mon.room.level, 0, 'and the page is left alone');
        assert.ok(r.telemetry().every((m) => m.data.cause === ''), 'no cause=device');
    });
    await check('B3 a device that keeps up: nothing changes', async () => {
        const r = rig({ drawn: [30], dropped: 0 });
        await r.run(120);
        assert.equal(r.mon.ladder.device, false);
        assert.equal(r.mon.room.level, 0);
        assert.deepEqual(r.stages, []);
        assert.equal(r.asks() + r.restarts + r.rebuilds, 0);
        assert.equal(r.store.getItem('ov_room'), null, 'nothing kept for the visit');
        assert.ok(r.telemetry().every((m) => m.data.cause === ''));
    });

    // ── C: the room ──
    await check('C1 one step at a time: the page first, the other videos ten seconds later if it did not help', async () => {
        const r = rig({ drawn: weak, dropped: 6 });
        await r.run(10);
        assert.deepEqual(r.stages, [], 'under ten seconds of counts: nothing yet');
        await r.run(1);
        assert.deepEqual(r.stages, ['on0'], 'the page\'s own work first');
        await r.run(9);
        assert.deepEqual(r.stages, ['on0'], 'the step gets its ten seconds');
        await r.run(2);
        assert.deepEqual(r.stages, ['on0', 'on1'], 'it did not help: the other videos');
        await r.run(40);
        assert.deepEqual(r.stages, ['on0', 'on1'], 'no more steps than there are');
        assert.equal(r.store.getItem('ov_room'), '2', 'kept for this visit');
    });
    await check('C1b each step is logged by the monitor itself, not by the player (the embed\'s scripts have a size cap)', async () => {
        const warned = [];
        const realWarn = console.warn;
        console.warn = (...a) => warned.push(a.join(' '));
        try {
            const r = rig({ drawn: weak, dropped: 6 });
            await r.run(22);
            assert.deepEqual(r.stages, ['on0', 'on1']);
        } finally { console.warn = realWarn; }
        const rooms = warned.filter((w) => w.includes('this device does not draw them'));
        assert.deepEqual(rooms, [
            '[Player] SFU pictures arrive but this device does not draw them — page room step (level 1)',
            '[Player] SFU pictures arrive but this device does not draw them — page room step (level 2)',
        ]);
        const player = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'stream-player.js'), 'utf8');
        assert.ok(!player.includes('this device does not draw them'), 'the player carries no copy of the line');
    });
    await check('C2 a step that helps is the last one; five well minutes give the page back', async () => {
        const r = rig({ drawn: weak, dropped: 6 });
        await r.run(11);
        assert.deepEqual(r.stages, ['on0']);
        // Calm helped: the same viewer now draws everything.
        r.second = async () => { r.t += 1000; r.packets += 300; r.received += 30; r.decoded += 30; await r.mon.poll(); };
        await r.run(60);
        assert.equal(r.mon.ladder.device, false, 'the device keeps up again');
        assert.deepEqual(r.stages, ['on0'], 'no second step');
        // The step at 11 s is judged on the ten seconds after it: well from 21 s.
        await r.run(249);
        assert.deepEqual(r.stages, ['on0'], 'not yet five minutes');
        await r.run(1);
        assert.deepEqual(r.stages, ['on0', 'off0'], 'five well minutes: given back');
        assert.equal(r.store.getItem('ov_room'), null, 'and forgotten');
    });
    await check('C3 the next stream in this visit starts with the room kept; leaving the stream gives the page back', async () => {
        const store = fakeStore();
        store.setItem('ov_room', '2');
        const r = rig({ drawn: [30], store });
        assert.deepEqual(r.stages, ['on0', 'on1'], 'both steps at once');
        r.mon.stop();
        assert.deepEqual(r.stages, ['on0', 'on1', 'off1', 'off0'], 'left: the page is as it was');
        assert.equal(store.getItem('ov_room'), '2', 'still kept for this visit');
    });
    await check('C4 a hidden page says nothing about the device', async () => {
        const r = rig({ drawn: weak, dropped: 6 });
        let hidden = false;
        r.mon = VH.createMonitor({ now: () => r.t, isHidden: () => hidden, onScreen: () => true, send: (m) => r.sent.push(m),
            getReceiver: () => ({ getStats: async () => new Map([['v', { type: 'inbound-rtp', kind: 'video', packetsReceived: r.packets,
                framesReceived: r.received, framesDecoded: r.decoded, framesDropped: r.dropped, packetsLost: 0 }]]) }),
            roomSteps: [{ on: () => r.stages.push('on0'), off: () => {} }] });
        r.second = async () => { r.t += 1000; r.packets += 300; r.received += 30; r.decoded += hidden ? 0 : 30; await r.mon.poll(); };
        await r.run(3);
        hidden = true; await r.run(20);
        hidden = false; await r.run(5);
        assert.equal(r.mon.ladder.device, false);
        assert.deepEqual(r.stages, []);
    });

    // ── F: across a transport swap, and the well minutes ──
    // The player's onScreen is tied to one transport (inFront() compares the current one with its own): once another
    // takes over, the first one's answer is false for ever.
    await check('F1 a device latched on the old transport, swapped by an event: the new transport\'s onScreen un-latches it', async () => {
        let aCarries = true;
        const r = rig({ drawn: weak, dropped: 6, onScreen: () => aCarries });
        await r.run(11);
        assert.equal(r.mon.ladder.device, true);
        // The source moved: the player got a fresh transport, B, and joined the monitor already watching.
        aCarries = false;
        r.mon.retarget({ codec: 'video/H264', onScreen: () => true });
        r.received = r.decoded = r.dropped = r.packets = 0;
        const asks = r.asks();
        // B decodes at seconds 1 and 2, then nothing more for good while everything arrives (30 a second), nothing lost.
        r.second = async () => { r.t += 1000; r.packets += 300; r.received += 30; if (r.received <= 60) r.decoded += 30; await r.mon.poll(); };
        await r.run(2);
        assert.equal(r.mon.ladder.hasFrame, true, 'B showed a frame');
        await r.run(9);
        // B+11: its first ten seconds still hold the drawn second (a device verdict, and one more step of room)…
        assert.deepEqual(r.stages, ['on0', 'on1'], 'the second step at B+11');
        assert.equal(r.asks() - asks, 0, 'B+11: no ask yet');
        // …and the step does not start the stall clock again (#2171's review: the first ask came at B+22).
        await r.run(1);
        assert.equal(r.mon.ladder.device, false, 'B+12: ten seconds since the last decode, stuck, the latch lets go');
        assert.equal(r.asks() - asks, 1, 'B+12: a keyframe is asked');
        await r.run(1);
        assert.equal(r.asks() - asks, 1, 'B+13: one ask in two seconds');
        assert.ok(String(r.mon.report()).includes('none is decoded'));
    });
    await check('F1b the same swap with a weak device on B: no keyframe ask, whatever the steps', async () => {
        let aCarries = true;
        const r = rig({ drawn: weak, dropped: 6, onScreen: () => aCarries });
        await r.run(11);
        aCarries = false;
        r.mon.retarget({ codec: 'video/H264', onScreen: () => true });
        r.received = r.decoded = r.dropped = r.packets = 0;
        const asks = r.asks();
        await r.run(60);
        assert.equal(r.mon.ladder.device, true);
        assert.equal(r.asks() - asks, 0, 'weak bursts are the device\'s: no ask');
        assert.equal(r.restarts + r.rebuilds, 0);
    });
    await check('F2 the stuck-picture re-attach watches the new transport after a swap', async () => {
        let aCarries = true;
        let repaintsB = 0;
        const r = rig({ drawn: [30], onScreen: () => aCarries });
        await r.run(3);
        aCarries = false;
        r.mon.retarget({ codec: 'video/H264', onScreen: () => true, repaint: () => { repaintsB++; } });
        r.received = r.decoded = r.dropped = r.packets = 0;
        await r.run(2);
        r.mon.markPresented();   // B's first frame reached the screen; then the picture stands still while frames decode
        await r.run(10);
        assert.ok(repaintsB >= 1, 'B\'s picture is attached again');
        assert.equal(r.repaints, 0, 'not the old transport\'s');
    });
    await check('F3 a fresh transport with packets but no first frame is not cause=device, while the latch stays', async () => {
        const r = rig({ drawn: weak, dropped: 6 });
        await r.run(11);
        assert.equal(r.mon.ladder.device, true);
        r.mon.retarget({ codec: 'video/H264', onScreen: () => true });
        r.received = r.decoded = r.dropped = r.packets = 0;
        const sent = r.telemetry().length;
        r.second = async () => { r.t += 1000; r.packets += 300; r.received += 30; await r.mon.poll(); };
        await r.run(12);
        const after = r.telemetry().slice(sent);
        assert.ok(after.length >= 2, 'telemetry went out');
        assert.equal(r.mon.ladder.hasFrame, false);
        assert.equal(r.mon.ladder.device, true, 'the device\'s verdict stays');
        assert.ok(after.every((m) => m.data.cause === ''), after.map((m) => m.data.cause).join(','));
        assert.ok(r.asks() > 0, 'the ladder recovers it');
    });
    await check('F4 one good verdict, then five minutes hidden or off screen, does not give the page back', async () => {
        for (const away of ['hidden', 'off screen']) {
            let hidden = false, seen = true;
            const r = rig({ drawn: weak, dropped: 6, isHidden: () => hidden, onScreen: () => seen });
            await r.run(11);
            assert.deepEqual(r.stages, ['on0'], away);
            r.second = async () => { r.t += 1000; r.packets += 300; r.received += 30; r.decoded += 30; await r.mon.poll(); };
            await r.run(11);   // the first verdict after the step: the device keeps up
            assert.equal(r.mon.ladder.device, false, away);
            if (away === 'hidden') hidden = true; else seen = false;
            await r.run(300);
            hidden = false; seen = true;
            await r.run(15);
            assert.deepEqual(r.stages, ['on0'], `${away}: the minutes away were not watched`);
            await r.run(300);
            assert.deepEqual(r.stages, ['on0', 'off0'], `${away}: five watched minutes give it back`);
        }
    });

    await check('first-frame-before-report: a start-up freeze on a fresh transport is ours even when its first frame comes before the report', async () => {
        const broadcastServer = require('../server/streaming/broadcast-server');
        const viewerHealth = require('../server/streaming/viewer-health');
        // The swap at 11 s, the first packet at 12, the start-up freeze at 17 (five seconds of grace), the telemetry at 20
        // and 25. The first frame comes at 19, 20 or 21; from then on B is the same weak device (a still picture every
        // seven seconds, the device's freeze).
        for (const firstAt of [19, 20, 21]) {
            viewerHealth.reset();
            const r = rig({ drawn: weak, dropped: 6 });
            await r.run(11);
            assert.equal(r.mon.ladder.device, true);
            r.mon.retarget({ codec: 'video/H264', onScreen: () => true });
            r.received = r.decoded = r.dropped = r.packets = 0;
            const sent = r.telemetry().length;
            const streamId = 4800 + firstAt;
            // The server starts a new tracker for a fresh transport: a new client, the real handler.
            const client = { role: 'viewer', peerId: `peer-b-${firstAt}`, streamId };
            const ws = { readyState: 1, bufferedAmount: 0, send: () => {} };
            const realLog = console.log;
            const totals = [];
            r.second = async () => {
                r.t += 1000; r.packets += 300; r.received += 30;
                const s = r.t / 1000;
                if (s >= firstAt) { r.dropped += 6; r.decoded += weak[(s - firstAt) % weak.length]; }
                await r.mon.poll();
                for (const m of r.telemetry().slice(sent + totals.length)) {
                    console.log = () => {};
                    try { broadcastServer._handleSfuViewerTelemetry(ws, client, m, r.t); } finally { console.log = realLog; }
                    totals.push({ at: s, freezeCount: m.data.freezeCount, cause: m.data.cause, total: viewerHealth.streamFreezes(streamId) });
                }
            };
            await r.run(9);   // to 20 s
            const at20 = totals.find((x) => x.at === 20);
            assert.ok(at20 && at20.freezeCount === 1, `first frame at ${firstAt}: the start-up freeze is in the report at 20 s`);
            assert.equal(at20.cause, '', `first frame at ${firstAt}: not the device's`);
            assert.equal(at20.total, 1, `first frame at ${firstAt}: +1`);
            await r.run(40);   // to 60 s: the device's own freezes
            assert.ok(r.mon.ladder.freezeCount > 1, `first frame at ${firstAt}: the device froze again on B`);
            assert.ok(totals.some((x) => x.cause === 'device'), `first frame at ${firstAt}: the later freeze is the device's`);
            assert.equal(viewerHealth.streamFreezes(streamId), 1, `first frame at ${firstAt}: a later device freeze is +0`);
        }
        viewerHealth.reset();
    });

    // ── D: the page's steps ──
    await check('D1 the page\'s own work: Calm and lite on this page, the person\'s setting untouched, given back as it was', () => {
        const html = document.documentElement;
        const steps = VH.pageRoomSteps(() => null);
        steps[0].on();
        assert.equal(html.getAttribute('data-ov-motion'), 'reduced', 'Calm');
        assert.ok(html.classList.contains('rs-lite'), 'lite');
        assert.ok(html.hasAttribute('data-ov-room'));
        assert.ok(document.head.children.some((s) => /html\[data-ov-room\] \*\{[^}]*backdrop-filter:none/.test(s.textContent || '')), 'no glass blur');
        assert.ok(document.head.children.some((s) => /html\[data-ov-room\] \.chat-messages \*\{animation:none/.test(s.textContent || '')), 'no motion in chat');
        steps[0].off();
        assert.equal(html.getAttribute('data-ov-motion'), null, 'Auto again (no attribute)');
        assert.equal(html.classList.contains('rs-lite'), false);
        assert.equal(html.hasAttribute('data-ov-room'), false);
        assert.equal(sandbox.sessionStorage.getItem('ov_display'), null, 'no setting written');
        html.setAttribute('data-ov-motion', 'off');
        steps[0].on();
        assert.equal(html.getAttribute('data-ov-motion'), 'off', 'a person who chose Off keeps Off');
        steps[0].off();
        assert.equal(html.getAttribute('data-ov-motion'), 'off');
        html.setAttribute('data-ov-motion', 'full');
        steps[0].on(); steps[0].off();
        assert.equal(html.getAttribute('data-ov-motion'), 'full', 'Full comes back as Full');
        html.removeAttribute('data-ov-motion');
    });
    await check('D2 other videos: playing muted previews pause and come back; the stream and a video with sound stay', async () => {
        const stream = fakeVideo({ muted: false }), preview = fakeVideo(), idle = fakeVideo({ paused: true }), withSound = fakeVideo({ muted: false });
        page.videos = [stream, preview, idle, withSound];
        const steps = VH.pageRoomSteps(() => stream);
        steps[1].on();
        assert.equal(stream.paused, false, 'the stream plays on');
        assert.equal(preview.paused, true, 'the preview pauses');
        assert.equal(withSound.paused, false, 'a video with sound is not a preview');
        const late = fakeVideo();
        page.videos.push(late);
        page.listeners.filter((l) => l.type === 'play').forEach((l) => l.fn({ target: late }));
        assert.equal(late.paused, true, 'a preview that starts while it lasts pauses too');
        steps[1].off();
        assert.equal(preview.paused, false, 'given back');
        assert.equal(late.paused, false);
        assert.equal(idle.plays, 0, 'one that was not playing is not started');
        assert.equal(page.listeners.filter((l) => l.type === 'play').length, 0);
        page.videos = [];
    });

    await check('D1b the person changes the setting while the room is on: their setting now comes back, not the attribute before', () => {
        // The real Shared theme-loader (the pinned release), painting the same page.
        const html = document.documentElement;
        const loaderStore = fakeStore();
        const ctx = {
            console, setTimeout, clearTimeout, localStorage: loaderStore,
            getComputedStyle: () => ({ getPropertyValue: () => '' }), requestAnimationFrame: () => 0,
            matchMedia: () => ({ matches: false, addEventListener() {}, addListener() {} }),
            addEventListener() {}, dispatchEvent() {}, location: { hostname: 'openvibe.live', search: '', href: 'https://openvibe.live/' },
            CustomEvent: class { constructor(type, o) { this.type = type; this.detail = o && o.detail; } },
            document: { documentElement: html, head: null, readyState: 'complete', cookie: '', addEventListener() {},
                querySelector: () => null, querySelectorAll: () => [], createElement: () => ({ setAttribute() {}, style: {} }) },
        };
        ctx.window = ctx; ctx.self = ctx;
        vm.createContext(ctx);
        vm.runInContext(fs.readFileSync(path.join(path.dirname(require.resolve('openvibe-shared/package.json')), 'theme-loader.js'), 'utf8'), ctx, { filename: 'theme-loader.js' });
        const L = ctx.OpenVibeThemeLoader;
        assert.ok(L && L.display, 'the Shared loader');
        sandbox.window.OpenVibeThemeLoader = L;
        try {
            const steps = VH.pageRoomSteps(() => null);
            L.display.set({ motion: 'full' });
            assert.equal(html.getAttribute('data-ov-motion'), 'full');
            steps[0].on();
            assert.equal(html.getAttribute('data-ov-motion'), 'reduced', 'the room\'s Calm');
            L.display.set({ motion: 'reduced' });   // the person chooses Calm meanwhile
            steps[0].off();
            assert.equal(html.getAttribute('data-ov-motion'), 'reduced', 'changed to Calm: Calm stays');
            assert.equal(JSON.parse(loaderStore.getItem('ov_display')).motion, 'reduced', 'and it is their setting');
            L.display.set({ motion: 'full' });
            steps[0].on(); steps[0].off();
            assert.equal(html.getAttribute('data-ov-motion'), 'full', 'untouched Full: Full');
            steps[0].on();
            L.display.set({ motion: 'auto' });   // back to Auto on a device that does not ask for calm
            steps[0].off();
            assert.equal(html.getAttribute('data-ov-motion'), null, 'changed to Auto: no attribute');
        } finally {
            delete sandbox.window.OpenVibeThemeLoader;
            html.removeAttribute('data-ov-motion');
        }
    });

    // ── E: the server ──
    const viewerHealth = require('../server/streaming/viewer-health');
    await check('E1 the server names a device freeze (cause=device) and does not count it as ours', () => {
        viewerHealth.reset();
        const tracker = new viewerHealth.ViewerTracker();
        const seen = tracker.observe({ framesDecoded: 5235, framesReceived: 11254, framesDropped: 2214, packetsLost: 0, rttMs: 60, freezeCount: 1, cause: 'device' }, 1000);
        assert.equal(seen.freeze, true);
        assert.equal(seen.cause, 'device');
        viewerHealth.noteFreeze({ streamId: 4700, codec: 'video/H264', cause: seen.cause });
        assert.equal(viewerHealth.streamFreezes(4700), 0, 'not ours');
        viewerHealth.noteFreeze({ streamId: 4700, codec: 'video/H264' });
        assert.equal(viewerHealth.streamFreezes(4700), 1, 'a freeze of ours still counts');
        assert.equal(viewerHealth.normalize({ cause: 'anything' }).cause, '', 'the browser names only the one cause');
        viewerHealth.reset();
    });
    await check('E2 the freeze line says cause=device', () => {
        const broadcastServer = require('../server/streaming/broadcast-server');
        const logged = [];
        const realLog = console.log;
        console.log = (...a) => logged.push(a.join(' '));
        try {
            const ws = { readyState: 1, bufferedAmount: 0, send: () => {} };
            broadcastServer._handleSfuViewerTelemetry(ws, { role: 'viewer', peerId: 'peer-weak', streamId: 4701 },
                { data: { framesDecoded: 5235, framesReceived: 11254, framesDropped: 2214, packetsLost: 0, freezeCount: 1, cause: 'device', codec: 'video/H264' } }, 1000);
        } finally { console.log = realLog; }
        const line = logged.find((l) => l.includes('froze on stream 4701'));
        assert.ok(line && line.includes('cause=device'), line);
        assert.equal(viewerHealth.streamFreezes(4701), 0);
        viewerHealth.reset();
    });

    if (failures) { console.log(`\n${failures} failed`); process.exit(1); }
    console.log('\nviewer-device-room: all passed');
    process.exit(0);
})();
