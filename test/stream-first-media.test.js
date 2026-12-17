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
const { summarizeHistory } = require('../server/home/recent-facts');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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

    // JSMPEG: the live stream of the key that got data; an ended one is not.
    const js = await slot(u1, 'js');
    const g = await stream(u1, { protocol: 'jsmpeg', ms: js, live: true });
    assert.strictEqual(await first.noteJsmpegKey(`js-key-${u1}`), true);
    assert.ok(await seenAt(g));
    assert.strictEqual(await first.noteJsmpegKey('no-such-key'), false);
    const js2 = await slot(u2, 'js');
    const h = await stream(u2, { protocol: 'jsmpeg', ms: js2 });
    assert.strictEqual(await first.noteJsmpegKey(`js-key-${u2}`), false, 'an ended stream is not noted');
    assert.strictEqual(await seenAt(h), null);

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
    assert.ok(read('server/streaming/jsmpeg-relay.js').includes("require('./first-media').noteJsmpegKey(streamKey)"));
    assert.ok(read('server/openre/mirror.js').includes('await db.noteStreamMedia(streamId);'));
    assert.ok(read('server/openre/recording-link.js').includes('db.noteStreamMedia(streamId)'));
    const home = read('public/js/app-home.js');
    assert.ok(home.includes('const replay = !h.is_live && h.vod_id && !didntStart;'), 'a stream that never started is not a replay');
    assert.ok(home.includes(': didntStart ? "Didn\'t start"'), 'it says so');

    console.log('stream-first-media: all checks passed');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
