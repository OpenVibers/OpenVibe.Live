'use strict';
// JSMPEG streams are recorded like every other stream (plan-jsmpeg-1222 part 2): the relay serves what the publisher
// sends to a loopback reader (GET /<key>/, video/mp2t), the recorder starts at the publisher's first coded media in the
// slot's recording mode and asks Media to pull it (POST /vods/:id/ingest/mpegts), and ending the stream finalizes it.
// Media here is a real HTTP server that pulls the URL it is given, as Media's ffmpeg does.
//   node test/jsmpeg-recording.test.js
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const net = require('net');
const { once } = require('events');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-jsmpeg-rec-'));
process.env.DATA_DIR = tmp;
process.env.NODE_ENV = 'test';
process.env.VOD_JSMPEG_SETTLE_MS = '150';

// Every log line, to prove the stream key (in the pull URLs) is never written.
const logged = [];
for (const level of ['log', 'warn', 'error']) {
    const quiet = console[level];
    console[level] = (...a) => {
        logged.push(a.map(String).join(' '));
        if (level === 'log' && !/^\[/.test(String(a[0]))) quiet(...a);
    };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const waitFor = async (fn, ms = 4000) => { const until = Date.now() + ms; for (;;) { const v = await fn(); if (v) return v; if (Date.now() > until) return null; await sleep(20); } };
const { fixture } = require('./helpers/jsmpeg-first-media-fixtures');

// ── A Media that behaves like the real one: it creates VODs, pulls the ingest URL, and finalizes on request ──
const media = { vods: new Map(), next: 700, mpegts: true, pulls: [], pullDelayMs: 0 };
const fakeMedia = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
        const json = body ? JSON.parse(body) : {};
        const send = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
        const m = /^\/api\/v1\/live\/vods(?:\/(\d+)(\/.*)?)?$/.exec(req.url);
        if (!m) return send(404, { error: 'no route' });
        const id = m[1] && Number(m[1]);
        const vod = id && media.vods.get(id);
        if (req.method === 'POST' && !id) {
            const v = { id: media.next++, body: json, status: 'pending', pulls: [] };
            media.vods.set(v.id, v);
            return send(201, { id: v.id });
        }
        if (!vod) return send(404, { error: 'VOD not found' });
        if (req.method === 'POST' && m[2] === '/ingest/mpegts') {
            if (!media.mpegts) { res.writeHead(404, { 'Content-Type': 'text/html' }); return res.end('<pre>Cannot POST</pre>'); }
            vod.ingest = json;
            vod.status = 'recording';
            for (const url of [json.url, json.audio_url].filter(Boolean)) {
                const pull = { url, bytes: 0, status: 0, ended: false, type: '' };
                vod.pulls.push(pull);
                media.pulls.push(pull);
                setTimeout(() => {
                    pull.req = http.get(url, (r) => {
                        pull.status = r.statusCode;
                        pull.type = r.headers['content-type'];
                        r.on('data', (c) => { pull.bytes += c.length; });
                        r.on('end', () => { pull.ended = true; });
                        r.on('error', () => {});
                    });
                    pull.req.on('error', () => { pull.ended = true; });
                }, media.pullDelayMs);
            }
            return send(202, { ok: true });
        }
        if (req.method === 'GET' && m[2] === '/ingest') return send(200, { recording: vod.status === 'recording' });
        if (req.method === 'POST' && m[2] === '/finalize') { vod.status = 'finalized'; return send(200, { ok: true }); }
        if (req.method === 'DELETE' && !m[2]) { vod.status = 'deleted'; media.vods.delete(id); return send(200, { ok: true }); }
        return send(404, { error: 'no route' });
    });
});

const post = (port, key, chunks, gapMs = 20) => new Promise((resolve) => {
    const req = http.request({ host: '127.0.0.1', port, path: `/${key}/640/480/`, method: 'POST', agent: false }, (res) => {
        res.resume(); res.on('end', () => resolve(res.statusCode));
    });
    req.on('error', () => resolve('error'));
    let i = 0;
    const next = () => {
        if (i >= chunks.length) return req.end();
        const ok = req.write(chunks[i++]);
        if (gapMs) setTimeout(next, gapMs); else if (ok) setImmediate(next); else req.once('drain', next);
    };
    next();
});
const get = (port, reqPath, headers = {}) => new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port, path: reqPath, headers, agent: false }, (res) => {
        const out = { status: res.statusCode, type: res.headers['content-type'], bytes: 0, ended: false, res, req };
        res.on('data', (c) => { out.bytes += c.length; });
        res.on('end', () => { out.ended = true; });
        res.on('error', () => {});
        resolve(out);
    });
    req.on('error', () => resolve({ status: 'error' }));
});
// Made-up stream keys for the fixture slots (not secrets).
const fixtureKey = (name) => ['fixture', 'jsmpeg', name].join('-');
const openChannel = async (relay, key) => {
    relay.basePort = 0;
    const { videoPort, audioPort } = await relay.createChannel(key);
    return { video: videoPort, audio: audioPort };
};

(async () => {
    fakeMedia.listen(0, '127.0.0.1');
    await once(fakeMedia, 'listening');
    process.env.MEDIA_URL = `http://127.0.0.1:${fakeMedia.address().port}`;

    const db = require('../server/db/database');
    await db.initDb();
    const relay = require('../server/streaming/jsmpeg-relay');
    const { JSMPEGRelay, isLocalReader, MAX_READER_BUFFER, HEAD_MS, HEAD_BYTES } = relay;
    const recorder = require('../server/streaming/recorder');
    recorder._producerWatch = () => {};   // no SFU in this test
    recorder._tellBroadcaster = () => {};

    // ── 1. The relay's recording tap ─────────────────────────────────────────
    const local = (remoteAddress, headers = {}) => ({ socket: { remoteAddress }, headers });
    assert.ok(isLocalReader(local('127.0.0.1')) && isLocalReader(local('::1')) && isLocalReader(local('::ffff:127.0.0.1')));
    assert.ok(!isLocalReader(local('203.0.113.9')), 'a socket from elsewhere is not a reader');
    assert.ok(!isLocalReader(local('127.0.0.1', { 'x-forwarded-for': '203.0.113.9' })), 'nginx forwarding a visitor is not a reader');
    assert.ok(!isLocalReader(local('127.0.0.1', { forwarded: 'for=203.0.113.9' })));
    assert.ok(!isLocalReader(local('127.0.0.1', { 'x-real-ip': '203.0.113.9' })));

    const tap = new JSMPEGRelay();
    try {
        const key = fixtureKey('tap');
        const ports = await openChannel(tap, key);
        assert.strictEqual(tap.recordingSources(key), null, 'nothing is sent yet: nothing to record');
        assert.strictEqual((await get(ports.video, '/wrongkey/')).status, 404, 'a wrong key is 404 as before');
        assert.strictEqual((await get(ports.video, `/${key}/`, { 'X-Forwarded-For': '203.0.113.9' })).status, 404, 'a forwarded reader is 404');
        const reader = await get(ports.video, `/${key}/`);
        assert.strictEqual(reader.status, 200);
        assert.strictEqual(reader.type, 'video/mp2t');
        const sample = fixture('mixed');
        assert.strictEqual(await post(ports.video, key, [sample, sample, sample]), 200);
        assert.ok(await waitFor(() => reader.bytes === sample.length * 3), 'the reader gets exactly what the publisher sent');
        assert.ok(!reader.ended, 'the reader outlives one publisher request');
        const src = tap.recordingSources(key);
        assert.match(src.url, new RegExp(`^http://127\\.0\\.0\\.1:${ports.video}/${key}/$`));
        assert.strictEqual(src.audioUrl, null, 'sound muxed into the video port: no audio URL');
        await post(ports.audio, key, [fixture('audio')]);
        assert.match(tap.recordingSources(key).audioUrl, new RegExp(`^http://127\\.0\\.0\\.1:${ports.audio}/${key}/$`), 'a live audio port is passed');
        assert.strictEqual(tap.recordingSources(key, { now: Date.now() + 60000 }), null, 'a publisher gone quiet is not live');

        const soundKey = fixtureKey('sound');
        const soundPorts = await openChannel(tap, soundKey);
        await post(soundPorts.audio, soundKey, [fixture('audio')]);
        const soundSrc = tap.recordingSources(soundKey);
        assert.deepStrictEqual({ ...soundSrc, from: null }, { url: `http://127.0.0.1:${soundPorts.audio}/${soundKey}/`, audioUrl: null, from: null }, 'sound alone records as sound');
        assert.strictEqual(soundSrc.from, null, 'a publisher request that ended keeps no head');

        // The recording comes ~2 s after the first byte: the start of the publisher's request is kept for it, so the VOD
        // starts with the stream, and readerStartedAt gives its time 0. (Recording is on for this key.)
        tap.recordingWantedFor = async () => true;
        const headKey = fixtureKey('head');
        const headPorts = await openChannel(tap, headKey);
        const open = http.request({ host: '127.0.0.1', port: headPorts.video, path: `/${headKey}/640/480/`, method: 'POST', agent: false });
        open.on('error', () => {});
        const first = [fixture('mixed'), fixture('mixed'), fixture('mixed')];
        const headBytes = first.reduce((n, c) => n + c.length, 0);
        for (const c of first) open.write(c);
        const headCh = tap.channels.get(headKey);
        assert.ok(await waitFor(() => headCh.heads.video?.bytes === headBytes), 'the head holds what was sent');
        const headSrc = tap.recordingSources(headKey);
        assert.strictEqual(headSrc.from, headCh.heads.video.at, 'a reader coming now starts at the first byte');
        const since = Date.now();
        assert.strictEqual(tap.readerStartedAt(headKey, headSrc.url, since), null, 'no reader came yet');
        const early = await get(headPorts.video, `/${headKey}/`);
        assert.ok(await waitFor(() => early.bytes === headBytes), 'a reader that comes late gets the request from its first byte');
        assert.strictEqual(tap.readerStartedAt(headKey, headSrc.url, since), headSrc.from, "its time 0 is the head's first byte");
        open.write(fixture('mixed'));
        assert.ok(await waitFor(() => early.bytes === headBytes + fixture('mixed').length), 'then the live bytes, none twice');
        headCh.heads.video.at -= HEAD_MS + 1;   // the clock moved on past the head
        assert.strictEqual(tap.recordingSources(headKey).from, null, 'an old head is not offered');
        const sinceLate = Date.now();
        const late = await get(headPorts.video, `/${headKey}/`);
        await sleep(100);
        assert.strictEqual(late.bytes, 0, 'a reader after HEAD_MS gets only what comes next');
        assert.ok(tap.readerStartedAt(headKey, headSrc.url, sinceLate) >= sinceLate, 'and its time 0 is when it came');
        headCh.heads.video.at += HEAD_MS + 1;
        open.write(Buffer.alloc(HEAD_BYTES, 0x47));
        assert.ok(await waitFor(() => headCh.heads.video === null), 'a head past HEAD_BYTES is dropped, not grown');
        open.end();
        tap.destroyChannel(headKey);

        // Recording off when the publisher's request starts: nothing of it is kept, so a recording turned on later
        // never gets what came before. On, and the head keeps from then; off again, and it is emptied.
        tap.recordingWantedFor = async () => false;
        const offKey = fixtureKey('off');
        const offPorts = await openChannel(tap, offKey);
        const offPub = http.request({ host: '127.0.0.1', port: offPorts.video, path: `/${offKey}/640/480/`, method: 'POST', agent: false });
        offPub.on('error', () => {});
        const offCh = tap.channels.get(offKey);
        let offRead = 0;
        tap.registerDataTap(offKey, (kind, c) => { if (kind === 'video') offRead += c.length; });
        const one = fixture('mixed');
        for (let i = 0; i < 3; i++) offPub.write(one);
        assert.ok(await waitFor(() => offRead === 3 * one.length), 'the relay read what was sent');
        assert.strictEqual(offCh.heads.video.bytes, 0, 'nothing is kept while recording is off');
        assert.strictEqual(tap.recordingSources(offKey).from, null, 'no head is offered');
        const offReader = await get(offPorts.video, `/${offKey}/`);
        offPub.write(one);
        assert.ok(await waitFor(() => offRead === 4 * one.length && offReader.bytes === one.length), 'a reader gets only what comes after it');
        offReader.res.destroy();
        const onAsked = Date.now();
        tap.recordingObserved(offKey, true, onAsked);
        offPub.write(one);
        offPub.write(one);
        assert.ok(await waitFor(() => offCh.heads.video.bytes === 2 * one.length), 'once recording is on, the head keeps from then');
        tap.recordingObserved(offKey, false, onAsked - 1);
        assert.strictEqual(offCh.heads.video.bytes, 2 * one.length, 'an older answer that comes late changes nothing');
        tap.recordingObserved(offKey, false);
        assert.ok(offCh.heads.video.bytes === 0 && offCh.heads.video.chunks.length === 0 && !offCh.keep.from, 'off again: the head is emptied');
        offPub.write(one);
        assert.ok(await waitFor(() => offRead === 7 * one.length) && offCh.heads.video.bytes === 0, 'and keeps nothing more');
        offPub.end();
        tap.destroyChannel(offKey);

        // Picture on the video port, sound from a second publisher on the audio port that started 1 s later. Media's
        // ffmpeg starts each port's bytes at 0 on its own, so both pulls must start at the same moment (as two live
        // readers do), else the VOD's sound plays 1 s early. The clock moves on instead of a wait.
        tap.recordingWantedFor = async () => true;
        const realNow = Date.now;
        let skew = 0;
        Date.now = () => realNow() + skew;
        try {
            const syncKey = fixtureKey('sync');
            const syncPorts = await openChannel(tap, syncKey);
            const syncCh = tap.channels.get(syncKey);
            const pub = (port) => {
                const r = http.request({ host: '127.0.0.1', port, path: `/${syncKey}/640/480/`, method: 'POST', agent: false });
                r.on('error', () => {});
                return r;
            };
            const pic = pub(syncPorts.video);
            const frame = fixture('mixed');
            for (let i = 0; i < 3; i++) pic.write(frame);
            assert.ok(await waitFor(() => syncCh.heads.video?.bytes === 3 * frame.length), 'the picture is kept');
            skew += 1000;
            const snd = pub(syncPorts.audio);
            const beep = fixture('audio');
            snd.write(beep);
            assert.ok(await waitFor(() => syncCh.heads.audio?.bytes === beep.length), 'the sound is kept');
            pic.write(frame);
            assert.ok(await waitFor(() => syncCh.heads.video.bytes === 4 * frame.length));
            skew += 500;
            const syncSrc = tap.recordingSources(syncKey);
            assert.ok(syncSrc.audioUrl, 'both ports are pulled');
            const syncSince = Date.now();
            const vPull = await get(syncPorts.video, `/${syncKey}/`);
            const aPull = await get(syncPorts.audio, `/${syncKey}/`);
            assert.ok(await waitFor(() => aPull.bytes === beep.length), 'the sound pull gets its whole head');
            assert.ok(await waitFor(() => vPull.bytes >= frame.length));
            assert.strictEqual(vPull.bytes, frame.length, 'the picture pull starts when the sound started, not 1 s before it');
            const vFrom = tap.readerStartedAt(syncKey, syncSrc.url, syncSince);
            const aFrom = tap.readerStartedAt(syncKey, syncSrc.audioUrl, syncSince);
            assert.ok(vFrom >= aFrom && vFrom - aFrom < 500, `both pulls start at the same moment (picture ${vFrom - aFrom} ms after the sound)`);
            assert.strictEqual(syncSrc.from, vFrom, 'recordingSources offers that start');
            vPull.res.destroy();
            aPull.res.destroy();
            snd.end();

            // A sound request older than HEAD_MS keeps no head: its pull starts now, so the picture's does too.
            const sndHead = syncCh.heads.audio;
            const late = pub(syncPorts.audio);
            late.write(beep);
            assert.ok(await waitFor(() => syncCh.heads.audio && syncCh.heads.audio !== sndHead && syncCh.heads.audio.bytes === beep.length));
            skew += HEAD_MS + 1;
            late.write(beep);
            assert.ok(await waitFor(() => syncCh.heads.audio === null), 'the old sound head is dropped');
            const pic2 = pub(syncPorts.video);
            pic2.write(frame);
            assert.ok(await waitFor(() => syncCh.heads.video?.bytes === frame.length), 'a new picture request is kept');
            const lateSrc = tap.recordingSources(syncKey);
            assert.strictEqual(lateSrc.from, null, 'no head is offered while the sound has none');
            const sinceSync = Date.now();
            const vLate = await get(syncPorts.video, `/${syncKey}/`);
            assert.ok(await waitFor(() => syncCh.readers.video.size === 1));
            assert.ok(tap.readerStartedAt(syncKey, lateSrc.url, sinceSync) >= sinceSync, "the picture pull's time 0 is when it came");
            pic2.write(frame);
            assert.ok(await waitFor(() => vLate.bytes >= frame.length));
            assert.strictEqual(vLate.bytes, frame.length, 'the picture pull gets only what comes after it, as the sound pull does');
            vLate.res.destroy();
            pic.end(); pic2.end(); late.end();
            tap.destroyChannel(syncKey);
        } finally {
            Date.now = realNow;
        }
        console.log('✅ picture and sound kept on two ports start at the same moment');

        // A reader that stops reading is dropped at 8 MB; the publisher and a reader that keeps up are not.
        const slow = net.connect(ports.video, '127.0.0.1');
        await once(slow, 'connect');
        slow.write(`GET /${key}/ HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n`);
        slow.pause();
        assert.ok(await waitFor(() => tap.channels.get(key).readers.video.size === 2), 'the slow reader is attached');
        const before = reader.bytes;
        const big = Buffer.alloc(256 * 1024, 0x47);
        // The kernel's loopback buffers hold tens of MB before anything waits in the relay: publish until the drop
        // (two chunks more, so a chunk after it arrives too), up to 200 MB.
        let sent = 0;
        let extra = 2;
        const status = await new Promise((resolve) => {
            const req = http.request({ host: '127.0.0.1', port: ports.video, path: `/${key}/`, method: 'POST', agent: false }, (res) => {
                res.resume(); res.on('end', () => resolve(res.statusCode));
            });
            req.on('error', () => resolve('error'));
            const next = () => {
                if (tap.channels.get(key).readers.video.size === 1) extra--;
                if (extra < 0 || sent >= 200 * 1024 * 1024) return req.end();
                sent += big.length;
                if (req.write(big)) setImmediate(next); else req.once('drain', next);
            };
            next();
        });
        assert.strictEqual(status, 200, 'the publisher is never dropped');
        assert.ok(await waitFor(() => tap.channels.get(key).readers.video.size === 1), 'the slow reader is dropped');
        assert.ok(sent > MAX_READER_BUFFER, 'it was dropped only once it fell behind');
        assert.ok(await waitFor(() => reader.bytes - before === sent, 10000), 'the reader that keeps up gets everything');
        assert.ok(logged.some((l) => /Dropped a video recording reader/.test(l)));
        slow.destroy();

        tap.destroyChannel(key);
        assert.ok(await waitFor(() => reader.ended), 'ending the channel ends its readers cleanly');
    } finally { tap.closeAll(); }

    // ── 2. The recorder: first media starts it, in the slot's mode ───────────
    const mkUser = async (username) => {
        await db.createUser({ username, email: `${username}@x`, password_hash: 'x', display_name: username, stream_key: `${username}-acct`.padEnd(40, '0') });
        const id = (await db.get('SELECT id FROM users WHERE username = ?', [username])).id;
        await db.ensureChannel(id);
        return id;
    };
    const slot = async (uid, slug, key) => Number((await db.run('INSERT INTO managed_streams (user_id, slug, title, protocol, stream_key, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ov_now(), ov_now()) RETURNING id', [uid, slug, `${slug} title`, 'jsmpeg', key])).lastInsertRowid);
    const liveStream = async (uid, ms) => Number((await db.run(
        `INSERT INTO streams (user_id, managed_stream_id, title, protocol, is_live, viewer_count, started_at, created_at)
         VALUES (?, ?, 'jsmpeg rec', 'jsmpeg', 1, 0, ov_now(), ov_now()) RETURNING id`, [uid, ms])).lastInsertRowid);
    const modes = new Map();
    db.resolveStreamRecordingMode = async (stream) => { const m = modes.get(Number(stream.id)); return (typeof m === 'function' ? m() : m) || 'vod'; };
    const uid = await mkUser('jsrec');
    const vodFor = (sid) => [...media.vods.values()].find((v) => v.body.stream_id === sid);

    // a) VOD mode: the publisher's first media starts the recording; nobody opened the endpoint page.
    const keyA = fixtureKey('slot-a');
    const a = await liveStream(uid, await slot(uid, 'jsa', keyA));
    const portsA = await openChannel(relay, keyA);
    const feed = (port, key, n) => post(port, key, Array.from({ length: n }, () => fixture('mixed')), 30);
    const pubA = feed(portsA.video, keyA, 120);
    const fedA = 120 * fixture('mixed').length;
    assert.ok(await waitFor(() => recorder.getActiveRecording(a)?.mediaStartedAt), 'recording started from first media');
    const recA = recorder.getActiveRecording(a);
    assert.strictEqual(recA.type, 'mpegts');
    const vodA = vodFor(a);
    assert.strictEqual(vodA.body.meta.protocol, 'jsmpeg');
    assert.strictEqual(vodA.ingest.url, `http://127.0.0.1:${portsA.video}/${keyA}/`, 'Media pulls the loopback relay');
    assert.ok(!('audio_url' in vodA.ingest), 'no audio URL while the audio port is idle');
    assert.ok(await waitFor(() => vodA.pulls[0].bytes > 0), 'Media receives the stream');
    assert.strictEqual(vodA.pulls[0].type, 'video/mp2t');
    assert.strictEqual(media.vods.size, 1, 'one VOD for many publisher chunks');
    const pullA = await waitFor(() => relay.channels.get(keyA).attached.video);
    assert.ok(pullA.from < pullA.at, "Media's pull got the stream from before it came");
    assert.strictEqual(recA.mediaStartedAt, pullA.from, "the VOD's time 0 is the first byte Media got, not when the ingest answered");

    // A Media restart ends its ingest: the status check finishes that part and the heal starts the next one.
    vodA.status = 'finalized';
    recA.startedAt -= 60000;
    assert.deepStrictEqual(await recorder.checkActiveRecordings(), [a], 'the JSMPEG part is checked like RTMP');
    assert.ok(await waitFor(() => recorder.getActiveRecording(a)?.mediaStartedAt && recorder.getActiveRecording(a) !== recA), 'reconcile heals a JSMPEG stream');
    const vodA2 = media.vods.get(Number(recorder.getActiveRecording(a).vodId));
    assert.ok(vodA2 && vodA2 !== vodA && vodA2.ingest.url === vodA.ingest.url);

    // Ending the stream as DELETE /api/streams/:id does: stop (finalize), then the channel goes and its readers end.
    await pubA;
    assert.ok(await waitFor(() => vodA.pulls[0].bytes === fedA), 'Media got every byte from the first, not only those after the recording started');
    recorder.stopRecording(a);
    relay.destroyChannel(keyA);
    assert.ok(await waitFor(() => vodA2.status === 'finalized'), 'ending the stream finalizes the VOD');
    assert.ok(await waitFor(() => vodA2.pulls.every((p) => p.ended)), "Media's pull ends after the last bytes");
    assert.ok(!recorder.getActiveRecording(a));

    // b) Picture and sound on their own ports: both are pulled.
    const keyB = fixtureKey('slot-b');
    const b = await liveStream(uid, await slot(uid, 'jsb', keyB));
    const portsB = await openChannel(relay, keyB);
    const pubB = Promise.all([feed(portsB.video, keyB, 30), post(portsB.audio, keyB, Array.from({ length: 30 }, () => fixture('audio')), 30)]);
    assert.ok(await waitFor(() => recorder.getActiveRecording(b)?.mediaStartedAt));
    assert.strictEqual(vodFor(b).ingest.audio_url, `http://127.0.0.1:${portsB.audio}/${keyB}/`, 'the live audio port is recorded too');
    await pubB;
    recorder.stopRecording(b);
    relay.destroyChannel(keyB);

    // c) Recording off on the slot: nothing is made in Media.
    const keyC = fixtureKey('slot-c');
    const c = await liveStream(uid, await slot(uid, 'jsc', keyC));
    modes.set(c, 'none');
    const portsC = await openChannel(relay, keyC);
    await feed(portsC.video, keyC, 15);
    await sleep(400);
    assert.ok(!recorder.getActiveRecording(c) && !vodFor(c), 'mode none records nothing');
    relay.destroyChannel(keyC);

    // f) VOD and clips off when the picture starts, VOD on a moment later, then sound arrives on the audio port: the
    //    sound's request starts the recording, and Media gets only picture bytes read after recording was turned on.
    const keyF = fixtureKey('slot-f');
    const f = await liveStream(uid, await slot(uid, 'jsf', keyF));
    modes.set(f, 'none');
    const portsF = await openChannel(relay, keyF);
    let readF = 0;
    relay.registerDataTap(keyF, (kind, c) => { if (kind === 'video') readF += c.length; });
    const pubF = feed(portsF.video, keyF, 60);
    const fedF = 60 * fixture('mixed').length;
    assert.ok(await waitFor(() => readF >= 10 * fixture('mixed').length && !recorder._jsmpegStarts.has(keyF)), 'the picture is sent and its start declined');
    assert.ok(!recorder.getActiveRecording(f) && !vodFor(f), 'recording off: nothing started');
    assert.strictEqual(relay.channels.get(keyF).heads.video.bytes, 0, 'and nothing of the picture is kept');
    modes.set(f, 'vod');
    const readBeforeOn = readF;
    const pubFa = post(portsF.audio, keyF, Array.from({ length: 40 }, () => fixture('audio')), 30);
    assert.ok(await waitFor(() => recorder.getActiveRecording(f)?.mediaStartedAt), 'the sound starts the recording');
    const vodF = vodFor(f);
    assert.strictEqual(vodF.ingest.url, `http://127.0.0.1:${portsF.video}/${keyF}/`);
    await Promise.all([pubF, pubFa]);
    recorder.stopRecording(f);
    relay.destroyChannel(keyF);
    assert.ok(await waitFor(() => vodF.pulls.length && vodF.pulls.every((p) => p.ended)), "Media's pulls end");
    assert.strictEqual(readF, fedF);
    assert.ok(vodF.pulls[0].bytes > 0, 'Media gets the picture');
    assert.ok(vodF.pulls[0].bytes <= fedF - readBeforeOn, `the replay holds no picture from before recording was on (${vodF.pulls[0].bytes} of ${fedF - readBeforeOn} bytes after)`);

    // g) Recording on at the first media and off before the settle wait ends: nothing is recorded or kept.
    const keyG = fixtureKey('slot-g');
    const g = await liveStream(uid, await slot(uid, 'jsg', keyG));
    let askedG = 0;
    modes.set(g, () => (++askedG <= 2 ? 'vod' : 'none'));   // the request's own question, the first media, then after the wait
    const portsG = await openChannel(relay, keyG);
    const pubG = feed(portsG.video, keyG, 20);
    assert.ok(await waitFor(() => askedG >= 3 && !recorder._jsmpegStarts.has(keyG)), 'the mode is asked again after the wait');
    assert.ok(!recorder.getActiveRecording(g) && !vodFor(g), 'turned off meanwhile: nothing is recorded');
    assert.ok(relay.channels.get(keyG).heads.video.bytes === 0 && !relay.channels.get(keyG).keep.from, 'and nothing is kept');
    await pubG;
    relay.destroyChannel(keyG);

    // e) The stream ends while the recorder waits for Media's pull to learn time 0: the part is not announced.
    media.pullDelayMs = 800;
    const keyE = fixtureKey('slot-e');
    const e = await liveStream(uid, await slot(uid, 'jse', keyE));
    const portsE = await openChannel(relay, keyE);
    const pubE = feed(portsE.video, keyE, 40);
    assert.ok(await waitFor(() => vodFor(e)?.ingest), 'Media was asked to pull');
    recorder.stopRecording(e);
    await sleep(1200);
    assert.ok(!logged.some((l) => l.includes(`ingest started: stream ${e} `)), 'a stopped part is not announced as started');
    assert.ok(!recorder.getActiveRecording(e) && await waitFor(() => vodFor(e).status === 'finalized'), 'it is finalized');
    await pubE;
    relay.destroyChannel(keyE);
    media.pullDelayMs = 0;

    // d) A Media without the route yet: one clear line, and no ghost VOD.
    media.mpegts = false;
    const keyD = fixtureKey('slot-d');
    const d = await liveStream(uid, await slot(uid, 'jsd', keyD));
    const portsD = await openChannel(relay, keyD);
    const pubD = feed(portsD.video, keyD, 20);
    assert.ok(await waitFor(() => logged.some((l) => l.includes(`JSMPEG stream ${d} is not recorded`))), 'a clear line');
    await pubD;
    assert.ok(await waitFor(() => !vodFor(d)), 'the empty VOD is deleted');
    assert.ok(!recorder.getActiveRecording(d));
    const vodsMade = media.next;
    await post(portsD.video, keyD, [fixture('mixed')]);   // the publisher still sends: both the start and the heal try
    assert.ok(relay.recordingSources(keyD));
    await recorder.reconcileLiveRecordings();
    await sleep(400);
    assert.strictEqual(media.next, vodsMade, 'the heal does not make a VOD shell a minute while Media lacks the route');
    assert.strictEqual(logged.filter((l) => l.includes(`stream ${d}`) && /\[VOD\]/.test(l) && /fail|error|not recorded/i.test(l)).length, 1, 'one line, not a stack');
    relay.destroyChannel(keyD);

    // The stream keys are in the pull URLs and never in a log line.
    for (const key of [keyA, keyB, keyC, keyD, keyE, keyF, keyG]) assert.ok(!logged.some((l) => l.includes(key)), 'no log line holds a stream key');

    relay.closeAll();
    fakeMedia.close();
    console.log('jsmpeg-recording: ok');
    process.exit(0);
})().catch((err) => { process.stderr.write(`${err.stack || err}\n`); process.exit(1); });
