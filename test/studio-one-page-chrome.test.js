'use strict';
/**
 * One studio page holds a stream (docs/broadcasting.md "One page holds a stream"), in real Chrome: two studio pages of
 * one person on one stream, against a real Live (test/helpers/media-plane-live.js: broadcast-server.js, its SFU on a
 * real mediasoup worker), with the media plane off and on (docs/media-plane.md). Each page runs public/js/broadcast.js's
 * own connectSignaling, its socket address, its close handling and its notice; a fixture stands in for the rest of the
 * studio (its camera is a canvas, its cleanup stops it) and produces with Live's mediasoup-client. A third page watches.
 *
 *   1. Page A goes live by a press; the viewer plays it.
 *   2. Page B reconnects by itself: refused (4011), it stops and shows the notice; A sends on without a gap.
 *   3. A is frozen (as a phone does to a page in the background). B's Continue here takes the stream over; the
 *      viewer's picture goes on, from B.
 *   4. A is woken: Chrome gives a frozen page a dropped socket, so it reconnects by itself once, is refused (4011),
 *      shows the notice and stops (its camera off); B keeps the stream, and B and the viewer go on without a gap.
 *   5. A's Continue here moves it back with a fresh camera; B, awake, hears 4010, shows the notice and stops: no other
 *      studio connection within 15 s; the viewer's picture goes on.
 *   On the plane each page's send transport has its own resume key. The notice at 390 and 1280 px, dark and light:
 *   one 44 px button, theme colours, no sideways scroll.
 *
 *   node test/studio-one-page-chrome.test.js      (skipped without Chrome or a mediasoup worker)
 */
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const harness = require('openvibe-shared/browser-harness');
const { BUILTIN_THEMES } = require('openvibe-shared/builtin-themes');

const REPO = path.resolve(__dirname, '..');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const freePort = () => new Promise((resolve) => {
    const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
});

if (process.env.OV_SKIP_BROWSER === '1' || !harness.findChrome()) { console.log('studio-one-page-chrome: skipped (no Chrome)'); process.exit(0); }
if (!fs.existsSync(require('mediasoup').workerBin)) { console.log('studio-one-page-chrome: skipped (no mediasoup worker)'); process.exit(0); }

const src = fs.readFileSync(path.join(REPO, 'public/js/broadcast.js'), 'utf8');
function extract(name) {
    const m = new RegExp(`^(?:async )?function ${name}\\(`, 'm').exec(src);
    assert.ok(m, name);
    let i = src.indexOf('{', src.indexOf(')', m.index)), depth = 0;
    for (; i < src.length; i++) { if (src[i] === '{') depth++; else if (src[i] === '}' && --depth === 0) break; }
    return src.slice(m.index, i + 1);
}
const constant = (name) => { const m = new RegExp(`^const ${name} = .*$`, 'm').exec(src); assert.ok(m, name); return m[0]; };
const realCode = [constant('BC_PAGE_ID'), constant('BC_ELSEWHERE_CODES'), constant('_bcPressedFor'),
    ...['_bcStudioSocketUrl', '_bcLetGoElsewhere', '_bcShowElsewhere', '_bcContinueHere', 'connectSignaling'].map(extract)].join('\n');

// The rest of the studio, as small as it can be: what connectSignaling and the notice call.
const fixture = `
const broadcastState = { streams: new Map(), activeStreamId: null, settings: {} };
const T = window.__t = { cleanups: 0, keys: [], errors: [], samples: [], toasts: [], log: [] };
const _log = console.log; console.log = (...a) => { T.log.push([Date.now() % 100000, a.join(' ')]); _log(...a); };
const getStreamState = (id) => broadcastState.streams.get(id) || null;
const isStreaming = () => broadcastState.streams.size > 0;
function updateBroadcastStatus() {} function hideBroadcastTabs() {} function clearGlobalDisplayTimers() {}
function setNavLiveIndicator() {} function showStreamManager() {} function loadExistingStreams() {} function _bcHealthDrop() {}
function _bcServerRestartReconnectDelay() { return null; }
function toast(m) { T.toasts.push(m); }
function camera() {
    const c = document.createElement('canvas'); c.width = 160; c.height = 120;
    const g = c.getContext('2d'); let i = 0;
    const s = c.captureStream(30);
    s._timer = setInterval(() => { g.fillStyle = 'hsl(' + (i++ * 11 % 360) + ',80%,50%)'; g.fillRect(0, 0, 160, 120); }, 33);
    return s;
}
function openStudio(id) {
    const ss = { streamData: { id }, localStream: camera(), signalingReconnectDelay: 3000, waits: [] };
    broadcastState.streams.set(id, ss); broadcastState.activeStreamId = id;
    window.__camera = ss.localStream;
    return ss;
}
// resumeStreamView: only a tap gets there; a fresh camera, then the socket.
async function resumeStream(id) { openStudio(id); _bcPressedFor.add(id); connectSignaling(id); }
// cleanupStream: the camera, the send transport and the socket go; the stream itself is not touched.
function cleanupStream(id) {
    const ss = getStreamState(id); if (!ss) return;
    T.cleanups++;
    clearInterval(ss.localStream._timer); ss.localStream.getTracks().forEach((t) => t.stop());
    if (ss.transport) ss.transport.close();
    ss.signalingIntentionalClose = true;
    if (ss.signalingReconnectTimer) { clearTimeout(ss.signalingReconnectTimer); ss.signalingReconnectTimer = null; }
    if (ss.signalingWs) { try { ss.signalingWs.close(); } catch {} ss.signalingWs = null; }
    broadcastState.streams.delete(id);
}
function _bcSignalingOpened(ss, ws) { return ss.signalingWs === ws; }
const ask = (ss, msg, type, ms = 10000) => new Promise((resolve, reject) => {
    const w = { type, resolve }; ss.waits.push(w); ss.signalingWs.send(JSON.stringify(msg));
    setTimeout(() => { const at = ss.waits.indexOf(w); if (at >= 0) { ss.waits.splice(at, 1); reject(new Error('no ' + type)); } }, ms);
});
async function handleSignalingMessage(id, msg) {
    const ss = getStreamState(id); if (!ss) return;
    const at = ss.waits.findIndex((w) => w.type === msg.type);
    if (at >= 0) ss.waits.splice(at, 1)[0].resolve(msg);
    if (msg.type === 'welcome') {   // as broadcast.js's welcome: the press was heard
        _bcPressedFor.delete(id); if (ss._answer) ss._answer();
        produce(ss).catch((e) => T.errors.push(e.message));
    }
}
const transportOf = (t) => ({ id: t.id, iceParameters: t.iceParameters, iceCandidates: t.iceCandidates, dtlsParameters: t.dtlsParameters, iceServers: [] });
async function produce(ss) {
    const caps = ask(ss, { type: 'sfu-get-capabilities' }, 'sfu-capabilities');
    const made = ask(ss, { type: 'sfu-create-transport' }, 'sfu-transport-created');
    const device = new window.__Device({ handlerName: 'Chrome111' });
    await device.load({ routerRtpCapabilities: (await caps).rtpCapabilities });
    const t = await made;
    T.keys.push(t.resumeKey || null);
    const tr = ss.transport = device.createSendTransport(transportOf(t));
    tr.on('connect', ({ dtlsParameters }, cb, eb) => { ask(ss, { type: 'sfu-connect-transport', transportId: tr.id, dtlsParameters }, 'sfu-transport-connected').then(() => cb(), eb); });
    tr.on('produce', ({ kind, rtpParameters }, cb, eb) => { ask(ss, { type: 'sfu-produce', transportId: tr.id, kind, rtpParameters }, 'sfu-produced').then((m) => cb({ id: m.id }), eb); });
    ss.producer = await tr.produce({ track: ss.localStream.getVideoTracks()[0] });
}
// What this page sends: its producer's frames, every 40 ms.
setInterval(async () => {
    const ss = getStreamState(broadcastState.activeStreamId);
    let sent = null;
    if (ss && ss.producer && !ss.producer.closed) for (const x of (await ss.producer.getStats()).values()) if (x.type === 'outbound-rtp') sent = Math.max(sent || 0, x.framesEncoded || 0);
    T.samples.push([Date.now(), sent]);
    if (T.samples.length > 3000) T.samples.splice(0, 1000);
}, 40);
window.__goLive = (id) => resumeStream(id).then(() => true);
window.__reconnectByItself = (id) => { openStudio(id); connectSignaling(id); return true; };
window.__state = (id) => ({ held: !!getStreamState(id), sending: !!(getStreamState(id) && getStreamState(id).producer),
    socket: !!(getStreamState(id) && getStreamState(id).signalingWs), camera: window.__camera ? window.__camera.getTracks().map((t) => t.readyState) : [],
    notice: (document.getElementById('bc-elsewhere') || {}).textContent || '', cleanups: T.cleanups, errors: T.errors.slice(),
    log: T.log.map((x) => x[1]).filter((l) => /another page/.test(l)) });
`;

// Since t0 (ms since epoch): how much rose and the longest time without a rise.
const gapReport = `(t0, k = 1) => {
    const s = (window.__t || window.__v).samples.filter((x) => x[0] >= t0 && x[k] != null);
    let gap = 0, last = s.length ? s[0][0] : 0;
    for (let n = 1; n < s.length; n++) if (s[n][k] > s[n - 1][k]) { gap = Math.max(gap, s[n][0] - last); last = s[n][0]; }
    return { rose: s.length ? s[s.length - 1][k] - s[0][k] : 0, gap: s.length ? Math.max(gap, s[s.length - 1][0] - last) : Infinity, n: s.length };
}`;

const studioPage = `<!doctype html><html lang="en" data-theme-mode="dark"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>Studio</title><link rel="icon" href="data:,">
<link rel="stylesheet" href="/css/style.css"><link rel="stylesheet" href="/shared/kit.css"><link rel="stylesheet" href="/css/features/broadcast.css">
<link rel="stylesheet" href="/css/broadcast.css"></head><body>
<main><section id="page-broadcast"><div id="bc-stream-manager" class="broadcast-tab-content active">
<h1>Go Live</h1><p class="bc-page-subtitle">Check the card and press Go live.</p><button type="button" class="btn btn-primary">Go live</button>
</div></section></main>
<script type="module">import * as ms from '/ms.js'; window.__Device = ms.Device || ms.default.Device;</script>
<script>${fixture}\n${realCode}\nwindow.__gaps = ${gapReport};</script></body></html>`;

// The viewer: watches the current producer, and again when the server says the source moved or the studio is back.
const viewerPage = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Viewer</title><link rel="icon" href="data:,"></head><body>
<video id="v" muted autoplay playsinline></video>
<script type="module">
import * as ms from '/ms.js';
const Device = ms.Device || ms.default.Device;
const V = window.__v = { samples: [], builds: 0, base: 0, last: 0 };
const transportOf = (t) => ({ id: t.id, iceParameters: t.iceParameters, iceCandidates: t.iceCandidates, dtlsParameters: t.dtlsParameters, iceServers: [] });
let cur = null, url = '';
const ask = (me, msg, type, ms = 10000) => new Promise((resolve, reject) => {
    const w = { type, resolve }; me.waits.push(w); me.ws.send(JSON.stringify(msg));
    setTimeout(() => { const at = me.waits.indexOf(w); if (at >= 0) { me.waits.splice(at, 1); reject(new Error('no ' + type)); } }, ms);
});
function build() {
    V.builds++; V.builtAt = Date.now();
    if (cur) { cur.gone = true; try { cur.ws.close(); } catch {} try { cur.tr && cur.tr.close(); } catch {} V.base += V.last; V.last = 0; }
    const me = cur = { waits: [] };
    me.ws = new WebSocket(url);
    me.ws.onmessage = (e) => {
        const m = JSON.parse(e.data);
        const at = me.waits.findIndex((w) => w.type === m.type);
        if (at >= 0) me.waits.splice(at, 1)[0].resolve(m);
        if (m.type === 'welcome') go(me).catch(() => {});
        if (!me.gone && me.consumer && (m.type === 'sfu-source-moved' || m.type === 'broadcaster-ready')) setTimeout(build, 0);
    };
}
async function go(me) {
    let ready = null;
    for (let i = 0; i < 30 && !ready && !me.gone; i++) ready = await ask(me, { type: 'watch' }, 'sfu-viewer-ready', 1500).catch(() => null);
    if (!ready || me.gone) return;
    const device = new Device({ handlerName: 'Chrome111' });
    await device.load({ routerRtpCapabilities: ready.rtpCapabilities });
    const t = await ask(me, { type: 'sfu-viewer-create-transport' }, 'sfu-viewer-transport-created');
    const tr = me.tr = device.createRecvTransport(transportOf(t));
    tr.on('connect', ({ dtlsParameters }, cb, eb) => { ask(me, { type: 'sfu-viewer-connect-transport', transportId: tr.id, dtlsParameters }, 'sfu-viewer-transport-connected').then(() => cb(), eb); });
    const video = ready.producers.find((x) => x.kind === 'video');
    const c = await ask(me, { type: 'sfu-viewer-consume', transportId: tr.id, producerId: video.id, rtpCapabilities: device.rtpCapabilities }, 'sfu-viewer-consumed');
    me.consumer = await tr.consume({ id: c.id, producerId: c.producerId, kind: c.kind, rtpParameters: c.rtpParameters });
    document.getElementById('v').srcObject = new MediaStream([me.consumer.track]);
}
setInterval(async () => {
    const me = cur;
    if (me && me.consumer && !me.gone) for (const x of (await me.consumer.getStats()).values()) if (x.type === 'inbound-rtp' && cur === me) V.last = x.framesDecoded || 0;
    const total = V.base + V.last;
    V.samples.push([Date.now(), total]);
    const s = V.samples, back = s.findIndex((x) => x[0] >= Date.now() - 3000);
    // A picture stalled 3 s (its producer went away): watch again, as the site's player does.
    if (cur && back > 0 && s[back][1] === total && Date.now() - V.builtAt > 3000) build();
}, 40);
window.__watch = (u) => { url = u; build(); return true; };
window.__gaps = ${gapReport};
</script></body></html>`;

function startLive(env) {
    const child = spawn(process.execPath, [path.join(__dirname, 'helpers', 'media-plane-live.js')], { cwd: REPO, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { out += d; });
    const ready = new Promise((resolve, reject) => {
        const t = setInterval(() => {
            const m = /FIXTURE (\{.*\})/.exec(out);
            if (m) { clearInterval(t); resolve(JSON.parse(m[1])); }
        }, 50);
        child.once('exit', (code) => { clearInterval(t); reject(new Error(`Live exited ${code}\n${out.slice(-3000)}`)); });
    });
    return { child, ready, log: () => out };
}
async function startPlane(env) {
    const child = spawn(process.execPath, [path.join(REPO, 'server', 'media-plane', 'server.js')], { cwd: REPO, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { out += d; });
    for (let i = 0; i < 200 && !/ready on/.test(out); i++) await sleep(50);
    assert.match(out, /ready on/, `the media plane did not start\n${out}`);
    return { child, log: () => out };
}
const stop = (child) => new Promise((resolve) => { if (child.exitCode !== null) return resolve(); child.once('exit', resolve); child.kill('SIGTERM'); });

async function until(what, test, ms = 15000) {
    for (const end = Date.now() + ms; Date.now() < end; await sleep(100)) if (await test()) return;
    throw new Error(what);
}

async function noticeLooks(p, width, label) {
    for (const theme of ['dark', 'light']) {
        const palette = BUILTIN_THEMES.find((t) => t.mode === theme).variables;
        await p.evaluate(`(() => { const el = document.documentElement; el.dataset.themeMode = ${JSON.stringify(theme)};
            for (const [k, v] of Object.entries(${JSON.stringify(palette)})) el.style.setProperty(k, v); return true; })()`);
        const g = await p.evaluate(`(() => {
            const box = document.getElementById('bc-elsewhere'), b = box.querySelector('button').getBoundingClientRect();
            const shown = [...document.querySelectorAll('#bc-stream-manager button')].filter((x) => x.getClientRects().length);
            const probe = document.createElement('i'); probe.style.background = 'var(--bg-secondary)'; probe.style.color = 'var(--text-primary)'; document.body.append(probe);
            const want = getComputedStyle(probe); const r = { bg: getComputedStyle(box).backgroundColor === want.backgroundColor, fg: getComputedStyle(box).color === want.color };
            probe.remove();
            return { w: b.width, h: b.height, buttons: shown.length, label: shown[0] && shown[0].textContent, heading: box.querySelector('h2').textContent,
                overflow: document.documentElement.scrollWidth - innerWidth, right: box.getBoundingClientRect().right, ...r };
        })()`);
        const at = `${label} ${width} px ${theme}`;
        assert.equal(g.heading, 'Your stream goes on in another window', at);
        assert.equal(g.buttons, 1, `${at}: one button`);
        assert.equal(g.label, 'Continue here', at);
        assert.ok(g.w >= 44 && g.h >= 44, `${at}: a 44 px target (${g.w}x${g.h})`);
        assert.ok(g.overflow <= 0 && g.right <= width, `${at}: no sideways scroll`);
        assert.ok(g.bg && g.fg, `${at}: the theme's colours`);
    }
}

async function scenario({ plane, browser, tmp, pagePort, setLive }) {
    const port = await freePort();
    const env = {
        ...process.env, PORT: String(port), DATA_DIR: fs.mkdtempSync(path.join(tmp, 'data-')), INDEXNOW_KEY: '', NODE_ENV: 'test',
        MEDIASOUP_LISTEN_IP: '127.0.0.1', MEDIASOUP_ANNOUNCED_IP: '127.0.0.1', MEDIASOUP_MIN_PORT: '46300', MEDIASOUP_MAX_PORT: '46399',
        MEDIA_URL: 'http://127.0.0.1:9', OV_OAUTH_CLIENT_SECRET: '', OV_NETWORK_URL: 'http://127.0.0.1:9', OV_NETWORK_INTERNAL_URL: 'http://127.0.0.1:9',
        LIVE_MEDIA_PLANE: plane ? '1' : '', LIVE_MEDIA_PLANE_SOCKET: path.join(tmp, `plane-${plane ? 1 : 0}.sock`),
        LIVE_MEDIA_PLANE_SECRET: crypto.randomBytes(32).toString('hex'), SEED: '1',
    };
    const planeProc = plane ? await startPlane(env) : null;
    const live = startLive(env);
    const label = plane ? 'plane on' : 'plane off';
    const pages = [];
    try {
        const first = await live.ready;
        assert.equal(first.ready, true, live.log());
        setLive(port);
        const { streamId: id, token } = first.seeded.studio;
        const arrivals = () => (live.log().match(new RegExp(`Broadcaster WS arrived: streamId=${id} `, 'g')) || []).length;
        const ctx = await browser.newContext();   // one person: the two studio pages share the sign-in
        const a = await harness.openPage(browser, ctx, { width: 390, height: 844 });
        const b = await harness.openPage(browser, ctx, { width: 1280, height: 800 });
        const v = await harness.openPage(browser, await browser.newContext(), { width: 640, height: 480 });
        pages.push(a, b, v);
        const origin = `http://127.0.0.1:${pagePort}`;
        for (const p of [a, b]) {
            await p.goto(`${origin}/studio`, { maxMs: 8000 });
            await p.evaluate(`localStorage.setItem('token', ${JSON.stringify(token)}); new Promise((r) => { const t = setInterval(() => { if (window.__Device) { clearInterval(t); r(true); } }, 20); })`, 10000);
        }
        await v.goto(`${origin}/viewer`, { maxMs: 8000 });
        await v.evaluate('new Promise((r) => { const t = setInterval(() => { if (window.__watch) { clearInterval(t); r(true); } }, 20); })', 10000);
        const now = () => Date.now();
        const gaps = (p, t0) => p.evaluate(`__gaps(${t0})`);
        const state = (p) => p.evaluate(`__state(${id})`);

        // 1. A goes live by a press, the viewer plays it.
        await a.evaluate(`__goLive(${id})`);
        await until(`${label}: A sends`, async () => (await state(a)).sending);
        await v.evaluate(`__watch(${JSON.stringify(`ws://127.0.0.1:${port}/ws/broadcast?role=viewer&streamId=${id}`)})`);
        let t0 = now();
        await until(`${label}: the viewer plays A`, async () => (await gaps(v, t0)).rose > 30, 20000);

        // 2. B reconnects by itself: refused, it stops and says so; A and the viewer go on without a gap.
        t0 = now();
        await b.evaluate(`__reconnectByItself(${id})`);
        await until(`${label}: B is told the stream goes on elsewhere`, async () => (await state(b)).notice !== '');
        let sb = await state(b);
        assert.deepEqual({ held: sb.held, socket: sb.socket, cleanups: sb.cleanups, camera: sb.camera },
            { held: false, socket: false, cleanups: 1, camera: ['ended'] }, `${label}: B lets go of everything`);
        await noticeLooks(b, 1280, `${label} B`);
        await sleep(4000);   // past the 3 s reconnect
        assert.equal(arrivals(), 2, `${label}: B did not try again`);
        let ga = await gaps(a, t0), gv = await gaps(v, t0);
        assert.ok(ga.rose > 60 && ga.gap < 500, `${label}: A sends on without a gap: ${JSON.stringify(ga)}`);
        assert.ok(gv.rose > 60 && gv.gap < 500, `${label}: the viewer's picture goes on without a gap: ${JSON.stringify(gv)}`);

        // 3. A goes to the background (frozen). B's Continue here takes the stream over.
        await a.send('Page.setWebLifecycleState', { state: 'frozen' });
        await b.evaluate(`document.querySelector('#bc-elsewhere button').click(), true`);
        await until(`${label}: B sends`, async () => (await state(b)).sending);
        assert.equal(await b.evaluate('!!document.getElementById("bc-elsewhere")'), false, `${label}: B's notice goes`);
        t0 = now();
        await until(`${label}: the viewer's picture goes on, from B`, async () => (await gaps(v, t0)).rose > 30, 20000);
        const after = arrivals();
        assert.equal(after, 3);

        // 4. A wakes. A frozen page never read the 4010 the server sent it: Chrome hands it a dropped socket (1006), and
        // it reconnects by itself once, is refused (4011) and stops. Either way B holds the stream throughout, and B
        // and the viewer never miss a frame.
        const holders = () => (live.log().match(new RegExp(`Broadcaster connected: stream ${id} `, 'g')) || []).length;
        const held = holders();
        t0 = now();
        await a.send('Page.setWebLifecycleState', { state: 'active' });
        await until(`${label}: A is told the stream goes on elsewhere`, async () => (await state(a)).notice !== '');
        const sa = await state(a);
        assert.deepEqual({ held: sa.held, socket: sa.socket, cleanups: sa.cleanups, camera: sa.camera, errors: sa.errors },
            { held: false, socket: false, cleanups: 1, camera: ['ended'], errors: [] }, `${label}: A lets go of everything`);
        await noticeLooks(a, 390, `${label} A`);
        await sleep(Math.max(0, t0 + 8000 - now()));
        const woke = arrivals() - after;
        assert.ok(woke <= 1, `${label}: a woken page tries at most once: ${woke}`);
        assert.equal(holders(), held, `${label}: and never takes the stream from B`);
        const gb = await gaps(b, t0);
        gv = await gaps(v, t0);
        assert.ok(gb.rose > 150 && gb.gap < 500, `${label}: B sends on without a gap while A wakes: ${JSON.stringify(gb)}`);
        assert.ok(gv.rose > 150 && gv.gap < 500, `${label}: the viewer sees no gap while A wakes: ${JSON.stringify(gv)}`);

        // 5. Continue here on A moves the stream back with a fresh camera; B, awake, hears 4010, shows the notice and
        // stops: no other studio connection within 15 s, and the viewer's picture goes on, from A.
        const before = arrivals();
        await a.evaluate(`document.querySelector('#bc-elsewhere button').click(), true`);
        await until(`${label}: A sends again`, async () => (await state(a)).sending);
        assert.deepEqual((await state(a)).camera, ['live'], `${label}: A has a fresh camera`);
        await until(`${label}: B is told`, async () => (await state(b)).notice !== '');
        sb = await state(b);
        assert.deepEqual({ held: sb.held, cleanups: sb.cleanups, camera: sb.camera }, { held: false, cleanups: 2, camera: ['ended'] }, `${label}: B lets go`);
        assert.match(sb.log[sb.log.length - 1] || '', /code=4010/, `${label}: B heard 4010`);
        t0 = now();
        await until(`${label}: the viewer's picture goes on, from A again`, async () => (await gaps(v, t0)).rose > 30, 20000);
        await sleep(Math.max(0, t0 + 15000 - now()));
        assert.equal(arrivals(), before + 1, `${label}: one connection, A's press, and no other within 15 s`);
        gv = await gaps(v, now() - 5000);
        assert.ok(gv.rose > 100 && gv.gap < 500, `${label}: the viewer plays A: ${JSON.stringify(gv)}`);
        const studio = await (await fetch(`http://127.0.0.1:${port}/fixture/studio/${id}`)).json();
        assert.deepEqual({ live: studio.live, broadcaster: studio.broadcaster, rows: studio.rows }, { live: true, broadcaster: true, rows: 1 },
            `${label}: one stream, live all along, never ended`);

        const keys = [...await a.evaluate('__t.keys'), ...await b.evaluate('__t.keys')];
        if (plane) {
            assert.equal(keys.length, 3, `${label}: three send transports (A, B, A again)`);
            assert.ok(keys.every((k) => typeof k === 'string' && k.length >= 16), `${label}: each with a resume key`);
            assert.equal(new Set(keys).size, 3, `${label}: each page's key its own`);
        } else assert.ok(keys.every((k) => k === null), `${label}: no resume keys without the plane`);
        console.log(`studio-one-page-chrome: ${label}: refused by itself, taken by a press, woke and stopped, moved back; B's longest gap ${gb.gap} ms, the viewer's ${gv.gap} ms`);
    } finally {
        for (const p of pages) await p.close().catch(() => {});
        await stop(live.child);
        if (planeProc) await stop(planeProc.child);
    }
}

(async () => {
    const vendor = fs.readFileSync(path.join(REPO, 'public', 'js', 'vendor', 'mediasoup-client-3.18.7.min.js'));
    let livePort = 0;
    // The broadcast feature's style sheets (public/features.json), in its order.
    const files = { '/css/style.css': 'public/css/style.css', '/shared/kit.css': 'node_modules/openvibe-shared/kit.css',
        '/css/features/broadcast.css': 'public/css/features/broadcast.css', '/css/broadcast.css': 'public/css/broadcast.css' };
    const server = http.createServer((req, res) => {
        const u = req.url.split('?')[0];
        if (u === '/ms.js') { res.setHeader('Content-Type', 'text/javascript'); return res.end(vendor); }
        if (files[u]) { res.setHeader('Content-Type', 'text/css'); return fs.createReadStream(path.join(REPO, files[u])).pipe(res); }
        res.setHeader('Content-Type', 'text/html');
        res.end(u === '/viewer' ? viewerPage : studioPage);
    });
    // The studio's socket goes to its own page's host (connectSignaling): pass it on to Live.
    server.on('upgrade', (req, socket, head) => {
        const up = net.connect(livePort, '127.0.0.1', () => {
            up.write(`${req.method} ${req.url} HTTP/1.1\r\n${Object.entries(req.headers).map(([k, v]) => `${k}: ${v}`).join('\r\n')}\r\n\r\n`);
            if (head && head.length) up.write(head);
            socket.pipe(up).pipe(socket);
        });
        const end = () => { socket.destroy(); up.destroy(); };
        up.on('error', end); socket.on('error', end);
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-one-page-'));
    const browser = await harness.launch({ tmpDir: tmp, args: ['--allow-loopback-in-peer-connection', '--disable-features=WebRtcHideLocalIpsWithMdns', '--autoplay-policy=no-user-gesture-required'] });
    try {
        for (const plane of [false, true]) await scenario({ plane, browser, tmp, pagePort: server.address().port, setLive: (p) => { livePort = p; } });
    } finally {
        await browser.close().catch(() => {});
        server.close();
    }
    console.log('studio-one-page-chrome: ok');
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
