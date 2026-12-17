'use strict';
// First media (streams.media_seen_at, migration 0055; server/streaming/first-media.js): every ingest path says once,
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
const { JSMPEGRelay } = require('../server/streaming/jsmpeg-relay');
const { summarizeHistory } = require('../server/home/recent-facts');
const http = require('http');
const net = require('net');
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
    assert.strictEqual(await db.noteStreamMedia(a), false, 'the first time only');
    assert.strictEqual(await db.noteStreamMedia(99999999), false, 'no row: no throw');
    assert.strictEqual(await db.noteStreamMedia('x'), false);

    // The SFU: a producer that sends nothing is not media; one that sends bytes is, once, and the watch ends there.
    const b = await stream(u1);
    let calls = 0;
    const silent = { id: 'p1', kind: 'video', closed: false, getStats: async () => { calls++; return [{ byteCount: 0 }]; }, once() {} };
    first.watchSfuProducer(`stream-${b}`, silent, { everyMs: 10 });
    await sleep(60);
    assert.strictEqual(await seenAt(b), null, 'a producer that sends nothing is not media');
    silent.closed = true;
    await sleep(40);
    const closedAt = calls;
    await sleep(40);
    assert.strictEqual(calls, closedAt, 'the watch ends when the producer closes');
    const c = await stream(u1);
    let n = 0;
    const sending = { id: 'p2', kind: 'audio', closed: false, getStats: async () => { n++; return [{ byteCount: n > 2 ? 4800 : 0 }]; }, once() {} };
    first.watchSfuProducer(`stream-${c}`, sending, { everyMs: 10 });
    await sleep(80);
    assert.ok(await seenAt(c), 'bytes from the producer: the stream is a stream');
    const sentAt = n;
    await sleep(40);
    assert.strictEqual(n, sentAt, 'and the watch ends there');
    const handlers = {};
    let k = 0;
    const closing = { id: 'p3', kind: 'video', closed: false, getStats: async () => { k++; return []; }, once: (ev, fn) => { handlers[ev] = fn; } };
    first.watchSfuProducer(`stream-${b}`, closing, { everyMs: 10 });
    handlers.transportclose();
    await sleep(40);
    const goneAt = k;
    await sleep(40);
    assert.strictEqual(k, goneAt, 'a closed transport ends the watch');
    first.watchSfuProducer('call-12', { getStats: async () => { throw new Error('never asked'); } });
    first.watchSfuProducer(`stream-${b}`, { getStats: async () => { throw new Error('never asked'); } });
    await sleep(40);

    // The SFU, on ingress: a producer that sends one packet and leaves before the first byte-count poll is still seen.
    const d = await stream(u1);
    const heard = {};
    const asked = [];
    let polls = 0;
    const quick = {
        id: 'p4', kind: 'video', closed: false,
        getStats: async () => { polls++; return [{ byteCount: 0 }]; },
        on: (ev, fn) => { heard[ev] = fn; },
        off: (ev, fn) => { if (heard[ev] === fn) delete heard[ev]; },
        once() {},
        enableTraceEvent: async (types) => { asked.push(types); },
    };
    first.watchSfuProducer('stream-' + d, quick, { everyMs: 5000 });
    assert.deepStrictEqual(asked[0], ['rtp'], 'the producer is asked to report each packet it receives');
    heard.trace({ type: 'rtp', direction: 'in', info: { rtpPacket: { payloadType: 127, size: 20, payloadSize: 0 }, isRtx: false } });
    heard.trace({ type: 'keyframe', direction: 'in', info: {} });
    heard.trace({ type: 'rtp', direction: 'out', info: { rtpPacket: { payloadType: 96, payloadSize: 100 } } });
    heard.trace({ type: 'rtp', direction: 'in', info: null });
    await sleep(20);
    assert.strictEqual(await seenAt(d), null, 'padding only, another event, a sent packet and no packet are not media');
    quick.closed = true;   // the source leaves before the first poll
    heard.trace({ type: 'rtp', direction: 'in', info: { rtpPacket: { payloadType: 96, size: 1200, payloadSize: 1180 }, isRtx: false } });
    assert.ok(await waitFor(() => seenAt(d)), 'the first real packet: the stream is a stream');
    assert.strictEqual(polls, 0, 'seen on ingress, with no poll');
    assert.strictEqual(heard.trace, undefined, 'the listener is removed');
    assert.deepStrictEqual(asked[1], [], 'and no packet report is asked for any more');

    // RTMP: the publisher's session has a codec once its first packet of that kind is in.
    const e = await stream(u1, { protocol: 'rtmp' });
    const sessions = new Map([['sess-1', { audioCodec: 0, videoCodec: 0 }]]);
    const nms = { getSession: (id) => sessions.get(id) || null };
    first.watchRtmpSession(nms, 'sess-1', e, { everyMs: 10 });
    await sleep(50);
    assert.strictEqual(await seenAt(e), null, 'a publisher that has sent nothing is not media');
    sessions.get('sess-1').audioCodec = 7;
    await sleep(50);
    assert.ok(await seenAt(e), 'the first audio packet: the stream is a stream');
    const f = await stream(u1, { protocol: 'rtmp' });
    let asks = 0;
    const empty = { getSession: () => { asks++; return null; } };
    first.watchRtmpSession(empty, 'sess-2', f, { everyMs: 10 });
    await sleep(50);
    const askedAt = asks;
    await sleep(40);
    assert.strictEqual(asks, askedAt, 'the watch ends when the publisher is gone');
    assert.strictEqual(await seenAt(f), null);

    // RTMP, on ingress: a publisher that sends and leaves between two checks is seen by the last look as it leaves.
    const i2 = await stream(u1, { protocol: 'rtmp' });
    const one = new Map([['sess-3', { audioCodec: 0, videoCodec: 0 }]]);
    const nmsOne = { getSession: (id) => one.get(id) || null };
    first.watchRtmpSession(nmsOne, 'sess-3', i2, { everyMs: 5000 });
    one.get('sess-3').videoCodec = 7;   // its first video packet arrives and it disconnects at once
    assert.strictEqual(await first.noteRtmpSession(nmsOne, 'sess-3'), true, 'the last look as the publisher leaves sees it');
    assert.ok(await seenAt(i2));
    assert.strictEqual(await first.noteRtmpSession(nmsOne, 'sess-3'), false, 'once');
    assert.strictEqual(await first.noteRtmpSession(nmsOne, 'nobody'), false, 'a session nobody watches');
    // A publisher that already sent its first packet is noted at once.
    const j2 = await stream(u1, { protocol: 'rtmp' });
    first.watchRtmpSession({ getSession: () => ({ audioCodec: 10, videoCodec: 0 }) }, 'sess-4', j2, { everyMs: 5000 });
    assert.ok(await waitFor(() => seenAt(j2)), 'a publisher that already sent its first packet');
    // An encoder that reconnects: the first publisher sent nothing and left, the next one sends.
    const k2 = await stream(u1, { protocol: 'rtmp' });
    const two = new Map([['sess-5', { audioCodec: 0, videoCodec: 0 }]]);
    const nmsTwo = { getSession: (id) => two.get(id) || null };
    first.watchRtmpSession(nmsTwo, 'sess-5', k2, { everyMs: 10 });
    await sleep(30);
    assert.strictEqual(await first.noteRtmpSession(nmsTwo, 'sess-5'), false, 'the first publisher sent nothing');
    two.delete('sess-5');
    await sleep(30);
    two.set('sess-6', { audioCodec: 7, videoCodec: 0 });
    first.watchRtmpSession(nmsTwo, 'sess-6', k2, { everyMs: 10 });
    assert.ok(await waitFor(() => seenAt(k2)), 'the next publisher of the stream: the stream is a stream');
    assert.strictEqual(first._watching.size, 0, 'no publisher is left being watched');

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
    assert.match(read('migrations/0055_stream_media_seen.sql'), /^-- phase: expand$/m);
    assert.ok(read('server/streaming/broadcast-server.js').includes("require('./first-media').watchSfuProducer(roomId, made.producer);"));
    assert.ok(read('server/streaming/whip-handler.js').includes("require('./first-media').watchSfuProducer(roomId, producer);"));
    assert.ok(read('server/streaming/rtmp-server.js').includes("require('./first-media').watchRtmpSession(this.nms, id, streamId);"));
    const relaySrc = read('server/streaming/jsmpeg-relay.js');
    assert.strictEqual(relaySrc.split("require('./first-media').jsmpegRequestNotifier(streamKey)").length - 1, 2, 'each encoder request, picture or sound, has its own notifier');
    assert.ok(!relaySrc.includes('mediaNoted'), 'no latch shared across requests');
    assert.ok(read('server/streaming/rtmp-server.js').includes("require('./first-media').noteRtmpSession(this.nms, id)"));
    assert.ok(read('server/streaming/first-media.js').includes("producer.enableTraceEvent(['rtp'])"), 'the SFU watch asks for each packet');
    assert.ok(read('server/openre/mirror.js').includes('await db.noteStreamMedia(streamId);'));
    assert.ok(read('server/openre/recording-link.js').includes('db.noteStreamMedia(streamId)'));
    const home = read('public/js/app-home.js');
    assert.ok(home.includes('const replay = !h.is_live && h.vod_id && !didntStart;'), 'a stream that never started is not a replay');
    assert.ok(home.includes(': didntStart ? "Didn\'t start"'), 'it says so');

    console.log('stream-first-media: all checks passed');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
