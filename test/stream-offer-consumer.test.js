'use strict';
/*
 * Plan card 46 VP-03: one genuine negotiated-playback consumer on the channel page.
 * Runs the real public/js/stream-offers.js, the pinned Shared OVStreamPlayer and the real
 * initPlayer/_startOffersPlayback dispatch against a deterministic media/WebSocket fixture.
 * On main the offered stream still goes to the legacy initWebRTC stub and no offer socket opens.
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const root = path.join(__dirname, '..');
const sharedPlayerPath = require.resolve('openvibe-shared/ov-stream-player');
const offersPath = path.join(root, 'public/js/stream-offers.js');
const playerPath = path.join(root, 'public/js/stream-player.js');
const features = JSON.parse(fs.readFileSync(path.join(root, 'public/features.json'), 'utf8'));
const playerSrc = fs.readFileSync(playerPath, 'utf8');
const destroySrc = playerSrc.slice(playerSrc.indexOf('function destroyPlayer()'), playerSrc.indexOf('function showStreamEnded()'));

const offer = (url, overrides = {}) => ({
    tech: 'webrtc', url, latency_class: 'realtime', path: 'passthrough', container: 'rtp',
    dvr: false, audience: 'public', authorization: 'anonymous', delivery: 'direct', ...overrides,
});
const streamFor = (id, offers, extra = {}) => ({
    id, protocol: 'webrtc', is_live: 1, title: `Fixture ${id}`, username: 'ada',
    playback: { stream_id: String(id), live: true, audience: 'public', offers },
    ...extra,
});
const W = 'wss://live.example/ws/broadcast';
const W2 = 'wss://next.example/ws/broadcast';
const flush = (ms = 15) => new Promise((resolve) => setTimeout(resolve, ms));

function makeHarness({ search = '', location = null, behavior = () => 'ok', offersScript = true } = {}) {
    const log = { calls: [], statuses: [], sockets: [], devices: [], transports: [], tracks: [], history: [] };
    class FakeWS {
        static OPEN = 1; static CLOSING = 2; static CLOSED = 3; static CONNECTING = 0;
        constructor(url) {
            this.url = url;
            this.readyState = 0;
            this.listeners = new Map();
            this.sent = [];
            this.closed = false;
            this.mode = behavior(url, this);
            log.sockets.push(this);
            setTimeout(() => this._open(), 0);
        }
        addEventListener(type, fn, opts) {
            const once = !!(opts && opts.once);
            if (!this.listeners.has(type)) this.listeners.set(type, []);
            this.listeners.get(type).push({ fn, once });
        }
        removeEventListener(type, fn) {
            const list = this.listeners.get(type);
            if (!list) return;
            this.listeners.set(type, list.filter((x) => x.fn !== fn));
        }
        _fire(type, ev) {
            const list = [...(this.listeners.get(type) || [])];
            for (const { fn, once } of list) {
                if (once) this.removeEventListener(type, fn);
                fn(ev);
            }
        }
        _message(msg) { this._fire('message', { data: JSON.stringify(msg) }); }
        _open() {
            if (this.readyState !== 0) return;
            this.readyState = 1;
            this._fire('open', {});
            if (this.mode === 'close') { this.close(); return; }
            if (this.mode === 'silent') return;
            this._message({ type: 'welcome', peerId: 'peer-1', streamId: 1 });
        }
        send(raw) {
            const msg = JSON.parse(raw);
            this.sent.push(msg);
            setTimeout(() => this._handle(msg), 0);
        }
        _handle(msg) {
            if (this.readyState !== 1) return;
            if (msg.type === 'watch') {
                if (this.mode === 'queued') return this._message({ type: 'watch-queued', detail: 'The stream is not sending yet.' });
                if (this.mode === 'error') return this._message({ type: 'sfu-viewer-error', error: 'source gone' });
                if (this.mode === 'silent' || this.mode === 'hold') return;
                return this._message({ type: 'sfu-viewer-ready', rtpCapabilities: { codecs: [] },
                    producers: [{ id: 'v1', kind: 'video' }, { id: 'a1', kind: 'audio' }] });
            }
            if (msg.type === 'sfu-viewer-create-transport') {
                return this._message({ type: 'sfu-viewer-transport-created', id: 't1',
                    iceParameters: {}, iceCandidates: [], dtlsParameters: {}, iceServers: [] });
            }
            if (msg.type === 'sfu-viewer-connect-transport') {
                return this._message({ type: 'sfu-viewer-transport-connected', transportId: 't1' });
            }
            if (msg.type === 'sfu-viewer-consume') {
                return this._message({ type: 'sfu-viewer-consumed', id: `c-${msg.producerId}`,
                    producerId: msg.producerId, kind: msg.producerId.startsWith('a') ? 'audio' : 'video', rtpParameters: {} });
            }
        }
        close() {
            if (this.readyState === 3) return;
            this.readyState = 3;
            this.closed = true;
            setTimeout(() => this._fire('close', {}), 0);
        }
    }
    class FakeTrack {
        constructor(kind) { this.kind = kind; this.stopped = false; this.listeners = new Map(); log.tracks.push(this); }
        addEventListener(type, fn, opts) { const list = this.listeners.get(type) || []; list.push({ fn, once: !!(opts && opts.once) }); this.listeners.set(type, list); }
        stop() { this.stopped = true; }
        end() { this._fire('ended', {}); }
        _fire(type, ev) {
            const list = [...(this.listeners.get(type) || [])];
            if (type === 'ended') this.listeners.set('ended', []);
            for (const x of list) x.fn(ev);
        }
    }
    class FakeTransport {
        constructor(params) {
            this.id = params.id || 't1';
            this.params = params;
            this.closed = false;
            this.handlers = {};
            this.connected = false;
            log.transports.push(this);
        }
        on(event, fn) { this.handlers[event] = fn; }
        close() { this.closed = true; }
        async consume(params) {
            this._fireConnect();
            return { id: params.id, producerId: params.producerId, kind: params.kind, track: new FakeTrack(params.kind), rtpReceiver: {} };
        }
        _fireConnect() {
            if (this.connected) return;
            this.connected = true;
            const fn = this.handlers.connect;
            if (!fn) return;
            setTimeout(() => fn({ dtlsParameters: { role: 'auto' } }, () => {}, () => {}), 0);
        }
    }
    class FakeDevice {
        constructor() { this.rtpCapabilities = { codecs: [] }; log.devices.push(this); }
        async load() {}
        createRecvTransport(params) { return new FakeTransport(params); }
    }
    class FakeMediaStream {
        constructor() { this.tracks = []; }
        addTrack(track) { this.tracks.push(track); }
        getTracks() { return this.tracks; }
    }
    const listeners = new Map();
    const video = {
        style: {}, srcObject: null, muted: false, volume: 1, readyState: 4, paused: false, currentTime: 0,
        addEventListener(type, fn, opts) { const list = listeners.get(type) || []; list.push({ fn, once: !!(opts && opts.once) }); listeners.set(type, list); },
        removeEventListener(type, fn) { listeners.set(type, (listeners.get(type) || []).filter((x) => x.fn !== fn)); },
        play() { return Promise.resolve(); },
        pause() {},
    };
    const box = { querySelector: (sel) => (sel === '#video-element' || sel === 'video' ? video : null) };
    const elements = { 'video-container': box, 'video-element': video };
    const document = {
        getElementById: (id) => elements[id] || null,
        querySelector: () => null,
        addEventListener() {}, removeEventListener() {},
    };
    const loc = location || { href: `https://openvibe.live/@ada${search}`, pathname: '/@ada', search, hostname: 'openvibe.live', protocol: 'https:', port: '' };
    const sandbox = {
        console, URL, URLSearchParams, AbortController, setTimeout, clearTimeout, setInterval, clearInterval,
        Promise, JSON, Map, Set, WeakMap, Symbol, Error, TypeError, Number, String, Boolean, Array, Object, Date, Math, RegExp,
        parseInt, parseFloat, isNaN, document, location: loc, navigator: {},
        RTCPeerConnection: function () {}, MediaStream: FakeMediaStream, WebSocket: FakeWS,
        history: { pushState: (...a) => log.history.push(['push', ...a]), replaceState: (...a) => log.history.push(['replace', ...a]) },
        performance: { now: () => 0, getEntriesByType: () => [] },
        addEventListener() {}, removeEventListener() {}, dispatchEvent() {},
        localStorage: { getItem: () => null, setItem() {} },
        fetch: (...a) => { log.calls.push(['fetch', a[0]]); throw new Error('no network expected'); },
        __ovPlayerStartAt: 0, streamPip: { attach: () => {} },
    };
    sandbox.window = sandbox;
    const ctx = vm.createContext(sandbox);
    vm.runInContext('var window = globalThis;', ctx);
    const load = (file) => vm.runInContext(fs.readFileSync(file, 'utf8'), ctx, { filename: file });
    load(sharedPlayerPath);
    const sharedPlayer = sandbox.OVStreamPlayer;
    assert.ok(sharedPlayer && typeof sharedPlayer.play === 'function', 'Shared OVStreamPlayer loaded');
    vm.runInContext(`var player = null, playerType = null, _offersCtl = null, streamRef = null, _playerGen = 0;`, ctx);
    if (offersScript && fs.existsSync(offersPath)) load(offersPath);
    const s = playerSrc.indexOf('function _startOffersPlayback(');
    const i = playerSrc.indexOf('function initPlayer(stream) {');
    const e = playerSrc.indexOf('function initJSMPEG(', i);
    assert.ok(i > 0 && e > i, 'initPlayer exists');
    vm.runInContext(playerSrc.slice(s >= 0 ? s : i, e), ctx, { filename: 'stream-player.js' });
    Object.assign(sandbox, {
        destroyPlayer() { log.calls.push(['destroy']); if (sandbox.OVLiveStreamOffers) sandbox.OVLiveStreamOffers.stop(); vm.runInContext('player = null; playerType = null; streamRef = null; _offersCtl = null;', ctx); },
        initWebRTC(stream, ...rest) { log.calls.push(['initWebRTC', stream.id, ...rest]); },
        initJSMPEG() { log.calls.push(['jsmpeg']); },
        initHLS() { log.calls.push(['hls']); },
        _ovViewsLivePlayer(stream) { log.calls.push(['views', stream.id]); },
        setViewerPausedIntent(v) { log.calls.push(['paused', v]); },
        ovMarkLabels() {}, ovLabelChips: () => '',
        _resetPlayerRevealState() {}, _applyLoaderThumb() {}, _resetPlayerLoadState() {},
        _setPlayerStatus(next) { log.statuses.push(next); log.state = next; },
        setupVideoControls() { log.calls.push(['controls']); },
        initDVR(stream) { log.calls.push(['dvr', stream.id]); },
        _clearStreamError() { log.calls.push(['clear-error']); },
        showStreamError(msg) { log.calls.push(['showStreamError', msg]); log.state = { phase: 'error', severity: 'error', detail: msg }; },
        _maybeHidePlayerPlaceholderForLiveVideo() { log.calls.push(['hide-placeholder']); },
        getSavedPlayerAudioState: () => ({ muted: true, volume: 0 }),
        loadMediasoupClient: async () => ({ Device: FakeDevice }),
        _loadSfuViewerDevice: async (Device, caps) => { const d = new Device(); await d.load({ routerRtpCapabilities: caps }); return d; },
        sanitizeIceServers: (x) => Array.isArray(x) ? x : [],
        createRecvTransportWithIceFallback: (device, params, ice) => device.createRecvTransport({ ...params, iceServers: ice }),
    });
    const state = () => vm.runInContext('({ player, playerType, streamRef, _playerGen })', ctx);
    const waitUntil = async (pred, label, ms = 500) => {
        const end = Date.now() + ms;
        while (Date.now() < end) { if (pred()) return; await flush(5); }
        assert.fail(`timed out waiting for ${label}`);
    };
    return { ctx, sandbox, video, box, log, state, waitUntil, offersApi: sandbox.OVLiveStreamOffers };
}

(async () => {
    // 1. Compatible offered path plays through OVStreamPlayer; the offered URL is the only connection,
    //    the timestamp query stays put, and the live MediaStream is never advertised as seekable.
    const a = makeHarness({ search: '?t=2026-12-17T07:40:12Z' });
    const s1 = streamFor(1601, [offer(W)], { endpoint: { roomId: 'stream-1601' } });
    assert.equal(a.ctx.initPlayer(s1), true);
    assert.equal(a.ctx.initPlayer(s1), true, 'initPlayer can be called again safely');
    await a.waitUntil(() => a.log.sockets.length === 1 && a.video.srcObject, 'compatible offer playback');
    await flush(15);
    assert.deepEqual(a.log.sockets.map((ws) => new URL(ws.url).origin + new URL(ws.url).pathname), ['wss://live.example/ws/broadcast']);
    const opened = new URL(a.log.sockets[0].url);
    assert.equal(opened.searchParams.get('streamId'), '1601');
    assert.equal(opened.searchParams.get('role'), 'viewer');
    assert.equal(opened.searchParams.size, 2, 'anonymous public viewer adds no token or extension');
    assert.equal(a.log.sockets[0].closed, false, 'the current offer stays connected');
    assert.equal(a.video.style.display, 'block');
    assert.equal(a.video.srcObject.tracks.length, 2, 'video and audio tracks are attached to the existing video element');
    assert.ok(a.log.tracks.every((t) => !t.stopped));
    assert.ok(a.log.calls.some((c) => c[0] === 'dvr' && c[1] === 1601), 'the canonical DVR/time context still initialises');
    assert.ok(a.log.calls.some((c) => c[0] === 'hide-placeholder'), 'the loader clears on media readiness');
    assert.deepEqual(a.log.calls.filter((c) => c[0] === 'initWebRTC'), [], 'an offered stream does not take the legacy WebRTC path');
    assert.deepEqual(a.log.history, [], 'the timestamp link and history stay untouched');
    assert.equal(a.sandbox.location.search, '?t=2026-12-17T07:40:12Z');
    assert.equal(a.sandbox.location.href, 'https://openvibe.live/@ada?t=2026-12-17T07:40:12Z');
    const ctlA = a.offersApi.current();
    assert.equal(a.state().playerType, 'webrtc', 'the player exposes the offer session to shared player hooks');
    assert.ok(a.state().player && a.state().player._offerHandle, 'the active offer handle is attached to the player state');
    assert.equal(ctlA.current.tech, 'webrtc');
    assert.equal(ctlA.capabilities.seek, false, 'a live MediaStream offer is not seekable');
    assert.equal(ctlA.capabilities.clock, 'media');
    assert.equal(a.video.currentTime, 0, 'nothing fakes a live-edge seek');
    assert.equal(a.log.calls.filter((c) => c[0] === 'fetch').length, 0, 'no extra URL request is made');

    // Teardown releases the socket, transport, tracks and video attachment.
    a.ctx.destroyPlayer();
    await flush(10);
    assert.equal(a.log.sockets[0].closed, true, 'destroyPlayer closes the offered signaling socket');
    assert.equal(a.log.transports[0].closed, true, 'destroyPlayer closes the receive transport');
    assert.ok(a.log.tracks.every((t) => t.stopped), 'destroyPlayer stops the consumed tracks');
    assert.equal(a.video.srcObject, null, 'destroyPlayer detaches the track stream');

    // 2. Incompatible offers are refused before any connection. With no legacy endpoint the error card is
    //    actionable (error phase/hint via showStreamError); with an endpoint legacy recovery still runs.
    const badOffers = [
        offer(W, { authorization: 'signed' }),
        offer('http://insecure.example/ws/broadcast'),
        { ...offer('https://live.example/ws/broadcast'), tech: 'whep' },
        offer(W + '?token=leak'),
    ];
    const b1 = makeHarness();
    const s2 = streamFor(1602, badOffers);
    assert.equal(b1.ctx.initPlayer(s2), true);
    await flush(40);
    assert.equal(b1.log.sockets.length, 0, 'incompatible offers never open a socket');
    assert.ok(b1.log.calls.some((c) => c[0] === 'showStreamError' && /No playable path/.test(c[1])), 'no playable offer renders the actionable error');
    assert.equal(b1.log.state.phase, 'error');
    assert.equal(b1.log.state.severity, 'error');
    assert.equal(b1.log.calls.filter((c) => c[0] === 'initWebRTC').length, 0, 'without an endpoint there is no legacy retry');

    const b2 = makeHarness();
    const s2b = streamFor(1603, badOffers, { endpoint: { roomId: 'stream-1603' } });
    assert.equal(b2.ctx.initPlayer(s2b), true);
    await flush(40);
    assert.equal(b2.log.sockets.length, 0, 'no unoffered connection was attempted');
    assert.ok(b2.log.calls.some((c) => c[0] === 'initWebRTC' && c[1] === 1603), 'existing legacy recovery is retained when offered paths are unusable');

    // 3. Failed startup (queue/no-source, explicit SFU error) falls back to an independent next offer;
    //    only the offered URLs open, and the failed attempts are closed.
    const c = makeHarness({ behavior: (url) => { const base = url.split('?')[0]; return base === W ? 'queued' : base === W2 ? 'error' : 'ok'; } });
    const W3 = 'wss://third.example/ws/broadcast';
    const s3 = streamFor(1604, [offer(W), offer(W2), offer(W3)]);
    assert.equal(c.ctx.initPlayer(s3), true);
    await c.waitUntil(() => c.video.srcObject && c.log.sockets.length === 3, 'fallback to independent next offer');
    await flush(20);
    assert.deepEqual(c.log.sockets.map((ws) => new URL(ws.url).hostname), ['live.example', 'next.example', 'third.example']);
    assert.equal(c.log.sockets.filter((ws) => ws.url.includes('live.example'))[0].closed, true, 'first failed offer socket closed');
    assert.equal(c.log.sockets.filter((ws) => ws.url.includes('next.example'))[0].closed, true, 'second failed offer socket closed');
    assert.equal(c.log.sockets.filter((ws) => ws.url.includes('third.example'))[0].closed, false, 'the independent next offer plays');
    assert.equal(c.offersApi.current().current.offer.url, W3);
    assert.equal(c.log.calls.filter((x) => x[0] === 'initWebRTC').length, 0, 'fallback stayed on offered paths');
    assert.equal(c.log.calls.filter((x) => x[0] === 'fetch').length, 0, 'no URL outside the offer list was requested');
    assert.ok(c.log.tracks.every((t) => t.kind === 'audio' || t.kind === 'video'));

    // 4. User changes source before the first offer is ready: the old socket is torn down, its late
    //    results cannot publish, and only the new source attaches to the video element.
    const d = makeHarness({ behavior: (url) => url.includes('slow.example') ? 'hold' : 'ok' });
    const slow = streamFor(1605, [offer('wss://slow.example/ws/broadcast')]);
    const fast = streamFor(1606, [offer(W)]);
    assert.equal(d.ctx.initPlayer(slow), true);
    await d.waitUntil(() => d.log.sockets.length === 1 && d.log.sockets[0].sent.some((m) => m.type === 'watch'), 'slowed source requested watch');
    const first = d.log.sockets[0];
    assert.equal(d.ctx.initPlayer(fast), true, 'source switch before readiness starts the new source');
    await d.waitUntil(() => d.video.srcObject && d.log.sockets.length === 2, 'new source plays');
    await flush(20);
    assert.equal(first.closed, true, 'the old source socket closed before readiness');
    assert.equal(d.state().streamRef.id, 1606);
    assert.equal(d.offersApi.current().current.offer.url, W);
    assert.deepEqual(d.log.sockets.slice(1).map((ws) => new URL(ws.url).searchParams.get('streamId')), ['1606']);
    assert.equal(d.video.srcObject.tracks.length, 2);
    assert.ok(!d.log.calls.some((c) => c[0] === 'showStreamError'), 'the replaced source does not surface an error on the new one');
    assert.ok(!d.offersApi.current().stopped, 'the new controller stays live');

    // 5. An offer claiming dvr:true still cannot make this live MediaStream seekable; the tech reports no seek.
    const e = makeHarness();
    const s5 = streamFor(1607, [offer(W, { dvr: true })]);
    assert.equal(e.ctx.initPlayer(s5), true);
    await e.waitUntil(() => e.video.srcObject, 'dvr-labelled offered stream plays');
    assert.equal(e.offersApi.current().capabilities.seek, false, 'a live MediaStream never claims seek');
    assert.equal(e.video.currentTime, 0);

    assert.ok(features.features.player.js.includes('/shared/ov-stream-player.js'), 'the channel player feature loads the Shared player core');
    assert.ok(features.features.player.js.includes('/js/stream-offers.js'), 'the channel player feature loads the offer consumer');
    assert.match(destroySrc, /OVLiveStreamOffers\?\.stop/, 'destroyPlayer stops the offer controller');

    console.log('stream-offer-consumer: channel page consumes streaming.offer@1 through OVStreamPlayer, falls back and tears down');
})().catch((err) => { console.error(err); process.exitCode = 1; });
