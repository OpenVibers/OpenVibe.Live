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

// Two independent studio sessions on separate devices: the last device lives server-side by logical
// broadcast id (stream slot), so the phone's fresh browser store sees desktop and emits the switch.
const src = fs.readFileSync(path.join(__dirname, '..', 'public/js/broadcast.js'), 'utf8');
const fn = (name) => {
    const start = src.search(new RegExp(`(async )?function ${name}\\(`));
    assert.ok(start >= 0, `broadcast.js has ${name}`);
    let i = src.indexOf('{', src.indexOf(')', start)), depth = 0;
    for (; i < src.length; i++) { if (src[i] === '{') depth++; else if (src[i] === '}' && --depth === 0) break; }
    return src.slice(start, i + 1);
};
const serverDevices = new Map();
const logicalKey = (d) => `s:${d.id}`;
function studio(streamData, { ua, width, height }) {
    const calls = [];
    const browserStore = new Map(); // each browser session has its own storage
    const env = {
        window: { OVBroadcastEvents: EV, innerWidth: width, innerHeight: height },
        document: { getElementById: () => null },
        navigator: { userAgent: ua },
        screen: {},
        localStorage: {
            getItem: (k) => (browserStore.has(k) ? browserStore.get(k) : null),
            setItem: (k, v) => browserStore.set(k, String(v)),
        },
        broadcastState: { settings: {} },
        WebSocket: {},
        fetch: (url, opts) => {
            const body = JSON.parse(opts.body);
            if (url.endsWith('/broadcast-device')) serverDevices.set(logicalKey(streamData), body.device);
            else if (url.endsWith('/broadcast-event')) calls.push({ url, body });
            return Promise.resolve({ ok: true });
        },
    };
    // The server attaches the remembered device when the studio fetches/creates its stream.
    const ss = { streamData: { ...streamData, broadcast_device: serverDevices.get(logicalKey(streamData)) || null }, signalingWs: {}, localStream: null };
    const code = ['_bcRememberedDevice', '_bcRememberDevice', '_bcCurrentOrientation', '_bcCurrentSource', '_bcPostBroadcastEvent', '_bcRetryRejectedBroadcastEvent', '_bcRefreshDeviceBaseline', '_bcOnStreamLive', '_bcObserveEvents']
        .map(fn).join('\n') + '\nreturn _bcObserveEvents;';
    const observe = new Function(...Object.keys(env), code)(...Object.values(env));
    return { ss, observe, calls, browserStore };
}
const desktopBrowser = studio({ id: 42, managed_stream_id: 7, protocol: 'webrtc' }, { ua: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/130', width: 1280, height: 720 });
desktopBrowser.observe(desktopBrowser.ss);
assert.strictEqual(desktopBrowser.calls.length, 0, 'the first studio session sets the baseline and emits nothing');
assert.strictEqual(serverDevices.get('s:42'), 'desktop', 'the baseline device is saved server-side by logical broadcast (stream id)');
// A second studio session on the same logical broadcast, phone with its own empty browser storage.
const phoneBrowser = studio({ id: 42, managed_stream_id: 7, protocol: 'webrtc' }, { ua: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Mobile/15E148', width: 390, height: 844 });
assert.notStrictEqual(desktopBrowser.browserStore, phoneBrowser.browserStore, 'two independent browser stores');
assert.strictEqual(phoneBrowser.ss.streamData.broadcast_device, 'desktop', 'the phone reads the last device from the server, not the desktop storage');
phoneBrowser.observe(phoneBrowser.ss);
assert.strictEqual(phoneBrowser.calls.length, 1, 'the fresh phone session emits the desktop → phone switch');
assert.strictEqual(phoneBrowser.calls[0].url, '/api/streams/42/broadcast-event');
assert.deepStrictEqual({ kind: phoneBrowser.calls[0].body.kind, from: phoneBrowser.calls[0].body.from_device, to: phoneBrowser.calls[0].body.device, orientation: phoneBrowser.calls[0].body.orientation },
    { kind: 'device', from: 'desktop', to: 'phone', orientation: 'portrait' });
assert.ok(!('name' in phoneBrowser.calls[0].body), 'the browser never supplies the card attribution');
assert.strictEqual(serverDevices.get('s:42'), 'phone', 'the phone updates the shared server state for this show');
assert.strictEqual(desktopBrowser.browserStore.size, 0, 'the desktop store never held device state');
assert.strictEqual(phoneBrowser.browserStore.size, 0, 'the phone store never needed device state');
const phoneAgain = studio({ id: 42, managed_stream_id: 7, protocol: 'webrtc' }, { ua: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Mobile/15E148', width: 390, height: 844 });
phoneAgain.observe(phoneAgain.ss);
assert.strictEqual(phoneAgain.calls.length, 0, 'a later phone session starts from the remembered phone');
const desktopAgain = studio({ id: 42, managed_stream_id: 7, protocol: 'webrtc' }, { ua: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/130', width: 1280, height: 720 });
desktopAgain.observe(desktopAgain.ss);
assert.strictEqual(desktopAgain.calls[0].body.from_device, 'phone');
assert.strictEqual(desktopAgain.calls[0].body.device, 'desktop');
// A distinct show on the same reusable slot starts clean: no last device leaks from the previous show and
// its first studio session is a quiet baseline, never a false switch.
const newShowPhone = studio({ id: 43, managed_stream_id: 7, protocol: 'webrtc' }, { ua: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Mobile/15E148', width: 390, height: 844 });
assert.strictEqual(newShowPhone.ss.streamData.broadcast_device, null, 'a new show on the same slot inherits no previous device');
newShowPhone.observe(newShowPhone.ss);
assert.strictEqual(newShowPhone.calls.length, 0, 'the new show baseline emits no switch card');
assert.strictEqual(serverDevices.get('s:43'), 'phone');
assert.strictEqual(serverDevices.get('s:42'), 'desktop', 'the previous show device is untouched');

// A fresh studio opening while the preceding OpenRestream part awaits terminal proof gets a pending baseline:
// it neither primes from its empty row key nor writes a baseline yet. The later announcement wake refreshes the
// snapshot, sees the predecessor's remembered desktop, and emits the cross-resume phone switch.
const flush = async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); };
function asyncStudio(streamData, { ua, width, height, server }) {
    const calls = [], eventPosts = [], devicePosts = [], acceptedEvents = [];
    const broadcastState = { streams: new Map() };
    const env = {
        window: { OVBroadcastEvents: EV, innerWidth: width, innerHeight: height, addEventListener() {} },
        document: { getElementById: () => null },
        navigator: { userAgent: ua },
        screen: {},
        localStorage: { getItem: () => 'token' },
        broadcastState,
        WebSocket: {},
        fetch: (url, opts = {}) => server.fetch(url, opts, { calls, eventPosts, devicePosts, acceptedEvents }),
    };
    const code = ['_bcRememberedDevice', '_bcRememberDevice', '_bcCurrentOrientation', '_bcCurrentSource',
        '_bcPostBroadcastEvent', '_bcRetryRejectedBroadcastEvent', '_bcRefreshDeviceBaseline', '_bcOnStreamLive', '_bcObserveEvents']
        .map(fn).join('\n') + '\nreturn { observe: _bcObserveEvents, onLive: _bcOnStreamLive };';
    const api = new Function(...Object.keys(env), code)(...Object.values(env));
    const ss = { streamData: { ...streamData }, signalingWs: {}, localStream: null };
    broadcastState.streams.set(streamData.id, ss);
    return { ss, observe: api.observe, onLive: api.onLive, calls, eventPosts, devicePosts, acceptedEvents };
}
async function verifyProofPendingScenarios() {
    const PHONE = { ua: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Mobile/15E148', width: 390, height: 844 };
    {
        const state = { stream: { id: 44, managed_stream_id: 7, protocol: 'webrtc', broadcast_id: null, broadcast_device: null, broadcast_device_pending: true } };
        const studio = asyncStudio(state.stream, {
            ...PHONE,
            server: {
                fetch(url, opts, logs) {
                    logs.calls.push(url);
                    if (url === '/api/streams/44') return Promise.resolve({ ok: true, json: async () => ({ stream: { ...state.stream } }) });
                    if (url === '/api/streams/44/broadcast-device') {
                        const body = JSON.parse(opts.body);
                        logs.devicePosts.push(body);
                        if (state.stream.broadcast_device_pending) return Promise.resolve({ ok: false, status: 409 });
                        state.stream.broadcast_device = body.device;
                        return Promise.resolve({ ok: true });
                    }
                    if (url === '/api/streams/44/broadcast-event') {
                        const body = JSON.parse(opts.body);
                        logs.eventPosts.push(body);
                        if (state.stream.broadcast_device_pending) return Promise.resolve({ ok: false, status: 409 });
                        logs.acceptedEvents.push(body);
                        return Promise.resolve({ ok: true });
                    }
                    return Promise.resolve({ ok: true });
                },
            },
        });
        studio.observe(studio.ss);
        await flush();
        assert.strictEqual(studio.devicePosts.length, 0, 'a pending baseline is not written under the unresolved row key');
        assert.strictEqual(studio.eventPosts.length, 0, 'a pending baseline primes nothing and emits nothing');
        assert.ok(studio.calls.includes('/api/streams/44'), 'the studio asks for the current snapshot while proof awaits');
        assert.strictEqual(studio.ss._bcEvents, undefined, 'the detector stays unprimed until the chain resolves');
        // Later terminal proof announces the resumed part (live-notify SSE wake). The refreshed snapshot resolves the
        // predecessor's remembered desktop; the fresh phone studio now reports the cross-resume switch.
        state.stream.broadcast_id = 42;
        state.stream.broadcast_device = 'desktop';
        state.stream.broadcast_device_pending = false;
        studio.onLive({ stream_id: 44, broadcast_id: 42 });
        await flush();
        assert.strictEqual(studio.acceptedEvents.length, 1, 'proof arrival produces the promised cross-resume switch');
        assert.deepStrictEqual({
            kind: studio.acceptedEvents[0].kind, from: studio.acceptedEvents[0].from_device,
            to: studio.acceptedEvents[0].device, orientation: studio.acceptedEvents[0].orientation,
        }, { kind: 'device', from: 'desktop', to: 'phone', orientation: 'portrait' });
        assert.strictEqual(studio.devicePosts.length, 1, 'the resolved baseline saves the current phone device');
        assert.strictEqual(state.stream.broadcast_device, 'phone');
        assert.strictEqual(studio.ss.streamData.broadcast_device, 'phone');
    }
    {
        // A switch detected while the active part is not writable yet gets 409. The later proof wake retries the
        // rejected event and the baseline write instead of silently dropping the switch.
        const state = { stream: { id: 45, managed_stream_id: 7, protocol: 'webrtc', broadcast_id: 42, broadcast_device: 'desktop', broadcast_device_pending: false }, writable: false };
        const studio = asyncStudio(state.stream, {
            ...PHONE,
            server: {
                fetch(url, opts, logs) {
                    logs.calls.push(url);
                    if (url === '/api/streams/45/broadcast-device') {
                        const body = JSON.parse(opts.body);
                        logs.devicePosts.push(body);
                        if (!state.writable) return Promise.resolve({ ok: false, status: 409 });
                        state.stream.broadcast_device = body.device;
                        return Promise.resolve({ ok: true });
                    }
                    if (url === '/api/streams/45/broadcast-event') {
                        const body = JSON.parse(opts.body);
                        logs.eventPosts.push(body);
                        if (!state.writable) return Promise.resolve({ ok: false, status: 409 });
                        logs.acceptedEvents.push(body);
                        return Promise.resolve({ ok: true });
                    }
                    return Promise.resolve({ ok: true });
                },
            },
        });
        studio.observe(studio.ss);
        await flush();
        assert.strictEqual(studio.eventPosts.length, 1, 'the detected switch was posted before the part became writable');
        assert.strictEqual(studio.acceptedEvents.length, 0, 'the first post was rejected with 409');
        assert.strictEqual(studio.devicePosts.length, 1, 'the baseline write was also rejected with 409');
        assert.strictEqual(studio.ss.streamData.broadcast_device, 'desktop', 'no rejected baseline write is treated as saved');
        state.writable = true;
        studio.onLive({ stream_id: 45, broadcast_id: 42 });
        await flush();
        assert.strictEqual(studio.acceptedEvents.length, 1, 'the proof wake retries the rejected switch event');
        assert.strictEqual(studio.eventPosts.length, 2, 'exactly one retry carried the rejected switch');
        assert.deepStrictEqual({ from: studio.acceptedEvents[0].from_device, to: studio.acceptedEvents[0].device }, { from: 'desktop', to: 'phone' });
        assert.strictEqual(studio.devicePosts.length, 2, 'the proof wake also retries the rejected baseline write');
        assert.strictEqual(state.stream.broadcast_device, 'phone');
        assert.strictEqual(studio.ss.streamData.broadcast_device, 'phone');
    }

}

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
assert.ok(/const at = Date\.now\(\);\s*event\.timestamp = new Date\(at\)\.toISOString\(\);/.test(routes), 'the switch record uses server time, not the browser clock');

console.log('broadcast-events: device/orientation/source/reconnect detection, both events in one observe, server-side handoff within one show, no leak to a new show on the same slot, server time, rate limit and server validation');
verifyProofPendingScenarios().catch((e) => { console.error(e); process.exit(1); });
