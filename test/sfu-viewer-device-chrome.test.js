'use strict';

// Real vendored viewer, Chromium decoder, and a local VP8 mediasoup router. The only footage is a canvas fixture.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const harness = require('openvibe-shared/browser-harness');
const mediasoup = require('mediasoup');
const { WebSocketServer } = require('ws');

if (process.env.OV_SKIP_BROWSER === '1' || !harness.findChrome()) {
    console.log('sfu-viewer-device-chrome: skipped (no Chrome)');
    process.exit(0);
}
if (!fs.existsSync(mediasoup.workerBin)) {
    console.log('sfu-viewer-device-chrome: skipped (no mediasoup worker)');
    process.exit(0);
}

const vendor = '/js/vendor/mediasoup-client-3.18.7.min.js';
const viewer = '/js/stream-player.js';
const pageHtml = `<!doctype html><meta charset="utf-8"><video id="video-element" width="320" height="240" muted playsinline></video><script src="${viewer}"></script>`;
const publicDir = path.join(__dirname, '..', 'public');
const run = (headless) => `(async (expectFallback) => {
    const { Device } = await import(${JSON.stringify(vendor)});
    const tryAuto = () => {
        try { new Device(); return null; } catch (err) { return err.name; }
    };
    const autoError = tryAuto();
    if (autoError !== (expectFallback ? 'UnsupportedError' : null)) return JSON.stringify({ autoError, ua: navigator.userAgent });

    const ws = new WebSocket('ws://' + location.host);
    await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
    let seq = 0;
    const rpc = (type, extra = {}) => new Promise((resolve, reject) => {
        const call = ++seq;
        const receive = (event) => {
            const m = JSON.parse(event.data);
            if (m.call !== call) return;
            ws.removeEventListener('message', receive);
            if (m.error) reject(new Error(m.error)); else resolve(m);
        };
        ws.addEventListener('message', receive);
        ws.send(JSON.stringify({ type, call, ...extra }));
    });

    // Explicit publisher handler is fixture setup only. The viewer exercises automatic detection and fallback.
    const send = await rpc('fixture-send-transport');
    const sender = new Device({ handlerName: 'Chrome111' });
    await sender.load({ routerRtpCapabilities: send.rtpCapabilities });
    const sendTransport = sender.createSendTransport(send.transport);
    sendTransport.on('connect', ({ dtlsParameters }, done, fail) => rpc('fixture-connect-send', { dtlsParameters }).then(done, fail));
    sendTransport.on('produce', ({ kind, rtpParameters }, done, fail) => rpc('fixture-produce', { kind, rtpParameters }).then(done, fail));

    const canvas = document.createElement('canvas');
    canvas.width = 64; canvas.height = 48;
    const ctx = canvas.getContext('2d');
    let i = 0;
    const draw = () => {
        ctx.fillStyle = '#e52639'; ctx.fillRect(0, 0, 64, 48);
        ctx.fillStyle = '#22ff00'; ctx.fillRect(i++ % 60, 30, 4, 6);
    };
    draw();
    const drawing = setInterval(draw, 70);
    const track = canvas.captureStream(15).getVideoTracks()[0];

    const video = document.getElementById('video-element');
    const errors = [];
    // Only presenting errors is stubbed; handleSfuViewerReady emits the real signaling and consumes real RTP.
    showStreamError = (error) => errors.push(error);
    try {
        const producer = await sendTransport.produce({ track });
        player = { ws, watchSent: true };
        await handleSfuViewerReady({ rtpCapabilities: send.rtpCapabilities, producers: [{ id: producer.id, kind: 'video' }] },
            ws, video, () => {}, () => errors.push('unexpected re-watch'));
        const until = Date.now() + 5500;
        let decoded = 0;
        let candidate, presented = false;
        video.requestVideoFrameCallback(() => { presented = true; });
        while (!errors.length && Date.now() < until) {
            const stats = await player._sfuVideoReceiver?.getStats();
            for (const s of stats?.values() || []) {
                if (s.type === 'inbound-rtp') decoded = Math.max(decoded, s.framesDecoded || 0);
                if (s.type === 'transport' && s.selectedCandidatePairId) {
                    const pair = stats.get(s.selectedCandidatePairId);
                    const remote = stats.get(pair?.remoteCandidateId);
                    if (remote) candidate = { protocol: remote.protocol, address: remote.address || remote.ip };
                }
            }
            if (decoded > 0 && video.videoWidth && presented) break;
            await new Promise(r => setTimeout(r, 40));
        }
        return JSON.stringify({ autoError, ua: navigator.userAgent, handler: _mediasoupDevice?.handlerName,
            decoded, presented, width: video.videoWidth, height: video.videoHeight, candidate, errors,
            ...(decoded ? {} : { sendState: sendTransport.connectionState, recvState: player._sfuRecvTransport?.connectionState, remote: await rpc('fixture-status') }) });
    } finally {
        clearInterval(drawing); track.stop(); sendTransport.close();
        const receiving = player?._sfuRecvTransport;
        if (player) {
            clearTimeout(player._playRetryTimer); clearTimeout(player._sfuTransportConnectTimeout); clearTimeout(player._stallTimer);
            player._sfuRecvTransport = null;
        }
        receiving?.close();
        ws.close();
    }
})(${headless})`;

(async () => {
    const worker = await mediasoup.createWorker({ logLevel: 'error' });
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-sfu-viewer-'));
    let browser;
    const server = http.createServer((req, res) => {
        if (req.url === viewer || req.url === vendor) {
            res.setHeader('Content-Type', 'application/javascript');
            return res.end(fs.readFileSync(path.join(publicDir, req.url)));
        }
        if (req.url === '/') { res.setHeader('Content-Type', 'text/html'); return res.end(pageHtml); }
        res.writeHead(404).end();
    });
    const wss = new WebSocketServer({ server });
    const requests = [];
    try {
        const router = await worker.createRouter({ mediaCodecs: [{ kind: 'video', mimeType: 'video/VP8', clockRate: 90000 }] });
        const create = () => router.createWebRtcTransport({ listenInfos: [{ protocol: 'tcp', ip: '127.0.0.1' }], enableUdp: false, enableTcp: true, preferTcp: true });
        const params = ({ id, iceParameters, iceCandidates, dtlsParameters }) => ({ id, iceParameters, iceCandidates, dtlsParameters,
            iceServers: [{ urls: 'stun:127.0.0.1:9' }] });   // keep even STUN on loopback
        wss.on('connection', ws => {
            let sender, receiver, source;
            const send = (data) => { if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(data)); };
            ws.on('message', async data => {
                const q = JSON.parse(data);
                requests.push(q.type);
                try {
                    switch (q.type) {
                        case 'fixture-send-transport':
                            sender = await create();
                            return send({ call: q.call, transport: params(sender), rtpCapabilities: router.rtpCapabilities });
                        case 'fixture-connect-send':
                            await sender.connect({ dtlsParameters: q.dtlsParameters });
                            return send({ call: q.call });
                        case 'fixture-status':
                            return send({ call: q.call,
                                send: [sender.iceState, sender.dtlsState, Number((await sender.getStats())[0]?.rtpBytesReceived)],
                                recv: [receiver.iceState, receiver.dtlsState, Number((await receiver.getStats())[0]?.rtpBytesSent)],
                            });
                        case 'fixture-produce':
                            source = await sender.produce({ kind: q.kind, rtpParameters: q.rtpParameters });
                            return send({ call: q.call, id: source.id });
                        case 'sfu-viewer-create-transport':
                            receiver = await create();
                            return send({ type: 'sfu-viewer-transport-created', ...params(receiver) });
                        case 'sfu-viewer-connect-transport':
                            await receiver.connect({ dtlsParameters: q.dtlsParameters });
                            return send({ type: 'sfu-viewer-transport-connected' });
                        case 'sfu-viewer-consume': {
                            const c = await receiver.consume({ producerId: source.id, rtpCapabilities: q.rtpCapabilities, paused: false });
                            return send({ type: 'sfu-viewer-consumed', id: c.id, producerId: c.producerId, kind: c.kind, rtpParameters: c.rtpParameters });
                        }
                    }
                } catch (err) { send({ type: 'sfu-viewer-error', call: q.call, error: err.message }); }
            });
            ws.on('close', () => { sender?.close(); receiver?.close(); });
        });
        await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
        browser = await harness.launch({ tmpDir: tmp, args: ['--autoplay-policy=no-user-gesture-required', '--allow-loopback-in-peer-connection', '--disable-features=WebRtcHideLocalIpsWithMdns'] });
        for (const headless of [false, true]) {
            const before = requests.length;
            const page = await harness.openPage(browser, await browser.newContext(), { width: 390, height: 844 });
            // Client Hints are absent in this fixture. Normal Chrome is detectable; HeadlessChrome
            // has the same WebRTC features and footage but needs the explicit handler.
            const product = headless ? 'HeadlessChrome' : 'Chrome';
            await page.send('Network.setUserAgentOverride', { userAgent: `Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) ${product}/141.0.0.0 Safari/537.36` });
            await page.goto(`http://127.0.0.1:${server.address().port}/`, { maxMs: 5000 });
            const result = JSON.parse(await page.evaluate(run(headless)));
            assert.ok(result.ua.includes(` ${product}/`), JSON.stringify(result));
            assert.equal(result.autoError, headless ? 'UnsupportedError' : null, JSON.stringify(result));
            assert.deepEqual(result.errors, [], JSON.stringify(result));
            assert.equal(result.handler, 'Chrome111');
            assert.ok(result.decoded > 0 && result.presented, JSON.stringify(result));
            assert.deepEqual([result.width, result.height], [64, 48]);
            assert.deepEqual(result.candidate, { protocol: 'tcp', address: '127.0.0.1' });
            const viewerRequests = requests.slice(before);
            assert.equal(viewerRequests.filter(type => type === 'sfu-viewer-create-transport').length, 1, 'one server transport with or without fallback');
            assert.equal(viewerRequests.filter(type => type === 'sfu-viewer-consume').length, 1);
            assert.ok(!viewerRequests.includes('watch'), 'no reconnect loop');
            console.log(`sfu-viewer-device-chrome: ${product} ${result.decoded} decoded VP8 frame(s), one loopback TCP receiver`);
            await page.close();
        }
    } finally {
        if (browser) await browser.close();
        for (const ws of wss.clients) ws.terminate();
        wss.close();
        server.close();
        worker.close();
        fs.rmSync(tmp, { recursive: true, force: true });
    }
})().catch(err => { console.error(err); process.exitCode = 1; });
