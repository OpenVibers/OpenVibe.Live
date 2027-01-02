'use strict';
/**
 * The home page's live card shows a browser (WebRTC) stream's live picture (2027-01-01, bhavv in VP8: the button went to
 * pressed and no picture came, because Media has a DVR playlist only for an MP4 recording). In real Chrome against a
 * real Live (test/helpers/media-plane-live.js: broadcast-server.js and its SFU on Live's own worker) with a real
 * publisher (mediasoup-client, a moving canvas), once in VP8 and once in H.264, and the stream's preview_url null as
 * Live now sends it for a WebM recording:
 *   - before anybody asks, the card is its still with its Preview button, and neither the viewer nor mediasoup-client
 *     has been asked for;
 *   - a mouse resting on the card: a moving picture within 3 s, one viewer on Live;
 *   - the mouse leaving: the connection is gone (socket and peer connection closed, no viewer on Live);
 *   - a phone's hold: the picture comes, the button is pressed; pressing it stops the picture and its connection.
 *
 *   node test/home-featured-webrtc-chrome.test.js      (skipped without Chrome or a mediasoup worker)
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const harness = require('openvibe-shared/browser-harness');
const { startLive, stopLive, freePort, sleep } = require('./helpers/media-plane-scene');

if (process.env.OV_SKIP_BROWSER === '1' || !harness.findChrome()) { console.log('home-featured-webrtc-chrome: skipped (no Chrome)'); process.exit(0); }
if (!fs.existsSync(require('mediasoup').workerBin)) { console.log('home-featured-webrtc-chrome: skipped (no mediasoup worker)'); process.exit(0); }

const REPO = path.resolve(__dirname, '..');
const file = (p) => fs.readFileSync(path.join(REPO, 'public', p));
const VENDOR = '/js/vendor/mediasoup-client-3.18.7.min.js';

// The streamer: a moving canvas produced into the stream's room in the codec asked for.
const studioPage = `<!doctype html><meta charset="utf-8"><link rel="icon" href="data:,"><script type="module">
import * as ms from '${VENDOR}';
const Device = ms.Device || ms.default.Device;
let ws; const waits = [];
const ask = (msg, type) => new Promise((resolve, reject) => {
    const w = { type, resolve }; waits.push(w); ws.send(JSON.stringify(msg));
    setTimeout(() => { const i = waits.indexOf(w); if (i >= 0) { waits.splice(i, 1); reject(new Error('no ' + type)); } }, 10000);
});
const canvas = document.createElement('canvas'); canvas.width = 320; canvas.height = 180;
const g = canvas.getContext('2d'); let i = 0;
setInterval(() => { g.fillStyle = 'hsl(' + (i * 11 % 360) + ',80%,50%)'; g.fillRect(0, 0, 320, 180); g.fillStyle = '#fff'; g.fillRect((i * 6) % 300, 80, 20, 20); i++; }, 33);
const track = canvas.captureStream(30).getVideoTracks()[0];
window.__go = (streamId, token, codecName) => new Promise((resolve, reject) => {
    ws = new WebSocket(location.origin.replace('http', 'ws') + '/ws/broadcast?role=broadcaster&streamId=' + streamId + '&token=' + encodeURIComponent(token));
    ws.onclose = (e) => reject(new Error('studio socket closed ' + e.code));
    ws.onmessage = async (e) => {
        const m = JSON.parse(e.data);
        const at = waits.findIndex((w) => w.type === m.type);
        if (at >= 0) waits.splice(at, 1)[0].resolve(m);
        if (m.type !== 'welcome') return;
        try {
            const caps = await ask({ type: 'sfu-get-capabilities' }, 'sfu-capabilities');
            const device = new Device();
            await device.load({ routerRtpCapabilities: caps.rtpCapabilities });
            const t = await ask({ type: 'sfu-create-transport' }, 'sfu-transport-created');
            const tr = device.createSendTransport({ id: t.id, iceParameters: t.iceParameters, iceCandidates: t.iceCandidates, dtlsParameters: t.dtlsParameters, iceServers: [] });
            tr.on('connect', ({ dtlsParameters }, cb, eb) => { ask({ type: 'sfu-connect-transport', transportId: tr.id, dtlsParameters }, 'sfu-transport-connected').then(() => cb(), eb); });
            tr.on('produce', ({ kind, rtpParameters }, cb, eb) => { ask({ type: 'sfu-produce', transportId: tr.id, kind, rtpParameters }, 'sfu-produced').then((r) => cb({ id: r.id }), eb); });
            const codec = device.rtpCapabilities.codecs.find((c) => c.mimeType.toLowerCase() === 'video/' + codecName);
            if (!codec) throw new Error('this Chrome cannot send ' + codecName);
            const producer = await tr.produce({ track, codec, stopTracks: false });
            resolve(producer.rtpParameters.codecs[0].mimeType);
        } catch (err) { reject(err); }
    };
});
</script>`;

// The home page's card, as the home mounts it: home-featured.js and its stylesheet, the featured read answered with the
// stream as Live sends it. Every peer connection and socket the page makes is kept, to see that leaving closes them.
const homePage = (stream) => `<!doctype html><html data-theme-mode="dark"><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<link rel="icon" href="data:,"><link rel="stylesheet" href="/css/features/featured.css">
<style>body{margin:0;padding:140px 0 200px;background:#0a0f1c;color:#fff;font:14px system-ui}</style>
<section id="home-featured" hidden></section>
<script>
const PCs = window.__pcs = [], WSs = window.__wss = [];
const RealPC = window.RTCPeerConnection, RealWS = window.WebSocket;
window.RTCPeerConnection = class extends RealPC { constructor(...a) { super(...a); PCs.push(this); } };
window.WebSocket = class extends RealWS { constructor(...a) { super(...a); WSs.push(this); } };
const STREAM = ${JSON.stringify(stream)};
window.api = async (url) => (url.includes('/chat') ? { available: true, messages: [] } : { stream: { ...STREAM }, count: 1 });
// What the card shows: its video's frames so far, whether the picture moves (two samples differ), the button.
window.__card = async () => {
    const v = document.querySelector('.hf-media video');
    const b = document.querySelector('.hf-peek');
    const out = { video: !!v, pending: !!(v && v.classList.contains('hf-pending')), muted: !!(v && v.muted), frames: 0, moving: false,
        pressed: b ? b.getAttribute('aria-pressed') : null, button: !!(b && !b.hidden && b.getClientRects().length), buttonWidth: b ? Math.round(b.getBoundingClientRect().width) : 0,
        sockets: WSs.filter((w) => w.readyState !== 3).length, peers: PCs.filter((p) => p.connectionState !== 'closed' && p.signalingState !== 'closed').length };
    if (!v || out.pending || !v.videoWidth) return out;
    out.frames = v.getVideoPlaybackQuality().totalVideoFrames;
    const c = document.createElement('canvas'); c.width = 64; c.height = 36;
    const g = c.getContext('2d', { willReadFrequently: true });
    g.drawImage(v, 0, 0, 64, 36); const a = g.getImageData(0, 0, 64, 36).data;
    await new Promise((r) => setTimeout(r, 250));
    g.drawImage(v, 0, 0, 64, 36); const z = g.getImageData(0, 0, 64, 36).data;
    let diff = 0; for (let k = 0; k < a.length; k += 4) diff += Math.abs(a[k] - z[k]) + Math.abs(a[k + 1] - z[k + 1]);
    out.moving = diff > 2000 && v.getVideoPlaybackQuality().totalVideoFrames > out.frames;
    return out;
};
window.__rect = (sel) => { const r = document.querySelector(sel).getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; };
</script>
<script src="/js/home-featured.js"></script>
<script>homeFeatured.boot(true);</script></html>`;

async function until(what, test, ms = 15000) {
    let last;
    for (const end = Date.now() + ms; Date.now() < end; await sleep(50)) { last = await test(); if (last) return last; }
    throw new Error(`${what}${last === undefined ? '' : ''}`);
}

async function scene(browser, codec, n) {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-hf-webrtc-'));
    const port = await freePort(), origin = `http://127.0.0.1:${port}`;
    const env = {
        ...process.env, PORT: String(port), DATA_DIR: path.join(tmp, 'data'), INDEXNOW_KEY: '', NODE_ENV: 'test',
        MEDIASOUP_LISTEN_IP: '127.0.0.1', MEDIASOUP_ANNOUNCED_IP: '127.0.0.1', MEDIASOUP_MIN_PORT: String(47300 + n * 50), MEDIASOUP_MAX_PORT: String(47349 + n * 50),
        MEDIA_URL: 'http://127.0.0.1:9', OV_OAUTH_CLIENT_SECRET: '', OV_NETWORK_URL: 'http://127.0.0.1:9', OV_NETWORK_INTERNAL_URL: 'http://127.0.0.1:9',
        LIVE_MEDIA_PLANE: '', SEED: String(n + 1),
    };
    const live = startLive(env, `home-webrtc-${codec}`);
    const asked = [];
    let stream = null;
    const server = http.createServer((req, res) => {
        const u = req.url.split('?')[0];
        asked.push(u);
        const js = (body) => { res.setHeader('Content-Type', 'text/javascript'); res.end(body); };
        if (u === VENDOR || u === '/js/ov-webrtc-viewer.js' || u === '/js/home-featured.js') return js(file(u));
        if (u === '/css/features/featured.css') { res.setHeader('Content-Type', 'text/css'); return res.end(file(u)); }
        if (u === '/studio') { res.setHeader('Content-Type', 'text/html'); return res.end(studioPage); }
        if (u === '/') { res.setHeader('Content-Type', 'text/html'); return res.end(homePage(stream)); }
        res.statusCode = 404; res.end();
    });
    // The pages' sockets (/ws/broadcast on the page's host) go on to Live.
    server.on('upgrade', (req, socket, head) => {
        const up = net.connect(port, '127.0.0.1', () => {
            up.write(`${req.method} ${req.url} HTTP/1.1\r\n${Object.entries(req.headers).map(([k, v]) => `${k}: ${v}`).join('\r\n')}\r\n\r\n`);
            if (head && head.length) up.write(head);
            socket.pipe(up).pipe(socket);
        });
        const end = () => { socket.destroy(); up.destroy(); };
        up.on('error', end); socket.on('error', end);
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const pages = `http://127.0.0.1:${server.address().port}`;
    const pageList = [];
    try {
        const first = await live.ready;
        assert.equal(first.ready, true, live.log());
        const { streamId: id, token } = first.seeded.studio;
        const fixture = async () => (await fetch(`${origin}/fixture/studio/${id}`)).json();
        // As GET /api/home/featured sends a browser stream now: its room named, no playlist for its WebM recording.
        stream = { id, username: 'bhavv', title: 'Browser stream', protocol: 'webrtc', endpoint: { webrtc: true }, preview_url: null, thumbnail_url: null };

        const studio = await harness.openPage(browser, await browser.newContext(), { width: 640, height: 400 });
        pageList.push(studio);
        await studio.goto(`${pages}/studio`, { maxMs: 8000 });
        await until('the studio module loaded', () => studio.evaluate('typeof __go === "function"'));
        const sent = await studio.evaluate(`__go(${id}, ${JSON.stringify(token)}, ${JSON.stringify(codec)})`, 20000);
        assert.equal(sent.toLowerCase(), `video/${codec}`, `the studio sends ${codec}`);
        await until('the studio produces', async () => (await fixture()).producers.length > 0);

        // ── a computer: rest, then leave ──
        const desk = await harness.openPage(browser, await browser.newContext(), { width: 1280, height: 800 });
        pageList.push(desk);
        asked.length = 0;
        await desk.goto(`${pages}/`, { maxMs: 8000 });
        await until('the card is drawn', () => desk.evaluate('!!document.querySelector(".hf-media") && !document.getElementById("home-featured").hidden'));
        await sleep(600);
        let card = await desk.evaluate('__card()');
        assert.ok(!card.video && card.sockets === 0 && card.peers === 0, `before anybody asks: the still, no connection: ${JSON.stringify(card)}`);
        assert.ok(!asked.includes('/js/ov-webrtc-viewer.js') && !asked.includes(VENDOR), `nothing of the viewer is loaded before anybody asks: ${asked}`);
        assert.equal((await fixture()).viewers, 0, 'nobody watches yet');
        const at = await desk.evaluate('__rect(".hf-media")');
        const t0 = Date.now();
        await desk.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: at.x, y: at.y, pointerType: 'mouse' });
        card = await until('a mouse resting on the card brings the moving picture', async () => { const c = await desk.evaluate('__card()'); return c.moving ? c : null; }, 8000)
            .catch(async (err) => { err.message += `: ${JSON.stringify(await desk.evaluate('__card()'))}\n${live.log().slice(-2000)}`; throw err; });
        const took = Date.now() - t0;
        assert.ok(took < 3000, `${codec}: a moving picture within 3 s of resting on the card (took ${took} ms)`);
        assert.ok(card.muted && card.pressed === 'true', `muted, and the button says it is on: ${JSON.stringify(card)}`);
        assert.equal((await fixture()).viewers, 1, 'one viewer on Live, counted once');
        await desk.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 5, y: 5, pointerType: 'mouse' });
        card = await until('leaving closes the connection', async () => { const c = await desk.evaluate('__card()'); return !c.video && !c.sockets && !c.peers ? c : null; }, 5000)
            .catch(async (err) => { err.message += `: ${JSON.stringify(await desk.evaluate('__card()'))}`; throw err; });
        assert.equal(card.pressed, 'false', 'the button is off again');
        await until('Live counts nobody after the mouse left', async () => (await fixture()).viewers === 0, 5000);

        // ── a phone: hold, then press the button ──
        const phone = await harness.openPage(browser, await browser.newContext(), { width: 390, height: 844 });
        pageList.push(phone);
        await phone.goto(`${pages}/`, { maxMs: 8000 });
        await until('the card is drawn on the phone', () => phone.evaluate('!!document.querySelector(".hf-media-link") && !document.getElementById("home-featured").hidden'));
        await sleep(300);
        card = await phone.evaluate('__card()');
        assert.ok(card.button && card.buttonWidth >= 44 && !card.video && !card.sockets, `the phone's card: its still and a Preview button of 44 px: ${JSON.stringify(card)}`);
        const spot = await phone.evaluate('__rect(".hf-media-link")');
        const h0 = Date.now();
        await phone.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: spot.x, y: spot.y }] });
        await sleep(600);
        await phone.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
        card = await until('a hold brings the moving picture', async () => { const c = await phone.evaluate('__card()'); return c.moving ? c : null; }, 8000)
            .catch(async (err) => { err.message += `: ${JSON.stringify(await phone.evaluate('__card()'))}`; throw err; });
        assert.ok(Date.now() - h0 < 3600, `${codec}: the hold's picture moves within 3 s of the 300 ms hold`);
        assert.equal(card.pressed, 'true', 'held: the button is pressed');
        assert.equal((await fixture()).viewers, 1, 'one viewer on Live');
        await phone.evaluate('document.querySelector(".hf-peek").click(), true');
        card = await until('pressing the button stops the picture and its connection', async () => { const c = await phone.evaluate('__card()'); return !c.video && !c.sockets && !c.peers ? c : null; }, 5000);
        await until('Live counts nobody after the button', async () => (await fixture()).viewers === 0, 5000);
        console.log(`home-featured-webrtc-chrome: ${codec}: moving after ${took} ms on a rest; leave and Stop close the connection; the phone's hold plays`);
    } finally {
        for (const p of pageList) await p.close().catch(() => {});
        server.close();
        await stopLive(live, 'SIGTERM');
        fs.rmSync(tmp, { recursive: true, force: true });
    }
}

(async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-hf-webrtc-chrome-'));
    // mediasoup-client knows Chrome by its user agent, not HeadlessChrome's (as media-plane-away-chrome.test.js).
    const browser = await harness.launch({ tmpDir: tmp, args: ['--allow-loopback-in-peer-connection', '--disable-features=WebRtcHideLocalIpsWithMdns',
        '--autoplay-policy=no-user-gesture-required', '--user-agent=Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'] });
    try {
        await scene(browser, 'vp8', 0);
        await scene(browser, 'h264', 1);
    } finally {
        await browser.close().catch(() => {});
        fs.rmSync(tmp, { recursive: true, force: true });
    }
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
