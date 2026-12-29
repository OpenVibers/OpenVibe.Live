'use strict';
/*
 * Plan card 46 VP-03: the channel page as one genuine negotiated-playback consumer, in real Chrome at
 * 390 and 1280 px in Paper and Vibe. The fixture serves the real channel fragment/CSS, dvr-time.js,
 * Shared ov-stream-player.js, stream-player.js and stream-offers.js with an inert WebSocket/media
 * fixture: the first offered URL queues (no source), the independent next offer is handed to the
 * channel's WebRTC session and plays onto the real video element. After playback starts the server
 * moves the source (the session watches and consumes again) and ends the stream (the ended card).
 * The no-playable-offer error card is checked separately.
 *
 *   node test/stream-offer-consumer-chrome.test.js
 *   OV_SHOT_DIR=/tmp/shots node test/stream-offer-consumer-chrome.test.js
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const h = require('openvibe-shared/browser-harness');
const root = path.join(__dirname, '..');
if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) {
    console.log('stream-offer-consumer-chrome: skipped (no Chrome)');
    process.exit(0);
}
const themes = require('openvibe-shared/builtin-themes').BUILTIN_THEMES;
const themeCss = (slug) => {
    const theme = themes.find((x) => x.slug === slug);
    return `html[data-theme="${slug}"]{${Object.entries(theme.variables).map(([k, v]) => `${k}:${v}`).join(';')}}`;
};
const fragment = fs.readFileSync(path.join(root, 'public/fragments/channel.html'), 'utf8');
const files = {
    '/css/style.css': 'public/css/style.css',
    '/css/features/channel.css': 'public/css/features/channel.css',
    '/css/features/pip.css': 'public/css/features/pip.css',
    '/css/chat-shared.css': 'public/css/chat-shared.css',
    '/css/i18n-star.css': 'public/css/i18n-star.css',
    '/js/dvr-time.js': 'public/js/dvr-time.js',
    '/js/stream-player.js': 'public/js/stream-player.js',
    '/js/stream-offers.js': 'public/js/stream-offers.js',
    '/shared/ov-stream-player.js': 'node_modules/openvibe-shared/ov-stream-player.js',
    '/shared/player-prefs.js': 'node_modules/openvibe-shared/player-prefs.js',
    '/shared/ov-timeline.js': 'node_modules/openvibe-shared/ov-timeline.js',
    '/shared/ov-captions.js': 'node_modules/openvibe-shared/ov-captions.js',
    '/shared/ov-glyphs-fa.css': 'node_modules/openvibe-shared/ov-glyphs-fa.css',
    '/shared/ov-glyphs.woff2': 'node_modules/openvibe-shared/ov-glyphs.woff2',
    '/shared/ov-glyphs-solid.woff2': 'node_modules/openvibe-shared/ov-glyphs-solid.woff2',
    '/shared/items.css': 'node_modules/openvibe-shared/items.css',
};
const fakeWs = `
window.__wsUrls = []; window.__ws = []; window.__consumed = 0; window.__pendingConnect = 0;
window.__releaseConsume = () => { window.__holdConsume = false; const held = window.__held || []; window.__held = []; held.forEach((f) => f()); };
(function () {
    class FakeWS {
        constructor(url) {
            this.url = url; this.readyState = 0; this.listeners = new Map(); this.sent = [];
            this.closed = false; window.__wsUrls.push(url); window.__ws.push(this);
            setTimeout(() => this._open(), 5);
        }
        addEventListener(type, fn, opts) {
            const once = !!(opts && opts.once);
            if (!this.listeners.has(type)) this.listeners.set(type, []);
            this.listeners.get(type).push({ fn, once });
        }
        removeEventListener(type, fn) {
            this.listeners.set(type, (this.listeners.get(type) || []).filter((x) => x.fn !== fn));
        }
        _fire(type, ev) {
            if (typeof this['on' + type] === 'function') this['on' + type](ev);
            for (const { fn, once } of [...(this.listeners.get(type) || [])]) {
                if (once) this.removeEventListener(type, fn);
                fn(ev);
            }
        }
        _msg(msg) { this._fire('message', { data: JSON.stringify(msg) }); }
        _open() {
            if (this.readyState !== 0) return;
            this.readyState = 1; this._fire('open', {});
            this._msg({ type: 'welcome', peerId: 'peer-1', streamId: 1601 });
        }
        send(raw) {
            const msg = JSON.parse(raw); this.sent.push(msg);
            if (msg.type === 'sfu-viewer-connect-transport') window.__pendingConnect++;
            setTimeout(() => this._handle(msg), 5);
        }
        _handle(msg) {
            if (this.readyState !== 1) return;
            if (msg.type === 'watch') {
                if (this.url.includes('queued.example')) return this._msg({ type: 'watch-queued', detail: 'No source yet.' });
                return this._msg({ type: 'sfu-viewer-ready', rtpCapabilities: { codecs: [] }, producers: [{ id: 'v1', kind: 'video' }] });
            }
            if (msg.type === 'sfu-viewer-create-transport') return this._msg({ type: 'sfu-viewer-transport-created', id: 't1', iceParameters: {}, iceCandidates: [], dtlsParameters: {}, iceServers: [] });
            if (msg.type === 'sfu-viewer-connect-transport') { this._msg({ type: 'sfu-viewer-transport-connected', transportId: 't1' }); window.__pendingConnect--; return; }
            if (msg.type === 'sfu-viewer-consume') {
                const answer = () => this._msg({ type: 'sfu-viewer-consumed', id: 'c-' + msg.producerId, producerId: msg.producerId, kind: 'video', rtpParameters: {} });
                // window.__holdConsume keeps the answer back (a set-up still under way), window.__releaseConsume() sends it.
                if (window.__holdConsume) { window.__held = (window.__held || []).concat(answer); return; }
                return answer();
            }
        }
        close() {
            if (this.readyState === 3) return;
            this.readyState = 3; this.closed = true;
            setTimeout(() => this._fire('close', { code: 1000 }), 5);
        }
    }
    FakeWS.CONNECTING = 0; FakeWS.OPEN = 1; FakeWS.CLOSING = 2; FakeWS.CLOSED = 3;
    window.WebSocket = FakeWS;
})();`;
const fakeVendor = `export class Device {
    constructor() { this.rtpCapabilities = { codecs: [] }; }
    async load() {}
    createRecvTransport(params) {
        return {
            id: params.id, params, handlers: {}, closed: false, connectionState: 'new',
            on(ev, fn) { (this.handlers[ev] = this.handlers[ev] || []).push(fn); },
            close() { this.closed = true; this.connectionState = 'closed'; },
            async consume({ id, producerId, kind }) {
                const c = document.createElement('canvas'); c.width = 1280; c.height = 720;
                const ctx = c.getContext('2d'); let t = 0;
                const draw = () => {
                    t++;
                    const g = ctx.createLinearGradient(0, 0, 1280, 720);
                    g.addColorStop(0, '#10233f'); g.addColorStop(0.55, '#1d4ed8'); g.addColorStop(1, '#0b1220');
                    ctx.fillStyle = g; ctx.fillRect(0, 0, 1280, 720);
                    ctx.fillStyle = 'rgba(255,255,255,0.92)'; ctx.font = '700 72px system-ui'; ctx.fillText('OpenVibe Live', 88, 320);
                    ctx.font = '500 36px system-ui'; ctx.fillStyle = 'rgba(255,255,255,0.78)';
                    ctx.fillText('negotiated playback fixture', 88, 382);
                    ctx.fillStyle = '#22c55e'; ctx.beginPath(); ctx.arc(100 + (t % 20) * 8, 520, 12, 0, Math.PI * 2); ctx.fill();
                };
                draw();
                const stream = c.captureStream(12); const iv = setInterval(draw, 100);
                const track = stream.getVideoTracks()[0]; const stop = track.stop.bind(track);
                track.stop = () => { clearInterval(iv); stop(); };
                if (this.connectionState === 'new') {
                    this.connectionState = 'connecting';
                    for (const fn of this.handlers.connect || []) fn({ dtlsParameters: { role: 'auto' } }, () => {
                        this.connectionState = 'connected';
                        for (const f of this.handlers.connectionstatechange || []) f('connected');
                    }, () => {});
                }
                window.__consumed++;
                return { id, producerId, kind, track, rtpReceiver: {}, paused: false };
            },
        };
    }
}
export default { Device };`;
function page(theme) {
    return `<!doctype html><html lang="en" data-theme="${theme}" data-theme-mode="${theme === 'paper' ? 'light' : 'dark'}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Ada · OpenVibe Live</title>
<style>${themeCss(theme)}</style>
<link rel="stylesheet" href="/css/style.css"><link rel="stylesheet" href="/css/chat-shared.css"><link rel="stylesheet" href="/css/features/channel.css"><link rel="stylesheet" href="/css/features/pip.css"><link rel="stylesheet" href="/shared/ov-glyphs-fa.css">
<style>
html,body{margin:0;background:var(--bg-primary);color:var(--text-primary)}
#page-channel{display:block!important;max-width:1280px;margin:0 auto;padding:18px 16px 40px}
.ch-live-area{display:block!important}
.stream-layout{display:block!important;height:auto!important;max-width:1100px;margin:0 auto}
.chat-sidebar{display:none!important}
.video-container{background:#000!important}
.ov-fixture-head{display:flex;align-items:center;gap:12px;max-width:1280px;margin:0 auto;padding:16px 16px 0;box-sizing:border-box}
.ov-fixture-avatar{width:46px;height:46px;border-radius:50%;background:linear-gradient(135deg,#3b82f6,#8b5cf6);display:grid;place-items:center;color:#fff;font-weight:800}
.ov-fixture-head h1{font-size:20px;margin:0}
.ov-fixture-head p{margin:2px 0 0;color:var(--text-secondary);font-size:13px}
.ov-fixture-live{background:#e11d48;color:#fff;border-radius:4px;padding:2px 7px;font-size:11px;font-weight:800;text-transform:uppercase;margin-left:auto}
</style></head><body class="on-channel">
<div class="ov-fixture-head"><div class="ov-fixture-avatar">A</div><div><h1>Ada live</h1><p>@ada · Negotiated playback fixture</p></div><span class="ov-fixture-live">LIVE</span></div>
<section id="page-channel" class="ch-is-live">${fragment}</section>
<script>${fakeWs}</script>
<script src="/js/dvr-time.js"></script><script src="/shared/ov-stream-player.js"></script><script src="/js/stream-player.js"></script><script src="/js/stream-offers.js"></script>
<script>window.api = async () => ({});</script>
</body></html>`;
}
const OFFER = (url) => ({ tech: 'webrtc', url, latency_class: 'realtime', path: 'passthrough', container: 'rtp', dvr: false,
    audience: 'public', authorization: 'anonymous', delivery: 'direct' });
const streamWith = (offers, extra = {}) => ({ id: 1601, protocol: 'webrtc', is_live: 1, username: 'ada', display_name: 'Ada',
    title: 'Negotiated playback fixture', playback: { stream_id: '1601', live: true, audience: 'public', offers }, ...extra });
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
    const server = http.createServer((req, res) => {
        const u = new URL(req.url, 'http://x');
        if (u.pathname === '/') { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); return res.end(page(u.searchParams.get('theme') || 'vibe')); }
        if (u.pathname === '/js/vendor/mediasoup-client-3.18.7.min.js') { res.writeHead(200, { 'content-type': 'text/javascript' }); return res.end(fakeVendor); }
        if (u.pathname === '/favicon.ico') { res.writeHead(204); return res.end(); }
        const file = files[u.pathname];
        if (file && fs.existsSync(path.join(root, file))) {
            const type = u.pathname.endsWith('.css') ? 'text/css' : u.pathname.endsWith('.js') ? 'application/javascript' : 'font/woff2';
            res.writeHead(200, { 'content-type': type, 'cache-control': 'no-store' });
            return fs.createReadStream(path.join(root, file)).pipe(res);
        }
        res.writeHead(404); res.end();
    });
    await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
    const base = `http://127.0.0.1:${server.address().port}`;
    const browser = await h.launch({ tmpDir: fs.mkdtempSync(path.join(os.tmpdir(), 'ovoffer-')) });
    const shots = process.env.OV_SHOT_DIR || '';
    if (shots) fs.mkdirSync(shots, { recursive: true });
    try {
        for (const width of [390, 1280]) {
            for (const theme of ['vibe', 'paper']) {
                const p = await h.openPage(browser, await browser.newContext(), { width, height: width === 390 ? 844 : 900 });
                try {
                    await p.goto(`${base}/?theme=${theme}&t=2026-12-17T07:40:12Z`, { maxMs: 8000 });
                    await p.evaluate(`window.__initRet = initPlayer(${JSON.stringify(streamWith([
                        OFFER('wss://queued.example/ws/broadcast'), OFFER('wss://live.example/ws/broadcast'),
                    ]))})`);
                    let played = false;
                    for (const end = Date.now() + 8000; Date.now() < end;) {
                        played = await p.evaluate(`(() => { const v = document.getElementById('video-element'); return !!(v && v.srcObject && v.readyState >= 2 && !v.paused); })()`);
                        if (played) break;
                        await wait(100);
                    }
                    await p.evaluate(`document.getElementById('video-container').classList.add('always-show-controls')`);
                    for (const end = Date.now() + 5000; Date.now() < end;) {
                        if (await p.evaluate(`parseFloat(getComputedStyle(document.getElementById('video-overlay')).opacity) > 0.9`)) break;
                        await wait(80);
                    }
                    assert.equal(played, true, `${theme} ${width}: the live offered path plays real video`);
                    const info = await p.evaluate(`(() => {
                        const v = document.getElementById('video-element'), ph = document.querySelector('.video-placeholder');
                        const c = document.querySelector('.video-controls'), o = document.getElementById('video-overlay');
                        const cr = c.getBoundingClientRect(), or = o.getBoundingClientRect();
                        return {
                            theme: document.documentElement.getAttribute('data-theme'),
                            ws: window.__wsUrls,
                            src: !!v.srcObject, paused: v.paused, vw: v.videoWidth, vh: v.videoHeight, rs: v.readyState,
                            placeholder: getComputedStyle(ph).display, overlayOpacity: getComputedStyle(o).opacity,
                            controls: [cr.left, cr.right, cr.width, cr.height], overlay: [or.left, or.right, or.top, or.bottom],
                            seek: window.OVLiveStreamOffers && window.OVLiveStreamOffers.current() ? window.OVLiveStreamOffers.current().capabilities.seek : null,
                            offer: window.OVLiveStreamOffers && window.OVLiveStreamOffers.current() && window.OVLiveStreamOffers.current().current ? window.OVLiveStreamOffers.current().current.offer.url : null,
                            tech: window.OVLiveStreamOffers && window.OVLiveStreamOffers.current() && window.OVLiveStreamOffers.current().current ? window.OVLiveStreamOffers.current().current.tech : null,
                            search: location.search, scrollW: document.documentElement.scrollWidth, innerW: innerWidth,
                            initRet: window.__initRet,
                            session: !!(player && player._offerHandle && player._offeredUrl === 'wss://live.example/ws/broadcast?streamId=1601&role=viewer') && playerType === 'webrtc',
                        };
                    })()`);
                    assert.equal(info.theme, theme, `${theme} ${width}: theme applies`);
                    assert.equal(info.initRet, true);
                    assert.equal(info.session, true, 'the channel WebRTC session runs on the offered address');
                    assert.equal(info.src, true);
                    assert.equal(info.paused, false);
                    assert.ok(info.vw > 0 && info.vh > 0, `${theme} ${width}: decoded frames have dimensions`);
                    assert.ok(info.rs >= 2);
                    assert.equal(info.placeholder, 'none', 'the loader clears when the offered stream plays');
                    assert.ok(parseFloat(info.overlayOpacity) > 0.9, 'player controls are visible');
                    assert.equal(info.seek, false, 'a live MediaStream offer is never seekable');
                    assert.equal(info.tech, 'webrtc');
                    assert.equal(info.offer, 'wss://live.example/ws/broadcast?streamId=1601&role=viewer', 'the independent next offer won after the queue failure');
                    assert.ok(info.search.includes('t=2026-12-17T07%3A40%3A12Z') || info.search.includes('t=2026-12-17T07:40:12Z'), 'the ?t timestamp link stays in the address');
                    assert.equal(info.scrollW <= info.innerW + 1, true, `${theme} ${width}: no horizontal overflow (${info.scrollW}/${info.innerW})`);
                    assert.ok(info.controls[2] > 200 && info.controls[3] >= 40, 'the controls row has a usable size');
                    assert.ok(info.controls[0] >= -1 && info.controls[1] <= width + 1, `controls fit at ${width} (${info.controls})`);
                    assert.ok(info.overlay[0] >= -1 && info.overlay[1] <= width + 1, `overlay fits at ${width} (${info.overlay})`);
                    assert.deepEqual(info.ws.map((u) => new URL(u).hostname), ['queued.example', 'live.example'], 'only the two offered URLs were opened, in order');
                    assert.deepEqual(p.state.errors.filter((e) => !/favicon/.test(e.url || '')).map((e) => e.source + ': ' + e.text), [], 'page loads and plays cleanly');
                    const shot = await p.send('Page.captureScreenshot', { format: 'png' });
                    assert.ok(shot.data && shot.data.length > 1000, 'a screenshot of the mounted view is produced');
                    if (shots) fs.writeFileSync(path.join(shots, `channel-offer-${theme}-${width}.png`), Buffer.from(shot.data, 'base64'));
                } finally { await p.close(); }
            }
        }

        // After playback starts: the streamer's source moves (a camera flip, a new network), then the stream ends. The
        // offered socket stays open in both (the server does not close it), so only its messages can recover the viewer.
        {
            const p = await h.openPage(browser, await browser.newContext(), { width: 1280, height: 900 });
            try {
                await p.goto(`${base}/?theme=vibe`, { maxMs: 8000 });
                await p.evaluate(`initPlayer(${JSON.stringify(streamWith([OFFER('wss://live.example/ws/broadcast')]))})`);
                const look = () => p.evaluate(`(() => {
                    const ws = window.__ws.filter((w) => !w.closed), v = document.getElementById('video-element');
                    const t = document.querySelector('.player-loader-title');
                    return { open: ws.length, watches: ws[0] ? ws[0].sent.filter((m) => m.type === 'watch').length : 0,
                        consumes: ws[0] ? ws[0].sent.filter((m) => m.type === 'sfu-viewer-consume').length : 0,
                        playing: !!(v && v.srcObject && v.readyState >= 2 && !v.paused), title: t && t.textContent, urls: window.__wsUrls,
                        consumed: window.__consumed, pendingConnect: window.__pendingConnect, same: !!(v && v.srcObject && v.srcObject === window.__srcAtEnd) };
                })()`);
                const until = async (pred, label, ms = 8000) => {
                    let s;
                    for (const end = Date.now() + ms; Date.now() < end;) { s = await look(); if (pred(s)) return s; await wait(80); }
                    assert.fail(`${label}: ${JSON.stringify(s)}`);
                };
                const s0 = await until((s) => s.playing && s.consumes === 1, 'the offered stream plays');
                assert.equal(s0.open, 1, 'one viewer connection');
                assert.equal(s0.watches, 1);
                await p.evaluate(`window.__ws.find((w) => !w.closed)._msg({ type: 'sfu-source-moved' })`);
                const s1 = await until((s) => s.watches === 2 && s.consumes === 2 && s.consumed === 2 && s.playing, 'sfu-source-moved: watch and consume again');
                assert.equal(s1.open, 1, 'the same socket carries the new consume');
                // The source moves once more and the stream ends while that set-up still waits for its consume answer
                // (CI, 12-28: the late answer said "Almost there" over the ended card and played again).
                await p.evaluate(`window.__holdConsume = true; window.__ws.find((w) => !w.closed)._msg({ type: 'sfu-source-moved' })`);
                await until((s) => s.watches === 3 && s.consumes === 3, 'sfu-source-moved again: a consume under way');
                await p.evaluate(`window.__srcAtEnd = document.getElementById('video-element').srcObject; window.__ws.find((w) => !w.closed)._msg({ type: 'stream-ended' })`);
                await until((s) => s.title === 'Stream has ended', 'stream-ended shows the ended card');
                await p.evaluate(`window.__releaseConsume()`);
                const s2 = await until((s) => s.consumed === 3 && s.pendingConnect === 0, 'the late consume answer arrives');
                assert.equal(s2.title, 'Stream has ended', 'a set-up still under way does not cover the ended card');
                assert.equal(s2.same, true, 'a set-up still under way does not play again after the end');
                assert.deepEqual(s2.urls, ['wss://live.example/ws/broadcast?streamId=1601&role=viewer'], 'no other socket was opened');
                assert.deepEqual(p.state.errors.filter((e) => !/favicon/.test(e.url || '')).map((e) => e.source + ': ' + e.text), [], 'the recovery runs cleanly');
            } finally { await p.close(); }
        }

        // No playable offer, without a legacy endpoint: actionable empty state, no socket request.
        const p = await h.openPage(browser, await browser.newContext(), { width: 390, height: 844 });
        try {
            await p.goto(`${base}/?theme=vibe`, { maxMs: 8000 });
            await p.evaluate(`window.__initRet = initPlayer(${JSON.stringify(streamWith([
                OFFER('http://insecure.example/ws/broadcast'), { ...OFFER('wss://live.example/ws/broadcast'), authorization: 'signed' },
            ]))})`);
            let state;
            for (const end = Date.now() + 5000; Date.now() < end;) {
                state = await p.evaluate(`(() => { const t = document.querySelector('.player-loader-title'); const a = document.querySelector('.player-loader-actions'); const c = window.OVLiveStreamOffers && window.OVLiveStreamOffers.current(); return { title: t && t.textContent, actions: a ? getComputedStyle(a).display : null, actionRect: a ? a.getBoundingClientRect().width : 0, ws: window.__wsUrls.length, seek: c ? c.capabilities.seek : null }; })()`);
                if (state.title === 'Couldn’t start playback') break;
                await wait(80);
            }
            assert.equal(state.title, 'Couldn’t start playback', 'the no-playable-offer state is an explicit error card');
            assert.equal(state.ws, 0, 'incompatible offers open no socket');
            assert.notEqual(state.actions, 'none');
            assert.ok(state.actionRect > 0, 'the error actions are visibly actionable');
            assert.equal(state.seek, null, 'no offer controller publishes a fake capability');
            assert.deepEqual(p.state.errors.filter((e) => !/favicon/.test(e.url || '')).map((e) => e.source + ': ' + e.text), [], 'the empty state renders cleanly');
        } finally { await p.close(); }
        console.log(`stream-offer-consumer-chrome: negotiated offers play at 390/1280 in Paper and Vibe, fall back, recover after a moved source, end, and show the error state${shots ? `; shots in ${shots}` : ''}`);
    } finally { await browser.close(); server.close(); }
})().catch((err) => { console.error(err); process.exitCode = 1; });
