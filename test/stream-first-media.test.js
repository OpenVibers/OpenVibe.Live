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
const { summarizeHistory } = require('../server/home/recent-facts');
const http = require('http');
const net = require('net');
const { EventEmitter } = require('events');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const waitFor = async (fn, ms = 1000) => { const until = Date.now() + ms; for (;;) { const v = await fn(); if (v) return v; if (Date.now() > until) return null; await sleep(10); } };
// An encoder request to the JSMPEG relay: a first chunk, then either a proper end or an abort (the socket is dropped).
const post = (port, key, { abort = false } = {}) => new Promise((resolve) => {
    const req = http.request({ host: '127.0.0.1', port, path: '/' + key, method: 'POST', agent: false, headers: { 'Content-Length': abort ? 4096 : 16 } }, (res) => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
    req.on('error', () => resolve('error'));
    req.write(Buffer.alloc(16, 1));
    if (abort) setTimeout(() => { req.destroy(); resolve('aborted'); }, 30);
    else req.end();
});
const freePort = () => new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
});
const freePair = async () => {
    for (let i = 0; i < 20; i++) {
        const port = await freePort();
        const next = await new Promise((resolve) => {
            const s = net.createServer();
            s.once('error', () => resolve(false));
            s.listen(port + 1, '127.0.0.1', () => s.close(() => resolve(true)));
        });
        if (next) return port;
    }
    throw new Error('no free port pair');
};
const listening = (server) => (server.listening ? null : new Promise((resolve) => server.once('listening', resolve)));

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

    // RTMP: the publisher's session has a codec once its first packet of that kind is in. The watch starts before the
    // stream is known and is given it with bind().
    const e = await stream(u1, { protocol: 'rtmp' });
    const sessions = new Map([['sess-1', { audioCodec: 0, videoCodec: 0 }]]);
    const nms = { getSession: (id) => sessions.get(id) || null };
    first.watchRtmpSession(nms, 'sess-1', { everyMs: 10 }).bind(e);
    await sleep(50);
    assert.strictEqual(await seenAt(e), null, 'a publisher that has sent nothing is not media');
    sessions.get('sess-1').audioCodec = 7;
    await sleep(50);
    assert.ok(await seenAt(e), 'the first audio packet: the stream is a stream');
    // A publisher that leaves without sending is let go of: the watch ends when node-media-server no longer has it.
    const f = await stream(u1, { protocol: 'rtmp' });
    let asks = 0;
    const leaving = new Map([['sess-2', { audioCodec: 0, videoCodec: 0 }]]);
    const nmsLeaving = { getSession: (id) => { asks++; return leaving.get(id) || null; } };
    first.watchRtmpSession(nmsLeaving, 'sess-2', { everyMs: 10 }).bind(f);
    await sleep(50);
    assert.strictEqual(await seenAt(f), null);
    leaving.delete('sess-2');
    await sleep(30);
    const askedAt = asks;
    await sleep(40);
    assert.strictEqual(asks, askedAt, 'the watch ends when the publisher is gone');
    assert.strictEqual(first._watching.size, 0);

    // RTMP, on ingress: a publisher that sends and leaves between two checks is seen by the last look as it leaves.
    const i2 = await stream(u1, { protocol: 'rtmp' });
    const one = new Map([['sess-3', { audioCodec: 0, videoCodec: 0 }]]);
    const nmsOne = { getSession: (id) => one.get(id) || null };
    first.watchRtmpSession(nmsOne, 'sess-3', { everyMs: 5000 }).bind(i2);
    one.get('sess-3').videoCodec = 7;   // its first video packet arrives and it disconnects at once
    assert.strictEqual(await first.noteRtmpSession('sess-3'), true, 'the last look as the publisher leaves sees it');
    assert.ok(await seenAt(i2));
    assert.strictEqual(await first.noteRtmpSession('sess-3'), false, 'once');
    assert.strictEqual(await first.noteRtmpSession('nobody'), false, 'a session nobody watches');
    // ...and with no donePublish at all: the next check reads the session the watch kept, and sees what it sent.
    const q2 = await stream(u1, { protocol: 'rtmp' });
    const quick2 = new Map([['sess-3b', { audioCodec: 0, videoCodec: 0 }]]);
    first.watchRtmpSession({ getSession: (id) => quick2.get(id) || null }, 'sess-3b', { everyMs: 10 }).bind(q2);
    await sleep(20);
    quick2.get('sess-3b').videoCodec = 7;
    quick2.delete('sess-3b');
    assert.ok(await waitFor(() => seenAt(q2)), 'a publisher that leaves between two checks is seen by the next one');
    // A publisher that already sent its first packet is noted at once.
    const j2 = await stream(u1, { protocol: 'rtmp' });
    first.watchRtmpSession({ getSession: () => ({ audioCodec: 10, videoCodec: 0 }) }, 'sess-4', { everyMs: 5000 }).bind(j2);
    assert.ok(await waitFor(() => seenAt(j2)), 'a publisher that already sent its first packet');
    // An encoder that reconnects: the first publisher sent nothing and left, the next one sends.
    const k2 = await stream(u1, { protocol: 'rtmp' });
    const two = new Map([['sess-5', { audioCodec: 0, videoCodec: 0 }]]);
    const nmsTwo = { getSession: (id) => two.get(id) || null };
    first.watchRtmpSession(nmsTwo, 'sess-5', { everyMs: 10 }).bind(k2);
    await sleep(30);
    assert.strictEqual(await first.noteRtmpSession('sess-5'), false, 'the first publisher sent nothing');
    two.delete('sess-5');
    await sleep(30);
    two.set('sess-6', { audioCodec: 7, videoCodec: 0 });
    first.watchRtmpSession(nmsTwo, 'sess-6', { everyMs: 10 }).bind(k2);
    assert.ok(await waitFor(() => seenAt(k2)), 'the next publisher of the stream: the stream is a stream');
    assert.strictEqual(first._watching.size, 0, 'no publisher is left being watched');

    // RTMP, while the stream is still being set up (the dot, 12-17): a publisher that sends its first packets and
    // disconnects before its stream is known is still evidence for that stream.
    const p1 = await stream(u1, { protocol: 'rtmp' });
    const pend = new Map([['sess-7', { audioCodec: 0, videoCodec: 0 }]]);
    const nmsPend = { getSession: (id) => pend.get(id) || null };
    const w1 = first.watchRtmpSession(nmsPend, 'sess-7', { everyMs: 5000 });
    pend.get('sess-7').audioCodec = 10;   // its first sound arrives...
    pend.delete('sess-7');                // ...and it disconnects, all before the stream is known
    assert.strictEqual(await first.noteRtmpSession('sess-7'), false, 'no stream to stamp yet');
    assert.strictEqual(await seenAt(p1), null);
    assert.strictEqual(first._watching.size, 1, 'what it sent is kept until the stream is known');
    w1.bind(p1);
    assert.ok(await waitFor(() => seenAt(p1)), 'the evidence is attached to the stream once it is known');
    assert.strictEqual(first._watching.size, 0);
    w1.bind(p1); w1.forget();   // nothing left to do, and no throw
    // ...and without a donePublish to say so: the watch reads the session it kept when it finds it gone.
    const p2 = await stream(u1, { protocol: 'rtmp' });
    const pend2 = new Map([['sess-8', { audioCodec: 0, videoCodec: 0 }]]);
    const w2 = first.watchRtmpSession({ getSession: (id) => pend2.get(id) || null }, 'sess-8', { everyMs: 10 });
    await sleep(20);
    pend2.get('sess-8').videoCodec = 7;
    pend2.delete('sess-8');
    await sleep(40);
    assert.strictEqual(await seenAt(p2), null, 'nothing is stamped while the stream is unknown');
    w2.bind(p2);
    assert.ok(await waitFor(() => seenAt(p2)), 'and it counts once the stream is known');
    // A publisher that leaves during the setup without sending anything leaves nothing behind.
    const pend3 = new Map([['sess-9', { audioCodec: 0, videoCodec: 0 }]]);
    const w3 = first.watchRtmpSession({ getSession: (id) => pend3.get(id) || null }, 'sess-9', { everyMs: 10 });
    await sleep(20);
    pend3.delete('sess-9');
    await sleep(40);
    assert.strictEqual(first._watching.size, 0, 'a publisher that left without sending is not kept');
    w3.bind(p1);
    // A refused publisher is forgotten; a stream already noted, or an id that is none, needs no watch.
    const w4 = first.watchRtmpSession({ getSession: () => ({ audioCodec: 0, videoCodec: 0 }) }, 'sess-10', { everyMs: 10 });
    assert.strictEqual(first._watching.size, 1);
    w4.forget();
    assert.strictEqual(first._watching.size, 0, 'a refused publisher is forgotten');
    const w5 = first.watchRtmpSession({ getSession: () => ({ audioCodec: 0, videoCodec: 0 }) }, 'sess-11', { everyMs: 10 });
    w5.bind(0); w5.bind('x');
    assert.strictEqual(first._watching.size, 0, 'an id that is no stream drops the watch');
    first.watchRtmpSession({ getSession: () => ({ audioCodec: 0, videoCodec: 0 }) }, 'sess-12', { everyMs: 10 }).bind(i2);
    assert.strictEqual(first._watching.size, 0, 'nothing to watch for a stream that is already noted');
    const idleWatch = first.watchRtmpSession(null, 'sess-13');
    idleWatch.bind(p1); idleWatch.forget();   // no node-media-server: nothing to watch, and no throw

    // The real rtmp-server.js handlers, with node-media-server and what would call out of the process replaced: a
    // publisher that sends and disconnects while its stream is still being set up (its first database call is held).
    {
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
        const session = { audioCodec: 0, videoCodec: 0, rejected: false, reject() { this.rejected = true; } };
        rtmp.nms.sessions.set('sess-setup', session);
        const realLookup = db.getUserByStreamKey;
        let release = null;
        db.getUserByStreamKey = (k) => new Promise((resolve) => { release = () => resolve(realLookup.call(db, k)); });
        let publishing;
        try {
            publishing = rtmp.nms.handlers.prePublish('sess-setup', `/live/${key}`, {});
            assert.ok(await waitFor(() => release), 'the setup is waiting on its first database call');
            session.videoCodec = 7;   // its first picture arrives...
            await rtmp.nms.handlers.donePublish('sess-setup', `/live/${key}`, {});   // ...and it disconnects, before the stream exists
            rtmp.nms.sessions.delete('sess-setup');   // node-media-server drops the session right after
        } finally {
            db.getUserByStreamKey = realLookup;
            if (release) release();
        }
        await publishing;
        const made = await db.get('SELECT id, media_seen_at FROM streams WHERE user_id = ? ORDER BY id DESC LIMIT 1', [u3]);
        assert.ok(made && made.id, 'the setup made the stream');
        assert.ok(made.media_seen_at, 'and the publisher that left during it is counted as one that sent media');
        // A publisher refused before anything is awaited is not watched.
        const bad = { rejected: false, reject() { this.rejected = true; } };
        rtmp.nms.sessions.set('sess-bad', bad);
        await rtmp.nms.handlers.prePublish('sess-bad', '/live/x', {});
        assert.strictEqual(bad.rejected, true);
        assert.strictEqual(first._watching.size, 0, 'a refused publisher is not watched');
        // The publisher left during the setup, so nothing will ever clear its heartbeat (as before this change).
        const left = rtmp.activeStreams.get(key);
        if (left && left.heartbeatTimer) clearInterval(left.heartbeatTimer);
        rtmp.activeStreams.delete(key);
    }

    // JSMPEG: the newest stream of the key that got data, live or not: an encoder that sends its first bytes and drops at once is still a stream that had media.
    const js = await slot(u1, 'js');
    const g = await stream(u1, { protocol: 'jsmpeg', ms: js, live: true });
    assert.strictEqual(await first.noteJsmpegKey(`js-key-${u1}`), true);
    assert.ok(await seenAt(g));
    assert.strictEqual(await first.noteJsmpegKey('no-such-key'), false);
    const js2 = await slot(u2, 'js');
    const h = await stream(u2, { protocol: 'jsmpeg', ms: js2 });
    assert.strictEqual(await first.noteJsmpegKey(`js-key-${u2}`), true, 'the newest stream of the key, ended or not');
    assert.ok(await seenAt(h), 'and it is stamped');

    // JSMPEG: one notifier per encoder request — its first chunk notes the key, its later chunks do not.
    const js3 = await slot(u1, 'js3');
    const once = first.jsmpegRequestNotifier('js3-key-' + u1);
    once();
    await sleep(30);
    const m = await stream(u1, { protocol: 'jsmpeg', ms: js3 });
    once();
    await sleep(30);
    assert.strictEqual(await seenAt(m), null, 'one request notes once');
    first.jsmpegRequestNotifier('js3-key-' + u1)();
    assert.ok(await waitFor(() => seenAt(m)), 'the next request has its own');
    // The relay itself: an encoder that aborts can never leave the next request unobserved.
    const js4 = await slot(u1, 'js4');
    const key4 = 'js4-key-' + u1;
    const relay = new JSMPEGRelay({ basePort: await freePair() });
    const ports = relay.createChannel(key4);
    await listening(relay.channels.get(key4).videoServer);
    await listening(relay.channels.get(key4).audioServer);
    const n1 = await stream(u1, { protocol: 'jsmpeg', ms: js4 });
    await post(ports.videoPort, key4, { abort: true });
    assert.ok(await waitFor(() => seenAt(n1)), 'the encoder that aborted had sent data: noted');
    const n2 = await stream(u1, { protocol: 'jsmpeg', ms: js4 });
    await post(ports.videoPort, key4);
    assert.ok(await waitFor(() => seenAt(n2)), 'the next encoder request is watched on its own');
    const js5 = await slot(u1, 'js5');
    const key5 = 'js5-key-' + u1;
    const ports5 = relay.createChannel(key5);
    await listening(relay.channels.get(key5).audioServer);
    const n3 = await stream(u1, { protocol: 'jsmpeg', ms: js5 });
    await post(ports5.audioPort, key5);
    assert.ok(await waitFor(() => seenAt(n3)), 'sound alone is media too');
    relay.closeAll();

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
    assert.ok(preSrc.indexOf('watchRtmpSession(this.nms, id)') >= 0 && preSrc.indexOf('watchRtmpSession(this.nms, id)') < preSrc.indexOf('await '), 'the publisher is watched before anything is awaited');
    assert.ok(preSrc.indexOf('publisher.bind(streamId)') > preSrc.indexOf('await '), 'and its evidence is attached to the stream once it is known');
    const relaySrc = read('server/streaming/jsmpeg-relay.js');
    assert.strictEqual(relaySrc.split("require('./first-media').jsmpegRequestNotifier(streamKey)").length - 1, 2, 'each encoder request, picture or sound, has its own notifier');
    assert.ok(!relaySrc.includes('mediaNoted'), 'no latch shared across requests');
    const doneSrc = rtmpSrc.slice(rtmpSrc.indexOf("this.nms.on('donePublish'"), rtmpSrc.indexOf("this.nms.on('prePlay'"));
    assert.ok(doneSrc.indexOf('noteRtmpSession(id)') >= 0 && doneSrc.indexOf('noteRtmpSession(id)') < doneSrc.indexOf('if (info)'), 'the last look is made for every publisher, with or without an entry for its key');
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
