'use strict';

/*
 * LIVE_MEDIA_PLANE (docs/media-plane.md): a stream goes on while Live restarts.
 *
 * A real WHIP publisher (headless Chrome, a canvas) and a real WHEP viewer (the same Chrome) on one agent stream,
 * against the media plane (server/media-plane/server.js) and a Live (test/helpers/media-plane-live.js: Live's
 * database, SFU, WHIP and WHEP code), both processes on this machine. Live is stopped (SIGTERM, a deploy) and started
 * again, then killed (SIGKILL, a crash) and started again: the publisher's connection never leaves 'connected', the
 * viewer's decoded frames keep rising with no gap over 500 ms, and the stream's state comes back (live, publishing,
 * one viewer; the publisher's and the viewer's DELETE still reach their sessions). The stream keeps its row (number,
 * start time). Step 2, the recorder: the recording's RTP reaches the test's Media with no gap over 500 ms, in the one
 * VOD it started in, and is finished once, at the publisher's DELETE. The same with the switch off is today's
 * behaviour: the picture and the recording stop and the publisher loses its session. A plane from before step 2
 * carries no PlainRTP: then the recorder makes no Media VOD for a WebRTC stream. Step 3, the restreams: a fake
 * destination (an RTMP ingest that takes only its key) gets the restream through both restarts from the same FFmpeg
 * (one process, the same pid), with no gap over 500 ms; the key is in nothing the plane prints or answers.
 */
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const dgram = require('node:dgram');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const harness = require('openvibe-shared/browser-harness');
const { fakeDestination, askPlane } = require('./helpers/media-plane-restream');
const mediasoup = require('mediasoup');

// The recorder on a media plane, without processes: a plane from before step 2 (no 'plain' in its hello) gets no
// recording; one that carries plain RTP does, Live's shutdown leaves that recording running, and the next Live takes
// the newest part that still sends back, finishes an older one and drops one that never began. Off: as today.
async function recorderUnderThePlane() {
    const recorder = require('../server/streaming/recorder');
    const sfu = require('../server/streaming/webrtc-sfu');
    const db = require('../server/db/database');
    const media = require('../server/media-client');
    const made = [], calls = [];
    const getStream = db.getStreamById, start = recorder._startRtpRecording, elsewhere = recorder._recordedElsewhere;
    const saved = { createVod: media.createVod, ingestRtpStop: media.ingestRtpStop, deleteVod: media.deleteVod };
    db.getStreamById = async (id) => ({ id, is_live: id === 13 ? 0 : 1, protocol: 'webrtc', user_id: 1, title: 'Fixture' });
    recorder._recordedElsewhere = async () => false;
    recorder._startRtpRecording = async (id) => { made.push(id); };
    media.createVod = async () => { made.push('vod'); return { id: 1 }; };
    media.ingestRtpStop = async (vod) => { calls.push(['stop', vod]); };
    media.deleteVod = async (vod) => { calls.push(['delete', vod]); };
    try {
        process.env.LIVE_MEDIA_PLANE = '1';
        sfu.worker = { attached: true, can: [] };
        await recorder.startRecording(9, 'webrtc', {}, { mode: 'vod' });
        assert.deepEqual(made, [], 'a plane without plain RTP: no recording is started');
        assert.ok(!recorder.activeRecordings.has(9));
        sfu.worker = { attached: true, can: ['plain'] };
        await recorder.startRecording(11, 'webrtc', {}, { mode: 'vod' });
        assert.deepEqual(made, [11], 'a plane with plain RTP: the recording starts');

        // Shutdown on the plane: a running part is left to the plane; one still starting is stopped as today.
        const running = { vodId: 'v1', type: 'rtp', webrtcState: { roomId: 'stream-11' }, mediaStartedAt: 1 };
        recorder.activeRecordings.set(11, running);
        recorder.activeRecordings.set(12, { vodId: 'v2', type: 'rtp', webrtcState: null });
        recorder.stopAll();
        assert.equal(recorder.activeRecordings.size, 0);
        assert.ok(!running._cancel, 'the plane\'s part is not stopped');
        await sleep(20);
        assert.deepEqual(calls, [['stop', 'v2']], 'only the part the plane does not carry is finished');
        calls.length = 0;

        // The next Live: stream 11 has an older part (paused at a roll), the new one, and a third that never began.
        // Its WHIP transport carries the camera (p1) and, later, a second video track (p2).
        const producer = (id) => ({ id, kind: 'video', closed: false, paused: false });
        const room = { producers: new Map([['p1', { producer: producer('p1'), peerId: 'pub', transportId: 'tw' }]]),
            transports: new Map([['pub-tw', { id: 'tw', closed: false, iceState: 'connected', dtlsState: 'connected' }]]), consumers: new Map() };
        sfu.rooms.set('stream-11', room);
        const plain = (id) => ({ id, closed: false, close() { this.closed = true; } });
        const consumer = (paused) => ({ producerId: 'p1', closed: false, paused });
        await recorder.adoptPlaneRecordings([
            { roomId: 'stream-11', transport: plain('t1'), consumer: consumer(true), streamId: 11, vodId: 'old', part: 1, kind: 'video', mediaStartedAt: 100 },
            { roomId: 'stream-11', transport: plain('t2'), consumer: consumer(false), streamId: 11, vodId: 'new', part: 2, kind: 'video', mediaStartedAt: 200, startedAt: 150 },
            { roomId: 'stream-11', transport: plain('t3'), consumer: consumer(true), streamId: 11, vodId: 'never', part: 3, kind: 'video', startedAt: 300 },
            { roomId: 'stream-13', transport: plain('t4'), consumer: consumer(false), streamId: 13, vodId: 'ended', part: 1, kind: 'video', mediaStartedAt: 50 },
        ]);
        const rec = recorder.activeRecordings.get(11);
        assert.equal(rec && rec.vodId, 'new', 'the newest part that sends goes on');
        assert.equal(rec.part, 2);
        assert.equal(rec.mediaStartedAt, 200, 'its footage keeps its time 0');
        assert.equal(rec.webrtcState.videoTransportId, 't2');
        assert.ok(recorder.canServerClip(11), 'a live clip can be cut from it again');
        assert.ok(sfu.producerEvidenceCurrent('stream-11', rec.sources.video), 'the carried camera reads as healthy');
        const replaced = [], queue = recorder._queueTrackReplacement;
        recorder._queueTrackReplacement = (...a) => replaced.push(a[3]);
        room.producers.set('p2', { producer: producer('p2'), peerId: 'pub', transportId: 'tw' });
        sfu.emit('producer-added', { roomId: 'stream-11', producerId: 'p2', kind: 'video' });
        recorder._queueTrackReplacement = queue;
        assert.deepEqual(replaced, [], 'a second track on the same transport starts no extra part');
        assert.ok(!recorder.activeRecordings.has(13), 'a stream that ended meanwhile keeps no recording');
        await sleep(20);
        const sorted = (list) => list.map((c) => c.join(' ')).sort();
        assert.deepEqual(sorted(calls), sorted([['stop', 'old'], ['stop', 'never'], ['delete', 'never'], ['stop', 'ended']]),
            'the older part is finished, the one that never began is dropped, the ended stream\'s is finished');
        recorder._stopWatching(rec);
        recorder.activeRecordings.clear();

        process.env.LIVE_MEDIA_PLANE = '';
        sfu.worker = null;
        await recorder.startRecording(10, 'webrtc', {}, { mode: 'vod' });
        assert.deepEqual(made, [11, 10], 'switch off: the recording starts as today');
        recorder.activeRecordings.clear();
    } finally {
        Object.assign(media, saved);
        Object.assign(db, { getStreamById: getStream });
        Object.assign(recorder, { _startRtpRecording: start, _recordedElsewhere: elsewhere });
        process.env.LIVE_MEDIA_PLANE = '';
        sfu.worker = null;
        sfu.rooms.clear();
    }
}

// The restreams on a media plane, without processes: the next Live takes back the FFmpeg that still sends, as a live
// session the boot's resume leaves alone; it stops the one whose destination was turned off and the one whose stream
// ended, closes a plain transport no FFmpeg reads, and handles one that ended while it was away by today's restart
// rules. Live's shutdown leaves the plane's run alone. Off, or on a plane without 'restream': no plane run.
async function restreamsUnderThePlane() {
    const restreams = require('../server/streaming/restream-manager');
    const sfu = require('../server/streaming/webrtc-sfu');
    const db = require('../server/db/database');
    const { RemoteProcess } = require('../server/media-plane/client');
    const saved = { getRestreamDestinationById: db.getRestreamDestinationById, getStreamById: db.getStreamById,
        clearRestreamDestinationCooldown: db.clearRestreamDestinationCooldown };
    const closePlain = sfu.closePlainConsumer;
    const asked = [], closedPlain = [];
    const plane = { attached: true, can: ['plain', 'restream'], objects: new Map(), spawn() {},
        async request(m, a) { asked.push(`${a.fn} ${a.id}`); return { result: null, self: null }; } };
    db.getRestreamDestinationById = async (id) => ({ id, platform: 'custom', enabled: id === 6 ? 0 : 1 });
    db.getStreamById = async (id) => ({ id, is_live: id === 22 ? 0 : 1 });
    db.clearRestreamDestinationCooldown = async () => {};
    sfu.closePlainConsumer = (roomId, id) => closedPlain.push(id);
    const proc = (id, destId, streamId, more = {}) => new RemoteProcess(plane, { t: 'process', id, pid: 4000 + destId, state: 'sending',
        startedAt: Date.now() - 60000, sendingAt: Date.now() - 59000, appData: { restream: { streamId, destId, videoProducerId: 'p1',
            videoTransportId: `v${destId}`, hasAudio: false } }, ...more });
    try {
        sfu.worker = plane;
        assert.equal(restreams._planeRestreams(), true);
        const plains = new Map(['v5', 'v6', 'v7', 'v8', 'orphan'].map((id) => [id, { roomId: 'stream-21' }]));
        await restreams.adoptPlaneRestreams([
            proc('a', 5, 21), proc('b', 6, 21), proc('c', 7, 22), proc('d', 8, 21, { state: 'ended', exitCode: 1 }),
        ], plains);
        const kept = restreams.sessions.get('21:5');
        assert.equal(kept && kept.status, 'live', 'the FFmpeg that sends is a live session again');
        assert.equal(kept.process.pid, 4005);
        assert.equal(kept.webrtcState.videoProducerId, 'p1', 'it knows its producer (the source check, a producer that goes away)');
        assert.ok(!restreams.sessions.has('21:6') && !restreams.sessions.has('22:7'));
        const failed = restreams.sessions.get('21:8');
        assert.equal(failed && failed.status, 'error', 'one that ended while Live was away is a failed run');
        assert.ok(failed.restartTimer, 'and is restarted by today\'s rules');
        assert.deepEqual(asked.sort(), ['close b', 'close c', 'close d'], 'turned off, stream ended, ended: closed in the plane; the live one is left');
        assert.deepEqual(closedPlain.sort(), ['orphan', 'v6', 'v7', 'v8'], 'the stopped and the failed runs\' plain transports are closed, and one no FFmpeg reads');
        const started = [];
        restreams._getDestinationsForStream = async () => [{ id: 5, platform: 'custom', enabled: 1, server_url: 'rtmp://127.0.0.1/app', stream_key: 'k' }];
        restreams.startRestream = async (streamId, dest) => { started.push(dest.id); };
        await restreams._resumeForStream(21, 1, { protocol: 'webrtc' }, { cancelled: false });
        delete restreams._getDestinationsForStream;   // back to the prototype's
        delete restreams.startRestream;
        assert.deepEqual(started, [], 'the boot\'s resume starts no second FFmpeg for the carried run');
        asked.length = 0;
        restreams.stopAll();
        assert.deepEqual(asked, [], 'Live\'s shutdown leaves the plane\'s run alone');
        assert.equal(restreams.sessions.size, 0);
        // The plane's connection drops for a moment and comes back (a new connection): the same run goes on through it.
        const plane2 = { ...plane, objects: new Map(), async request(m, a) { asked.push(`again ${a.fn} ${a.id}`); return { result: null, self: null }; } };
        await restreams.adoptPlaneRestreams([proc('f', 5, 21)], new Map([['v5', { roomId: 'stream-21' }]]));
        const same = restreams.sessions.get('21:5').process;
        same.closed = true;   // client.js _lost
        await restreams.adoptPlaneRestreams([new RemoteProcess(plane2, { t: 'process', id: 'f', pid: 4005, state: 'sending', appData: same.appData })],
            new Map([['v5', { roomId: 'stream-21' }]]));
        assert.equal(restreams.sessions.get('21:5').process, same, 'the same stand-in goes on');
        assert.equal(plane2.objects.get('f'), same, 'and hears the new connection\'s events');
        assert.equal(same.kill('SIGTERM'), true);
        assert.deepEqual(asked.filter((x) => x.startsWith('again')), ['again kill f'], 'and asks through it');
        restreams.stopAll();
        restreams.sessions.clear();
        asked.length = 0;
        // Stop pressed while the plane's connection was down for a moment: the run is stopped at the next attach.
        await restreams.adoptPlaneRestreams([proc('e', 5, 21)], new Map([['v5', { roomId: 'stream-21' }]]));
        restreams.sessions.get('21:5').process.closed = true;   // the connection dropped (client.js _lost)
        restreams.stopRestream(21, 5);
        asked.length = 0;
        await restreams.adoptPlaneRestreams([proc('e', 5, 21)], new Map([['v5', { roomId: 'stream-21' }]]));
        assert.deepEqual(asked, ['close e'], 'a run stopped while the plane was away is stopped at the attach');
        assert.ok(!restreams.sessions.has('21:5'));
        sfu.worker = { attached: true, can: ['plain'], spawn() {} };
        assert.equal(restreams._planeRestreams(), false, 'a step-2 plane runs no restream');
        sfu.worker = { pid: 1 };
        assert.equal(restreams._planeRestreams(), false, 'switch off (Live\'s own worker): today\'s path');
    } finally {
        Object.assign(db, saved);
        sfu.closePlainConsumer = closePlain;
        sfu.worker = null;
        restreams.stopAll();
    }
}

// OpenVibe.Media for the recorder: VODs, and an RTP ingest whose packets it counts with their arrival times.
async function fakeMedia() {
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
                return send({ videoPort: vod.socket.address().port });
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
        close() { for (const v of vods.values()) if (v.socket) v.socket.close(); server.close(); },
    };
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

async function scenario({ plane, tmp, browser, pageUrl, seed, vp8, ffmpeg }) {
    const port = await freePort();
    const mediaFake = await fakeMedia();
    const key = `live_${crypto.randomBytes(12).toString('hex')}`;
    const dest = ffmpeg ? await fakeDestination(key) : null;
    const origin = `http://127.0.0.1:${port}`;
    const env = {
        ...process.env, PORT: String(port), DATA_DIR: path.join(tmp, 'data'), INDEXNOW_KEY: '',
        MEDIASOUP_LISTEN_IP: '127.0.0.1', MEDIASOUP_ANNOUNCED_IP: '127.0.0.1', MEDIASOUP_MIN_PORT: '46100', MEDIASOUP_MAX_PORT: '46199',
        MEDIA_URL: mediaFake.url, VOD_AUDIO_WAIT_MS: '500', OV_OAUTH_CLIENT_SECRET: '', OV_NETWORK_URL: 'http://127.0.0.1:9', OV_NETWORK_INTERNAL_URL: 'http://127.0.0.1:9',
        LIVE_MEDIA_PLANE: plane ? '1' : '', LIVE_MEDIA_PLANE_SOCKET: path.join(tmp, 'plane.sock'),
        LIVE_MEDIA_PLANE_SECRET: crypto.randomBytes(32).toString('hex'),
    };
    const planeProc = plane ? await startPlane(env) : null;
    let live = startLive({ ...env, SEED: String(seed), ...(dest ? { DEST_URL: dest.url, DEST_KEY: key } : {}) }, 'first start');
    const lives = [live];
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
        for (let i = 0; i < 175 && mediaFake.report(0).packets < 60; i++) await sleep(200);
        const recording = mediaFake.report(Date.now() - 1000);
        assert.ok(recording.packets > 10 && recording.gap < 500 && recording.vods === 1, `the recording reaches Media before the restart: ${JSON.stringify(recording)}\n${live.log().slice(-4000)}`);
        // The restream (the WHIP ingest's resume) reaches the destination from one FFmpeg.
        for (let i = 0; dest && i < 200 && !(dest.report(Date.now() - 1000).chunks > 10); i++) await sleep(200);
        const was = await state();
        const restream = dest && { report: dest.report(Date.now() - 1000), pushers: dest.pushers(), sessions: was.restreams };
        if (dest) {
            assert.ok(restream.report.chunks > 10 && restream.report.gap < 500 && restream.report.connections === 1,
                `the restream reaches the destination before the restart: ${JSON.stringify(restream)}\n${live.log().slice(-4000)}`);
            assert.equal(restream.sessions.length, 1);
            assert.deepEqual(restream.pushers, [restream.sessions[0].pid], 'one FFmpeg, the session\'s');
        }
        assert.deepEqual({ ...was, stream: undefined, recording: undefined, restreams: undefined }, { state: 'live', live: true, sfuReady: true, publishing: true, viewers: 1, stream: undefined, recording: undefined, restreams: undefined });
        assert.equal(was.stream.rows, 1);

        const results = [];
        for (const signal of plane ? ['SIGTERM', 'SIGKILL'] : ['SIGTERM']) {
            const t0 = await page.evaluate('__now()');
            const t0ms = Date.now();
            await stopLive(live, signal);
            // While Live is down the plane still runs the restream, and says so without the key.
            const heard = plane && dest ? await askPlane(env) : null;
            await sleep(1000);   // Live is down
            live = startLive(env, `start after ${signal}`);
            lives.push(live);
            assert.equal((await live.ready).ready, true, live.log());
            await sleep(plane ? 2500 : 8000);
            results.push({ signal, report: await page.evaluate(`__report(${t0})`), recording: mediaFake.report(t0ms), state: await state(),
                dest: dest && { report: dest.report(t0ms), pushers: dest.pushers() }, heard: heard && {
                    hasKey: heard.raw.includes(key), hello: heard.hello,
                    processes: heard.list.filter((o) => o.t === 'process').map((o) => ({ pid: o.pid, state: o.state, args: o.args })),
                } });
        }
        const deleteWhep = await fetch(new URL(whep, origin), { method: 'DELETE' });
        const deleteWhip = await fetch(new URL(whip, origin), { method: 'DELETE', headers: { Authorization: `Bearer ${first.seeded.ticket}` } });
        for (let i = 0; i < 20 && plane && mediaFake.report(0).stops < 1; i++) await sleep(100);
        for (let i = 0; dest && i < 80 && dest.pushers().length; i++) await sleep(100);
        return { results, was, restream, deleteWhep: deleteWhep.status, deleteWhip: deleteWhip.status, after: await state(), media: mediaFake.report(0),
            pushersAfterEnd: dest ? dest.pushers() : [],
            keyIn: { plane: !!planeProc && planeProc.log().includes(key), live: lives.some((l) => l.log().includes(key)) } };
    } finally {
        mediaFake.close();
        if (dest) dest.close();
        await page.evaluate('__pub && __pub.close(); __view && __view.close()').catch(() => {});
        await page.close();
        await stopLive(live, 'SIGTERM');
        if (planeProc) await new Promise((resolve) => { planeProc.child.once('exit', resolve); planeProc.child.kill('SIGTERM'); });
    }
}

(async () => {
    await recorderUnderThePlane();
    await restreamsUnderThePlane();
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

        const ffmpeg = spawnSync('ffmpeg', ['-hide_banner', '-version'], { stdio: 'ignore' }).status === 0;
        if (!ffmpeg) console.log('media-plane-restart: restreams skipped (no ffmpeg)');
        const on = await scenario({ plane: true, tmp, browser, pageUrl, seed: 1, vp8, ffmpeg });
        for (const { signal, report, recording, state } of on.results) {
            assert.equal(report.pub, 'connected', `${signal}: the publisher's connection stays up: ${JSON.stringify(report)}`);
            assert.deepEqual(report.states.pub.map(([, s]) => s).filter((s) => s !== 'connecting' && s !== 'connected'), [], `${signal}: the publisher never left 'connected'`);
            assert.equal(report.view, 'connected', `${signal}: ${JSON.stringify(report)}`);
            assert.ok(report.frames > 60, `${signal}: frames keep being decoded: ${JSON.stringify(report)}`);
            assert.ok(report.gap <= 500, `${signal}: no gap over 500 ms in the picture: ${JSON.stringify(report)}`);
            assert.deepEqual({ ...state, stream: undefined, recording: undefined, restreams: undefined }, { state: 'live', live: true, sfuReady: true, publishing: true, viewers: 1, stream: undefined, recording: undefined, restreams: undefined }, `${signal}: the stream's state comes back`);
            assert.deepEqual(state.stream, on.was.stream, `${signal}: the stream keeps its row, number and start time (no new stream, no second go-live)`);
            assert.ok(recording.packets > 100 && recording.gap <= 500, `${signal}: the recording reaches Media with no gap over 500 ms: ${JSON.stringify(recording)}`);
            assert.equal(recording.vods, 1, `${signal}: no second VOD`);
            assert.equal(recording.stops, 0, `${signal}: the recording is not finished by the restart`);
            assert.equal(state.recording, on.was.recording, `${signal}: the restarted Live carries the same recording on`);
            console.log(`media-plane-restart: on, Live ${signal} + start: ${report.frames} frames, longest gap ${report.gap} ms, publisher ${report.pub}; recording ${recording.packets} packets, longest gap ${recording.gap} ms`);
            if (!on.restream) continue;
            const { dest, heard } = on.results.find((r) => r.signal === signal);
            const pid = on.restream.sessions[0].pid;
            assert.deepEqual(state.restreams.map((r) => [r.pid, r.status]), [[pid, 'live']], `${signal}: the restarted Live carries the same FFmpeg on, live`);
            assert.deepEqual(dest.pushers, [pid], `${signal}: exactly one FFmpeg for the destination, the same process`);
            assert.equal(dest.report.connections, 1, `${signal}: the destination never saw a second publisher`);
            assert.ok(dest.report.chunks > 30 && dest.report.gap <= 500, `${signal}: the restream reaches the destination with no gap over 500 ms: ${JSON.stringify(dest.report)}`);
            assert.ok(heard.hello.can.includes('restream'), `${signal}: the plane says it runs restreams`);
            assert.deepEqual(heard.processes, [{ pid, state: 'sending', args: undefined }], `${signal}: while Live is down the plane lists the FFmpeg, sending, without its arguments`);
            assert.equal(heard.hasKey, false, `${signal}: the key is not in the plane's hello or list`);
            console.log(`media-plane-restart: on, Live ${signal} + start: restream FFmpeg ${pid} carried on, ${dest.report.chunks} chunks, longest gap ${dest.report.gap} ms`);
        }
        if (on.restream) {
            assert.deepEqual(on.pushersAfterEnd, [], 'the stream ended: its FFmpeg is stopped in the plane');
            assert.deepEqual(on.keyIn, { plane: false, live: false }, 'the stream key is in no log line of the plane or of Live');
        }
        assert.equal(on.media.vods, 1, 'one VOD for the whole stream');
        assert.equal(on.media.stops, 1, 'the recording is finished once, when the stream ends');
        assert.equal(on.deleteWhep, 200, 'the viewer\'s DELETE reaches its session after the restarts');
        assert.equal(on.deleteWhip, 200, 'the publisher\'s DELETE reaches its session after the restarts');
        assert.equal(on.after.state, 'ended');

        const off = await scenario({ plane: false, tmp, browser, pageUrl, seed: 2, vp8, ffmpeg });
        const [{ report, recording, dest }] = off.results;
        assert.ok(report.gap > 500, `switch off: the picture stops, as today: ${JSON.stringify(report)}`);
        if (off.restream) {
            assert.ok(dest.report.gap > 500, `switch off: the restream stops, as today: ${JSON.stringify(dest.report)}`);
            assert.ok(!dest.pushers.includes(off.restream.sessions[0].pid), 'switch off: its FFmpeg ended with Live, as today');
        }
        assert.ok(recording.gap > 500, `switch off: the recording stops, as today: ${JSON.stringify(recording)}`);
        assert.notEqual(report.pub, 'connected', `switch off: the publisher loses its connection, as today: ${JSON.stringify(report)}`);
        assert.equal(off.deleteWhip, 404, 'switch off: the restarted Live has no session for the publisher');
        console.log(`media-plane-restart: off, Live SIGTERM + start: longest gap ${report.gap} ms, publisher ${report.pub} (today's behaviour)`);
    } finally {
        if (browser) await browser.close();
        server.close();
        fs.rmSync(tmp, { recursive: true, force: true });
    }
})().catch((err) => { console.error(err); process.exitCode = 1; });
