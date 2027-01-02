'use strict';
/*
 * What the media plane's process scenarios share (test/media-plane-restart.test.js, media-plane-away-drain.test.js,
 * media-plane-stills-restart.test.js, scripts/media-plane-rehearsal.js): a fake OpenVibe.Media, the publisher's and
 * viewer's page, the browser studio's and player's page, Live and the media plane started and stopped as child processes.
 */
const assert = require('node:assert/strict');
const dgram = require('node:dgram');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const path = require('node:path');
const { spawn } = require('node:child_process');

const REPO = path.resolve(__dirname, '..', '..');

// OpenVibe.Media for the recorder: VODs, and an RTP ingest whose video packets it counts with their arrival times. With
// `audio` it also gives a recording with sound a port for it (the rehearsal's publisher sends a tone).
async function fakeMedia({ audio = false } = {}) {
    const vods = new Map();   // id → { stops, deletes, at: [] }
    let next = 1;
    const server = http.createServer((req, res) => {
        let body = '';
        req.on('data', (d) => { body += d; });
        req.on('end', async () => {
            const send = (json) => { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(json)); };
            const m = /\/vods(?:\/(\d+))?(\/.*)?$/.exec(req.url.split('?')[0]);
            if (!m) return send({});
            if (!m[1] && req.method === 'POST') { const id = next++; vods.set(id, { stops: 0, deletes: 0, at: [], socket: null }); return send({ id }); }
            const vod = vods.get(Number(m[1]));
            if (!vod) return send({});
            if (m[2] === '/ingest/rtp/start') {
                vod.socket = dgram.createSocket('udp4');
                vod.socket.on('message', () => vod.at.push(Date.now()));
                await new Promise((resolve) => vod.socket.bind(0, '127.0.0.1', resolve));
                let audioPort;
                if (audio && /"audio"/.test(body)) {
                    vod.audio = dgram.createSocket('udp4');
                    await new Promise((resolve) => vod.audio.bind(0, '127.0.0.1', resolve));
                    audioPort = vod.audio.address().port;
                }
                return send({ videoPort: vod.socket.address().port, audioPort });
            }
            if (m[2] === '/ingest/rtp/stop') { vod.stops++; return send({ ok: true }); }
            if (m[2] === '/ingest') return send({ recording: true });
            if (!m[2] && req.method === 'DELETE') vod.deletes++;
            return send({});
        });
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    return {
        url: `http://127.0.0.1:${server.address().port}`, vods,
        // The longest time without a packet since t0 (Date.now()), and how many came.
        report(t0) {
            const all = [...vods.values()].flatMap((v) => v.at).filter((t) => t >= t0).sort((a, b) => a - b);
            let gap = all.length ? 0 : Infinity;
            for (let k = 1; k < all.length; k++) gap = Math.max(gap, all[k] - all[k - 1]);
            if (all.length) gap = Math.max(gap, Date.now() - all[all.length - 1]);
            return { packets: all.length, gap, vods: vods.size, stops: [...vods.values()].reduce((n, v) => n + v.stops, 0) };
        },
        close() { for (const v of vods.values()) for (const s of [v.socket, v.audio]) if (s) s.close(); server.close(); },
    };
}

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
window.__go = async (live, agentId, ticket, vp8, withAudio) => {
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
    if (withAudio) {   // a tone, for the speech capture (step 5)
        const ac = new AudioContext(); const tone = ac.createOscillator(); const out = ac.createMediaStreamDestination();
        tone.connect(out); tone.start();
        pub.addTransceiver(out.stream.getAudioTracks()[0], { direction: 'sendonly' });
    }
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

// Step 4: the browser studio and the site's player on /ws/broadcast, with Live's own mediasoup-client, as
// public/js/broadcast.js and public/js/stream-player.js speak to it: the studio produces a canvas, the player consumes
// it. A socket that closes opens again 300 ms later (while __b.hold it waits, so the test can try a wrong key first),
// and on the new socket's welcome each asks its transport back with its key (sfu-resume, sfu-viewer-resume). When the
// media plane dies under them (the rehearsal's third act), the studio produces again when the server says its transport
// is gone (sfu-produce-request with gone), and the player watches again when its source is unavailable or moved.
const BROADCAST_PAGE = `<!doctype html><meta charset="utf-8"><video id="v" muted autoplay playsinline></video><script type="module">
import * as ms from '/ms.js';
const Device = ms.Device || ms.default.Device;
const b = window.__b = { hold: false, samples: [], log: [], studio: { answers: [], base: 0, last: 0, again: [] }, player: { answers: [], base: 0, last: 0, again: [] } };
function socket(side, url, onWelcome) {
    const open = () => {
        const ws = new WebSocket(url);
        side.ws = ws; side.waits = []; side.sockets = (side.sockets || 0) + 1;
        const again = side.sockets > 1;
        ws.onmessage = (e) => {
            const m = JSON.parse(e.data);
            const at = side.waits.findIndex((w) => w.type === m.type);
            if (at >= 0) side.waits.splice(at, 1)[0].resolve(m);
            if (m.type === 'welcome') onWelcome(again).catch((err) => b.log.push(err.message));
            else if (side.onMessage) side.onMessage(m);
        };
        ws.onclose = () => {
            if (side.ws !== ws) return;
            const next = () => (b.hold ? setTimeout(next, 50) : open());
            setTimeout(next, 300);
        };
    };
    open();
}
const ask = (side, msg, type, ms = 10000) => new Promise((resolve, reject) => {
    const w = { type, resolve };
    side.waits.push(w);
    side.ws.send(JSON.stringify(msg));
    setTimeout(() => { const at = side.waits.indexOf(w); if (at >= 0) side.waits.splice(at, 1); reject(new Error('no ' + type)); }, ms);
});
const transportOf = (t) => ({ id: t.id, iceParameters: t.iceParameters, iceCandidates: t.iceCandidates, dtlsParameters: t.dtlsParameters, iceServers: [] });
window.__studio = async (base, streamId, token) => {
    const canvas = document.createElement('canvas'); canvas.width = 160; canvas.height = 120;
    const ctx = canvas.getContext('2d'); let i = 0;
    setInterval(() => { ctx.fillStyle = 'hsl(' + (i * 11 % 360) + ',80%,50%)'; ctx.fillRect(0, 0, 160, 120); i++; }, 33);
    const track = canvas.captureStream(30).getVideoTracks()[0];
    const s = b.studio;
    const produce = async () => {
        const caps = ask(s, { type: 'sfu-get-capabilities' }, 'sfu-capabilities');
        const made = ask(s, { type: 'sfu-create-transport' }, 'sfu-transport-created');
        const device = new Device({ handlerName: 'Chrome111' });
        await device.load({ routerRtpCapabilities: (await caps).rtpCapabilities });
        const t = await made;
        s.resume = t.resumeKey ? { transportId: t.id, key: t.resumeKey } : null;
        if (s.transport) { s.base += s.last; s.last = 0; try { s.transport.close(); } catch {} }
        const tr = s.transport = device.createSendTransport(transportOf(t));
        s.states = [];
        tr.on('connectionstatechange', (st) => s.states.push(st));
        tr.on('connect', ({ dtlsParameters }, cb, eb) => { ask(s, { type: 'sfu-connect-transport', transportId: tr.id, dtlsParameters }, 'sfu-transport-connected').then(() => cb(), eb); });
        tr.on('produce', ({ kind, rtpParameters }, cb, eb) => { ask(s, { type: 'sfu-produce', transportId: tr.id, kind, rtpParameters }, 'sfu-produced').then((m) => cb({ id: m.id }), eb); });
        s.producer = await tr.produce({ track, stopTracks: false });   // as broadcast.js: the camera outlives a transport
        return { producerId: s.producer.id, transportId: tr.id, resumable: !!s.resume };
    };
    // The plane died with its transport: produce again, on Live's own worker.
    s.onMessage = (m) => {
        if (m.type !== 'sfu-produce-request' || !m.gone || s.producing) return;
        s.producing = true;
        produce().then(() => s.again.push(performance.now()), (err) => b.log.push('produce again: ' + err.message)).finally(() => { s.producing = false; });
    };
    return new Promise((resolve, reject) => {
        setTimeout(() => reject(new Error('the studio did not go live: ' + b.log.join('; '))), 20000);
        socket(s, base + '/ws/broadcast?role=broadcaster&streamId=' + streamId + '&token=' + token, async (again) => {
            if (again) {
                if (!s.resume || s.transport.connectionState !== 'connected') return;
                s.answers.push((await ask(s, { type: 'sfu-resume', transportId: s.resume.transportId, key: s.resume.key }, 'sfu-resumed')).ok);
                return;
            }
            resolve(await produce());
        });
    });
};
window.__player = async (base, streamId) => {
    const p = b.player;
    const watch = async () => {
        let ready = null;
        for (let i = 0; i < 15 && !ready; i++) ready = await ask(p, { type: 'watch' }, 'sfu-viewer-ready', 1500).catch(() => null);
        if (!ready) throw new Error('no sfu-viewer-ready');
        const device = new Device({ handlerName: 'Chrome111' });
        await device.load({ routerRtpCapabilities: ready.rtpCapabilities });
        const t = await ask(p, { type: 'sfu-viewer-create-transport' }, 'sfu-viewer-transport-created');
        p.resume = t.resumeKey ? { transportId: t.id, key: t.resumeKey } : null;
        if (p.transport) { p.base += p.last; p.last = 0; try { p.transport.close(); } catch {} }
        const tr = p.transport = device.createRecvTransport(transportOf(t));
        tr.on('connect', ({ dtlsParameters }, cb, eb) => { ask(p, { type: 'sfu-viewer-connect-transport', transportId: tr.id, dtlsParameters }, 'sfu-viewer-transport-connected').then(() => cb(), eb); });
        const video = ready.producers.find((x) => x.kind === 'video');
        const c = await ask(p, { type: 'sfu-viewer-consume', transportId: tr.id, producerId: video.id, rtpCapabilities: device.rtpCapabilities }, 'sfu-viewer-consumed');
        p.consumer = await tr.consume({ id: c.id, producerId: c.producerId, kind: c.kind, rtpParameters: c.rtpParameters });
        document.getElementById('v').srcObject = new MediaStream([p.consumer.track]);
        return { consumerId: p.consumer.id, transportId: tr.id, resumable: !!p.resume };
    };
    // Its source went with the plane, or moved: watch again.
    p.onMessage = (m) => {
        if ((m.type !== 'sfu-source-unavailable' && m.type !== 'sfu-source-moved') || !p.consumer || p.watching) return;
        p.watching = true;
        watch().then(() => p.again.push(performance.now()), (err) => b.log.push('watch again: ' + err.message)).finally(() => { p.watching = false; });
    };
    return new Promise((resolve, reject) => {
        setTimeout(() => reject(new Error('the player did not play: ' + b.log.join('; '))), 30000);
        socket(p, base + '/ws/broadcast?role=viewer&streamId=' + streamId, async (again) => {
            if (again) {
                if (!p.resume || p.transport.connectionState !== 'connected') return;
                p.answers.push((await ask(p, { type: 'sfu-viewer-resume', transportId: p.resume.transportId, key: p.resume.key }, 'sfu-viewer-resumed')).ok);
                return;
            }
            p.watching = true;
            const first = await watch().finally(() => { p.watching = false; });
            // Frames decoded and sent, counted on across a new consumer or producer.
            setInterval(async () => {
                const c = p.consumer, sp = b.studio.producer;
                let frames = 0, sent = 0;
                try { for (const x of (await c.getStats()).values()) if (x.type === 'inbound-rtp') frames = x.framesDecoded || 0; } catch { /* closed */ }
                try { for (const x of (await sp.getStats()).values()) if (x.type === 'outbound-rtp') sent = Math.max(sent, x.framesSent || x.framesEncoded || 0); } catch { /* closed */ }
                if (c === p.consumer) p.last = Math.max(p.last, frames);
                if (sp === b.studio.producer) b.studio.last = Math.max(b.studio.last, sent);
                b.samples.push([performance.now(), p.base + p.last, b.studio.base + b.studio.last]);
            }, 40);
            resolve(first);
        });
    });
};
// The media server's ports a transport of the page uses (its remote ICE candidates).
window.__ports = async (side) => {
    const pc = b[side].transport && b[side].transport._handler && b[side].transport._handler._pc;
    const out = [];
    if (pc) for (const x of (await pc.getStats()).values()) if (x.type === 'remote-candidate') out.push(x.port);
    return out;
};
window.__now = () => performance.now();
// Since t0: the player's decoded frames and the studio's sent frames, each with its longest time without a new one.
window.__breport = (t0) => {
    const s = b.samples.filter(([t]) => t >= t0);
    const gapOf = (k) => {
        let gap = 0, last = s.length ? s[0][0] : 0;
        for (let n = 1; n < s.length; n++) if (s[n][k] > s[n - 1][k]) { gap = Math.max(gap, s[n][0] - last); last = s[n][0]; }
        return Math.round(s.length ? Math.max(gap, s[s.length - 1][0] - last) : Infinity);
    };
    return { frames: s.length ? s[s.length - 1][1] - s[0][1] : 0, gap: gapOf(1), sent: s.length ? s[s.length - 1][2] - s[0][2] : 0, sentGap: gapOf(2),
        studio: b.studio.transport.connectionState, studioStates: b.studio.states.slice(), player: b.player.transport.connectionState,
        producerId: b.studio.producer.id, consumerId: b.player.consumer.id, answers: { studio: b.studio.answers.slice(), player: b.player.answers.slice() },
        sockets: { studio: b.studio.sockets, player: b.player.sockets }, log: b.log.slice() };
};
</script>`;

// Live (media-plane-live.js) as a child: `ready` is its FIXTURE line. `cwd` and `nodeArgs` (before the file) are for
// scripts/media-plane-rehearsal.js, which also keeps the output in `logTo`.
function startLive(env, label, { cwd = REPO, nodeArgs = [], logTo = null } = {}) {
    const child = spawn(process.execPath, [...nodeArgs, path.join(__dirname, 'media-plane-live.js')], { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    if (logTo) for (const s of [child.stdout, child.stderr]) s.on('data', (d) => fs.appendFileSync(logTo, d));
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

// Both pages and Live's own mediasoup-client, on 127.0.0.1: the publisher's page at /, the studio's at /broadcast.
async function servePages() {
    const vendor = fs.readFileSync(path.join(REPO, 'public', 'js', 'vendor', 'mediasoup-client-3.18.7.min.js'));
    const server = http.createServer((req, res) => {
        if (req.url === '/ms.js') { res.setHeader('Content-Type', 'text/javascript'); return res.end(vendor); }
        res.setHeader('Content-Type', 'text/html');
        res.end(req.url === '/broadcast' ? BROADCAST_PAGE : PAGE);
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    return { url: `http://127.0.0.1:${server.address().port}/`, close: () => server.close() };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const freePort = () => new Promise((resolve) => {
    const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
});

// The media plane (server/media-plane/server.js) as a child, once it says it is ready.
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

// The Chrome that publishes and watches on 127.0.0.1, and the payload type a Live router gives VP8 (what the WHEP
// answer will carry).
const BROWSER_ARGS = ['--allow-loopback-in-peer-connection', '--disable-features=WebRtcHideLocalIpsWithMdns', '--autoplay-policy=no-user-gesture-required'];
async function vp8PayloadType() {
    const mediasoup = require('mediasoup');
    const worker = await mediasoup.createWorker({ logLevel: 'error' });
    try {
        const router = await worker.createRouter({ mediaCodecs: require('../../server/config').mediasoup.mediaCodecs });
        return router.rtpCapabilities.codecs.find((c) => c.mimeType === 'video/VP8').preferredPayloadType;
    } finally { worker.close(); }
}

module.exports = { fakeMedia, PAGE, BROWSER_ARGS, BROADCAST_PAGE, startLive, stopLive, startPlane, servePages, freePort, sleep, vp8PayloadType };
