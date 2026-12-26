'use strict';
// JSMPEG end to end, with a REAL OpenVibe.Media (#1778 + Media #806): go live with a JSMPEG slot through
// POST /api/streams, publish testsrc + sine as MPEG-1 + MP2 to the relay for 60 s with ffmpeg, end the stream with
// DELETE /api/streams/:id, and ffprobe the VOD that Media made. It must be H.264 + AAC and within 1 s of the 60 s
// that were sent. The numbers are printed on one line (`jsmpeg-vod-smoke: numbers …`).
//
// Live is this checkout, in this process: the real stream routes, relay, first-media, recorder and media-client.
// Media is a separate process started from a checkout of OpenVibe.Media main (npm ci done there), on its own temp
// PGlite and folders. Without that checkout, or without an ffmpeg that has libx264, mpeg1video and mp2, it is skipped.
//   OV_MEDIA_DIR=/path/to/OpenVibe.Media node --import ./test/helpers/pg-preload.mjs test/jsmpeg-vod-smoke.test.js
// OV_JSMPEG_SMOKE_SECONDS shortens the publish for a quick look (default 60).
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const cp = require('child_process');
const crypto = require('crypto');
const { once } = require('events');

const LABEL = 'jsmpeg-vod-smoke';
const skip = (why) => { console.log(`${LABEL}: skipped (${why})`); process.exit(0); };
const MEDIA_DIR = process.env.OV_MEDIA_DIR ? path.resolve(process.env.OV_MEDIA_DIR) : '';
if (!MEDIA_DIR) skip('OV_MEDIA_DIR is not set to an OpenVibe.Media checkout');
if (!fs.existsSync(path.join(MEDIA_DIR, 'server', 'index.js')) || !fs.existsSync(path.join(MEDIA_DIR, 'node_modules'))) {
    skip('OV_MEDIA_DIR is not an OpenVibe.Media checkout with node_modules');
}
const encoders = String(cp.spawnSync('ffmpeg', ['-hide_banner', '-encoders']).stdout || '');
if (!['libx264', 'mpeg1video', ' mp2 '].every((e) => encoders.includes(e)) || cp.spawnSync('ffprobe', ['-version']).status !== 0) {
    skip('ffmpeg with libx264, mpeg1video and mp2, and ffprobe, are needed');
}

const SECONDS = Number(process.env.OV_JSMPEG_SMOKE_SECONDS) > 0 ? Number(process.env.OV_JSMPEG_SMOKE_SECONDS) : 60;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-jsmpeg-smoke-'));
const dir = (n) => { const d = path.join(tmp, n); fs.mkdirSync(d, { recursive: true }); return d; };
const LIVE_APP_KEY = `smoke-live-${crypto.randomBytes(12).toString('hex')}`;   // made here, for this run's Media only
Object.assign(process.env, {
    DATA_DIR: dir('live'), NODE_ENV: 'test', OV_OAUTH_CLIENT_ID: 'live', OV_OAUTH_CLIENT_SECRET: 'smoke-stub',
});
delete process.env.VOD_JSMPEG_SETTLE_MS;   // production's settle time
delete process.env.MEDIA_APP_ID;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const waitFor = async (fn, ms) => { const until = Date.now() + ms; for (;;) { const v = await fn(); if (v) return v; if (Date.now() > until) return null; await sleep(250); } };
const listen = async (server) => { server.listen(0, '127.0.0.1'); await once(server, 'listening'); return server.address().port; };
const freePort = async () => { const s = http.createServer(); const p = await listen(s); s.close(); return p; };
const json = (method, url, { token, body } = {}) => new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : null;
    const req = http.request(url, { method, agent: false, headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(data ? { 'Content-Type': 'application/json' } : {}) } }, (res) => {
        let b = ''; res.on('data', (c) => { b += c; }); res.on('end', () => { let v = null; try { v = b ? JSON.parse(b) : null; } catch { v = b; } resolve({ status: res.statusCode, body: v }); });
    });
    req.on('error', reject);
    req.end(data);
});

const children = [];
const stopChildren = () => { for (const c of children) if (c.exitCode === null) c.kill('SIGKILL'); };
process.on('exit', stopChildren);

(async () => {
    // ── Network's token endpoint: Live's client credentials for audience openvibe.media get the app key of this
    //    run's Media, which Media takes as `Authorization: Bearer <app key>`. Live's own code makes every call. ──
    const network = http.createServer((req, res) => {
        let b = ''; req.on('data', (c) => { b += c; });
        req.on('end', () => {
            const form = new URLSearchParams(b);
            if (req.method === 'POST' && req.url === '/oauth/token' && form.get('audience') === 'openvibe.media') {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                return res.end(JSON.stringify({ access_token: LIVE_APP_KEY, token_type: 'Bearer', expires_in: 3600 }));
            }
            res.writeHead(404, { 'Content-Type': 'application/json' }); res.end('{"error":"not here"}');
        });
    });
    process.env.OV_NETWORK_INTERNAL_URL = `http://127.0.0.1:${await listen(network)}`;

    // ── OpenVibe.Media from its checkout: a tenant `live` with this run's key, then the server ──
    const mediaPort = await freePort();
    const mediaData = dir('media');
    const mediaEnv = {
        PATH: process.env.PATH, HOME: tmp, PORT: String(mediaPort), HOST: '127.0.0.1',
        MEDIA_PGLITE_DIR: path.join(mediaData, 'pglite'), MEDIA_DATA_DIR: mediaData,
        VOD_PATH: dir('media/vods'), CLIPS_PATH: dir('media/clips'), FILES_PATH: dir('media/files'),
        THUMBNAILS_PATH: dir('media/thumbnails'), PASTES_PATH: dir('media/pastes'), OBJECTS_PATH: dir('media/objects'),
        OV_NETWORK_URL: 'http://127.0.0.1:1', MEDIA_INVARIANT_SCAN_HOURS: '0',
        MEDIA_MPEGTS_PULL_ALLOW: '127.0.0.1:1024-65535',   // the relay's ports here are the system's pick
    };
    const seed = cp.spawnSync(process.execPath, ['-e', `
        const db = require(${JSON.stringify(path.join(MEDIA_DIR, 'server', 'db', 'database'))});
        (async () => { await db.initDb(); await db.upsertApp({ app_id: 'live', name: 'Live', api_key: process.env.SMOKE_KEY }); await db.close(); })()
            .catch((e) => { console.error(e.message); process.exit(1); });`], { cwd: MEDIA_DIR, env: { ...mediaEnv, SMOKE_KEY: LIVE_APP_KEY }, encoding: 'utf8' });
    assert.strictEqual(seed.status, 0, `Media's tenant seed failed: ${seed.stderr}`);
    const mediaLog = [];
    const mediaProc = cp.spawn(process.execPath, [path.join(MEDIA_DIR, 'server', 'index.js')], { cwd: MEDIA_DIR, env: mediaEnv, stdio: ['ignore', 'pipe', 'pipe'] });
    children.push(mediaProc);
    for (const s of [mediaProc.stdout, mediaProc.stderr]) s.on('data', (c) => mediaLog.push(String(c)));
    const MEDIA = `http://127.0.0.1:${mediaPort}`;
    const up = await waitFor(async () => (await json('GET', `${MEDIA}/healthz`).catch(() => ({}))).status === 200, 30000);
    assert.ok(up, `Media did not start:\n${mediaLog.join('').slice(-3000)}`);
    process.env.MEDIA_URL = MEDIA;

    // ── Live: the real stream routes over HTTP, signed in with an API token of scope `stream` ──
    const db = require('../server/db/database');
    await db.initDb();
    const relay = require('../server/streaming/jsmpeg-relay');
    relay.basePort = 0;
    const recorder = require('../server/streaming/recorder');
    const express = require('express');
    const app = express();
    app.use(express.json());
    app.use('/api/streams', require('../server/streaming/routes'));
    const LIVE = `http://127.0.0.1:${await listen(http.createServer(app))}`;

    const key = crypto.randomBytes(20).toString('hex');
    await db.createUser({ username: 'smoker', email: 'smoker@x', password_hash: 'x', display_name: 'Smoker', stream_key: crypto.randomBytes(20).toString('hex') });
    const uid = (await db.get('SELECT id FROM users WHERE username = ?', ['smoker'])).id;
    const channel = await db.ensureChannel(uid);
    const slot = Number((await db.createManagedStream({ user_id: uid, channel_id: channel.id, slug: 'smoke', title: 'JSMPEG smoke', protocol: 'jsmpeg', stream_key: key })).lastInsertRowid);
    const { token } = await db.createApiToken(uid, 'smoke', ['stream', 'read']);

    const golive = await json('POST', `${LIVE}/api/streams`, { token, body: { managed_stream_id: slot, protocol: 'jsmpeg' } });
    assert.strictEqual(golive.status, 201, `go live: ${JSON.stringify(golive.body)}`);
    const streamId = Number(golive.body.stream.id);
    const { videoPort } = golive.body.endpoint;
    assert.ok(videoPort > 0, 'the relay gave a picture port');
    assert.strictEqual(await db.resolveStreamRecordingMode(await db.getStreamById(streamId)), 'vod', 'a new slot records a VOD');

    // ── The publisher: testsrc + sine as MPEG-1 + MP2 in MPEG-TS, at real-time pace, as a streamer's ffmpeg does ──
    const ffmpegLog = [];
    const pub = cp.spawn('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-re',
        '-f', 'lavfi', '-i', 'testsrc=size=640x360:rate=30', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=44100',
        '-t', String(SECONDS), '-f', 'mpegts', '-codec:v', 'mpeg1video', '-b:v', '1000k', '-bf', '0', '-g', '60',
        '-codec:a', 'mp2', '-b:a', '128k', '-muxdelay', '0.001', `http://127.0.0.1:${videoPort}/${key}/640/360/`], { stdio: ['ignore', 'ignore', 'pipe'] });
    children.push(pub);
    pub.stderr.on('data', (c) => ffmpegLog.push(String(c)));
    const publishStart = Date.now();
    const rec = await waitFor(() => recorder.getActiveRecording(streamId)?.mediaStartedAt && recorder.getActiveRecording(streamId), 20000);
    assert.ok(rec, `the recording started from the first media\n${mediaLog.join('').slice(-2000)}`);
    const vodId = Number(rec.vodId);
    const recordingStartMs = rec.mediaStartedAt - publishStart;
    assert.ok(vodId > 0 && rec.type === 'mpegts');
    const [pubCode] = await once(pub, 'exit');
    const publishMs = Date.now() - publishStart;
    assert.strictEqual(pubCode, 0, `the publisher failed: ${ffmpegLog.join('')}`);

    // ── End the stream as the streamer's End button does ──
    const end = await json('DELETE', `${LIVE}/api/streams/${streamId}`, { token });
    assert.strictEqual(end.status, 200, `end: ${JSON.stringify(end.body)}`);
    const endedAt = Date.now();
    const vod = await waitFor(async () => {
        const r = await json('GET', `${MEDIA}/api/v1/live/vods/${vodId}`, { token: LIVE_APP_KEY });
        return r.status === 200 && ['ready', 'failed', 'error'].includes(r.body?.status) ? r.body : null;
    }, 45000);
    assert.ok(vod, `Media finalized the VOD\n${mediaLog.join('').slice(-3000)}`);
    const finalizeMs = Date.now() - endedAt;
    assert.strictEqual(vod.status, 'ready', `the VOD is ready: ${JSON.stringify(vod)}\n${mediaLog.join('').slice(-3000)}`);

    // ── ffprobe what Media serves ──
    const file = await (async function find(d) {
        for (const e of fs.readdirSync(d, { withFileTypes: true })) {
            const p = path.join(d, e.name);
            if (e.isDirectory()) { const f = await find(p); if (f) return f; } else if (/\.mp4$/i.test(e.name) && fs.statSync(p).size > 0) return p;
        }
        return null;
    })(mediaEnv.VOD_PATH);
    assert.ok(file, 'the VOD has an MP4 file');
    const probe = JSON.parse(cp.execFileSync('ffprobe', ['-v', 'error', '-of', 'json', '-show_format', '-show_streams', file]).toString());
    const v = probe.streams.find((s) => s.codec_type === 'video');
    const a = probe.streams.find((s) => s.codec_type === 'audio');
    const duration = Number(probe.format.duration);
    console.log(`${LABEL}: numbers sent=${SECONDS}s publish_wall=${(publishMs / 1000).toFixed(2)}s recording_started=+${(recordingStartMs / 1000).toFixed(2)}s ` +
        `vod=${duration.toFixed(2)}s (media says ${vod.duration}s) video=${v?.codec_name} ${v?.width}x${v?.height} audio=${a?.codec_name} ${a?.sample_rate}Hz ` +
        `finalize=${(finalizeMs / 1000).toFixed(2)}s size=${fs.statSync(file).size}B`);
    assert.strictEqual(v?.codec_name, 'h264', 'the picture is H.264');
    assert.strictEqual(a?.codec_name, 'aac', 'the sound is AAC');
    assert.ok(recordingStartMs < 1000, `the VOD's time 0 is the stream's start, not ${(recordingStartMs / 1000).toFixed(2)} s into it`);
    assert.ok(Math.abs(duration - SECONDS) <= 1, `the VOD (${duration.toFixed(2)} s) is within 1 s of the ${SECONDS} s published`);
    for (const line of mediaLog.join('').split('\n')) assert.ok(!line.includes(key), 'no Media log line holds the stream key');

    relay.closeAll();
    console.log(`${LABEL}: ok`);
    stopChildren();
    fs.rmSync(tmp, { recursive: true, force: true });
    process.exit(0);
})().catch((err) => { process.stderr.write(`${err.stack || err}\n`); stopChildren(); process.exit(1); });
