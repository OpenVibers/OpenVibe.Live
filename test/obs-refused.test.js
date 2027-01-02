'use strict';

// When OBS sends a picture Live cannot take, the streamer reads why (server/streaming/obs-refused.js; OpenRestream
// docs/rtmp-door.md "Video Live cannot take"). With Live's real RTMP server and real ffmpeg files:
//   - what Live takes, end to end: node-media-server passes HEVC and AV1 on as FLV codec 12 and 13 (a bare server
//     shows it), and flv.js, every viewer's player, plays codec 7 only (ffmpeg 6.1 cannot read them either, ffmpeg 8 on
//     the server reads HEVC: a recording nobody could watch live); H.264
//     publishes on Live and its FLV decodes. So the rtmp-key answer says video ["avc"];
//   - Live's own server refuses HEVC (a slot's key) and AV1 (the account key) at once: OBS's log has the words, no
//     stream is left live, and the streamer's Go live, studio card and dashboard read the sentence;
//   - POST /internal/openre/rtmp-door/refused: OpenRestream's token only, 404 with the door off, plain words of at most
//     400 characters; only the owner reads it (not another account, not an anon, not the live-events feed); gone when
//     a stream of that slot runs, and after 10 minutes.

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const net = require('net');
const crypto = require('crypto');
const { spawn, spawnSync } = require('child_process');
const { serviceAuth } = require('openvibe-contracts');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-obs-refused-'));
const keys = crypto.generateKeyPairSync('rsa', { modulusLength: 2048, publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
fs.writeFileSync(path.join(tmp, 'network.pem'), keys.publicKey);
process.env.OV_NETWORK_PUBLIC_KEY = path.join(tmp, 'network.pem');
process.env.OV_NETWORK_URL = 'https://openvibe.network';
process.env.NODE_ENV = 'test';
delete process.env.OPENRE_URL;
const logs = [];
const quiet = console.log;
console.log = (...a) => logs.push(a.join(' '));
console.warn = (...a) => logs.push(a.join(' '));
console.error = (...a) => logs.push(a.join(' '));

const now = () => Math.floor(Date.now() / 1000);
let jti = 0;
const token = (cap, sub) => serviceAuth.signServiceToken({ iss: 'https://openvibe.network', sub, actor_type: 'service', aud: ['openvibe.live'],
    cap, iat: now(), exp: now() + 300, jti: `tok_refused_${++jti}` }, keys.privateKey);
const OPENRE = token(['live.openre.feed.write'], 'svc:openre');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, what, ms = 20000) {
    for (const until = Date.now() + ms; ;) {
        const v = await fn();
        if (v) return v;
        if (Date.now() > until) throw new Error(`timed out waiting for ${what}`);
        await sleep(50);
    }
}
const free = (port) => new Promise((resolve) => {
    const s = net.createServer().once('error', () => resolve(false)).listen(port, '0.0.0.0', () => s.close(() => resolve(true)));
});

// OBS: a small test picture in one codec, one thread, as ffmpeg 6.1 writes it (enhanced RTMP for HEVC and AV1).
const ENCODERS = {
    avc: ['-c:v', 'libx264', '-preset', 'ultrafast', '-tune', 'zerolatency'],
    hevc: ['-c:v', 'libx265', '-preset', 'ultrafast', '-tune', 'zerolatency', '-x265-params', 'log-level=error:pools=1:frame-threads=1'],
    av1: ['-c:v', 'libsvtav1', '-preset', '12', '-svtav1-params', 'lp=1:pred-struct=1'],
};
function obs(codec, url, seconds = 20) {
    const child = spawn('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-re', '-f', 'lavfi', '-i', 'testsrc=size=160x90:rate=10', '-t', String(seconds),
        ...ENCODERS[codec], '-g', '10', '-pix_fmt', 'yuv420p', '-threads', '1', '-f', 'flv', url], { stdio: ['ignore', 'ignore', 'pipe'] });
    const out = { child, log: '', t0: Date.now(), exited: null };
    child.stderr.on('data', (d) => { out.log += d; });
    out.done = new Promise((r) => child.on('exit', (code) => { out.exited = Date.now(); r(code); }));
    return out;
}

// What a viewer's player and the recorder read: the FLV of a key for `ms`, as a file, with the codec ids of its video tags.
function flv(port, key, ms = 2500) {
    return new Promise((resolve) => {
        const bufs = [];
        const req = http.get(`http://127.0.0.1:${port}/live/${key}.flv`, (res) => res.on('data', (d) => bufs.push(d)).on('error', () => {}));
        req.on('error', () => {});
        setTimeout(() => {
            req.destroy();
            const b = Buffer.concat(bufs);
            const ids = new Set();
            for (let o = 13; o + 12 <= b.length; o += 15 + b.readUIntBE(o + 1, 3)) if (b[o] === 9) ids.add(b[o + 11] & 0x0f);
            const file = path.join(tmp, `${key}.flv`);
            fs.writeFileSync(file, b);
            const probe = spawnSync('ffprobe', ['-v', 'error', '-select_streams', 'v', '-show_entries', 'stream=codec_name', '-of', 'csv=p=0', file], { encoding: 'utf8' });
            const decode = spawnSync('ffmpeg', ['-v', 'error', '-i', file, '-map', '0:v', '-frames:v', '3', '-f', 'null', '-'], { encoding: 'utf8' });
            resolve({ bytes: b.length, ids: [...ids], codec: probe.stdout.trim(), decodes: decode.status === 0 && !decode.stderr.trim() });
        }, ms);
    });
}

(async () => {
    const ports = [];
    for (let i = 0; i < 80 && ports.length < 3; i++) {
        const p = 20000 + Math.floor(Math.random() * 20000);
        if (ports.some((q) => Math.abs(q - p) < 2 || Math.abs(q + 8000 - p) < 2 || Math.abs(q - 8000 - p) < 2)) continue;
        if (await free(p) && await free(p + 8000)) ports.push(p);
    }
    assert.strictEqual(ports.length, 3, 'free ports');
    const [port, doorPort, barePort] = ports;
    process.env.RTMP_PORT = String(port);
    process.env.LIVE_RTMP_DOOR_PORT = String(doorPort);
    process.env.LIVE_RTMP_DOOR = '1';

    const db = require('../server/db/database');
    await db.initDb();
    require('../server/media-client').listVods = async () => ({ vods: [] });
    const recorder = require('../server/streaming/recorder');
    recorder.startRecording = async () => {};
    recorder.stopRecording = () => {};
    recorder.stopAll = () => {};
    const auth = require('../server/auth/auth');
    const signIn = async (req) => { const u = await db.getUserById(Number(req.headers['x-test-user'] || 0)); if (u) req.user = u; return u; };
    auth.requireAuth = async (req, res, next) => ((await signIn(req)) ? next() : res.status(401).json({ error: 'Authentication required' }));
    auth.optionalAuth = async (req, res, next) => { await signIn(req); next(); };

    // Everybody's live feed (live-events.js SSE), as a page reads it: the words are never in it.
    const feed = [];
    require('../server/streaming/live-events').subscribe({ headers: {}, on() {} }, { writeHead() {}, write(s) { feed.push(String(s)); } });

    const express = require('express');
    const app = express();
    app.use(express.json());
    app.use('/internal', require('../server/internal/routes'));
    app.use('/api/streams', require('../server/streaming/routes'));
    const api = http.createServer(app).listen(0, '127.0.0.1');
    await new Promise((r) => api.once('listening', r));
    const base = `http://127.0.0.1:${api.address().port}`;
    const post = async (p, body, tok = OPENRE) => {
        const res = await fetch(base + p, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(tok ? { Authorization: `Bearer ${tok}` } : {}) }, body: JSON.stringify(body) });
        return { status: res.status, body: await res.json().catch(() => null) };
    };
    const get = async (p, uid) => {
        const res = await fetch(base + p, { headers: uid ? { 'x-test-user': String(uid) } : {} });
        return { status: res.status, body: await res.json().catch(() => null), cache: res.headers.get('cache-control') };
    };
    const refused = require('../server/streaming/obs-refused');

    try {
        const KEY = 'slotkey' + crypto.randomBytes(8).toString('hex');
        const ACCT = 'acctkey' + crypto.randomBytes(8).toString('hex');
        const uid = Number((await db.createUser({ username: 'refusedobs', display_name: 'Refused OBS', stream_key: ACCT })).lastInsertRowid);
        const other = Number((await db.createUser({ username: 'someoneelse', display_name: 'Someone', stream_key: 'other' + crypto.randomBytes(8).toString('hex') })).lastInsertRowid);
        const slotId = Number((await db.createManagedStream({ user_id: uid, slug: 'obs', title: 'Desk cam', protocol: 'rtmp', stream_key: KEY })).lastInsertRowid);
        const SLOT = `live:managed_stream:${slotId}`;

        // ── What Live takes, with real files ─────────
        // flv.js 1.6.2, the player's (and the shared player's picture): codec 7 is parsed, any other is an error.
        const flvjs = fs.readFileSync(path.join(__dirname, '..', 'public/js/vendor/flv-1.6.2.min.js'), 'utf8');
        assert.match(flvjs, /\b(\w)=15&\w;7===\1\?this\._parseAVCVideoPacket\([^)]*\):this\._onError\([\w.]+CODEC_UNSUPPORTED,"Flv: Unsupported codec in video frame/,
            'flv.js plays FLV video codec 7 (H.264) only');
        // A bare node-media-server 2.7.4, as Live's without the refusal: what it would pass on of HEVC and AV1.
        const NMS = require('node-media-server');
        const bare = new NMS({ logType: 0, rtmp: { port: barePort, chunk_size: 60000, gop_cache: true, ping: 30, ping_timeout: 60 },
            http: { port: barePort + 8000, allow_origin: 'http://127.0.0.1', mediaroot: tmp } });
        bare.run();
        const passedOn = {};
        for (const codec of ['hevc', 'av1']) {
            const o = obs(codec, `rtmp://127.0.0.1:${barePort}/live/bare${codec}`, 40);
            // Read until its picture is there: an encoder takes its time to start on a busy machine.
            for (let i = 0; i < 20 && !(passedOn[codec] && passedOn[codec].ids.length); i++) {
                await sleep(i ? 500 : 1500);
                passedOn[codec] = await flv(barePort + 8000, `bare${codec}`);
            }
            o.child.kill('SIGKILL');
            await o.done;
        }
        bare.stop();
        assert.deepStrictEqual(passedOn.hevc.ids, [12], `HEVC is passed on as FLV codec 12: ${JSON.stringify(passedOn.hevc)}`);
        assert.deepStrictEqual(passedOn.av1.ids, [13], `AV1 is passed on as FLV codec 13: ${JSON.stringify(passedOn.av1)}`);
        for (const codec of ['hevc', 'av1']) assert.ok(passedOn[codec].bytes > 1000, `${codec} went through: ${JSON.stringify(passedOn[codec])}`);
        // What decides is the viewer's player, which stops at any video but codec 7 (above). Whether ffmpeg reads the others depends on
        // its version (6.1 none, 8.0 HEVC), so that is said here and not required.
        console.log(`  this ffmpeg reads what is passed on: HEVC ${passedOn.hevc.decodes ? 'yes' : 'no'}, AV1 ${passedOn.av1.decodes ? 'yes' : 'no'}`);

        // The key answer says so.
        const yes = await post('/internal/openre/rtmp-key', { key: KEY, address: '203.0.113.7' });
        assert.strictEqual(yes.status, 200, JSON.stringify(yes.body));
        assert.deepStrictEqual(yes.body.video, ['avc'], 'Live takes H.264 only');

        // ── Live's own server refuses HEVC and AV1, in words ─────────
        const rtmp = require('../server/streaming/rtmp-server');
        rtmp.start();
        await rtmp.doorReady;
        const hevc = obs('hevc', `rtmp://127.0.0.1:${port}/live/${KEY}`);
        const hevcCode = await hevc.done;
        assert.notStrictEqual(hevcCode, 0, 'the HEVC publish is closed');
        assert.ok(hevc.exited - hevc.t0 < 5000, `closed at once (${hevc.exited - hevc.t0} ms)`);
        const HEVC_WORDS = refused.wordsFor('video_not_taken', 'hevc');
        assert.match(HEVC_WORDS, /^OpenVibe\.Live cannot take HEVC \(H\.265\) video yet\. In OBS, pick an H\.264 encoder/);
        assert.ok(hevc.log.includes(HEVC_WORDS), `OBS's log has the words: ${hevc.log}`);
        const av1 = obs('av1', `rtmp://127.0.0.1:${port}/live/${ACCT}`);
        assert.notStrictEqual(await av1.done, 0, 'the AV1 publish is closed');
        assert.ok(av1.log.includes('cannot take AV1 video yet'), av1.log);
        await waitFor(async () => (await refused.forAccount(uid)).length === 2, 'both refusals kept');
        assert.strictEqual(rtmp.activeStreams.size, 0, 'nothing publishes');
        await waitFor(async () => (await db.getLiveStreamsByUserId(uid)).length === 0, 'no stream left live');
        // OBS reconnects by itself with the same video: refused before anything is made, so no follower hears of it.
        const rows = async () => (await db.get('SELECT COUNT(*) AS n FROM streams WHERE user_id = ?', [uid])).n;
        const before = await rows();
        const again = obs('hevc', `rtmp://127.0.0.1:${port}/live/${KEY}`);
        assert.notStrictEqual(await again.done, 0, 'refused again');
        assert.ok(again.log.includes(HEVC_WORDS), again.log);
        assert.strictEqual(await rows(), before, 'the reconnect makes no stream');

        // Only the owner reads it: Go live and the dashboard's read.
        const mine = await get('/api/streams/obs-refused', uid);
        assert.strictEqual(mine.status, 200);
        assert.match(mine.cache, /private/);
        assert.deepStrictEqual(mine.body.refused.sort((a, b) => (a.managed_stream_id ?? 0) - (b.managed_stream_id ?? 0)), [
            { managed_stream_id: null, title: null, words: refused.wordsFor('video_not_taken', 'av1') },
            { managed_stream_id: slotId, title: 'Desk cam', words: HEVC_WORDS },
        ]);
        assert.deepStrictEqual((await get('/api/streams/obs-refused', other)).body, { refused: [] }, 'not another account');
        assert.strictEqual((await get('/api/streams/obs-refused')).status, 401, 'not an anon');

        // ── OpenRestream's refusal ─────────
        const WORDS = 'OpenVibe.Live cannot take VP9 video. In OBS, pick an H.264 encoder: Settings, Output, Video Encoder <b>x264</b>.';
        const good = { stream_ref: SLOT, reason: 'video_not_taken', video: 'vp9', words: WORDS };
        assert.strictEqual((await post('/internal/openre/rtmp-door/refused', good, null)).status, 401, 'no token');
        assert.strictEqual((await post('/internal/openre/rtmp-door/refused', good, token(['live.openre.feed.write'], 'svc:chat'))).status, 403, 'only OpenRestream');
        process.env.LIVE_RTMP_DOOR = '';
        assert.strictEqual((await post('/internal/openre/rtmp-door/refused', good)).status, 404, 'the door off');
        process.env.LIVE_RTMP_DOOR = '1';
        assert.strictEqual((await post('/internal/openre/rtmp-door/refused', { ...good, reason: 'bored' })).status, 400, 'a reason Live does not know');
        assert.strictEqual((await post('/internal/openre/rtmp-door/refused', { ...good, video: 'h266' })).status, 400, 'a video the contract does not name');
        assert.strictEqual((await post('/internal/openre/rtmp-door/refused', { ...good, words: 'x'.repeat(401) })).status, 400, 'more than 400 characters');
        assert.strictEqual((await post('/internal/openre/rtmp-door/refused', { ...good, words: ' \n\t ' })).status, 400, 'no words at all');
        assert.strictEqual((await post('/internal/openre/rtmp-door/refused', { ...good, stream_ref: 'live:managed_stream:999999' })).status, 404, 'no such slot');
        assert.deepStrictEqual((await post('/internal/openre/rtmp-door/refused', { ...good, words: 'y'.repeat(400) })).body, { kept: true }, '400 characters are taken');
        assert.strictEqual((await post('/internal/openre/rtmp-door/refused', { ...good, words: `${WORDS.slice(0, 40)}\n\u0007  ${WORDS.slice(40)}` })).status, 200);
        let slot = (await get('/api/streams/obs-refused', uid)).body.refused.find((r) => r.managed_stream_id === slotId);
        assert.strictEqual(slot.words, WORDS, 'the words as OpenRestream sent them, on one line, as text');
        assert.strictEqual((await post('/internal/openre/rtmp-door/refused', { stream_ref: `live:user:${uid}`, reason: 'no_picture', video: null })).status, 200);
        assert.match((await refused.forAccount(uid)).find((r) => r.managed_stream_id === null).words, /^OpenVibe\.Live got no picture from your app/, "Live's own words when none came");

        // The studio's connection card: a stream Go live made for the slot, waiting for OBS.
        const waiting = Number((await db.createStream({ user_id: uid, managed_stream_id: slotId, title: 'Desk cam', protocol: 'rtmp' })).lastInsertRowid);
        assert.deepStrictEqual((await get(`/api/streams/${waiting}/rtmp-status`, uid)).body, { receiving: false, refused: WORDS });
        assert.strictEqual((await get(`/api/streams/${waiting}/rtmp-status`, other)).status, 403, "not another account's card");
        assert.strictEqual((await refused.forAccount(uid)).length, 2, 'a stream waiting is not a stream running');

        // ── Gone when a stream of the slot runs ─────────
        const h264 = obs('avc', `rtmp://127.0.0.1:${port}/live/${KEY}`, 60);
        const live = await waitFor(() => rtmp.activeStreams.get(KEY), 'the H.264 publish');
        assert.strictEqual(Number(live.streamId), waiting, "Go live's stream takes it");
        const taken = await flv(port + 8000, KEY);
        assert.ok(taken.ids.length === 1 && taken.ids[0] === 7 && taken.codec === 'h264' && taken.decodes, `H.264 reaches the player and the recorder: ${JSON.stringify(taken)}`);
        assert.deepStrictEqual((await get('/api/streams/obs-refused', uid)).body.refused.map((r) => r.managed_stream_id), [null], "the slot's is gone, the account key's stays");
        const status = (await get(`/api/streams/${waiting}/rtmp-status`, uid)).body;
        assert.ok(status.receiving === true && !('refused' in status), JSON.stringify(status));
        h264.child.kill('SIGKILL');
        await h264.done;

        // ── After 10 minutes ─────────
        const realNow = Date.now;
        Date.now = () => realNow() + refused.KEEP_MS + 1000;
        try { assert.deepStrictEqual(await refused.forAccount(uid), [], 'gone after 10 minutes'); } finally { Date.now = realNow; }

        const said = [HEVC_WORDS, WORDS, 'cannot take', 'no picture from your app'];
        assert.ok(!feed.some((s) => said.some((w) => s.includes(w))), 'never in the live-events feed others read');
        assert.ok(!logs.some((l) => l.includes(KEY) || l.includes(ACCT)), 'no key in a log');
        console.log = quiet;
        console.log(`obs-refused: ok (HEVC closed in ${hevc.exited - hevc.t0} ms, AV1 in ${av1.exited - av1.t0} ms)`);
    } finally {
        try { require('../server/streaming/rtmp-server').stop(); } catch { /* */ }
        api.close();
        fs.rmSync(tmp, { recursive: true, force: true });
    }
    process.exit(0);
})().catch((e) => { console.log = quiet; console.log(logs.slice(-40).join('\n')); console.error = quiet; quiet(e); process.exit(1); });
