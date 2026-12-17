'use strict';
// Task AA — broadcaster event detection (unit): device class from UA, orientation from dimensions,
// source from studio settings, baseline/changes, absorbing orientation into a device switch, and the
// one-card-a-minute-per-kind limit.
const assert = require('assert');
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
assert.strictEqual(d.observe({ device: 'desktop', orientation: 'landscape', source: 'camera' }), null, 'same state is quiet');

clock += 5000;
let ev = d.observe({ device: 'phone', orientation: 'portrait', source: 'camera' });
assert.deepStrictEqual({ kind: ev.kind, from_device: ev.from_device, device: ev.device, orientation: ev.orientation },
    { kind: 'device', from_device: 'desktop', device: 'phone', orientation: 'portrait' }, 'device switch carries orientation, no separate orientation card');
assert.strictEqual(d.observe({ device: 'phone', orientation: 'portrait' }), null, 'absorbed orientation is not re-emitted');
assert.strictEqual(d.observe({ device: 'phone', orientation: 'portrait', source: 'camera' }), null);

clock += 5000;
ev = d.observe({ device: 'phone', orientation: 'landscape' });
assert.deepStrictEqual([ev.kind, ev.orientation], ['orientation', 'landscape']);

clock += 5000;
ev = d.observe({ device: 'phone', orientation: 'landscape', source: 'screen' });
assert.deepStrictEqual([ev.kind, ev.from_source, ev.to_source], ['source', 'camera', 'screen']);

clock += 5000;
ev = d.observe({ device: 'phone', orientation: 'landscape', source: 'camera' });
assert.strictEqual(ev, null, 'same kind again within a minute is rate-limited');

clock += 60000;
ev = d.observe({ device: 'phone', orientation: 'landscape', source: 'audio' });
assert.deepStrictEqual([ev.kind, ev.from_source, ev.to_source], ['source', 'camera', 'audio'], 'switch state still updates while limited');

clock += 5000;
ev = d.reconnect(25600);
assert.deepStrictEqual([ev.kind, ev.gap_s], ['reconnect', 26]);
clock += 5000;
assert.strictEqual(d.reconnect(5000), null, 'reconnect is rate-limited too');
clock += 60000;
ev = d.reconnect(500);
assert.deepStrictEqual([ev.kind, ev.gap_s], ['reconnect', 1], 'gaps round to at least 1 s');

// Back on desktop
const d2 = EV.create({ now: () => clock });
d2.init({ device: 'phone', orientation: 'portrait', source: 'camera' });
ev = d2.observe({ device: 'desktop', orientation: 'landscape' });
assert.deepStrictEqual([ev.kind, ev.from_device, ev.device], ['device', 'phone', 'desktop']);
d2.reset();
assert.strictEqual(d2.snapshot(), null);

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

console.log('broadcast-events: device/orientation/source/reconnect detection, grouping-free rate limit and server validation');
