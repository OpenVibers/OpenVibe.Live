'use strict';
/**
 * The take-back after a Live restart on a media plane (docs/media-plane.md, step 4), in real Chrome with the real page
 * code, against a fake /ws/broadcast:
 *
 *   - the site's player (public/js/stream-player.js, initWebRTC): its socket closes and opens again; on the new
 *     socket's welcome it asks its transport back with its key. Kept (ok: true): it watches nothing new. Not kept
 *     (ok: false): it watches again at once. The ask could not be sent (the socket backed up): it watches again at once,
 *     not after its health check notices a black picture (about 10 s; before this change it never asked again).
 *     A wake (the network back) while its socket is dead asks the transport back only, never a watch beside it that
 *     could beat the answer (12-30); a paused viewer's wake asks nothing. The page loads the embed's scripts (dvr-time,
 *     ov-wake, the player; no life module), so this is the embed's wake as well.
 *   - the browser studio (public/js/broadcast.js _sfuTakeBackOnReconnect, with the real sendBroadcastSignal and SFU
 *     message helpers): kept, it goes on with the same producers; not kept, it produces again; the ask not sent, it
 *     says so and the caller produces again.
 *
 * And the server (broadcast-server.js _handleSfuViewerResume, _handleSfuResume): a transport given back with no consumer
 * (no producer, for the studio) left answers ok: false and is closed, so the player watches again and the studio
 * produces again at once.
 *
 *   node test/media-plane-take-back-chrome.test.js      (OV_SKIP_BROWSER=1 or no Chrome: the server part only)
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const WebSocket = require('ws');
const harness = require('openvibe-shared/browser-harness');

const root = path.join(__dirname, '..');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function serverSide() {
    const broadcast = require('../server/streaming/broadcast-server');
    const sfu = require('../server/streaming/webrtc-sfu');
    const claim = sfu.claimTransport, close = sfu.closeTransport;
    const sent = [], closed = [];
    const ws = { readyState: 1, bufferedAmount: 0, send: (m) => sent.push(JSON.parse(m)) };
    const transport = Object.assign(new (require('node:events'))(), { id: 'tv', closed: false });
    const quiet = console.log;
    console.log = () => {};
    try {
        sfu.closeTransport = (roomId, peerId, id) => { closed.push([roomId, peerId, id]); return 0; };
        sfu.claimTransport = () => ({ transport, producers: [], consumers: [] });
        const client = { streamId: 5, peerId: 'peer-1' };
        broadcast._handleSfuViewerResume(ws, client, { transportId: 'tv', key: 'k' });
        assert.deepEqual(sent, [{ type: 'sfu-viewer-resumed', ok: false }], 'no consumer left: ok: false, so the player watches again');
        assert.deepEqual(closed, [['stream-5', 'peer-1', 'tv']], 'and the empty transport is let go');
        assert.equal(client._sfuViewerTransportId, undefined, 'the socket does not take it as its own');

        // The studio's send transport with no producer left (review of #2129): the same, so the page produces again.
        sent.length = 0;
        closed.length = 0;
        let notified = 0;
        const notify = broadcast._notifyPendingWatchers;
        broadcast._notifyPendingWatchers = () => { notified++; };
        try { broadcast._handleSfuResume(ws, client, { transportId: 'tv', key: 'k' }); } finally { broadcast._notifyPendingWatchers = notify; }
        assert.deepEqual(sent, [{ type: 'sfu-resumed', ok: false }], 'no producer left: ok: false, so the studio produces again');
        assert.deepEqual(closed, [['stream-5', 'sfu-peer-1', 'tv']], 'and the empty send transport is let go');
        assert.equal(notified, 0, 'no watcher is told the stream is back');
    } finally {
        console.log = quiet;
        sfu.claimTransport = claim;
        sfu.closeTransport = close;
    }
}

serverSide();
if (process.env.OV_SKIP_BROWSER === '1' || !harness.findChrome()) {
    console.log('media-plane-take-back-chrome: server part passed; browser part skipped (no Chrome)');
    process.exit(0);
}

const studioJs = fs.readFileSync(path.join(root, 'public/js/broadcast.js'), 'utf8');
function extract(name) {
    const start = studioJs.search(new RegExp(`^(?:async )?function ${name}\\(`, 'm'));
    assert.ok(start >= 0, name);
    return studioJs.slice(start, studioJs.indexOf('\n}', start) + 2);
}
const bufferedLine = /^const BROADCAST_SIGNALING_MAX_BUFFERED_AMOUNT = .*$/m.exec(fs.readFileSync(path.join(root, 'public/js/broadcast-state.js'), 'utf8'));
assert.ok(bufferedLine, 'broadcast-state.js names the studio\'s signalling buffer limit');
const studioCode = [
    bufferedLine[0], 'const _sfuProduceStates = new Map();', 'const _sfuPendingMessages = new Map();',
    'window.__studioCalls = [];',
    'function _cleanupSfuProduce(id) { window.__studioCalls.push("cleanup " + id); _sfuProduceStates.delete(id); }',
    'function _ensureSfuBroadcastReady(id, why) { window.__studioCalls.push("produce " + id + " " + why); }',
    ...['sendBroadcastSignal', '_waitForSfuMessage', '_resolveSfuMessage', '_sfuStateProducing', '_sfuTakeBackOnReconnect'].map(extract),
].join('\n');

const files = {
    '/js/app.js': 'public/js/app.js',
    '/js/dvr-time.js': 'public/js/dvr-time.js',
    '/js/ov-wake.js': 'public/js/ov-wake.js',
    '/js/stream-player.js': 'public/js/stream-player.js',
};
const page = (body) => '<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Take back</title><link rel="icon" href="data:,"></head>'
    + `<body><main id="app"><section id="page-channel" class="page active">${body}</section></main></body></html>`;
const playerHtml = page(fs.readFileSync(path.join(root, 'public/fragments/channel.html'), 'utf8')
    + '<script>window.api = () => new Promise(() => {});</script>'
    + Object.keys(files).map((f) => `<script src="${f}"></script>`).join(''));
const studioHtml = page(`<script>${studioCode}</script>`);

// The fake /ws/broadcast: every socket gets a welcome (held back while `hold` is set), every watch is queued, and a
// take-back is answered with `answer`. Each message is kept with the socket it came on and when.
const heard = [];
const fake = { sockets: [], answer: true, hold: null };
const server = http.createServer((req, res) => {
    const u = req.url.split('?')[0];
    if (u === '/player') { res.writeHead(200, { 'content-type': 'text/html' }); return res.end(playerHtml); }
    if (u === '/studio') { res.writeHead(200, { 'content-type': 'text/html' }); return res.end(studioHtml); }
    if (files[u]) { res.writeHead(200, { 'content-type': 'application/javascript' }); return fs.createReadStream(path.join(root, files[u])).pipe(res); }
    res.writeHead(404, { 'content-type': 'application/json' }); res.end('{}');
});
const wss = new WebSocket.Server({ server, path: '/ws/broadcast' });
wss.on('connection', async (ws) => {
    const n = fake.sockets.push(ws);
    ws.on('message', (d) => {
        const m = JSON.parse(String(d));
        heard.push({ n, type: m.type, at: Date.now(), key: m.key });
        if (m.type === 'watch') ws.send(JSON.stringify({ type: 'watch-queued', reason: 'awaiting_broadcaster' }));
        if (m.type === 'sfu-viewer-resume' && fake.answer !== null) ws.send(JSON.stringify({ type: 'sfu-viewer-resumed', ok: fake.answer }));
        if (m.type === 'sfu-resume') ws.send(JSON.stringify({ type: 'sfu-resumed', ok: fake.answer }));
    });
    if (fake.hold) await fake.hold;
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'welcome', peerId: `peer-${n}`, iceServers: [] }));
});

const on = (n, type) => heard.filter((m) => m.n === n && m.type === type);
async function until(what, test, ms = 8000) {
    for (const end = Date.now() + ms; Date.now() < end; await sleep(25)) if (test()) return;
    throw new Error(`${what}: ${JSON.stringify(heard)}`);
}

(async () => {
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const origin = `http://127.0.0.1:${server.address().port}`;
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-take-back-'));
    const browser = await harness.launch({ tmpDir: tmp });
    try {
        const p = await harness.openPage(browser, await browser.newContext(), { width: 390, height: 844 });
        await p.goto(`${origin}/player`, { maxMs: 8000 });
        await p.evaluate('typeof initWebRTC === "function"', 5000);
        await p.evaluate('initWebRTC({ id: 5, protocol: "webrtc" }).then(() => true)', 10000);
        await until('the player asks to watch', () => on(1, 'watch').length === 1);
        // It is watching on a transport the server tagged (as after sfu-viewer-transport-created with a resumeKey).
        const watching = (key) => `(() => { player._sfuRecvTransport = { id: 'tv', connectionState: 'connected', close() {} };
            player._sfuResume = { transportId: 'tv', key: ${JSON.stringify(key)}, ws: player.ws }; player.watchSent = true; return true; })()`;
        // Live restarts: the socket closes, the player opens another and asks its transport back on the welcome.
        const restart = async (n, key, watchSent = true) => {
            await p.evaluate(watching(key));
            if (!watchSent) await p.evaluate('player.watchSent = false');
            fake.sockets[n - 2].close(1012);
            await until(`socket ${n} asks back`, () => on(n, 'sfu-viewer-resume').length === 1);
        };

        // 1. A take-back owns the welcome even when watchSent was cleared. Hold the answer past
        // the open handler's fallback: neither the immediate nor the delayed watch may race it.
        fake.answer = null;
        await restart(2, 'key-one', false);
        assert.equal(on(2, 'sfu-viewer-resume')[0].key, 'key-one', 'the player asks with its key');
        await sleep(1800);
        assert.deepEqual(on(2, 'watch'), [], 'welcome with watchSent false: only take-back while the answer is pending');
        fake.sockets[1].send(JSON.stringify({ type: 'sfu-viewer-resumed', ok: true }));
        await harness.eventually(async () => assert.equal(await p.evaluate('player._sfuLostWith === null'), true));
        assert.deepEqual(on(2, 'watch'), [], 'taken back: the player watches nothing new');

        // 2. Not kept (no consumer left, a wrong key): it watches again at once.
        fake.answer = false;
        await restart(3, 'key-two', false);
        await until('ok: false, the player watches again', () => on(3, 'watch').length === 1, 3000);
        const asked = on(3, 'sfu-viewer-resume')[0].at, watched = on(3, 'watch')[0].at;
        assert.ok(watched - asked < 500, `not kept: it watches again at once (${watched - asked} ms)`);

        // 3. The ask cannot be sent (the new socket is backed up for one send): it watches again at once.
        let release;
        fake.hold = new Promise((r) => { release = r; });
        await p.evaluate(watching('key-three'));
        fake.sockets[2].close(1012);
        await until('socket 4 opens', () => fake.sockets.length === 4);
        await p.evaluate(`(() => { window.__full = 1; Object.defineProperty(WebSocket.prototype, 'bufferedAmount', { configurable: true,
            get() { if (window.__full > 0) { window.__full--; return 1e9; } return 0; } }); return true; })()`);
        const welcomed = Date.now();
        fake.hold = null;
        release();
        await until('a refused take-back, the player watches again', () => on(4, 'watch').length === 1, 3000);
        assert.deepEqual(on(4, 'sfu-viewer-resume'), [], 'the take-back never went');
        assert.ok(on(4, 'watch')[0].at - welcomed < 1000, `refused: it watches again at once (${on(4, 'watch')[0].at - welcomed} ms)`);
        assert.equal(await p.evaluate('player._sfuResume'), null, 'and forgets the key it can no longer use');

        // 4. A wake while the socket is dead (12-30): the transport is lost with its socket but a media plane holds it.
        // Only the take-back: a watch beside it (the wake used to reset watchSent, so the welcome asked to watch first)
        // could beat the answer and turn a seamless take-back into a rebuild.
        fake.answer = true;
        await sleep(3100);   // past the 3 s in which socket 4's own fresh watch holds any other ask back (_watchedJustNow)
        await p.evaluate(watching('key-four'));
        fake.sockets[3].close(1012);
        await until('the player sees its socket closed', () => fake.sockets[3].readyState === WebSocket.CLOSED);
        await p.evaluate(`new Promise((r) => { const t = () => (player.ws.readyState === WebSocket.CLOSED ? r(true) : setTimeout(t, 10)); t(); })`, 5000);
        await p.evaluate('window.dispatchEvent(new Event("online")), true');
        await until('the wake opens socket 5, which asks back', () => on(5, 'sfu-viewer-resume').length === 1, 3000);
        await sleep(1800);
        assert.deepEqual(on(5, 'watch'), [], 'a wake on a held transport: the take-back alone, no watch');
        assert.equal(await p.evaluate('player._sfuLostWith === null'), true, 'kept: no longer lost');

        // 5. Without a media plane (no key) the server dropped the transport with its socket: the wake watches again at
        // once. The embed's player heard no wake before 12-30 and asked nothing until ICE gave up on it (about 15 s).
        await sleep(5100);   // past the one-try-a-wake window of the last wake
        await p.evaluate(`(() => { player._sfuRecvTransport = { id: 'tw', connectionState: 'connected', close() {} }; player._sfuResume = null; player.watchSent = true; return true; })()`);
        fake.sockets[4].close(1012);
        await p.evaluate(`new Promise((r) => { const t = () => (player.ws.readyState === WebSocket.CLOSED ? r(true) : setTimeout(t, 10)); t(); })`, 5000);
        const woke = Date.now();
        await p.evaluate('window.dispatchEvent(new Event("online")), true');
        await until('a wake on a lost transport, socket 6 watches again', () => on(6, 'watch').length === 1, 2500);
        const wakeToWatch = on(6, 'watch')[0].at - woke;
        assert.ok(wakeToWatch < 1500, `at once (${wakeToWatch} ms after the wake)`);
        assert.deepEqual(on(6, 'sfu-viewer-resume'), [], 'nothing to take back');

        // 6. Left alone means left alone: a paused viewer's wake asks nothing, even on a transport that is not connected.
        await sleep(5100);
        await p.evaluate(`(() => { setViewerPausedIntent(true); player._sfuRecvTransport = { id: 'tx', connectionState: 'failed', close() {} }; return true; })()`);
        await p.evaluate('window.dispatchEvent(new Event("online")), true');
        await sleep(1200);
        assert.equal(on(6, 'watch').length, 1, 'paused: the wake sends no watch');
        await p.evaluate('setViewerPausedIntent(false), true');
        await p.evaluate('destroyPlayer && destroyPlayer(), true').catch(() => {});
        await p.close();

        // The studio, with broadcast.js's own take-back code.
        heard.length = 0;
        const s = await harness.openPage(browser, await browser.newContext(), { width: 1280, height: 800 });
        await s.goto(`${origin}/studio`, { maxMs: 8000 });
        const studioAsks = (key, full = false) => `new Promise((resolve) => {
            const ws = new WebSocket(${JSON.stringify(origin.replace('http', 'ws'))} + '/ws/broadcast?role=broadcaster&streamId=7');
            const ss = { signalingWs: ws };
            const producer = { id: 'p1', closed: false };
            const state = { active: true, videoProducer: producer, transport: { connectionState: 'connected' }, resume: { transportId: 'ts', key: ${JSON.stringify(key)} } };
            _sfuProduceStates.set(7, state);
            window.__studioCalls = [];
            ws.onmessage = (e) => { const m = JSON.parse(e.data); if (m.type === 'welcome') {
                if (${full}) Object.defineProperty(ws, 'bufferedAmount', { value: 1e9 });
                const asked = _sfuTakeBackOnReconnect(7, ss);
                setTimeout(() => resolve({ asked, calls: window.__studioCalls.slice(), kept: _sfuProduceStates.get(7) === state }), 600);
            } else _resolveSfuMessage(7, m); };
        })`;
        fake.answer = true;
        assert.deepEqual(await s.evaluate(studioAsks('studio-one'), 5000), { asked: true, calls: [], kept: true }, 'kept: the studio goes on with its producers');
        assert.equal(heard.find((m) => m.type === 'sfu-resume').key, 'studio-one', 'the studio asks with its key');
        fake.answer = false;
        assert.deepEqual(await s.evaluate(studioAsks('studio-two'), 5000), { asked: true, calls: ['cleanup 7', 'produce 7 signaling-open'], kept: false },
            'not kept: the studio produces again');
        assert.deepEqual(await s.evaluate(studioAsks('studio-three', true), 5000), { asked: false, calls: [], kept: true },
            'the ask not sent: it says so, and its caller produces again (_bcSignalingOpened)');
        await s.close();
        console.log(`media-plane-take-back-chrome: the player and the studio take their transports back, or build again at once; a wake asks one of the two (a lost transport watched again ${wakeToWatch} ms after the wake)`);
    } finally {
        await browser.close();
        wss.close();
        server.close();
        fs.rmSync(tmp, { recursive: true, force: true });
    }
})().catch((err) => { console.error(err); process.exit(1); });
