'use strict';
// First media (streams.media_seen_at, migration 0058; server/streaming/first-media.js): every ingest path says once,
// the moment picture or sound arrives, that a stream is a stream. A row nothing ever reached reads "Didn't start" on
// the home, not "Not recorded", and is left out of the card's numbers.
//   node --import ./test/helpers/pg-preload.mjs test/stream-first-media.test.js
const assert = require('assert');
const fs = require('fs');
const path = require('path');

process.env.NODE_ENV = 'test';
console.warn = () => {};
const quiet = console.log;
console.log = (...a) => { if (!/^\[/.test(String(a[0]))) quiet(...a); };

const db = require('../server/db/database');
const first = require('../server/streaming/first-media');
const { subscribeInboundMediaPayload } = require('../server/streaming/rtp-trace');
const { JSMPEGRelay } = require('../server/streaming/jsmpeg-relay');
const { fixture: jsmpegSample, TS_SIZE } = require('./helpers/jsmpeg-first-media-fixtures');
const { summarizeHistory } = require('../server/home/recent-facts');
const http = require('http');
const { EventEmitter, once } = require('events');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const waitFor = async (fn, ms = 1000) => { const until = Date.now() + ms; for (;;) { const v = await fn(); if (v) return v; if (Date.now() > until) return null; await sleep(10); } };
// Send real transport chunks to the HTTP relay; optionally disconnect before the declared request ends.
const post = (port, key, data, { abort = false } = {}) => new Promise((resolve) => {
    const req = http.request({ host: '127.0.0.1', port, path: '/' + key, method: 'POST', agent: false,
        headers: { 'Content-Length': data.length + (abort ? TS_SIZE : 0) } }, (res) => {
        res.resume(); res.on('end', () => resolve(res.statusCode));
    });
    req.on('error', () => resolve('error'));
    req.write(data.subarray(0, TS_SIZE + 3)); // Deliberately cut a transport packet.
    setTimeout(() => {
        req.write(data.subarray(TS_SIZE + 3));
        if (abort) setTimeout(() => { req.destroy(); resolve('aborted'); }, 50);
        else req.end();
    }, 10);
});
// This fixture exercises real HTTP ingest, not the production port numbering. Bind each listener at port 0
// so the kernel assigns and holds the port in one operation (no find-free/rebind race across test processes).
const openRelayChannel = async (relay, key) => {
    relay.nextVideoPort = relay.nextAudioPort = 0;
    relay.createChannel(key);
    const { videoServer, audioServer } = relay.channels.get(key);
    await Promise.all([videoServer, audioServer].map(s => s.listening ? null : once(s, 'listening')));
    return { videoPort: videoServer.address().port, audioPort: audioServer.address().port };
};

(async () => {
    await db.initDb();
    const mk = async (username) => { await db.createUser({ username, email: `${username}@x`, password_hash: 'x', display_name: username, stream_key: username.padEnd(32, '0') }); const id = (await db.get('SELECT id FROM users WHERE username = ?', [username])).id; await db.ensureChannel(id); return id; };
    const slot = async (uid, slug) => Number((await db.run('INSERT INTO managed_streams (user_id, slug, title, protocol, stream_key, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ov_now(), ov_now()) RETURNING id', [uid, slug, `${slug} title`, 'webrtc', `${slug}-key-${uid}`])).lastInsertRowid);
    const stream = async (uid, { live = false, protocol = 'webrtc', ms = null, ago = 10 } = {}) => Number((await db.run(
        `INSERT INTO streams (user_id, managed_stream_id, title, protocol, is_live, viewer_count, started_at, ended_at, created_at)
         VALUES (?, ?, 't', ?, ?, 0, to_char(now() - make_interval(mins => ?), 'YYYY-MM-DD HH24:MI:SS'), ${live ? 'NULL' : "to_char(now() - make_interval(mins => ?), 'YYYY-MM-DD HH24:MI:SS')"}, ov_now()) RETURNING id`,
        live ? [uid, ms, protocol, 1, ago] : [uid, ms, protocol, 0, ago, ago - 1])).lastInsertRowid);
    const seenAt = async (id) => (await db.get('SELECT media_seen_at FROM streams WHERE id = ?', [id])).media_seen_at;
    const u1 = await mk('firstmedia');
    const u2 = await mk('firstmedia2');

    // The stamp itself: once, and never a throw.
    const a = await stream(u1);
    assert.strictEqual(await seenAt(a), null, 'a new row has no media yet');
    assert.strictEqual(await db.noteStreamMedia(a), true);
    assert.ok(await seenAt(a), 'stamped');
    assert.strictEqual(await db.noteStreamMedia(a), 'already', 'the first time only');
    assert.strictEqual(await db.noteStreamMedia(99999999), false, 'no row: no throw');
    assert.strictEqual(await db.noteStreamMedia('x'), false);

    // A real database write failure is a retryable result (distinct from an already-stamped row).
    const b = await stream(u1);
    await globalThis.__ovLiveDdl(`
        CREATE FUNCTION test_first_media_failure() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
            IF NEW.id = ${b} AND OLD.media_seen_at IS NULL AND NEW.media_seen_at IS NOT NULL THEN
                RAISE EXCEPTION 'fixture: media stamp write failed';
            END IF;
            RETURN NEW;
        END $$;
        CREATE TRIGGER test_first_media_failure BEFORE UPDATE ON streams
        FOR EACH ROW EXECUTE PROCEDURE test_first_media_failure();
    `);
    assert.strictEqual(await db.noteStreamMedia(b), null, 'failure cannot look like no change');
    assert.strictEqual(await seenAt(b), null, 'the failed write was not persisted');
    const realNote = db.noteStreamMedia;
    let calls = 0;
    let release;
    const firstFailure = new Promise((resolve) => { release = resolve; });
    db.noteStreamMedia = async (id) => {
        calls++;
        const result = await realNote(id);
        if (calls === 1) release(result);
        return result;
    };
    try {
        const note = first.note(b);
        assert.strictEqual(await firstFailure, null);
        assert.strictEqual(await first.note(b), false, 'one retry ladder per stream');
        await globalThis.__ovLiveDdl('DROP TRIGGER test_first_media_failure ON streams; DROP FUNCTION test_first_media_failure();');
        assert.ok(await waitFor(() => seenAt(b), 2000), 'the original evidence survives a transient failure');
        assert.strictEqual(await note, true);
        assert.strictEqual(await first.note(b), false, 'no duplicate stamp once persisted');
        assert.strictEqual(calls, 2);
    } finally {
        db.noteStreamMedia = realNote;
    }
    const exhausted = await stream(u1);
    let failedCalls = 0;
    db.noteStreamMedia = async () => { failedCalls++; return null; };
    try {
        const attempts = first.note(exhausted);
        assert.ok(await waitFor(() => failedCalls === 3, 4000), 'two delayed attempts after the initial failure');
        assert.strictEqual(await attempts, false, 'retry is bounded');
        assert.strictEqual(await seenAt(exhausted), null, 'failed attempts do not claim data was stored');
    } finally {
        db.noteStreamMedia = realNote;
    }
    assert.strictEqual(await first.note(exhausted), true, 'new evidence can try again once the earlier ladder is exhausted');

    // A producer registered with the real event shape. No payload trace means no media, even if stats show bytes.
    let polls = 0;
    const producer = () => Object.assign(new EventEmitter(), {
        observer: new EventEmitter(), asked: [],
        async getStats() { polls++; return [{ packetCount: 200, byteCount: 4800 }]; },
        async enableTraceEvent(types) { this.asked.push(types); },
    });
    const c = await stream(u1);
    const silent = producer();
    first.watchSfuProducer(`stream-${c}`, silent);
    await sleep(30);
    assert.strictEqual(await seenAt(c), null, 'transport bytes cannot prove media');
    silent.emit('transportclose');
    assert.strictEqual(silent.listenerCount('trace'), 0, 'transport close removes the listener');
    assert.strictEqual(silent.observer.listenerCount('close'), 0);
    const directlyClosed = producer();
    first.watchSfuProducer(`stream-${c}`, directlyClosed);
    directlyClosed.closed = true;
    directlyClosed.observer.emit('close');
    assert.strictEqual(directlyClosed.listenerCount('trace'), 0, 'producer close also removes the listener');
    const denied = producer();
    denied.enableTraceEvent = async () => { throw new Error('trace unavailable'); };
    first.watchSfuProducer(`stream-${c}`, denied);
    await sleep(30);
    assert.strictEqual(denied.listenerCount('trace'), 0);
    assert.strictEqual(await seenAt(c), null, 'an unavailable trace cannot fall back to a padding-inclusive byte count');
    const unrelated = producer();
    first.watchSfuProducer('call-12', unrelated);
    assert.strictEqual(unrelated.listenerCount('trace'), 0, 'not a stream room');

    // The SFU, on ingress: even a producer that sends exactly one packet is seen. Real payloadSize is bigint.
    const d = await stream(u1);
    const quick = producer();
    const sibling = producer();
    first.watchSfuProducer(`stream-${d}`, quick);
    first.watchSfuProducer(`stream-${d}`, sibling);
    let recorderPackets = 0;
    const releaseRecorder = subscribeInboundMediaPayload(quick, () => recorderPackets++);
    assert.deepStrictEqual(quick.asked[0], ['rtp']);
    assert.deepStrictEqual(sibling.asked[0], ['rtp']);
    const trace = (type, direction, rtpPacket) => quick.emit('trace', { type, direction, info: { rtpPacket } });
    trace('rtp', 'in', { payloadType: 127, size: 20n, payloadSize: 0n });
    trace('rtp', 'in', { payloadType: 96, size: 20n, payloadSize: 0n });
    trace('rtp', 'in', { payloadType: 96, size: 20n });
    trace('keyframe', 'in', undefined);
    trace('rtp', 'out', { payloadType: 96, payloadSize: 100n });
    await sleep(20);
    assert.strictEqual(await seenAt(d), null, 'empty ordinary RTP, padding, missing payload and outbound traces are not media');
    trace('rtp', 'in', { payloadType: 96, size: 1200n, payloadSize: 1180n });
    assert.ok(await waitFor(() => seenAt(d)), 'the first packet containing media is seen');
    assert.strictEqual(polls, 0, 'without polling aggregate bytes');
    assert.strictEqual(quick.listenerCount('trace'), 1, 'the first-media release leaves the recorder observer active');
    assert.deepStrictEqual(quick.asked, [['rtp']], 'first-media never disables the worker trace needed by the recorder');
    trace('rtp', 'in', { payloadType: 96, size: 1200n, payloadSize: 1180n });
    assert.strictEqual(recorderPackets, 2, 'the recorder receives a second packet after first-media completed');
    releaseRecorder();
    await Promise.resolve();
    assert.deepStrictEqual(quick.asked[1], [], 'native tracing stops after the last subscriber releases');
    quick.closed = true;
    quick.observer.emit('close');
    assert.strictEqual(quick.listenerCount('trace'), 0);
    assert.strictEqual(sibling.listenerCount('trace'), 0, 'a successful stamp stops the silent sibling too');
    assert.deepStrictEqual(sibling.asked[1], [], 'the silent sibling releases native trace');

    const stampedElsewhere = await stream(u1);
    const lateMic = producer(), lateCam = producer();
    first.watchSfuProducer(`stream-${stampedElsewhere}`, lateMic);
    first.watchSfuProducer(`stream-${stampedElsewhere}`, lateCam);
    assert.strictEqual(await db.noteStreamMedia(stampedElsewhere), true);
    assert.strictEqual(await first.note(stampedElsewhere), false, 'the other process won the stamp');
    assert.ok(await waitFor(() => !lateMic.listenerCount('trace') && !lateCam.listenerCount('trace')),
        'the last native leases drain after the idempotent stamp');
    for (const p of [lateMic, lateCam]) {
        assert.strictEqual(p.listenerCount('trace'), 0, 'an idempotent stamp also stops both producers');
        assert.deepStrictEqual(p.asked[1], []);
    }

    const slowStamp = await stream(u1);
    const slowMic = producer(), slowCam = producer();
    first.watchSfuProducer(`stream-${slowStamp}`, slowMic);
    first.watchSfuProducer(`stream-${slowStamp}`, slowCam);
    let finishSlow;
    db.noteStreamMedia = () => new Promise((resolve) => { finishSlow = resolve; });
    try {
        slowMic.emit('trace', { type: 'rtp', direction: 'in', info: { rtpPacket: { payloadType: 111, payloadSize: 100n } } });
        assert.strictEqual(slowCam.listenerCount('trace'), 1, 'the residual probe is initially active');
        assert.ok(await waitFor(() => !slowCam.listenerCount('trace'), 4500), 'a hung write cannot leave a residual probe on');
        assert.deepStrictEqual(slowCam.asked[1], []);
        finishSlow(await realNote(slowStamp));
        assert.ok(await seenAt(slowStamp), 'cleanup never discards the evidence already queued for writing');
    } finally { db.noteStreamMedia = realNote; }

    // The pinned library's packet parser, classification and standalone watcher lifecycle are exercised in
    // rtmp-first-media.test.js. Here the same parser is wired through Live's prePublish setup and the real database.
    // No RTMP listeners or external calls: fake server orchestration with real per-session packet parsing. A
    // publisher sends and disconnects while its stream is being set up (its first database call is held).
    {
        const { createPublisher, video } = require('./helpers/rtmp-first-media-session');
        const stub = (rel, exports) => { const f = require.resolve(path.join(__dirname, '..', rel)); require.cache[f] = { id: f, filename: f, loaded: true, exports }; };
        class FakeNMS {
            constructor() { this.handlers = {}; this.sessions = new Map(); }
            on(ev, fn) { this.handlers[ev] = fn; }
            getSession(id) { return this.sessions.get(id); }
            run() {}
            stop() {}
        }
        stub('node_modules/node-media-server', FakeNMS);
        stub('server/streaming/recorder', { stopRecording() {}, startRecording() {}, stopAll() {} });
        stub('server/streaming/live-events', { announceGoLive() {} });
        stub('server/openre/authority', { refusesLiveIngest: async () => false });
        stub('server/indexnow-notify', { pingStreamStarted() {} });
        const rtmp = require('../server/streaming/rtmp-server');
        rtmp.start();
        const u3 = await mk('firstmedia3');
        const key = 'firstmedia3'.padEnd(32, '0');
        const publisher = createPublisher();
        publisher.session.publishStreamPath = `/live/${key}`;
        const id = publisher.session.id;
        rtmp.nms.sessions.set(id, publisher.session);
        const realLookup = db.getUserByStreamKey;
        let release = null;
        db.getUserByStreamKey = (k) => new Promise((resolve) => { release = () => resolve(realLookup.call(db, k)); });
        let publishing;
        try {
            publishing = rtmp.nms.handlers.prePublish(id, `/live/${key}`, {});
            assert.ok(await waitFor(() => release), 'the setup is waiting on its first database call');
            publisher.send(9, video.config);
            publisher.send(9, video.frame); // First picture, before disconnect and before the stream row exists.
            await rtmp.nms.handlers.donePublish(id, `/live/${key}`, {});
            publisher.close();
            rtmp.nms.sessions.delete(id);
        } finally {
            db.getUserByStreamKey = realLookup;
            if (release) release();
        }
        await publishing;
        const made = await db.get('SELECT id, media_seen_at FROM streams WHERE user_id = ? ORDER BY id DESC LIMIT 1', [u3]);
        assert.ok(made && made.id, 'the setup made the stream');
        assert.ok(await waitFor(() => seenAt(made.id)), 'and the publisher that left during it is counted as one that sent media');
        // A publisher refused before anything is awaited is not watched.
        const bad = { rejected: false, reject() { this.rejected = true; } };
        rtmp.nms.sessions.set('sess-bad', bad);
        await rtmp.nms.handlers.prePublish('sess-bad', '/live/x', {});
        assert.strictEqual(bad.rejected, true);
        assert.strictEqual(first._watching.size, 0, 'a refused publisher is not watched');
        assert.strictEqual(rtmp.activeStreams.has(key), false, 'the departed publisher leaves no live recording slot or heartbeat');

        // Native RTMP rollback after a Go Live OpenRestream reservation: the waiting row has an unpublished
        // reservation, so the real ingest predicate must admit it; its first picture then publishes it.
        const u4 = await mk('firstmedia4');
        const rollbackKey = 'rtmprollback4'.padEnd(32, '0');
        const rollbackSlot = Number((await db.run(`INSERT INTO managed_streams (user_id, slug, title, protocol, stream_key, ingest_authority, openre_stream_id, created_at, updated_at)
            VALUES (?, ?, 'Rollback slot', 'rtmp', ?, 'openre', ?, ov_now(), ov_now()) RETURNING id`,
        [u4, 'rtmp-rollback-4', rollbackKey, 'std_rollback4'])).lastInsertRowid);
        const waitingReservation = Number((await db.createStream({ user_id: u4, managed_stream_id: rollbackSlot,
            protocol: 'rtmp', title: 'Waiting reservation', awaitOpenrePublication: true })).lastInsertRowid);
        await db.run("UPDATE managed_streams SET ingest_authority = 'live' WHERE id = ?", [rollbackSlot]);
        const rollbackPublisher = createPublisher();
        rollbackPublisher.session.publishStreamPath = `/live/${rollbackKey}`;
        const rollbackSessionId = rollbackPublisher.session.id;
        rtmp.nms.sessions.set(rollbackSessionId, rollbackPublisher.session);
        await rtmp.nms.handlers.prePublish(rollbackSessionId, `/live/${rollbackKey}`, {});
        assert.strictEqual(rtmp.activeStreams.get(rollbackKey)?.streamId, waitingReservation, 'native RTMP rollback binds the waiting reservation row');
        rollbackPublisher.send(9, video.config);
        rollbackPublisher.send(9, video.frame);
        assert.ok(await waitFor(() => seenAt(waitingReservation)), 'first native picture on the reservation is noted');
        assert.ok(await db.get('SELECT 1 FROM stream_openre_reservations WHERE stream_id = ? AND published_at IS NOT NULL', [waitingReservation]), 'first picture publishes the waiting reservation');
        await rtmp.nms.handlers.donePublish(rollbackSessionId, `/live/${rollbackKey}`, {});
        rollbackPublisher.close();
        rtmp.nms.sessions.delete(rollbackSessionId);
    }

    // JSMPEG: the newest stream of the key with proven media, live or not: an encoder that sends its first picture and drops at once is still a stream that had media.
    const js = await slot(u1, 'js');
    const g = await stream(u1, { protocol: 'jsmpeg', ms: js, live: true });
    assert.strictEqual(await first.noteJsmpegKey(`js-key-${u1}`), true);
    assert.ok(await seenAt(g));
    assert.strictEqual(await first.noteJsmpegKey('no-such-key'), false);
    const js2 = await slot(u2, 'js');
    const h = await stream(u2, { protocol: 'jsmpeg', ms: js2 });
    assert.strictEqual(await first.noteJsmpegKey(`js-key-${u2}`), true, 'the newest stream of the key, ended or not');
    assert.ok(await seenAt(h), 'and it is stamped');

    // JSMPEG: one notifier per encoder request: the first coded frame notes the key, later frames do not.
    const js3 = await slot(u1, 'js3');
    const once = first.jsmpegRequestNotifier('js3-key-' + u1);
    once(jsmpegSample('video'));
    await sleep(30);
    const m = await stream(u1, { protocol: 'jsmpeg', ms: js3 });
    once(jsmpegSample('video'));
    await sleep(30);
    assert.strictEqual(await seenAt(m), null, 'one request notes once');
    first.jsmpegRequestNotifier('js3-key-' + u1)(jsmpegSample('video'));
    assert.ok(await waitFor(() => seenAt(m)), 'the next request has its own');
    // The relay itself: an encoder that aborts can never leave the next request unobserved.
    const js4 = await slot(u1, 'js4');
    const key4 = 'js4-key-' + u1;
    const relay = new JSMPEGRelay();
    try {
        const ports = await openRelayChannel(relay, key4);
        const n1 = await stream(u1, { protocol: 'jsmpeg', ms: js4 });
        await post(ports.videoPort, key4, Buffer.alloc(16, 1));
        await post(ports.videoPort, key4, jsmpegSample('video').subarray(0, TS_SIZE * 3), { abort: true });
        assert.strictEqual(await seenAt(n1), null, 'arbitrary bytes and actual FFmpeg transport headers do not prove media');
        await post(ports.videoPort, key4, jsmpegSample('video'), { abort: true });
        assert.ok(await waitFor(() => seenAt(n1)), 'a real encoded picture counts even if the HTTP request aborts');
        const n2 = await stream(u1, { protocol: 'jsmpeg', ms: js4 });
        await post(ports.videoPort, key4, jsmpegSample('mixed'));
        assert.ok(await waitFor(() => seenAt(n2)), 'the next encoder request is watched on its own');
        const js5 = await slot(u1, 'js5');
        const key5 = 'js5-key-' + u1;
        const ports5 = await openRelayChannel(relay, key5);
        const boundPorts = [ports.videoPort, ports.audioPort, ports5.videoPort, ports5.audioPort];
        assert.ok(boundPorts.every(port => port > 0) && new Set(boundPorts).size === 4, 'each real listener owns its assigned port');
        const n3 = await stream(u1, { protocol: 'jsmpeg', ms: js5 });
        await post(ports5.audioPort, key5, jsmpegSample('audio'));
        assert.ok(await waitFor(() => seenAt(n3)), 'sound alone is media too');
    } finally { relay.closeAll(); }

    // The card's numbers leave a stream that never started out; its row stays, marked.
    const now = Date.parse('2026-12-17T12:00:00Z');
    const real = { id: 1, title: 't', started_at: '2026-12-16 10:00:00', ended_at: '2026-12-16 10:10:00', duration_seconds: 600, is_live: false, media_seen_at: '2026-12-16 10:00:01' };
    const never = { id: 2, title: 't', started_at: '2026-12-17 11:00:00', ended_at: '2026-12-17 11:00:18', duration_seconds: 18, is_live: false, media_seen_at: null };
    const facts = summarizeHistory([real, never], now);
    assert.deepStrictEqual([facts.streams_this_week, facts.hours_this_week, facts.last_stream_seconds], [1, 0.2, 600], 'only the stream that started counts');
    assert.deepStrictEqual(facts.streams.map((s) => [s.id, s.media_seen_at]), [[2, null], [1, '2026-12-16 10:00:01']], 'both rows are listed');
    const before = { id: 3, title: 't', started_at: '2026-12-15 10:00:00', ended_at: '2026-12-15 10:10:00', duration_seconds: 600, is_live: false };
    const old = summarizeHistory([before], now);
    assert.deepStrictEqual([old.streams_this_week, old.streams[0].media_seen_at], [1, undefined], 'a row without the column counts as before');

    // Every ingest path is wired, and the tile says it.
    const read = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');
    assert.match(read('migrations/0058_stream_media_seen.sql'), /^-- phase: expand$/m);
    assert.ok(read('server/streaming/broadcast-server.js').includes("require('./first-media').watchSfuProducer(roomId, made.producer);"));
    assert.ok(read('server/streaming/whip-handler.js').includes("require('./first-media').watchSfuProducer(roomId, producer);"));
    const rtmpSrc = read('server/streaming/rtmp-server.js');
    const preSrc = rtmpSrc.slice(rtmpSrc.indexOf("this.nms.on('prePublish'"), rtmpSrc.indexOf("this.nms.on('donePublish'"));
    const watch = preSrc.indexOf('watchRtmpSession(this.nms, id,');
    assert.ok(watch >= 0 && watch < preSrc.indexOf('await '), 'the publisher is watched before anything is awaited');
    assert.ok(preSrc.indexOf('publisher.bind(streamId)') > preSrc.indexOf('await '), 'and its evidence is attached to the stream once it is known');
    const relaySrc = read('server/streaming/jsmpeg-relay.js');
    assert.strictEqual(relaySrc.split("require('./first-media').jsmpegRequestNotifier(streamKey)").length - 1, 2, 'each encoder request, picture or sound, has its own notifier');
    assert.ok(!relaySrc.includes('mediaNoted'), 'no latch shared across requests');
    const doneSrc = rtmpSrc.slice(rtmpSrc.indexOf("this.nms.on('donePublish'"), rtmpSrc.indexOf("this.nms.on('prePlay'"));
    const end = doneSrc.indexOf('endRtmpSession(id, streamPath)');
    assert.ok(end >= 0 && end < doneSrc.indexOf('if (info?.sessionId === id)'), 'the receiver watch ends for every publisher, with or without an entry for its key');
    assert.ok(read('server/streaming/first-media.js').includes('subscribeInboundMediaPayload(producer,'), 'the SFU watch uses the shared native subscription');
    const mirrorSrc = read('server/openre/mirror.js');
    const mirrorStart = mirrorSrc.slice(mirrorSrc.indexOf("ON CONFLICT(session_id) DO UPDATE SET stream_id"));
    assert.ok(mirrorStart.indexOf("require('../streaming/first-media').note(streamId)") > mirrorStart.indexOf('after: async () => {'), 'only stamp after commit');
    assert.ok(read('server/openre/recording-link.js').includes("require('../streaming/first-media').note(streamId)"));
    const home = read('public/js/app-home.js');
    assert.ok(home.includes('const replay = !h.is_live && h.vod_id && !didntStart;'), 'a stream that never started is not a replay');
    assert.ok(home.includes(': didntStart ? "Didn\'t start"'), 'it says so');

    console.log('stream-first-media: all checks passed');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
