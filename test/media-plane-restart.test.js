'use strict';

/*
 * LIVE_MEDIA_PLANE (docs/media-plane.md): a stream goes on while Live restarts.
 *
 * A real WHIP publisher (headless Chrome, a canvas) and a real WHEP viewer (the same Chrome) on one agent stream,
 * against the media plane (server/media-plane/server.js) and a Live (test/helpers/media-plane-live.js: Live's
 * database, SFU, WHIP and WHEP code), both processes on this machine. Live is stopped (SIGTERM, a deploy) and started
 * again, then killed (SIGKILL, a crash) and started again: the publisher's connection never leaves 'connected', the
 * viewer's decoded frames keep rising with no gap over 500 ms, and the stream's state comes back (live, publishing,
 * one viewer; the publisher's and the viewer's DELETE still reach their sessions). The same with the switch off is
 * today's behaviour: the picture stops and the publisher loses its session. With the switch on, the recorder makes
 * no Media VOD for a WebRTC stream (the plane has no PlainRTP yet).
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
const mediasoup = require('mediasoup');

// With the switch on, a WebRTC stream gets no Media recording: the plane carries no PlainRTP yet, and a VOD made
// then would get nothing. Off, the recorder starts as today.
async function recorderUnderThePlane() {
    const recorder = require('../server/streaming/recorder');
    const db = require('../server/db/database');
    const media = require('../server/media-client');
    const made = [];
    db.getStreamById = async (id) => ({ id, is_live: 1, protocol: 'webrtc', user_id: 1, title: 'Fixture' });
    recorder._recordedElsewhere = async () => false;
    recorder._startRtpRecording = async (id) => { made.push(id); };
    media.createVod = async () => { made.push('vod'); return { id: 1 }; };
    process.env.LIVE_MEDIA_PLANE = '1';
    await recorder.startRecording(9, 'webrtc', {}, { mode: 'vod' });
    assert.deepEqual(made, [], 'switch on: no recording is started');
    assert.ok(!recorder.activeRecordings.has(9));
    process.env.LIVE_MEDIA_PLANE = '';
    await recorder.startRecording(10, 'webrtc', {}, { mode: 'vod' });
    assert.deepEqual(made, [10], 'switch off: the recording starts as today');
    recorder.activeRecordings.clear();
}

const REPO = path.resolve(__dirname, '..');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const freePort = () => new Promise((resolve) => {
    const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
});

// The streamer's machine and the viewer's: a page that publishes a canvas over WHIP and watches it over WHEP.
const PAGE = `<!doctype html><meta charset="utf-8"><script>
// Today's WHEP answers on the router's payload types (mediasoup consumers send on them), not the viewer's: a browser
// whose offer numbers VP8 otherwise decodes nothing (docs/media-plane.md, NEXT). This viewer numbers its offer the
// router's way; every byte of its media still goes through the plane and Chrome's own decoder.
const renumber = (sdp, codec, want) => {
    const lines = sdp.split(/\\r?\\n/);
    const rtpmap = lines.find((l) => l.startsWith('a=rtpmap:') && l.includes(' ' + codec + '/'));
    const have = rtpmap && rtpmap.slice(9, rtpmap.indexOf(' '));
    if (!have || have === String(want)) return sdp;
    const swap = (pt) => (pt === have ? String(want) : pt === String(want) ? have : pt);
    return lines.map((line) => {
        if (line.startsWith('m=video ')) { const f = line.split(' '); return [...f.slice(0, 3), ...f.slice(3).map(swap)].join(' '); }
        return line.replace(/^(a=(?:rtpmap|fmtp|rtcp-fb):)(\\d+)/, (m, a, pt) => a + swap(pt)).replace(/apt=(\\d+)/, (m, pt) => 'apt=' + swap(pt));
    }).join('\\r\\n');
};
window.__go = async (live, agentId, ticket, vp8) => {
    const canvas = document.createElement('canvas'); canvas.width = 160; canvas.height = 120;
    const ctx = canvas.getContext('2d'); let i = 0;
    setInterval(() => { ctx.fillStyle = 'hsl(' + (i * 7 % 360) + ',80%,50%)'; ctx.fillRect(0, 0, 160, 120);
        ctx.fillStyle = '#fff'; ctx.fillRect(i % 150, 50, 10, 20); i++; }, 33);
    const track = canvas.captureStream(30).getVideoTracks()[0];
    const states = window.__states = { pub: [], view: [] };
    const connected = (pc) => new Promise((resolve, reject) => {
        const t = setTimeout(() => reject(new Error('not connected: ' + pc.connectionState)), 15000);
        const check = () => { if (pc.connectionState === 'connected') { clearTimeout(t); resolve(); } };
        pc.addEventListener('connectionstatechange', check); check();
    });
    const negotiate = async (pc, url, headers, munge = (sdp) => sdp) => {
        const offer = await pc.createOffer();
        await pc.setLocalDescription({ type: 'offer', sdp: munge(offer.sdp) });
        const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/sdp', ...headers }, body: pc.localDescription.sdp });
        if (r.status !== 201) throw new Error(url + ' ' + r.status + ' ' + (await r.text()));
        const location = r.headers.get('Location');
        await pc.setRemoteDescription({ type: 'answer', sdp: await r.text() });
        return location;
    };
    const pub = window.__pub = new RTCPeerConnection();
    pub.onconnectionstatechange = () => states.pub.push([performance.now(), pub.connectionState]);
    pub.addTransceiver(track, { direction: 'sendonly' });
    const whip = await negotiate(pub, live + '/whip/agent/' + agentId, { Authorization: 'Bearer ' + ticket });
    await connected(pub);
    const view = window.__view = new RTCPeerConnection();
    view.onconnectionstatechange = () => states.view.push([performance.now(), view.connectionState]);
    view.addTransceiver('video', { direction: 'recvonly' });
    const whep = await negotiate(view, live + '/whep/agent/' + agentId, {}, (sdp) => renumber(sdp, 'VP8', vp8));
    await connected(view);
    const samples = window.__samples = [];
    setInterval(async () => {
        let frames = 0;
        for (const s of (await view.getStats()).values()) if (s.type === 'inbound-rtp' && s.kind === 'video') frames = s.framesDecoded || 0;
        samples.push([performance.now(), frames]);
    }, 40);
    return { whip, whep };
};
// Frames decoded and the longest time without a new one, since t0 (performance.now()).
window.__report = (t0) => {
    const s = window.__samples.filter(([t]) => t >= t0);
    let gap = 0, last = s.length ? s[0][0] : 0;
    for (let k = 1; k < s.length; k++) if (s[k][1] > s[k - 1][1]) { gap = Math.max(gap, s[k][0] - last); last = s[k][0]; }
    if (s.length) gap = Math.max(gap, s[s.length - 1][0] - last);
    return { frames: s.length ? s[s.length - 1][1] - s[0][1] : 0, gap: Math.round(gap), samples: s.length,
        pub: window.__pub.connectionState, view: window.__view.connectionState, states: window.__states };
};
window.__now = () => performance.now();
window.__debug = async () => {
    const pick = async (pc) => [...(await pc.getStats()).values()].filter((s) => /rtp|transport/.test(s.type)).map((s) => ({ type: s.type, kind: s.kind, bytesSent: s.bytesSent, bytesReceived: s.bytesReceived, packetsReceived: s.packetsReceived, framesDecoded: s.framesDecoded, framesEncoded: s.framesEncoded, keyFramesDecoded: s.keyFramesDecoded, pliCount: s.pliCount, firCount: s.firCount, codecId: s.codecId }));
    return JSON.stringify({ pub: await pick(window.__pub), view: await pick(window.__view) });
};
</script>`;

function startLive(env, label) {
    const child = spawn(process.execPath, [path.join(__dirname, 'helpers', 'media-plane-live.js')], { cwd: REPO, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    const ready = new Promise((resolve, reject) => {
        const t = setTimeout(() => reject(new Error(`${label}: Live did not start\n${out.slice(-3000)}`)), 60000);
        child.stdout.on('data', (d) => {
            out += d;
            const m = /FIXTURE (\{.*\})/.exec(out);
            if (m) { clearTimeout(t); resolve(JSON.parse(m[1])); }
        });
        child.stderr.on('data', (d) => { out += d; });
        child.once('exit', (code) => { clearTimeout(t); reject(new Error(`${label}: Live exited ${code}\n${out.slice(-3000)}`)); });
    });
    ready.catch(() => {});
    return { child, ready, log: () => out };
}

function stopLive(live, signal) {
    return new Promise((resolve) => {
        if (live.child.exitCode !== null) return resolve();
        live.child.once('exit', resolve);
        live.child.kill(signal);
    });
}

async function startPlane(env) {
    const child = spawn(process.execPath, [path.join(REPO, 'server', 'media-plane', 'server.js')], { cwd: REPO, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { out += d; });
    for (let i = 0; i < 200 && !/ready on/.test(out); i++) await sleep(50);
    assert.match(out, /ready on/, `the media plane did not start\n${out}`);
    // The socket answers nobody without the secret, and nothing before the hello.
    for (const first of [{ id: 0, m: 'hello', a: { secret: 'x'.repeat(64), protocol: 1 } }, { id: 1, m: 'state', a: {} }]) {
        const answer = await new Promise((resolve) => {
            const s = net.createConnection(env.LIVE_MEDIA_PLANE_SOCKET);
            let got = '';
            s.on('data', (d) => { got += d; });
            s.on('close', () => resolve(got));
            s.on('connect', () => s.write(JSON.stringify(first) + '\n'));
        });
        assert.equal(answer, '', `the media plane refuses ${first.m} without the secret`);
    }
    assert.equal(fs.statSync(env.LIVE_MEDIA_PLANE_SOCKET).mode & 0o777, 0o600, 'the socket is the service user\'s alone');
    return { child, log: () => out };
}

async function scenario({ plane, tmp, browser, pageUrl, seed, vp8 }) {
    const port = await freePort();
    const origin = `http://127.0.0.1:${port}`;
    const env = {
        ...process.env, PORT: String(port), DATA_DIR: path.join(tmp, 'data'), INDEXNOW_KEY: '',
        MEDIASOUP_LISTEN_IP: '127.0.0.1', MEDIASOUP_ANNOUNCED_IP: '127.0.0.1', MEDIASOUP_MIN_PORT: '46100', MEDIASOUP_MAX_PORT: '46199',
        MEDIA_URL: 'http://127.0.0.1:9', OV_NETWORK_URL: 'http://127.0.0.1:9', OV_NETWORK_INTERNAL_URL: 'http://127.0.0.1:9',
        LIVE_MEDIA_PLANE: plane ? '1' : '', LIVE_MEDIA_PLANE_SOCKET: path.join(tmp, 'plane.sock'),
        LIVE_MEDIA_PLANE_SECRET: crypto.randomBytes(32).toString('hex'),
    };
    const planeProc = plane ? await startPlane(env) : null;
    let live = startLive({ ...env, SEED: String(seed) }, 'first start');
    const page = await harness.openPage(browser, await browser.newContext());
    const state = async () => (await fetch(`${origin}/fixture/state/${agentId}`)).json();
    let agentId;
    try {
        const first = await live.ready;
        assert.equal(first.ready, true, live.log());
        agentId = first.seeded.agentId;
        await page.goto(pageUrl, { maxMs: 5000 });
        const { whip, whep } = await page.evaluate(`__go(${JSON.stringify(origin)}, ${JSON.stringify(agentId)}, ${JSON.stringify(first.seeded.ticket)}, ${vp8})`, 40000);
        await sleep(1500);
        const before = await page.evaluate('__report(__now() - 1000)');
        assert.ok(before.frames > 10 && before.gap < 500, `the picture plays before the restart: ${JSON.stringify(before)} ${await page.evaluate('__debug()')}\n${live.log().slice(-4000)}`);
        assert.deepEqual(await state(), { state: 'live', live: true, sfuReady: true, publishing: true, viewers: 1 });

        const results = [];
        for (const signal of plane ? ['SIGTERM', 'SIGKILL'] : ['SIGTERM']) {
            const t0 = await page.evaluate('__now()');
            await stopLive(live, signal);
            await sleep(1000);   // Live is down
            live = startLive(env, `start after ${signal}`);
            assert.equal((await live.ready).ready, true, live.log());
            await sleep(plane ? 2500 : 8000);
            results.push({ signal, report: await page.evaluate(`__report(${t0})`), state: await state() });
        }
        const deleteWhep = await fetch(new URL(whep, origin), { method: 'DELETE' });
        const deleteWhip = await fetch(new URL(whip, origin), { method: 'DELETE', headers: { Authorization: `Bearer ${first.seeded.ticket}` } });
        return { results, deleteWhep: deleteWhep.status, deleteWhip: deleteWhip.status, after: await state() };
    } finally {
        await page.evaluate('__pub && __pub.close(); __view && __view.close()').catch(() => {});
        await page.close();
        await stopLive(live, 'SIGTERM');
        if (planeProc) await new Promise((resolve) => { planeProc.child.once('exit', resolve); planeProc.child.kill('SIGTERM'); });
    }
}

(async () => {
    await recorderUnderThePlane();
    if (process.env.OV_SKIP_BROWSER === '1' || !harness.findChrome()) return console.log('media-plane-restart: skipped (no Chrome)');
    if (!fs.existsSync(mediasoup.workerBin)) return console.log('media-plane-restart: skipped (no mediasoup worker)');
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-plane-'));
    const server = http.createServer((req, res) => { res.setHeader('Content-Type', 'text/html'); res.end(PAGE); });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const pageUrl = `http://127.0.0.1:${server.address().port}/`;
    let browser;
    try {
        browser = await harness.launch({ tmpDir: tmp, args: ['--allow-loopback-in-peer-connection', '--disable-features=WebRtcHideLocalIpsWithMdns'] });

        // The payload type a Live router gives VP8 (what the WHEP answer will carry).
        const worker = await mediasoup.createWorker({ logLevel: 'error' });
        const router = await worker.createRouter({ mediaCodecs: require('../server/config').mediasoup.mediaCodecs });
        const vp8 = router.rtpCapabilities.codecs.find((c) => c.mimeType === 'video/VP8').preferredPayloadType;
        worker.close();

        const on = await scenario({ plane: true, tmp, browser, pageUrl, seed: 1, vp8 });
        for (const { signal, report, state } of on.results) {
            assert.equal(report.pub, 'connected', `${signal}: the publisher's connection stays up: ${JSON.stringify(report)}`);
            assert.deepEqual(report.states.pub.map(([, s]) => s).filter((s) => s !== 'connecting' && s !== 'connected'), [], `${signal}: the publisher never left 'connected'`);
            assert.equal(report.view, 'connected', `${signal}: ${JSON.stringify(report)}`);
            assert.ok(report.frames > 60, `${signal}: frames keep being decoded: ${JSON.stringify(report)}`);
            assert.ok(report.gap <= 500, `${signal}: no gap over 500 ms in the picture: ${JSON.stringify(report)}`);
            assert.deepEqual(state, { state: 'live', live: true, sfuReady: true, publishing: true, viewers: 1 }, `${signal}: the stream's state comes back`);
            console.log(`media-plane-restart: on, Live ${signal} + start: ${report.frames} frames, longest gap ${report.gap} ms, publisher ${report.pub}`);
        }
        assert.equal(on.deleteWhep, 200, 'the viewer\'s DELETE reaches its session after the restarts');
        assert.equal(on.deleteWhip, 200, 'the publisher\'s DELETE reaches its session after the restarts');
        assert.equal(on.after.state, 'ended');

        const off = await scenario({ plane: false, tmp, browser, pageUrl, seed: 2, vp8 });
        const [{ report }] = off.results;
        assert.ok(report.gap > 500, `switch off: the picture stops, as today: ${JSON.stringify(report)}`);
        assert.notEqual(report.pub, 'connected', `switch off: the publisher loses its connection, as today: ${JSON.stringify(report)}`);
        assert.equal(off.deleteWhip, 404, 'switch off: the restarted Live has no session for the publisher');
        console.log(`media-plane-restart: off, Live SIGTERM + start: longest gap ${report.gap} ms, publisher ${report.pub} (today's behaviour)`);
    } finally {
        if (browser) await browser.close();
        server.close();
        fs.rmSync(tmp, { recursive: true, force: true });
    }
})().catch((err) => { console.error(err); process.exitCode = 1; });
