'use strict';
// Task AA — broadcaster event detection (unit): device class from UA, orientation from dimensions,
// source from studio settings, baseline/changes, absorbing orientation into a device switch, and the
// one-card-a-minute-per-kind limit.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const EV = require('../public/js/broadcast-events');

// deviceClass
assert.strictEqual(EV.deviceClass({ userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/130' }), 'desktop');
assert.strictEqual(EV.deviceClass({ userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)' }), 'desktop');
assert.strictEqual(EV.deviceClass({ userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Mobile/15E148' }), 'phone');
assert.strictEqual(EV.deviceClass({ userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit Mobile Safari' }), 'phone');
assert.strictEqual(EV.deviceClass({ userAgent: 'Mozilla/5.0 (iPad; CPU OS 18_0 like Mac OS X)' }), 'tablet');
assert.strictEqual(EV.deviceClass({ userAgent: 'Mozilla/5.0 (Linux; Android 14; Tab S9) Safari' }), 'tablet');
assert.strictEqual(EV.deviceClass({ userAgent: 'Mozilla/5.0 (X11; Linux x86_64) Chrome/130', userAgentData: { mobile: true, platform: 'Android' } }), 'phone');

// orientationOf
assert.strictEqual(EV.orientationOf(1080, 1920), 'portrait');
assert.strictEqual(EV.orientationOf(1920, 1080), 'landscape');
assert.strictEqual(EV.orientationOf(0, 0), null);

// sourceOf
assert.strictEqual(EV.sourceOf({ method: 'browser', screenShare: false, micOnly: false }), 'camera');
assert.strictEqual(EV.sourceOf({ method: 'browser', screenShare: true }), 'screen');
assert.strictEqual(EV.sourceOf({ method: 'browser', micOnly: true }), 'audio');
assert.strictEqual(EV.sourceOf({ method: 'rtmp' }), 'app');
assert.strictEqual(EV.sourceOf({ method: 'browser', browser_mode: 'screen' }), 'screen');

// Detector: baseline emits nothing; changes emit; one a minute per kind
let clock = Date.parse('2026-12-17T10:00:00.000Z');
const d = EV.create({ now: () => clock });
d.init({ device: 'desktop', orientation: 'landscape', source: 'camera' });
assert.deepStrictEqual(d.observe({ device: 'desktop', orientation: 'landscape', source: 'camera' }), [], 'same state is quiet');

clock += 5000;
let evs = d.observe({ device: 'phone', orientation: 'portrait', source: 'camera' });
assert.strictEqual(evs.length, 1);
let ev = evs[0];
assert.deepStrictEqual({ kind: ev.kind, from_device: ev.from_device, device: ev.device, orientation: ev.orientation },
    { kind: 'device', from_device: 'desktop', device: 'phone', orientation: 'portrait' }, 'device switch carries orientation, no separate orientation card');
assert.deepStrictEqual(d.observe({ device: 'phone', orientation: 'portrait' }), [], 'absorbed orientation is not re-emitted');
assert.deepStrictEqual(d.observe({ device: 'phone', orientation: 'portrait', source: 'camera' }), []);

clock += 5000;
evs = d.observe({ device: 'phone', orientation: 'landscape' });
assert.strictEqual(evs.length, 1);
assert.deepStrictEqual([evs[0].kind, evs[0].orientation], ['orientation', 'landscape']);

clock += 5000;
evs = d.observe({ device: 'phone', orientation: 'landscape', source: 'screen' });
assert.strictEqual(evs.length, 1);
assert.deepStrictEqual([evs[0].kind, evs[0].from_source, evs[0].to_source], ['source', 'camera', 'screen']);

clock += 5000;
assert.deepStrictEqual(d.observe({ device: 'phone', orientation: 'landscape', source: 'camera' }), [], 'same kind again within a minute is rate-limited');

clock += 60000;
evs = d.observe({ device: 'phone', orientation: 'landscape', source: 'audio' });
assert.strictEqual(evs.length, 1);
assert.deepStrictEqual([evs[0].kind, evs[0].from_source, evs[0].to_source], ['source', 'camera', 'audio'], 'switch state still updates while limited');

clock += 5000;
ev = d.reconnect(25600);
assert.deepStrictEqual([ev.kind, ev.gap_s], ['reconnect', 26]);
clock += 5000;
assert.strictEqual(d.reconnect(5000), null, 'reconnect is rate-limited too');
clock += 60000;
ev = d.reconnect(500);
assert.deepStrictEqual([ev.kind, ev.gap_s], ['reconnect', 1], 'gaps round to at least 1 s');

// An orientation change and a source switch in the same observation emit both events (never just one).
const d3 = EV.create({ now: () => clock });
d3.init({ device: 'phone', orientation: 'portrait', source: 'camera' });
clock += 5000;
const both = d3.observe({ device: 'phone', orientation: 'landscape', source: 'screen' });
assert.deepStrictEqual(both.map((e) => e.kind), ['orientation', 'source']);
assert.deepStrictEqual([both[0].orientation, both[1].from_source, both[1].to_source], ['landscape', 'camera', 'screen']);

// Back on desktop
const d2 = EV.create({ now: () => clock });
d2.init({ device: 'phone', orientation: 'portrait', source: 'camera' });
ev = d2.observe({ device: 'desktop', orientation: 'landscape' })[0];
assert.deepStrictEqual([ev.kind, ev.from_device, ev.device], ['device', 'phone', 'desktop']);
d2.reset();
assert.strictEqual(d2.snapshot(), null);

// Two independent studio sessions sharing the logical broadcast's remembered device: the second
// session (phone) starts from desktop rather than treating itself as the baseline, so the switch emits.
const src = fs.readFileSync(path.join(__dirname, '..', 'public/js/broadcast.js'), 'utf8');
const fn = (name) => {
    const start = src.search(new RegExp(`(async )?function ${name}\\(`));
    assert.ok(start >= 0, `broadcast.js has ${name}`);
    let i = src.indexOf('{', src.indexOf(')', start)), depth = 0;
    for (; i < src.length; i++) { if (src[i] === '{') depth++; else if (src[i] === '}' && --depth === 0) break; }
    return src.slice(start, i + 1);
};
function studio(store, { ua, width, height }) {
    const calls = [];
    const env = {
        window: { OVBroadcastEvents: EV, innerWidth: width, innerHeight: height },
        document: { getElementById: () => null },
        navigator: { userAgent: ua },
        screen: {},
        localStorage: {
            getItem: (k) => (store.has(k) ? store.get(k) : null),
            setItem: (k, v) => store.set(k, String(v)),
        },
        broadcastState: { settings: {} },
        WebSocket: {},
        fetch: (url, opts) => { calls.push({ url, body: JSON.parse(opts.body) }); return Promise.resolve({ ok: true }); },
    };
    const ss = { streamData: { id: 42, managed_stream_id: null, protocol: 'webrtc' }, signalingWs: {}, localStream: null };
    const code = ['_bcLogicalKey', '_bcRememberedDevice', '_bcRememberDevice', '_bcCurrentOrientation', '_bcCurrentSource', '_bcPostBroadcastEvent', '_bcObserveEvents']
        .map(fn).join('\n') + '\nreturn _bcObserveEvents;';
    const observe = new Function(...Object.keys(env), code)(...Object.values(env));
    return { ss, observe, calls };
}
const store = new Map();
const desktop = studio(store, { ua: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/130', width: 1280, height: 720 });
desktop.observe(desktop.ss);
assert.strictEqual(desktop.calls.length, 0, 'the first studio session sets the baseline and emits nothing');
const phone = studio(store, { ua: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Mobile/15E148', width: 390, height: 844 });
phone.observe(phone.ss);
assert.strictEqual(phone.calls.length, 1, 'the fresh phone session emits the desktop → phone switch');
assert.strictEqual(phone.calls[0].url, '/api/streams/42/broadcast-event');
assert.deepStrictEqual({ kind: phone.calls[0].body.kind, from: phone.calls[0].body.from_device, to: phone.calls[0].body.device, orientation: phone.calls[0].body.orientation },
    { kind: 'device', from: 'desktop', to: 'phone', orientation: 'portrait' });
assert.ok(!('name' in phone.calls[0].body), 'the browser never supplies the card attribution');
const phoneAgain = studio(store, { ua: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Mobile/15E148', width: 390, height: 844 });
phoneAgain.observe(phoneAgain.ss);
assert.strictEqual(phoneAgain.calls.length, 0, 'a later phone session starts from the remembered phone');
const desktopAgain = studio(store, { ua: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/130', width: 1280, height: 720 });
desktopAgain.observe(desktopAgain.ss);
assert.strictEqual(desktopAgain.calls[0].body.from_device, 'phone');
assert.strictEqual(desktopAgain.calls[0].body.device, 'desktop');

// Server module shares the vocabulary and rate limit
const srv = require('../server/streaming/broadcast-events');
assert.deepStrictEqual(srv.normalize({ kind: 'reconnect', gap_s: 25, timestamp: '2026-12-17T10:00:00.000Z' }),
    { kind: 'reconnect', gap_s: 25, timestamp: '2026-12-17T10:00:00.000Z' });
assert.ok(srv.normalize({ kind: 'device', device: 'phone', from_device: 'desktop', orientation: 'portrait' }).kind === 'device');
assert.strictEqual(srv.normalize({ kind: 'source', from_source: 'camera', to_source: 'screen' }).from_source, 'camera');
assert.strictEqual(srv.normalize({ kind: 'source', from_source: 'camera', to_source: 'camera' }), null);
assert.strictEqual(srv.normalize({ kind: 'device', device: 'toaster' }), null);
assert.strictEqual(srv.normalize({ kind: 'nope' }), null);
srv._reset();
const t0 = 1000000;
assert.strictEqual(srv.allow(7, 'source', t0), true);
assert.strictEqual(srv.allow(7, 'source', t0 + 30000), false, 'one a minute per kind');
assert.strictEqual(srv.allow(7, 'source', t0 + 60001), true);
assert.strictEqual(srv.allow(7, 'device', t0 + 1000), true, 'a different kind has its own bucket');
assert.strictEqual(srv.allow(8, 'source', t0 + 1000), true, 'another stream has its own bucket');
srv._reset();

// Server attribution comes from the verified stream owner, not the browser body.
const routes = fs.readFileSync(path.join(__dirname, '..', 'server/streaming/routes.js'), 'utf8');
assert.ok(/Attribution is the verified stream owner/.test(routes) && /event\.name = String\(ownerName\)/.test(routes), 'broadcast-event attribution uses the stream owner');

console.log('broadcast-events: device/orientation/source/reconnect detection, both events in one observe, handoff across studio sessions, rate limit and server validation');
