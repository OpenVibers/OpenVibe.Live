'use strict';
/*
 * A fake RobotStreamer for the media plane's passthrough tests (test/media-plane-rs-relay.test.js,
 * test/media-plane-restart.test.js), on 127.0.0.1 only: no test ever opens a connection to RobotStreamer.
 *
 * Its API answers robot_page_load over plain HTTP (the relay goes there under NODE_ENV=test with RS_API_TEST_ORIGIN),
 * and its SFU is a real mediasoup router behind a protoo socket on a self-signed wss:// (the test's only root: RS_TLS_TEST_CA). It notes
 * every token it is handed, every socket and producer, and when RTP reaches the producers. `refuse(token)` makes the
 * API answer 401 to that token; `drop()` closes every open socket, as RobotStreamer closing on us would.
 */
const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const mediasoup = require('mediasoup');
const WebSocket = require('ws');

async function fakeRobotStreamer(tmp, { minPort = 46300, maxPort = 46399 } = {}) {
    const dir = fs.mkdtempSync(path.join(tmp, 'rs-'));
    const tls = spawnSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'key.pem', '-out', 'cert.pem',
        '-days', '1', '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1'], { cwd: dir, encoding: 'utf8' });
    if (tls.status !== 0) throw new Error(`openssl: ${tls.stderr}`);
    // The line to the video server is checked (server/integrations/rs-tls.js): this certificate is the test's only root.
    process.env.RS_TLS_TEST_CA = path.join(dir, 'cert.pem');
    const worker = await mediasoup.createWorker({ logLevel: 'error', rtcMinPort: minPort, rtcMaxPort: maxPort });
    const router = await worker.createRouter({ mediaCodecs: require('../../server/config').mediasoup.mediaCodecs });
    const tokens = [], refused = new Set(), sockets = new Set(), producers = [], at = [];
    let connections = 0;

    const sfu = https.createServer({ key: fs.readFileSync(path.join(dir, 'key.pem')), cert: fs.readFileSync(path.join(dir, 'cert.pem')) });
    const wss = new WebSocket.Server({ server: sfu, handleProtocols: (protocols) => (protocols.has('protoo') ? 'protoo' : false) });
    wss.on('connection', (ws) => {
        connections++;
        sockets.add(ws);
        const transports = new Map();
        ws.on('close', () => { sockets.delete(ws); for (const t of transports.values()) t.close(); });
        ws.on('message', async (raw) => {
            const msg = JSON.parse(String(raw));
            if (!msg.request) return;
            const answer = (data) => ws.readyState === WebSocket.OPEN && ws.send(JSON.stringify({ response: true, id: msg.id, ok: true, data }));
            const fail = (err) => ws.readyState === WebSocket.OPEN && ws.send(JSON.stringify({ response: true, id: msg.id, ok: false, errorReason: err.message }));
            try {
                const d = msg.data || {};
                if (msg.method === 'getRouterRtpCapabilities') return answer(router.rtpCapabilities);
                if (msg.method === 'createWebRtcTransport') {
                    tokens.push(d.streamkey);
                    const t = await router.createWebRtcTransport({ listenIps: [{ ip: '127.0.0.1' }], enableUdp: true, enableTcp: false });
                    transports.set(t.id, t);
                    return answer({ id: t.id, iceParameters: t.iceParameters, iceCandidates: t.iceCandidates, dtlsParameters: t.dtlsParameters });
                }
                if (msg.method === 'connectWebRtcTransport') { await transports.get(d.transportId).connect({ dtlsParameters: d.dtlsParameters }); return answer({}); }
                if (msg.method === 'join') { tokens.push(d.token); return answer({}); }
                if (msg.method === 'produce') {
                    const p = await transports.get(d.transportId).produce({ kind: d.kind, rtpParameters: d.rtpParameters });
                    producers.push({ id: p.id, kind: p.kind, producer: p });
                    await p.enableTraceEvent(['rtp']);
                    p.on('trace', () => { if (p.kind === 'video') at.push(Date.now()); });
                    return answer({ id: p.id });
                }
                return answer({});
            } catch (err) { return fail(err); }
        });
    });
    await new Promise((resolve) => sfu.listen(0, '127.0.0.1', resolve));

    const api = http.createServer((req, res) => {
        let body = '';
        req.on('data', (d) => { body += d; });
        req.on('end', () => {
            let token = null;
            try { token = JSON.parse(body).token; } catch { /* none */ }
            tokens.push(token);
            // As an API may: the refusal names what it refused (the relay must keep it out of its error text).
            if (refused.has(token)) { res.statusCode = 401; return res.end(JSON.stringify({ error: `bad token ${token}` })); }
            res.setHeader('Content-Type', 'application/json');
            res.end(JSON.stringify({ rtc_sfu: { host: '127.0.0.1', port: sfu.address().port } }));
        });
    });
    await new Promise((resolve) => api.listen(0, '127.0.0.1', resolve));

    return {
        origin: `http://127.0.0.1:${api.address().port}`,
        sfuPort: sfu.address().port,   // its protoo socket (the API names it)
        tokens,
        refuse(token) { refused.add(token); },
        drop() { for (const ws of sockets) ws.terminate(); },
        // Since t0 (Date.now()): video packets that reached RobotStreamer, the longest time without one, the sockets
        // opened over the whole run and open now, and the video producers still open.
        report(t0) {
            const all = at.filter((t) => t >= t0);
            let gap = all.length ? Date.now() - all[all.length - 1] : Infinity;
            for (let k = 1; k < all.length; k++) gap = Math.max(gap, all[k] - all[k - 1]);
            return { packets: all.length, gap, connections, open: sockets.size,
                producers: producers.filter((p) => p.kind === 'video' && !p.producer.closed).map((p) => p.id) };
        },
        async close() {
            for (const ws of sockets) ws.terminate();
            wss.close(); sfu.close(); api.close();
            worker.close();
            fs.rmSync(dir, { recursive: true, force: true });
        },
    };
}

module.exports = { fakeRobotStreamer };
