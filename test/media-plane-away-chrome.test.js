'use strict';
/**
 * The plane killed under the browser studio and the site's player (docs/media-plane.md, "When the plane is away"), in
 * real Chrome against a real media plane and a real Live (test/helpers/media-plane-live.js: broadcast-server.js and its
 * SFU), LIVE_MEDIA_PLANE=1:
 *
 *   - the studio produces with public/js/broadcast.js's own produce code (_handleSfuProduceRequest, _sfuProduceLost,
 *     _sfuProduceRequested and their helpers; a canvas is its camera, a fixture stands in for the rest of the page);
 *   - the player is public/js/stream-player.js itself (initWebRTC, with app.js and the channel page's markup).
 *
 * Both play on the plane (the lower half of the RTP range). The plane is killed (SIGKILL). The studio is produced again
 * on Live's own worker (the upper half) within a few seconds, not after its connection times out; the player plays it
 * again on Live's own worker; the stream keeps its row and start time; /api/ready counts it on Live's worker.
 *
 *   node test/media-plane-away-chrome.test.js      (skipped without Chrome or a mediasoup worker)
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
const { startLive, stopLive } = require('./helpers/media-plane-scene');

const REPO = path.resolve(__dirname, '..');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const freePort = () => new Promise((resolve) => {
    const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
});

if (process.env.OV_SKIP_BROWSER === '1' || !harness.findChrome()) { console.log('media-plane-away-chrome: skipped (no Chrome)'); process.exit(0); }
if (!fs.existsSync(require('mediasoup').workerBin)) { console.log('media-plane-away-chrome: skipped (no mediasoup worker)'); process.exit(0); }

// A function or a constant out of a page script, whole.
function extract(file, name) {
    const src = fs.readFileSync(path.join(REPO, 'public/js', file), 'utf8');
    const c = new RegExp(`^const ${name} = .*$`, 'm').exec(src);
    if (c) return c[0];
    const m = new RegExp(`^(?:async )?function ${name}\\(`, 'm').exec(src);
    assert.ok(m, `${file}: ${name}`);
    let i = src.indexOf('{', src.indexOf(')', m.index)), depth = 0;
    for (; i < src.length; i++) { if (src[i] === '{') depth++; else if (src[i] === '}' && --depth === 0) break; }
    return src.slice(m.index, i + 1);
}
const studioCode = [
    ...['BROADCAST_SIGNALING_MAX_BUFFERED_AMOUNT', 'getBroadcastFrameRate', 'getTargetVideoBitrate', 'sfuVideoProduceOptions',
        'applyVideoSenderPrefs'].map((n) => extract('broadcast-state.js', n)),
    ...['_sfuProduceStates', '_sfuPendingMessages', '_sfuProduceRetries', 'SFU_DISCONNECTED_MS', 'BC_SEND_STATS_MS', 'SFU_VIDEO_WAIT_MS',
        'sendBroadcastSignal', '_ensureSfuBroadcastReady', '_sfuProduceLost', '_resolveSfuMessage', '_waitForSfuMessage', '_sfuStateProducing',
        '_handleSfuProduceRequest', '_sfuProduceRequested', '_cleanupSfuProduce'].map((n) => extract('broadcast.js', n)),
].join('\n');

// The rest of the studio, as small as it can be. Its socket's messages go where broadcast.js's handleSignalingMessage
// sends them: sfu-produce-request to _sfuProduceRequested, the SFU answers to _resolveSfuMessage.
const studioPage = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Studio</title><link rel="icon" href="data:,"></head><body>
<script>
const broadcastState = { streams: new Map(), activeStreamId: null, settings: {} };
let _batterySaver = false;
const isMobileBroadcaster = () => false;
const getStreamState = (id) => broadcastState.streams.get(id) || null;
const T = window.__t = { heard: [], diag: [], toasts: [] };
function _goLiveMarkOnce() {} function updateBroadcastStatusFromConnections() {} function _bcHoldSwitches() {}
async function _bcSendStats() {}
function _bcCamDiag(ss, what) { T.diag.push([Date.now(), what]); }
function toast(m) { T.toasts.push(m); }
function loadRobotStreamerMediasoup() { return import('/js/vendor/mediasoup-client-3.18.7.min.js'); }
${studioCode}
window.__studio = (id, token) => {
    const c = document.createElement('canvas'); c.width = 160; c.height = 120;
    const g = c.getContext('2d'); let i = 0;
    setInterval(() => { g.fillStyle = 'hsl(' + (i++ * 11 % 360) + ',80%,50%)'; g.fillRect(0, 0, 160, 120); }, 33);
    const ws = new WebSocket(location.origin.replace('http', 'ws') + '/ws/broadcast?role=broadcaster&streamId=' + id + '&token=' + token);
    broadcastState.streams.set(id, { streamData: { id }, localStream: c.captureStream(30), signalingWs: ws });
    broadcastState.activeStreamId = id;
    ws.onmessage = (e) => {
        const msg = JSON.parse(e.data);
        T.heard.push([Date.now(), msg.type, !!msg.gone]);
        if (msg.type === 'welcome') _ensureSfuBroadcastReady(id, 'startup');
        else if (msg.type === 'sfu-produce-request') _sfuProduceRequested(id, msg);
        else if (/^sfu-(capabilities|transport-created|transport-connected|produced|resumed|error)$/.test(msg.type)) _resolveSfuMessage(id, msg);
    };
    return true;
};
// Its send transport now: producing or not, its id, and the media server's ports it sends to.
window.__studioNow = async (id) => {
    const st = _sfuProduceStates.get(id), pc = st && st.transport && st.transport._handler && st.transport._handler._pc;
    const ports = [];
    if (pc) for (const s of (await pc.getStats()).values()) if (s.type === 'remote-candidate') ports.push(s.port);
    return { producing: _sfuStateProducing(id, st), transportId: st && st.transport ? st.transport.id : null, connection: st && st.transport ? st.transport.connectionState : null, ports };
};
</script></body></html>`;

// The site's player: the channel page's markup, app.js, dvr-time.js and stream-player.js as they are. Every 40 ms the
// sampler notes its receive transport and its decoded frames.
const playerFiles = ['public/js/app.js', 'public/js/dvr-time.js', 'public/js/stream-player.js'];
const playerPage = '<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Player</title><link rel="icon" href="data:,"></head>'
    + `<body><main id="app"><section id="page-channel" class="page active">${fs.readFileSync(path.join(REPO, 'public/fragments/channel.html'), 'utf8')}</section></main>`
    + '<script>window.api = () => new Promise(() => {});</script>'
    + playerFiles.map((f) => `<script src="/${f.slice('public/'.length)}"></script>`).join('')
    + `<script>
window.__p = { samples: [], ports: [] };
setInterval(async () => {
    const tr = typeof player !== 'undefined' && player && player._sfuRecvTransport;
    let frames = null; const ports = [];
    if (tr && !tr.closed) try {
        for (const s of (await tr.getStats()).values()) {
            if (s.type === 'inbound-rtp' && s.kind === 'video') frames = s.framesDecoded || 0;
            if (s.type === 'remote-candidate') ports.push(s.port);
        }
    } catch { /* closing */ }
    __p.samples.push([Date.now(), tr ? tr.id : null, frames, tr ? tr.connectionState : null]);
    if (ports.length) __p.ports = ports;
}, 40);
</script></body></html>`;

// The player's frames since t0: when its picture last moved before the kill, when it moved again on a new transport,
// and the longest time without a new frame.
function playerReport(samples, t0) {
    const s = samples.filter(([t, , f]) => t >= t0 - 1000 && f != null);
    const moved = [];
    for (let k = 1; k < s.length; k++) if (s[k][1] !== s[k - 1][1] ? s[k][2] > 0 : s[k][2] > s[k - 1][2]) moved.push(s[k]);
    const before = moved.filter(([t]) => t < t0), after = moved.filter(([t]) => t >= t0);
    const wasOn = before.length ? before[before.length - 1][1] : null;
    const again = after.find(([, id]) => id !== wasOn);
    let gap = 0, last = before.length ? before[before.length - 1][0] : t0;
    for (const [t] of after) { gap = Math.max(gap, t - last); last = t; }
    return { wasOn, backOn: again ? again[1] : null, backMs: again ? again[0] - t0 : Infinity, gap: Math.max(gap, Date.now() - last), moved: after.length };
}

async function until(what, test, ms = 20000) {
    for (const end = Date.now() + ms; Date.now() < end; await sleep(50)) { const v = await test(); if (v) return v; }
    throw new Error(what);
}

(async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-away-'));
    const port = await freePort(), origin = `http://127.0.0.1:${port}`;
    const env = {
        ...process.env, PORT: String(port), DATA_DIR: path.join(tmp, 'data'), INDEXNOW_KEY: '', NODE_ENV: 'test',
        MEDIASOUP_LISTEN_IP: '127.0.0.1', MEDIASOUP_ANNOUNCED_IP: '127.0.0.1', MEDIASOUP_MIN_PORT: '46300', MEDIASOUP_MAX_PORT: '46399',
        MEDIA_URL: 'http://127.0.0.1:9', OV_OAUTH_CLIENT_SECRET: '', OV_NETWORK_URL: 'http://127.0.0.1:9', OV_NETWORK_INTERNAL_URL: 'http://127.0.0.1:9',
        LIVE_MEDIA_PLANE: '1', LIVE_MEDIA_PLANE_SOCKET: path.join(tmp, 'plane.sock'), LIVE_MEDIA_PLANE_SECRET: crypto.randomBytes(32).toString('hex'), SEED: '1',
    };
    const lower = (p) => p >= 46300 && p <= 46349, upper = (p) => p >= 46350 && p <= 46399;
    const plane = spawn(process.execPath, [path.join(REPO, 'server', 'media-plane', 'server.js')], { cwd: REPO, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let planeLog = '';
    for (const s of [plane.stdout, plane.stderr]) s.on('data', (d) => { planeLog += d; });
    await until(`the media plane did not start\n${planeLog}`, () => /ready on/.test(planeLog), 10000);
    const live = startLive(env, 'away-chrome');

    // The pages on their own origin; their sockets (/ws/broadcast on the page's host) go on to Live.
    const vendor = fs.readFileSync(path.join(REPO, 'public/js/vendor/mediasoup-client-3.18.7.min.js'));
    const server = http.createServer((req, res) => {
        const u = req.url.split('?')[0];
        if (u === '/js/vendor/mediasoup-client-3.18.7.min.js') { res.setHeader('Content-Type', 'text/javascript'); return res.end(vendor); }
        const file = playerFiles.find((f) => `/${f.slice('public/'.length)}` === u);
        if (file) { res.setHeader('Content-Type', 'text/javascript'); return fs.createReadStream(path.join(REPO, file)).pipe(res); }
        if (u === '/player' || u === '/studio') { res.setHeader('Content-Type', 'text/html'); return res.end(u === '/player' ? playerPage : studioPage); }
        res.statusCode = 404; res.end();
    });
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
    // The pages make `new Device()` as they do for a visitor: mediasoup-client knows Chrome by its user agent, not
    // HeadlessChrome's.
    const browser = await harness.launch({ tmpDir: tmp, args: ['--allow-loopback-in-peer-connection', '--disable-features=WebRtcHideLocalIpsWithMdns',
        '--autoplay-policy=no-user-gesture-required', '--user-agent=Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'] });
    try {
        const first = await live.ready;
        assert.equal(first.ready, true, live.log());
        const { streamId: id, token } = first.seeded.studio;
        const fixture = async () => (await fetch(`${origin}/fixture/studio/${id}`)).json();
        const ready = async () => { const b = await (await fetch(`${origin}/api/ready`)).json(); return { sfu: b.checks.sfu.status, ...b.checks.media_plane.detail }; };

        const s = await harness.openPage(browser, await browser.newContext(), { width: 1280, height: 800 });
        await s.goto(`${pages}/studio`, { maxMs: 8000 });
        await s.evaluate(`__studio(${id}, ${JSON.stringify(token)})`);
        await until('the studio produces on the plane', async () => (await s.evaluate(`__studioNow(${id})`)).connection === 'connected' && (await fixture()).producers.length)
            .catch(async (err) => { err.message += `: ${JSON.stringify(await s.evaluate('__t'))}\n${live.log().slice(-3000)}`; throw err; });
        const p = await harness.openPage(browser, await browser.newContext(), { width: 390, height: 844 });
        await p.goto(`${pages}/player`, { maxMs: 8000 });
        await p.evaluate('typeof initWebRTC === "function"', 5000);
        await p.evaluate(`initWebRTC({ id: ${id}, protocol: 'webrtc' }).then(() => true)`, 15000);
        await until('the player plays the studio', async () => playerReport(await p.evaluate('__p.samples'), Date.now() - 1500).moved > 10, 30000);
        await sleep(1000);
        const was = { studio: await s.evaluate(`__studioNow(${id})`), playerPorts: await p.evaluate('__p.ports'), fixture: await fixture(), ready: await ready() };
        assert.ok(was.studio.ports.length && was.studio.ports.every(lower), `the studio sends to the plane, the lower half: ${JSON.stringify(was)}`);
        assert.ok(was.playerPorts.length && was.playerPorts.every(lower), `the player gets it from the plane: ${JSON.stringify(was)}`);
        assert.deepEqual([was.ready.attached, was.ready.streams], [true, { plane: 1, live: 0 }]);

        // The plane dies with everything running.
        const t0 = Date.now();
        await new Promise((resolve) => { plane.once('exit', resolve); plane.kill('SIGKILL'); });
        const studioBack = await until('the studio is produced again on Live\'s own worker', async () => {
            const f = await fixture();
            return f.producers.length && !f.producers.some((x) => was.fixture.producers.includes(x)) ? Date.now() - t0 : null;
        }, 30000);
        await until('the player plays again', async () => playerReport(await p.evaluate('__p.samples'), t0).backOn, 30000);
        await sleep(2000);
        const report = playerReport(await p.evaluate('__p.samples'), t0);
        const now = { studio: await s.evaluate(`__studioNow(${id})`), playerPorts: await p.evaluate('__p.ports'), fixture: await fixture(), ready: await ready(),
            heard: await s.evaluate('__t.heard'), toasts: await s.evaluate('__t.toasts') };
        const seen = JSON.stringify({ report, studioBack, now });
        assert.ok(studioBack < 8000, `the studio produces again on Live's own worker within seconds, not after its connection times out: ${seen}`);
        assert.ok(now.heard.some(([at, type, gone]) => type === 'sfu-produce-request' && gone && at - t0 < 3000), `the server says the transport is gone at once: ${seen}`);
        assert.ok(now.studio.producing && now.studio.connection === 'connected' && now.studio.transportId !== was.studio.transportId, `the studio is on a new transport: ${seen}`);
        assert.ok(now.studio.ports.every(upper), `on Live's own worker, the upper half: ${seen}`);
        assert.ok(report.backMs < 12000 && report.backOn !== report.wasOn, `the player plays again on a new transport: ${seen}`);
        assert.ok(now.playerPorts.length && now.playerPorts.every(upper), `the player gets it from Live's own worker: ${seen}`);
        assert.deepEqual([now.ready.sfu, now.ready.attached, now.ready.reason, now.ready.streams], ['ok', false, 'not_running', { plane: 0, live: 1 }], seen);
        assert.deepEqual([now.fixture.live, now.fixture.id, now.fixture.startedAt, now.fixture.rows, now.fixture.broadcaster, now.fixture.viewers],
            [true, was.fixture.id, was.fixture.startedAt, 1, true, 1], `the stream keeps its row and start time, its studio and its viewer: ${seen}`);
        assert.deepEqual(now.toasts, [], 'the streamer is told nothing: nothing for them to do');
        console.log(`media-plane-away-chrome: the plane killed: the studio produced again on Live's own worker after ${studioBack} ms, the player played it again after ${report.backMs} ms (longest gap ${report.gap} ms)`);
    } finally {
        await browser.close().catch(() => {});
        server.close();
        await stopLive(live, 'SIGTERM');
        if (plane.exitCode === null) plane.kill('SIGKILL');
        fs.rmSync(tmp, { recursive: true, force: true });
    }
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
