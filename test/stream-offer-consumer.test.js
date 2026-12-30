'use strict';
/*
 * Plan card 46 VP-03: one genuine negotiated-playback consumer on the channel page.
 * Runs the real public/js/stream-offers.js, the pinned Shared OVStreamPlayer, the real initPlayer dispatch and the real
 * WebRTC session (initWebRTC with its message handler, _takeEarlySocket, sendPlayerSignal) against a deterministic
 * WebSocket fixture. Only the SFU consume itself (handleSfuViewerReady, tested elsewhere) is a recording stub.
 *
 * The offered path sets the session up (watch, the server's readiness, falling back over the offers) and hands the
 * socket to the channel's session, so everything the server says after playback starts is still handled: a moved
 * source, the stream's end, the source's status, the viewer count, the network and the page coming back.
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const root = path.join(__dirname, '..');
const sharedPlayerPath = require.resolve('openvibe-shared/ov-stream-player');
const offersPath = path.join(root, 'public/js/stream-offers.js');
// The page's wake (12-30): every page with the player loads it (the site with ov-playback-life.js on it, the embed and
// the popout alone), and the session follows it.
const wakePath = path.join(root, 'public/js/ov-wake.js');
const lifePath = path.join(root, 'public/js/ov-playback-life.js');
const playerPath = path.join(root, 'public/js/stream-player.js');
const features = JSON.parse(fs.readFileSync(path.join(root, 'public/features.json'), 'utf8'));
const playerSrc = fs.readFileSync(playerPath, 'utf8');
const offersSrc = fs.readFileSync(offersPath, 'utf8');
const destroySrc = playerSrc.slice(playerSrc.indexOf('function destroyPlayer()'), playerSrc.indexOf('function showStreamEnded()'));

/** One top-level function of stream-player.js, as written. */
function fnSrc(name) {
    const m = new RegExp(`^(?:async )?function ${name}\\(`, 'm').exec(playerSrc);
    assert.ok(m, `stream-player.js defines ${name}`);
    const end = playerSrc.indexOf('\n}\n', m.index);
    assert.ok(end > m.index, `${name} ends`);
    return playerSrc.slice(m.index, end + 2);
}

const offer = (url, overrides = {}) => ({
    tech: 'webrtc', url, latency_class: 'realtime', path: 'passthrough', container: 'rtp',
    dvr: false, audience: 'public', authorization: 'anonymous', delivery: 'direct', ...overrides,
});
const streamFor = (id, offers, extra = {}) => ({
    id, protocol: 'webrtc', is_live: 1, title: `Fixture ${id}`, username: 'ada',
    playback: { stream_id: String(id), live: true, audience: 'public', offers },
    endpoint: { roomId: `stream-${id}` },
    ...extra,
});
const W = 'wss://live.example/ws/broadcast';
const W2 = 'wss://next.example/ws/broadcast';
const scopedUrl = (base, id) => `${base}?streamId=${id}&role=viewer`;
const flush = (ms = 15) => new Promise((resolve) => setTimeout(resolve, ms));

// hidden: the page loads behind another tab (an OBS browser source in neither program nor preview says so too);
// life: the site's page, with ov-playback-life.js on ov-wake.js (the embed and the popout load ov-wake.js alone).
function makeHarness({ search = '', behavior = () => 'ok', hidden = false, life = false } = {}) {
    const log = { calls: [], statuses: [], sockets: [], ready: [], history: [], winListeners: new Map(), docListeners: new Map() };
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
            if (typeof this['on' + type] === 'function') this['on' + type](ev);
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
        watches() { return this.sent.filter((m) => m.type === 'watch').length; }
        _handle(msg) {
            if (this.readyState !== 1) return;
            if (msg.type === 'watch') {
                if (this.mode === 'queued') return this._message({ type: 'watch-queued', detail: 'The stream is not sending yet.' });
                if (this.mode === 'error') return this._message({ type: 'sfu-viewer-error', error: 'source gone' });
                if (this.mode === 'silent' || this.mode === 'hold') return;
                return this._message({ type: 'sfu-viewer-ready', rtpCapabilities: { codecs: [] },
                    producers: [{ id: 'v1', kind: 'video' }, { id: 'a1', kind: 'audio' }] });
            }
            // The consume steps, for a client that runs them on this socket itself (the first offered path did).
            if (msg.type === 'sfu-viewer-create-transport') {
                return this._message({ type: 'sfu-viewer-transport-created', id: 't1', iceParameters: {}, iceCandidates: [], dtlsParameters: {}, iceServers: [] });
            }
            if (msg.type === 'sfu-viewer-consume') {
                return this._message({ type: 'sfu-viewer-consumed', id: `c-${msg.producerId}`, producerId: msg.producerId,
                    kind: msg.producerId.startsWith('a') ? 'audio' : 'video', rtpParameters: {} });
            }
        }
        close() {
            if (this.readyState === 3) return;
            this.readyState = 3;
            this.closed = true;
            setTimeout(() => this._fire('close', { code: 1000 }), 0);
        }
    }
    const listeners = new Map();
    const video = {
        style: {}, srcObject: null, muted: false, volume: 1, readyState: 4, paused: false, ended: false, currentTime: 0,
        addEventListener(type, fn, opts) { const list = listeners.get(type) || []; list.push({ fn, once: !!(opts && opts.once) }); listeners.set(type, list); },
        removeEventListener(type, fn) { listeners.set(type, (listeners.get(type) || []).filter((x) => x.fn !== fn)); },
        play() { return Promise.resolve(); },
        pause() {},
    };
    const box = { querySelector: (sel) => (sel === '#video-element' || sel === 'video' ? video : null) };
    const elements = { 'video-container': box, 'video-element': video };
    const record = (map) => ({
        add(type, fn) { const list = map.get(type) || []; list.push(fn); map.set(type, list); },
        remove(type, fn) { map.set(type, (map.get(type) || []).filter((x) => x !== fn)); },
    });
    const win = record(log.winListeners), doc = record(log.docListeners);
    const document = {
        hidden, visibilityState: hidden ? 'hidden' : 'visible',
        getElementById: (id) => elements[id] || null,
        querySelector: () => null,
        addEventListener: doc.add, removeEventListener: doc.remove,
    };
    const loc = { href: `https://openvibe.live/@ada${search}`, pathname: '/@ada', search, hostname: 'openvibe.live', protocol: 'https:', port: '' };
    // Timers of a second or more (watch timeouts, reconnect backoffs, startup deadlines) never hold the test process open.
    const timeout = (fn, ms, ...a) => { const t = setTimeout(fn, ms, ...a); if (ms >= 1000 && t.unref) t.unref(); return t; };
    const startedAt = Date.now();
    const sandbox = {
        console: { log() {}, info() {}, warn() {}, error: (...a) => log.calls.push(['console.error', ...a]) },
        URL, URLSearchParams, AbortController, setTimeout: timeout, clearTimeout, setInterval, clearInterval,
        Promise, JSON, Map, Set, WeakMap, Symbol, Error, TypeError, Number, String, Boolean, Array, Object, Date, Math, RegExp,
        parseInt, parseFloat, isNaN, document, location: loc, navigator: {},
        RTCPeerConnection: function () {}, MediaStream: class { constructor() { this.tracks = []; } addTrack(t) { this.tracks.push(t); } }, WebSocket: FakeWS,
        history: { pushState: (...a) => log.history.push(['push', ...a]), replaceState: (...a) => log.history.push(['replace', ...a]) },
        performance: { now: () => 1 + Date.now() - startedAt, getEntriesByType: () => [] },   // a page clock that moves (the wake measures time away)
        addEventListener: win.add, removeEventListener: win.remove, dispatchEvent() {},
        localStorage: { getItem: () => null, setItem() {} },
        fetch: (...a) => { log.calls.push(['fetch', a[0]]); throw new Error('no network expected'); },
        __ovPlayerStartAt: 0, streamPip: { attach: () => {} }, __log: log,
    };
    sandbox.window = sandbox;
    const ctx = vm.createContext(sandbox);
    vm.runInContext('var window = globalThis;', ctx);
    const load = (file) => vm.runInContext(fs.readFileSync(file, 'utf8'), ctx, { filename: file });
    load(sharedPlayerPath);
    load(wakePath);
    if (life) load(lifePath);
    assert.ok(sandbox.OVStreamPlayer && typeof sandbox.OVStreamPlayer.play === 'function', 'Shared OVStreamPlayer loaded');
    vm.runInContext(`var player = null, playerType = null, streamRef = null, _playerGen = 0, _sfuViewerSetupInProgress = false,
        _totalIceFailures = 0, MAX_ICE_FAILURES = 25, PLAYER_SIGNALING_MAX_BUFFERED_AMOUNT = 256 * 1024, dvrState = { isLive: true };`, ctx);
    // The real session: what the old path did for every WebRTC viewer, and what the offered path hands its socket to.
    vm.runInContext(['_takeEarlySocket', '_guardSocket', 'sendPlayerSignal', '_watchedJustNow', 'initWebRTC'].map(fnSrc).join('\n'), ctx, { filename: 'stream-player.js' });
    // The SFU consume is its own (long, separately tested) step: here it records which socket and stream it ran for.
    vm.runInContext(`async function handleSfuViewerReady(msg, ws, video) {
        __log.ready.push({ ws, streamId: streamRef && streamRef.id, producers: msg.producers });
        if (player) player._sfuRecvTransport = { connectionState: 'connected', close() {} };
        video.srcObject = { producers: msg.producers }; video.style.display = 'block';
    }`, ctx, { filename: 'handleSfuViewerReady.stub.js' });
    load(offersPath);
    const i = playerSrc.indexOf('function initPlayer(stream) {');
    const e = playerSrc.indexOf('function initJSMPEG(', i);
    assert.ok(i > 0 && e > i, 'initPlayer exists');
    vm.runInContext(playerSrc.slice(i, e), ctx, { filename: 'stream-player.js' });
    const realInit = sandbox.initWebRTC;
    const note = (name) => (...a) => log.calls.push([name, ...a]);
    Object.assign(sandbox, {
        initWebRTC(stream, options) { log.calls.push(['initWebRTC', stream.id, options]); return realInit(stream, options); },
        // What the real destroyPlayer does to a WebRTC session: the offers controller first, then a new generation and
        // the session's socket closed (its close handler sees the new generation and does not reconnect).
        destroyPlayer() {
            log.calls.push(['destroy']);
            if (sandbox.OVLiveStreamOffers) sandbox.OVLiveStreamOffers.stop();
            vm.runInContext('_playerGen++; if (player && player.ws) player.ws.close(); player = null; playerType = null; streamRef = null;', ctx);
        },
        initJSMPEG: note('jsmpeg'), initHLS: note('hls'),
        _ovViewsLivePlayer(stream) { log.calls.push(['views', stream.id]); },
        setViewerPausedIntent: note('paused'), viewerWantsPaused: () => false,
        ovMarkLabels() {}, ovLabelChips: () => '',
        _resetPlayerRevealState() {}, _applyLoaderThumb() {}, _resetPlayerLoadState() {},
        _setPlayerStatus(next) { log.statuses.push(next); log.state = next; },
        setupVideoControls: note('controls'),
        initDVR(stream) { log.calls.push(['dvr', stream.id]); },
        _clearStreamError: note('clear-error'),
        showStreamError(msg) { log.calls.push(['showStreamError', msg]); log.state = { phase: 'error', severity: 'error', detail: msg }; },
        showStreamEnded: note('showStreamEnded'),
        setLiveViewerCount: note('setLiveViewerCount'),
        _setSourceFlag: note('_setSourceFlag'),
        _showCameraPausedNote: note('camera-paused'), _hideCameraPausedNote: note('camera-resumed'),
        _showCameraDarkNote: note('camera-dark'), _hideCameraDarkNote: note('camera-light'),
        _showReconnectingIndicator: note('reconnecting'), _hideReconnectingIndicator() {},
        _pushPlayerDiagnostic() {}, _rtcMark() {}, _pushLiveCaption: note('caption'), showUnmuteOverlay() {},
        _maybeHidePlayerPlaceholderForLiveVideo: note('hide-placeholder'),
        getSavedPlayerAudioState: () => ({ muted: true, volume: 0 }),
        loadMediasoupClient: async () => ({ Device: function () {} }),
        // What a client consuming on its own would call (the first offered path did): a recording receive transport.
        _loadSfuViewerDevice: async () => ({ rtpCapabilities: { codecs: [] } }),
        sanitizeIceServers: (x) => (Array.isArray(x) ? x : []),
        createRecvTransportWithIceFallback: () => ({
            id: 't1', on() {}, close() {},
            async consume(p) { return { id: p.id, producerId: p.producerId, kind: p.kind, track: { kind: p.kind, addEventListener() {}, stop() {} } }; },
        }),
    });
    const state = () => vm.runInContext('({ player, playerType, streamRef, _playerGen })', ctx);
    const waitUntil = async (pred, label, ms = 1000) => {
        const end = Date.now() + ms;
        while (Date.now() < end) { if (pred()) return; await flush(5); }
        assert.fail(`timed out waiting for ${label}`);
    };
    const handOffs = () => log.calls.filter((c) => c[0] === 'initWebRTC');
    const fire = (map, type, ev = {}) => { for (const fn of [...(map.get(type) || [])]) fn({ type, ...ev }); };
    return { ctx, sandbox, video, box, log, state, waitUntil, handOffs, fire, offersApi: sandbox.OVLiveStreamOffers };
}

(async () => {
    // 1. A compatible offer: the offered URL is the only connection, the server's readiness hands that socket to the
    //    channel's WebRTC session (no second connection, no second watch), the timestamp query stays put, and the live
    //    MediaStream is never advertised as seekable.
    const a = makeHarness({ search: '?t=2026-12-17T07:40:12Z' });
    const s1 = streamFor(1601, [offer(W)]);
    assert.equal(a.ctx.initPlayer(s1), true);
    assert.equal(a.ctx.initPlayer(s1), true, 'initPlayer can be called again safely');
    await a.waitUntil(() => a.log.ready.length === 1, 'the offered session starts the consume');
    await flush(15);
    const live = a.log.sockets.filter((ws) => !ws.closed);
    assert.equal(live.length, 1, 'one viewer connection');
    const opened = new URL(live[0].url);
    assert.equal(opened.origin + opened.pathname, W);
    assert.equal(opened.searchParams.get('streamId'), '1601');
    assert.equal(opened.searchParams.get('role'), 'viewer');
    assert.equal(opened.searchParams.size, 2, 'anonymous public viewer adds no token or extension');
    assert.equal(live[0].watches(), 1, 'the server is asked to watch once');
    assert.equal(a.log.ready[0].ws, live[0], 'the session consumes on the offered socket');
    const [handed] = a.handOffs();
    assert.equal(handed[1], 1601);
    assert.equal(handed[2].signalingUrl, scopedUrl(W, 1601), 'the session keeps the offered address for its reconnects');
    assert.equal(handed[2].socket.ws, live[0], 'the offered socket is handed over, not reopened');
    assert.equal(a.state().player._offeredUrl, scopedUrl(W, 1601));
    assert.equal(a.state().player.ws, live[0]);
    assert.equal(a.state().playerType, 'webrtc');
    assert.ok(a.state().player._offerHandle, 'the active offer handle is attached to the player state');
    assert.ok(a.log.calls.some((c) => c[0] === 'dvr' && c[1] === 1601), 'the canonical DVR/time context still initialises');
    assert.deepEqual(a.log.history, [], 'the timestamp link and history stay untouched');
    assert.equal(a.sandbox.location.href, 'https://openvibe.live/@ada?t=2026-12-17T07:40:12Z');
    const ctlA = a.offersApi.current();
    assert.equal(ctlA.current.tech, 'webrtc');
    assert.equal(ctlA.capabilities.seek, false, 'a live MediaStream offer is not seekable');
    assert.equal(ctlA.capabilities.clock, 'media');
    assert.equal(a.video.currentTime, 0, 'nothing fakes a live-edge seek');
    assert.equal(a.log.calls.filter((c) => c[0] === 'fetch').length, 0, 'no extra URL request is made');

    // 2. After playback starts the server keeps talking on that socket, and the session answers as it always did
    //    (stream-player.js's handler; the review of #1707: the first offered path ignored all of it).
    const ws1 = live[0];
    // The streamer flipped camera or changed network: a new producer. Watching again gets it (the stream 3407 freeze).
    ws1._message({ type: 'sfu-source-moved' });
    await a.waitUntil(() => a.log.ready.length === 2, 'sfu-source-moved re-consumes the current producers');
    assert.equal(ws1.watches(), 2, 'sfu-source-moved asks to watch again on the same socket');
    assert.equal(a.log.ready[1].ws, ws1);
    ws1._message({ type: 'viewer-count', count: 7 });
    ws1._message({ type: 'video-paused', paused: true });
    ws1._message({ type: 'picture-dark', black: true, screen: false });
    ws1._message({ type: 'caption-cue', text: 'hello' });
    assert.ok(a.log.calls.some((c) => c[0] === 'setLiveViewerCount' && c[1] === 'socket' && c[2] === 7), 'the live count comes from the socket');
    assert.ok(a.log.calls.some((c) => c[0] === 'camera-paused'), 'video-paused shows the paused-camera note');
    assert.ok(a.log.calls.some((c) => c[0] === 'camera-dark'), 'picture-dark shows the dark-picture note');
    assert.ok(a.log.calls.some((c) => c[0] === 'caption'), 'captions still arrive');
    ws1._message({ type: 'sfu-source-unavailable', reason: 'producer_removed' });
    assert.ok(a.log.calls.some((c) => c[0] === '_setSourceFlag' && c[1] === '_sourceGone' && c[2] === true), 'a lost source is shown');
    assert.ok(a.log.calls.some((c) => c[0] === 'reconnecting'), 'and the reconnecting indicator with it');
    assert.equal(a.log.state.title, 'Hang tight — reconnecting');
    // The stream ends: endStream only sends stream-ended and leaves the socket open.
    ws1._message({ type: 'stream-ended' });
    assert.ok(a.log.calls.some((c) => c[0] === 'showStreamEnded'), 'stream-ended shows that the stream has ended');
    const before = a.log.statuses.length;
    ws1.close();
    await a.waitUntil(() => ws1.listeners.size === 0 || ws1.closed, 'socket closed');
    await flush(10);
    assert.ok(!a.log.statuses.slice(before).some((st) => st.title === 'Reconnecting'), 'an ended stream does not reconnect');

    // 3. The network and the page: a phone that changed network or came back to the tab watches again on its own.
    const n = makeHarness();
    assert.equal(n.ctx.initPlayer(streamFor(1611, [offer(W)])), true);
    await n.waitUntil(() => n.log.ready.length === 1, 'offered session plays');
    const wsN = n.state().player.ws;
    const age = () => vm.runInContext('if (player && player._watchSentAt) player._watchSentAt.at -= 60000;', n.ctx);
    vm.runInContext("player._sfuRecvTransport.connectionState = 'failed';", n.ctx);
    age();
    n.fire(n.log.winListeners, 'online');
    assert.equal(wsN.watches(), 2, 'back online with a dead transport: watch again');
    await n.waitUntil(() => n.log.ready.length === 2, 'the fresh transport is consumed');
    vm.runInContext("player._sfuRecvTransport.connectionState = 'disconnected';", n.ctx);
    age();
    n.sandbox.document.visibilityState = 'hidden';
    n.fire(n.log.docListeners, 'visibilitychange');
    n.sandbox.document.visibilityState = 'visible';
    n.fire(n.log.docListeners, 'visibilitychange');
    assert.equal(wsN.watches(), 3, 'back to the tab with a dead transport: watch again');
    vm.runInContext("player._sfuRecvTransport.connectionState = 'closed';", n.ctx);
    age();
    n.fire(n.log.winListeners, 'pageshow', { persisted: true });
    assert.equal(wsN.watches(), 4, 'a page shown again from the back/forward cache watches again');
    // The signaling socket drops: the session reconnects (to the offered address, after its backoff).
    const statusesBefore = n.log.statuses.length;
    wsN.close();
    await n.waitUntil(() => n.log.statuses.slice(statusesBefore).some((st) => st.title === 'Reconnecting'), 'a dropped socket reconnects');

    // Teardown: destroyPlayer stops the offer controller and closes the offered socket for good.
    a.ctx.destroyPlayer();
    assert.equal(a.offersApi.current(), null);
    n.ctx.destroyPlayer();

    // 4. Incompatible offers are refused before any connection. With no legacy endpoint the error card is actionable;
    //    with an endpoint the old session runs on Live's own address.
    const badOffers = [
        offer(W, { authorization: 'signed' }),
        offer('http://insecure.example/ws/broadcast'),
        { ...offer('https://live.example/ws/broadcast'), tech: 'whep' },
        offer(W + '?token=leak'),
        offer(W + '?streamId=1602&role=viewer'),
    ];
    const b1 = makeHarness();
    assert.equal(b1.ctx.initPlayer(streamFor(1602, badOffers, { endpoint: undefined })), true);
    await flush(40);
    assert.equal(b1.log.sockets.length, 0, 'incompatible offers never open a socket');
    assert.ok(b1.log.calls.some((c) => c[0] === 'showStreamError' && /No playable path/.test(c[1])), 'no playable offer renders the actionable error');
    assert.equal(b1.log.state.phase, 'error');
    assert.equal(b1.handOffs().length, 0, 'without an endpoint there is no legacy retry');

    const b2 = makeHarness();
    assert.equal(b2.ctx.initPlayer(streamFor(1603, badOffers)), true);
    await b2.waitUntil(() => b2.handOffs().length === 1, 'legacy session');
    assert.equal(b2.handOffs()[0][2], undefined, 'the old session runs on its own address');
    assert.deepEqual(b2.log.sockets.map((ws) => ws.url), ['wss://openvibe.live/ws/broadcast?streamId=1603&role=viewer&token='], 'no offered address was opened');

    // 5. Failed startup (queue/no-source, explicit SFU error) falls back to an independent next offer; only the offered
    //    URLs open, the failed attempts are closed, and only the playing one is handed to the session.
    const c = makeHarness({ behavior: (url) => { const base = url.split('?')[0]; return base === W ? 'queued' : base === W2 ? 'error' : 'ok'; } });
    const W3 = 'wss://third.example/ws/broadcast';
    assert.equal(c.ctx.initPlayer(streamFor(1604, [offer(W), offer(W2), offer(W3)])), true);
    await c.waitUntil(() => c.log.ready.length === 1, 'fallback to independent next offer');
    await flush(20);
    assert.deepEqual(c.log.sockets.map((ws) => new URL(ws.url).hostname), ['live.example', 'next.example', 'third.example']);
    assert.deepEqual(c.log.sockets.map((ws) => ws.closed), [true, true, false], 'failed offer sockets closed, the playing one open');
    assert.equal(c.offersApi.current().current.offer.url, scopedUrl(W3, 1604));
    assert.equal(c.handOffs().length, 1);
    assert.equal(c.handOffs()[0][2].signalingUrl, scopedUrl(W3, 1604), 'fallback stayed on offered paths');
    assert.equal(c.log.calls.filter((x) => x[0] === 'fetch').length, 0, 'no URL outside the offer list was requested');

    // 6. User changes source before the first offer is ready: the old socket is torn down, its late results cannot
    //    publish, and only the new source plays.
    const d = makeHarness({ behavior: (url) => url.includes('slow.example') ? 'hold' : 'ok' });
    const slow = streamFor(1605, [offer('wss://slow.example/ws/broadcast')]);
    const fast = streamFor(1606, [offer(W)]);
    assert.equal(d.ctx.initPlayer(slow), true);
    await d.waitUntil(() => d.log.sockets.length === 1 && d.log.sockets[0].watches() === 1, 'slowed source requested watch');
    const first = d.log.sockets[0];
    assert.equal(d.ctx.initPlayer(fast), true, 'source switch before readiness starts the new source');
    await d.waitUntil(() => d.log.ready.length === 1, 'new source plays');
    await flush(20);
    assert.equal(first.closed, true, 'the old source socket closed before readiness');
    assert.equal(d.state().streamRef.id, 1606);
    assert.equal(d.log.ready[0].streamId, 1606);
    assert.deepEqual(d.handOffs().map((h) => h[1]), [1606], 'only the new source reaches the session');
    assert.ok(!d.log.calls.some((x) => x[0] === 'showStreamError'), 'the replaced source does not surface an error on the new one');

    // 7. An offer claiming dvr:true still cannot make this live MediaStream seekable.
    const e = makeHarness();
    assert.equal(e.ctx.initPlayer(streamFor(1607, [offer(W, { dvr: true })])), true);
    await e.waitUntil(() => e.log.ready.length === 1, 'dvr-labelled offered stream plays');
    assert.equal(e.offersApi.current().capabilities.seek, false, 'a live MediaStream never claims seek');

    // 8. The page head's early viewer socket (server/seo/pages.js VIEWER_EARLY) for this stream is taken over: one
    //    connection and one watch per viewer, not a second socket held for 20 s.
    const f = makeHarness();
    const earlyUrl = 'wss://live.example/ws/broadcast?streamId=1610&role=viewer&token=';
    const headSocket = (h, url) => {
        const w = new h.sandbox.WebSocket(url);
        const k = { url, ws: w, at: Date.now(), buf: [], openAt: 0, watchAt: 0 };
        w.onopen = () => { k.openAt = 1; };
        w.onmessage = (ev) => {
            const t = JSON.parse(ev.data).type;
            k.buf.push({ ev, t: 0, answered: !k.watchAt && t === 'broadcaster-ready' });
            if (!k.watchAt && (t === 'broadcaster-ready' || t === 'welcome')) { w.send('{"type":"watch"}'); k.watchAt = Date.now(); }
        };
        h.sandbox.__ovEarly = { ws: k };
        return w;
    };
    const early = headSocket(f, earlyUrl);
    await f.waitUntil(() => early.watches() === 1, 'the head asked to watch');
    assert.equal(f.ctx.initPlayer(streamFor(1610, [offer(W)])), true);
    await f.waitUntil(() => f.log.ready.length === 1, 'the early socket plays');
    await flush(15);
    assert.deepEqual(f.log.sockets, [early], 'the early socket is the only connection');
    assert.equal(early.watches(), 1, 'the head\'s watch is the only one');
    assert.equal(f.log.ready[0].ws, early);
    assert.equal(f.handOffs()[0][2].socket.ws, early);
    assert.equal(f.sandbox.__ovEarly.ws, undefined, 'the early slot is emptied');
    // One for another address (another stream) is closed at once, not after 20 s.
    const g = makeHarness();
    const stale = headSocket(g, 'wss://live.example/ws/broadcast?streamId=999&role=viewer&token=');
    assert.equal(g.ctx.initPlayer(streamFor(1612, [offer(W)])), true);
    await g.waitUntil(() => g.log.ready.length === 1, 'offered session plays');
    assert.equal(stale.closed, true, 'an early socket for another address is closed when the offered path starts');
    assert.equal(g.log.sockets.filter((ws) => !ws.closed).length, 1);

    // 9. One stream's failed offer does not skip the offered path for every later stream on this page: every stream
    //    here is offered the same signaling URL, and OVStreamPlayer remembers failures by tech and URL.
    const q = makeHarness({ behavior: (url) => new URL(url).searchParams.get('streamId') === '1620' ? 'queued' : 'ok' });
    assert.equal(q.ctx.initPlayer(streamFor(1620, [offer(W)])), true);
    await q.waitUntil(() => q.handOffs().length === 1, 'the queued stream falls back to the old session');
    assert.equal(q.handOffs()[0][2], undefined);
    assert.equal(q.ctx.initPlayer(streamFor(1621, [offer(W)])), true);
    await q.waitUntil(() => q.handOffs().length === 2, 'the next stream starts');
    assert.equal(q.handOffs()[1][1], 1621);
    assert.equal(q.handOffs()[1][2] && q.handOffs()[1][2].signalingUrl, scopedUrl(W, 1621), 'the next stream still plays its offered path');

    // 11. The embed and the popout load hidden (a tab behind another, an OBS browser source in neither program nor
    //     preview): they watch at once and a dropped socket opens again while hidden, as before 12-30, when ov-wake.js
    //     came to them. Only the site's page (ov-playback-life.js) waits for its return, as it has since 12-10.
    const eh = makeHarness({ hidden: true });
    assert.equal(eh.ctx.initPlayer(streamFor(1630, [])), true);
    await eh.waitUntil(() => eh.log.sockets.length === 1 && eh.log.sockets[0].watches() === 1, 'the hidden embed asks to watch', 2500);
    await eh.waitUntil(() => eh.log.ready.length === 1, 'the hidden embed plays');
    const ehWs = eh.log.sockets[0];
    ehWs.close();
    await eh.waitUntil(() => vm.runInContext('player._sfuLostWith === player._sfuRecvTransport', eh.ctx), 'the embed handled its socket\'s close');
    eh.fire(eh.log.winListeners, 'online');   // a wake while hidden: the dead socket opens again now
    await eh.waitUntil(() => eh.log.sockets.length === 2 && eh.log.sockets[1].readyState === 1, 'the hidden embed reconnects', 1000);
    assert.equal(vm.runInContext('player.ws', eh.ctx), eh.log.sockets[1]);
    const sh = makeHarness({ hidden: true, life: true });
    assert.ok(sh.sandbox.OVPlaybackLife && sh.sandbox.OVPlaybackLife.hidden, 'the site\'s page knows it is hidden');
    assert.equal(sh.ctx.initPlayer(streamFor(1631, [])), true);
    await sh.waitUntil(() => sh.log.sockets.length === 1 && sh.log.sockets[0].readyState === 1, 'the site\'s socket opens');
    await flush(100);
    assert.equal(sh.log.sockets[0].watches(), 0, 'the site\'s hidden page waits for its return');
    sh.sandbox.document.visibilityState = 'visible'; sh.sandbox.document.hidden = false;
    sh.fire(sh.log.docListeners, 'visibilitychange');
    await sh.waitUntil(() => sh.log.sockets[0].watches() === 1, 'back in front, it watches', 1000);
    eh.ctx.destroyPlayer(); sh.ctx.destroyPlayer();

    // 10. Each statement on its own line (review of #1707: an if shared a line with a try).
    offersSrc.split('\n').forEach((line, n) => {
        assert.doesNotMatch(line, /catch \{[^}\n]*\}[ \t]+\S/, `stream-offers.js:${n + 1} has a statement after a try/catch on the same line`);
    });

    assert.ok(features.features.player.js.includes('/shared/ov-stream-player.js'), 'the channel player feature loads the Shared player core');
    assert.ok(features.features.player.js.includes('/js/stream-offers.js'), 'the channel player feature loads the offer consumer');
    assert.ok(features.features.player.js.indexOf('/js/stream-player.js') < features.features.player.js.indexOf('/js/stream-offers.js'), 'the session is defined before the offer consumer');
    assert.match(destroySrc, /OVLiveStreamOffers\?\.stop/, 'destroyPlayer stops the offer controller');
    assert.match(playerSrc, /rebuild: \(\) => \{[\s\S]{0,900}initWebRTC\(stream, offeredUrl \? \{ signalingUrl: offeredUrl \} : undefined\)/, 'a rebuilt offered session stays on its offered address');
    const errors = [a, n, b1, b2, c, d, e, f, g, q, eh, sh].flatMap((h) => h.log.calls.filter((x) => x[0] === 'console.error'));
    assert.deepEqual(errors, [], 'the session logged no errors');

    console.log('stream-offer-consumer: channel page sets up streaming.offer@1 through OVStreamPlayer, hands the socket to the WebRTC session (recovery included), takes the early socket, falls back and tears down');
})().catch((err) => { console.error(err); process.exitCode = 1; });
