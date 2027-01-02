'use strict';

// The RTMP door (OpenRestream docs/rtmp-door.md; LIVE_RTMP_DOOR): OpenRestream holds OBS and asks Live for the key,
// then pushes to Live's loopback port under a one-time name. Live's half, with Live's real RTMP server and a real
// ffmpeg standing in for the door's push (it pushes again 500 ms after a push drops, as the door does):
//   - POST /internal/openre/rtmp-key: OpenRestream's token only; 200 with the refs, a loopback live_url and hold_s;
//     404 for a key Live does not know and with the switch off; 403 for a banned address; the key never in the answer
//   - the push is that slot's stream, with OBS's address, and a restart of Live does not count as cutting it;
//   - Live restarted in the middle (a new RTMP server and door module, the names read back from the database): one
//     stream row, the recording carried on for the same stream, the viewer's FLV back within 5 s, one go-live;
//   - the name only from 127.0.0.1 and only on the door port; a ban while Live is away refuses the push after it.

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const net = require('net');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { serviceAuth } = require('openvibe-contracts');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-rtmp-door-'));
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
    cap, iat: now(), exp: now() + 300, jti: `tok_door_${++jti}` }, keys.privateKey);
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

// The door's push: ffmpeg sends a small test picture and tone as it is, and starts again 500 ms after it stops.
function doorPush(url) {
    const push = { tries: 0, stopped: false, child: null };
    const go = () => {
        if (push.stopped) return;
        push.tries++;
        push.child = spawn('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-re', '-f', 'lavfi', '-i', 'testsrc=size=160x90:rate=10',
            '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=22050', '-c:v', 'libx264', '-preset', 'ultrafast', '-tune', 'zerolatency',
            '-g', '10', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '24k', '-threads', '1', '-f', 'flv', url], { stdio: 'ignore' });
        push.child.on('exit', () => { push.child = null; setTimeout(go, 500); });
    };
    push.stop = () => { push.stopped = true; if (push.child) push.child.kill('SIGKILL'); };
    go();
    return push;
}

// A viewer's FLV: resolves with the ms until more than the FLV header came, or null after `ms`.
function flvBytes(port, key, ms) {
    const t0 = Date.now();
    return new Promise((resolve) => {
        let got = 0;
        const req = http.get(`http://127.0.0.1:${port}/live/${key}.flv`, (res) => {
            res.on('data', (d) => { got += d.length; if (got > 1024) { req.destroy(); resolve(Date.now() - t0); } });
            res.on('error', () => {});
        });
        req.on('error', () => {});
        setTimeout(() => { req.destroy(); resolve(null); }, ms);
    });
}

(async () => {
    let port = 0, doorPort = 0;
    for (let i = 0; i < 50 && !doorPort; i++) {
        const p = 20000 + Math.floor(Math.random() * 20000);
        if (!port) { if (await free(p) && await free(p + 8000)) port = p; continue; }
        if (p !== port && p !== port + 8000 && await free(p)) doorPort = p;
    }
    assert.ok(port && doorPort, 'free ports');
    process.env.RTMP_PORT = String(port);
    process.env.LIVE_RTMP_DOOR_PORT = String(doorPort);
    process.env.LIVE_RTMP_DOOR = '1';

    const db = require('../server/db/database');
    await db.initDb();
    const media = require('../server/media-client');
    media.listVods = async () => ({ vods: [] });   // Media knows nothing: the door alone says it is the same stream
    const recorder = require('../server/streaming/recorder');
    const recorded = [];
    recorder.startRecording = async (streamId) => { recorded.push(Number(streamId)); };
    recorder.stopRecording = () => {};
    recorder.stopAll = () => {};
    db.resolveStreamRecordingMode = async () => 'vod';

    // Everybody's go-live feed (live-events.js SSE), read as a page reads it.
    const wentLive = [];
    const liveEvents = require('../server/streaming/live-events');
    liveEvents.subscribe({ headers: {}, on() {} }, { writeHead() {}, write(s) {
        const m = /^event: stream-live\ndata: (.*)\n/.exec(s);
        if (m) wentLive.push(JSON.parse(m[1]));
    } });

    const express = require('express');
    const app = express();
    app.use(express.json());
    app.use('/internal', require('../server/internal/routes'));
    const api = http.createServer(app).listen(0, '127.0.0.1');
    await new Promise((r) => api.once('listening', r));
    const ask = async (body, tok = OPENRE, headers = {}) => {
        const res = await fetch(`http://127.0.0.1:${api.address().port}/internal/openre/rtmp-key`, { method: 'POST',
            headers: { 'Content-Type': 'application/json', ...(tok ? { Authorization: `Bearer ${tok}` } : {}), ...headers }, body: JSON.stringify(body) });
        return { status: res.status, body: await res.json().catch(() => null) };
    };

    try {
        const KEY = 'doorkey' + crypto.randomBytes(8).toString('hex');
        const uid = (await db.createUser({ username: 'doorobs', display_name: 'Door OBS', stream_key: 'acct' + crypto.randomBytes(8).toString('hex') })).lastInsertRowid;
        const slotId = (await db.createManagedStream({ user_id: uid, slug: 'door', title: 'Door', protocol: 'rtmp', stream_key: KEY })).lastInsertRowid;
        const OBS = '203.0.113.7';

        // ── The key question ─────────
        assert.strictEqual((await ask({ key: KEY, address: OBS }, null)).status, 401, 'no token');
        assert.strictEqual((await ask({ key: KEY, address: OBS }, token(['live.openre.feed.write'], 'svc:chat'))).status, 403, 'only OpenRestream');
        assert.strictEqual((await ask({ key: KEY, address: OBS }, OPENRE, { 'X-Forwarded-For': '1.2.3.4' })).status, 403, 'loopback only');
        process.env.LIVE_RTMP_DOOR = '';
        assert.strictEqual((await ask({ key: KEY, address: OBS })).status, 404, 'off: Live knows no key through the door');
        process.env.LIVE_RTMP_DOOR = '1';
        assert.strictEqual((await ask({ key: 'nokey' + crypto.randomBytes(8).toString('hex'), address: OBS })).status, 404, 'a key Live does not know');
        assert.strictEqual((await ask({ key: KEY })).status, 400, 'no address');
        await db.run("INSERT INTO bans (ip_address, reason) VALUES ('198.51.100.0/24', 'door test')");
        db.invalidateIpBanCache();
        assert.strictEqual((await ask({ key: KEY, address: '198.51.100.9' })).status, 403, 'a banned address');
        const yes = await ask({ key: KEY, address: OBS });
        assert.strictEqual(yes.status, 200, JSON.stringify(yes.body));
        assert.deepStrictEqual({ ...yes.body, live_url: undefined }, { stream_ref: `live:managed_stream:${slotId}`, slot_ref: `live:managed_stream:${slotId}`,
            user_ref: `live:user:${uid}`, live_url: undefined, hold_s: 120, video: ['avc'] });
        const m = new RegExp(`^rtmp://127\\.0\\.0\\.1:${doorPort}/live/([A-Za-z0-9_-]{32})$`).exec(yes.body.live_url);
        assert.ok(m, yes.body.live_url);
        const NAME = m[1];
        assert.ok(!JSON.stringify(yes.body).includes(KEY), 'the key is not in the answer');
        const sha = (v) => crypto.createHash('sha256').update(v).digest('hex');
        const kept = await db.all('SELECT * FROM rtmp_door_names');
        assert.deepStrictEqual(kept.map((r) => [r.name_hash, r.key_hash, r.address]), [[sha(NAME), sha(KEY), OBS]], 'the name and the key are kept as hashes only');

        // ── The push is the slot's stream ─────────
        let rtmp = require('../server/streaming/rtmp-server');
        rtmp.start();
        assert.strictEqual(await rtmp.doorReady, true, 'the door port is open');
        const door = require('../server/streaming/rtmp-door');
        assert.ok(door.take(NAME, '127.0.0.1') && door.take(NAME, '::ffff:127.0.0.1'), 'the name from 127.0.0.1');
        assert.strictEqual(door.take(NAME, '127.0.0.2'), null, 'not from another address');
        assert.strictEqual(door.take(NAME, OBS), null, 'not from OBS itself');

        // The name on the public port is no key.
        const wrong = spawn('ffmpeg', ['-hide_banner', '-loglevel', 'quiet', '-re', '-f', 'lavfi', '-i', 'testsrc=size=160x90:rate=10', '-t', '5',
            '-c:v', 'libx264', '-preset', 'ultrafast', '-f', 'flv', `rtmp://127.0.0.1:${port}/live/${NAME}`], { stdio: 'ignore' });
        const wrongExit = await new Promise((r) => wrong.on('exit', (code) => r(code)));
        assert.notStrictEqual(wrongExit, 0, 'the name is refused on the public port');
        assert.strictEqual(rtmp.activeStreams.size, 0);

        const push = doorPush(yes.body.live_url);
        const first = await waitFor(() => rtmp.activeStreams.get(KEY), 'the door push publishing');
        const streamId = Number(first.streamId);
        assert.ok(first.door, 'it came through the door');
        assert.strictEqual(rtmp.nms.getSession(first.sessionId).ip, OBS, "the session has OBS's address, not 127.0.0.1");
        assert.strictEqual((await db.getStreamById(streamId)).managed_stream_id, Number(slotId), "the slot's stream");
        const listed = rtmp.getActiveStreams()[0];
        assert.ok(!('door' in listed) && !Object.values(listed).some((v) => String(v).includes(NAME)), 'the name is not in the list');
        assert.strictEqual(await require('../server/streaming/restart-cuts').restartCuts(), 0, 'a restart does not cut a door stream');
        assert.ok(await flvBytes(port + 8000, KEY, 8000) !== null, 'a viewer gets the FLV');
        await waitFor(() => recorded.length === 1 && wentLive.length === 1, 'the recording and the go-live');
        assert.strictEqual(wentLive[0].repeat, false);

        // ── Live restarts in the middle ─────────
        const restart = async ({ whileAway } = {}) => {
            const before = push.tries;
            rtmp.stop();
            rtmp.resumeGrace.clear();   // a process that exits takes its timers with it
            const events = require('node-media-server/src/node_core_ctx').nodeEvent;
            for (const e of ['prePublish', 'donePublish', 'prePlay', 'donePlay']) events.removeAllListeners(e);
            for (const f of ['rtmp-server', 'rtmp-door', 'restart-cuts']) delete require.cache[require.resolve(`../server/streaming/${f}`)];
            await waitFor(() => push.tries > before, 'the push dropping');
            if (whileAway) await whileAway();
            await sleep(1000);
            rtmp = require('../server/streaming/rtmp-server');
            rtmp.start();
            await rtmp.doorReady;
        };
        await restart();
        const startedAt = Date.now();
        assert.ok(require('../server/streaming/rtmp-door').take(NAME, '127.0.0.1'), 'the name read back from the database');
        const back = await waitFor(() => rtmp.activeStreams.get(KEY), 'the push back after the restart');
        assert.strictEqual(Number(back.streamId), streamId, 'the same stream goes on');
        const viewerBack = await flvBytes(port + 8000, KEY, 5000);
        assert.ok(viewerBack !== null && Date.now() - startedAt < 5000, `the viewer's FLV is back within 5 s (${viewerBack} ms)`);
        assert.strictEqual((await db.get('SELECT COUNT(*) AS n FROM streams WHERE user_id = ?', [uid])).n, 1, 'one stream row');
        assert.strictEqual((await db.getStreamById(streamId)).is_live, 1);
        await waitFor(() => recorded.length === 2, 'the recording carried on');
        assert.deepStrictEqual(recorded, [streamId, streamId], 'one recording lineage: the next part of the same stream');
        await waitFor(() => wentLive.length === 2, 'the players told to come back');
        assert.deepStrictEqual(wentLive.map((e) => [e.stream_id, e.repeat]), [[streamId, false], [streamId, true]], 'no second go-live');
        assert.strictEqual(await require('../server/streaming/restart-cuts').restartCuts(), 0);

        // ── A ban while Live is away ─────────
        await restart({ whileAway: () => db.run('UPDATE users SET is_banned = 1 WHERE id = ?', [uid]) });
        const tries = push.tries;
        await waitFor(() => push.tries >= tries + 2, 'the push tried again and refused', 30000);
        assert.strictEqual(rtmp.activeStreams.size, 0, 'a banned person is refused at the push');
        assert.strictEqual((await ask({ key: KEY, address: OBS })).status, 403, 'and at the next key question');
        push.stop();

        assert.ok(!logs.some((l) => l.includes(NAME) || l.includes(KEY)), 'neither the name nor the key in a log');
        console.log = quiet;
        console.log('rtmp-door: ok');
    } finally {
        try { require('../server/streaming/rtmp-server').stop(); } catch { /* */ }
        api.close();
        fs.rmSync(tmp, { recursive: true, force: true });
    }
    process.exit(0);
})().catch((e) => { console.log = quiet; console.log(logs.slice(-40).join('\n')); console.error = quiet; quiet(e); process.exit(1); });
