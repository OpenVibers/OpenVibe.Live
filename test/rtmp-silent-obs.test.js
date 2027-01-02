'use strict';

// OBS connected but sending nothing (2026-12-31: a connection open 15 to 35 minutes with no picture or sound, the stream
// live on a frozen picture, and 11 to 15 identical 7-second parts of the server's cached last seconds). Live's real RTMP
// server on free ports and real RTMP publishers (node-media-server's own client, standing in for OBS) that go silent
// with their socket open. Time is a hand-run clock (first-media's and dead air's), so a slow machine changes nothing.
//   - the recorder starts no part while nothing came in the last 10 s, and the next part within one 15 s check once
//     media is back (recorder.js reconcileLiveRecordings, checkActiveRecordings); JSMPEG the same;
//   - dead air (dead-air.js sweep): 30 minutes of nothing ends the stream and closes the connection, with no reconnect
//     grace (a reconnect while it ends is refused, with its old connection kept or dropped); OBS that sends again before that goes on; sound alone, a paused scene's pictures, a stream OpenRestream
//     holds, and an encoder that was lost (its stream waiting in the grace, held there by LIVE_OPENRE_HOLD) stay.

const assert = require('assert');
const http = require('http');
const net = require('net');

process.env.NODE_ENV = 'test';
process.env.OPENRE_URL = 'http://127.0.0.1:9';
const logs = [];
console.log = (...a) => logs.push(a.join(' '));
console.warn = (...a) => logs.push(a.join(' '));

const free = (port) => new Promise((resolve) => {
    const s = net.createServer().once('error', () => resolve(false)).listen(port, '0.0.0.0', () => s.close(() => resolve(true)));
});
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, what, ms = 20000) {
    for (const until = Date.now() + ms; ;) {
        const v = await fn();
        if (v) return v;
        if (Date.now() > until) throw new Error(`timed out waiting for ${what}`);
        await sleep(20);
    }
}

(async () => {
    let port = 0;
    for (let i = 0; i < 50 && !port; i++) {
        const p = 20000 + Math.floor(Math.random() * 20000);
        if (await free(p) && await free(p + 8000)) port = p;
    }
    assert.ok(port, 'two free ports');
    process.env.RTMP_PORT = String(port);

    const db = require('../server/db/database');
    await db.initDb();
    const media = require('../server/media-client');
    const made = [];            // the parts Media was asked to make: [vodId, streamId]
    const notRecording = new Set();
    media.listVods = async () => ({ vods: [] });
    media.createVod = async (vod) => {
        made.push([`vod-${made.length + 1}`, vod.stream_id]);
        const id = `vod-${made.length}`;
        if (createGate) await createGate();
        return { id };
    };
    const pulled = [];          // the parts Media was told to pull
    const deleted = [];         // the empty parts dropped before a pull
    let createGate = null;      // a test holds Media's answer to createVod here
    media.ingestRtmp = async (id) => { pulled.push(id); };
    media.deleteVod = async (id) => { deleted.push(id); };
    media.ingestMpegts = async () => {};
    media.ingestStatus = async (id) => ({ recording: !notRecording.has(id), row_recording: false });
    media.finalizeVod = async () => {};
    media.updateVod = async () => {};
    require('../server/streaming/calls-authority').removeStreamChannel = async () => {};
    require('../server/streaming/announce-gate').shouldAnnounceGoLive = async () => false;
    require('../server/streaming/live-events').announceGoLive = () => {};
    require('../server/openre/authority').refusesLiveIngest = async () => false;
    db.resolveStreamRecordingMode = async () => 'vod';

    const recorder = require('../server/streaming/recorder');
    recorder._installProducerWatch = () => {};
    let elsewhere = async () => false;   // a test holds the OpenRestream lookup here
    recorder._recordedElsewhere = (...a) => elsewhere(...a);
    const first = require('../server/streaming/first-media');
    const { createDeadAir, sweep } = require('../server/streaming/dead-air');
    const rtmp = require('../server/streaming/rtmp-server');
    const relay = require('../server/streaming/jsmpeg-relay');
    const { createResumeGrace } = require('../server/streaming/resume-grace');
    const { audio, video } = require('./helpers/rtmp-first-media-session');

    // The hand-run clock: when media last came (flow) and dead air's minutes are both read from it.
    let t = Date.now();
    first._clock.now = () => t;
    const MIN = 60 * 1000;
    // The grace (90 s) never runs out by itself here: a lost encoder's stream stays waiting in it.
    rtmp.resumeGrace = createResumeGrace({ graceMs: 90000, onExpire: (info) => rtmp._onResumeExpired(info),
        setTimer: () => 1, clearTimer: () => {} });
    rtmp.start();
    await waitFor(() => rtmp.hasIngestListener(), 'the RTMP listener');

    const NodeRtmpClient = require('node-media-server/src/node_rtmp_client');
    let n = 0;
    async function obs(again = null) {
        const key = again ? again.key : `silentobs${++n}${Math.random().toString(36).slice(2, 8)}`;
        const uid = again ? again.uid : (await db.createUser({ username: key.slice(0, 20), display_name: 'OBS ' + n, stream_key: key })).lastInsertRowid;
        const c = new NodeRtmpClient(`rtmp://127.0.0.1:${port}/live/${key}`);
        c.on('error', () => {});
        c.startPush();
        const info = await waitFor(() => { const i = rtmp.activeStreams.get(key); return i && (!again || i.sessionId !== again.info.sessionId) && i; }, 'OBS publishing');
        await waitFor(() => c.streamId > 0, 'the client publishing');
        let ts = 0;
        const send = async (kind, body) => {
            const at = info.mediaFlow.count;
            // As OBS sends it: on its publish stream (the library's pushVideo/pushAudio write message stream 0).
            const payload = Buffer.from(body, 'hex');
            c.socket.write(c.rtmpChunksCreate({ header: { fmt: 0, cid: kind === 'video' ? 6 : 4, type: kind === 'video' ? 9 : 8,
                length: payload.length, timestamp: ts += 16, stream_id: c.streamId }, payload }));
            if (body !== video.config && body !== audio.config) await waitFor(() => info.mediaFlow.count > at, 'Live to see the media');
        };
        return { c, key, uid, info, streamId: info.streamId, send,
            picture: () => send('video', video.frame), sound: () => send('audio', audio.frame) };
    }
    const row = (id) => db.getStreamById(id);
    const partsOf = (id) => made.filter(([, sid]) => Number(sid) === Number(id)).length;
    const ended = [];
    const held = new Set();
    const deadAir = createDeadAir({ limitMs: 30 * MIN, now: () => t });
    const pass = async () => sweep(await db.getLiveStreams(), {
        deadAir, sfu: { producerBytes: async () => 0 }, rtmp, jsmpeg: relay,
        streamKeyOf: async (s) => s.managed_stream_key || (await db.getUserById(s.user_id)).stream_key,
        held: async (s) => held.has(s.id),
        end: async (s) => { ended.push(s.id); await db.endStream(s.id, 'dead_air'); },
    });

    // ── The recorder: no part while OBS sends nothing, the next one within one check when it sends again ─────────
    const a = await obs();
    await a.send('video', video.config);
    await a.picture();
    await waitFor(() => partsOf(a.streamId) === 1, 'the first part at the first picture');
    const part1 = made.find(([, sid]) => sid === a.streamId)[0];
    await waitFor(() => recorder.activeRecordings.get(a.streamId)?.vodId === part1, 'part 1 recording');
    // Silent with the socket open. Media's read times out; it says it no longer records the part.
    t += 11000;
    notRecording.add(part1);
    const later = Date.now() + 60000;
    assert.deepStrictEqual(await recorder.checkActiveRecordings({ now: later }), [a.streamId], 'Media stopped: the part is finished');
    for (let i = 0; i < 3; i++) {
        t += 15000;
        await recorder.checkActiveRecordings({ now: later });
        await recorder.reconcileLiveRecordings();
    }
    await sleep(50);
    assert.strictEqual(partsOf(a.streamId), 1, 'no new part of the cached last seconds while nothing comes');
    assert.strictEqual(recorder.activeRecordings.has(a.streamId), false);
    assert.ok(logs.some((l) => l.includes(`No media from RTMP stream ${a.streamId}`)), 'the log says why');
    // OBS sends again: one check starts the next part (the 45 s heal is not waited for).
    await a.picture();
    await recorder.checkActiveRecordings({ now: later });
    await waitFor(() => partsOf(a.streamId) === 2, 'the next part within one check');
    console.info('  ✓ recorder: no part while a connected OBS sends nothing; the next part within one check when it sends');

    // ── Dead air: OBS that sends again before 30 minutes goes on; 30 minutes of nothing ends it, the connection closed ─
    assert.deepStrictEqual(await pass(), [], 'first sight starts the clock');
    t += 29 * MIN;
    assert.deepStrictEqual(await pass(), [], 'under the limit');
    await a.sound();
    assert.deepStrictEqual(await pass(), [], 'media came: the clock starts again');
    t += 29 * MIN;
    assert.deepStrictEqual(await pass(), [], 'sent again before 30 minutes: untouched');
    assert.strictEqual(a.c.socket.destroyed, false, 'still connected');

    // Sound alone, a paused scene's pictures, a stream OpenRestream holds, an encoder lost (its stream in the grace).
    const sound = await obs();
    await sound.send('audio', audio.config);
    await sound.sound();
    const paused = await obs();
    await paused.send('video', video.config);
    await paused.picture();
    const mirrored = await obs();
    held.add(mirrored.streamId);
    const lost = await obs();
    await lost.picture();
    lost.c.socket.destroy();   // the cable pulled: no goodbye
    await waitFor(() => !rtmp.activeStreams.has(lost.key), 'Live to see the encoder gone');
    assert.ok(rtmp.resumeGrace.held(lost.key), 'its stream waits in the grace');
    const partsBefore = made.length;
    assert.deepStrictEqual(await pass(), []);
    t += 1 * MIN;
    assert.deepStrictEqual(await pass(), [a.streamId], '30 minutes of nothing: dead air');
    assert.strictEqual((await row(a.streamId)).end_reason, 'dead_air');
    assert.strictEqual(Number((await row(a.streamId)).is_live), 0);
    await waitFor(() => a.c.socket.destroyed, 'the RTMP connection to close (OBS shows it is no longer connected)');
    assert.strictEqual(rtmp.activeStreams.has(a.key), false);
    assert.strictEqual(rtmp.resumeGrace.held(a.key), null, 'no reconnect grace for a stream Live ended');
    await sleep(50);
    assert.strictEqual((await row(a.streamId)).end_reason, 'dead_air', 'the reason stays');
    console.info('  ✓ dead air: sent again before 30 minutes goes on; 30 minutes of nothing ends it and closes the connection');

    for (let i = 0; i < 6; i++) {
        t += 10 * MIN;
        await sound.sound();
        await paused.picture();
        assert.deepStrictEqual(await pass(), [], `minute ${(i + 1) * 10}: nothing else ends`);
        await recorder.reconcileLiveRecordings();
    }
    for (const x of [sound, paused, mirrored]) {
        assert.strictEqual(Number((await row(x.streamId)).is_live), 1);
        assert.strictEqual(x.c.socket.destroyed, false);
    }
    assert.strictEqual(Number((await row(lost.streamId)).is_live), 1, 'a lost encoder is the grace\'s (and OpenRestream\'s hold), not dead air\'s');
    assert.ok(rtmp.resumeGrace.held(lost.key), 'still held for its reconnect');
    assert.strictEqual(made.slice(partsBefore).filter(([, sid]) => sid === lost.streamId).length, 0, 'no part for a lost encoder');
    assert.strictEqual(partsOf(mirrored.streamId), 0, 'no part for an OBS that never sent');
    console.info('  ✓ sound alone, a paused scene, a stream OpenRestream holds and a lost encoder are not ended');

    for (const x of [sound, paused]) { await db.endStream(x.streamId, 'ended'); x.c.stop(); }

    // ── JSMPEG: recordingSources already needs bytes within 5 s (no junk part); the next part within one check too ───
    relay.basePort = 0;
    relay.host = '127.0.0.1';
    relay.recordingWantedFor = async () => true;
    const jkey = `silentjs${Math.random().toString(36).slice(2, 10)}`;
    const juid = (await db.createUser({ username: jkey.slice(0, 20), display_name: 'JSMPEG', stream_key: jkey })).lastInsertRowid;
    const jid = (await db.createStream({ user_id: juid, title: 'JSMPEG', protocol: 'jsmpeg' })).lastInsertRowid;
    const { videoPort } = await relay.createChannel(jkey);
    const started = [];
    const realStart = recorder.startRecording;
    recorder.startRecording = async (sid, proto, ...rest) => { if (proto === 'jsmpeg') { started.push(sid); return; } return realStart.call(recorder, sid, proto, ...rest); };
    const post = http.request({ host: '127.0.0.1', port: videoPort, method: 'POST', path: `/${jkey}/` });
    post.on('error', () => {});
    post.flushHeaders();
    const ch = relay.channels.get(jkey);
    const chunk = async () => { const at = ch.lastData.video; post.write(Buffer.alloc(188, 0x47)); await waitFor(() => ch.lastData.video !== at, 'the relay to get bytes'); };
    await chunk();
    ch.lastData.video = Date.now() - 6000;   // silent for 6 s (the relay's own clock)
    await recorder.reconcileLiveRecordings();
    assert.deepStrictEqual(started, [], 'no JSMPEG part while nothing came');
    await chunk();
    await recorder.checkActiveRecordings({ now: later });
    assert.deepStrictEqual(started, [jid], 'the next JSMPEG part within one check');
    assert.deepStrictEqual(await pass(), []);
    t += 29 * MIN;
    await chunk();
    assert.deepStrictEqual(await pass(), [], 'bytes came: goes on');
    t += 30 * MIN;
    assert.deepStrictEqual(await pass(), [jid], 'JSMPEG: 30 minutes of nothing is dead air');
    post.destroy();
    console.info('  ✓ JSMPEG: no part while silent, the next one within one check, dead air after 30 minutes');

    // ── Ended before it is closed: an OBS that reconnects while its row is still being ended (a slow database) is
    // refused as a second publisher, never put on the stream being ended; after the close it gets a new stream ───────
    const r = await obs();
    await r.send('video', video.config);
    await r.picture();
    assert.deepStrictEqual(await pass(), []);
    t += 31 * MIN;
    let letEnd, inEnd = false;
    const slow = new Promise((resolve) => { letEnd = resolve; });
    const ending = sweep(await db.getLiveStreams(), {
        deadAir, sfu: { producerBytes: async () => 0 }, rtmp, jsmpeg: relay,
        streamKeyOf: async (s) => s.managed_stream_key || (await db.getUserById(s.user_id)).stream_key,
        held: async () => false,
        end: async (s) => { inEnd = true; await slow; ended.push(s.id); await db.endStream(s.id, 'dead_air'); },
    });
    await waitFor(() => inEnd, 'dead air to start ending the stream');
    const refusedBefore = logs.filter((l) => l.includes('Rejected duplicate publisher')).length;
    const early = new NodeRtmpClient(`rtmp://127.0.0.1:${port}/live/${r.key}`);
    early.on('error', () => {});
    early.startPush();
    await waitFor(() => logs.filter((l) => l.includes('Rejected duplicate publisher')).length > refusedBefore
        || (rtmp.activeStreams.get(r.key) && rtmp.activeStreams.get(r.key).sessionId !== r.info.sessionId), 'the reconnect to be decided');
    letEnd();
    assert.deepStrictEqual(await ending, [r.streamId]);
    assert.strictEqual(Number((await row(r.streamId)).is_live), 0);
    const onEnded = rtmp.activeStreams.get(r.key);
    assert.ok(!onEnded || Number(onEnded.streamId) !== r.streamId, 'no publisher is left on the stream dead air ended');
    await waitFor(() => r.c.socket.destroyed, 'the silent connection to close');
    early.stop();
    const again = new NodeRtmpClient(`rtmp://127.0.0.1:${port}/live/${r.key}`);
    again.on('error', () => {});
    again.startPush();
    const next = await waitFor(() => rtmp.activeStreams.get(r.key), 'OBS back after the close');
    assert.notStrictEqual(Number(next.streamId), r.streamId, 'a new stream, not the ended one');
    assert.strictEqual(Number((await row(next.streamId)).is_live), 1);
    again.stop();
    console.info('  ✓ dead air ends the stream before closing the connection: a reconnect never lands on the ended stream');

    // ── drop-during-end: the silent OBS's connection drops while its stream is being ended and OBS reconnects at once
    // with a picture (review of c759832a: the drop opened the grace, the reconnect took the stream over, then the old
    // end marked it dead_air and closed the new connection). Refused while it ends, no grace; after it, a new stream ─
    {
        const d = await obs();
        await d.send('video', video.config);
        await d.picture();
        assert.deepStrictEqual(await pass(), []);
        t += 31 * MIN;
        let letEnd, inEnd = false;
        const slow = new Promise((resolve) => { letEnd = resolve; });
        const ending = sweep(await db.getLiveStreams(), {
            deadAir, sfu: { producerBytes: async () => 0 }, rtmp, jsmpeg: relay,
            streamKeyOf: async (s) => s.managed_stream_key || (await db.getUserById(s.user_id)).stream_key,
            held: async (s) => held.has(s.id),
            end: async (s) => { inEnd = true; await slow; ended.push(s.id); await db.endStream(s.id, 'dead_air'); },
        });
        await waitFor(() => inEnd, 'dead air to start ending the stream');
        d.c.socket.destroy();   // dropped while the end waits, as the lost encoder above
        await waitFor(() => !rtmp.activeStreams.has(d.key), 'Live to see the encoder gone');
        assert.strictEqual(rtmp.resumeGrace.held(d.key), null, 'no reconnect grace for a stream being ended');
        const refusals = () => logs.filter((l) => l.includes('its stream is being ended')).length;
        const refusedBefore = refusals();
        const early = new NodeRtmpClient(`rtmp://127.0.0.1:${port}/live/${d.key}`);
        early.on('error', () => {});
        early.startPush();
        await waitFor(() => refusals() > refusedBefore || rtmp.activeStreams.has(d.key), 'the reconnect to be decided');
        assert.strictEqual(rtmp.activeStreams.has(d.key), false, 'the reconnect is refused while the stream is being ended');
        letEnd();
        assert.deepStrictEqual(await ending, [d.streamId]);
        assert.strictEqual((await row(d.streamId)).end_reason, 'dead_air');
        early.stop();
        const back = await obs(d);
        assert.notStrictEqual(Number(back.streamId), Number(d.streamId), 'a new stream after the end, not the ended one');
        await back.picture();
        assert.strictEqual(Number((await row(back.streamId)).is_live), 1);
        assert.strictEqual(back.c.socket.destroyed, false, 'the new connection stays open');
        assert.deepStrictEqual(await pass(), [], 'its media is measured afresh');
        assert.strictEqual(rtmp.endingStreams.size, 0, 'nothing left marked ending');
        await db.endStream(back.streamId, 'ended'); back.c.stop();
    }
    console.info('  ✓ drop-during-end: an OBS dropped while dead air ends its stream is refused until the end, then gets a new stream');

    // ── equal-count-reconnect: OBS back on the same stream with as many messages as before is media, not 30 minutes of
    // silence (review of 65265a28: its count starts again, so one picture before and one after read as unchanged) ───
    const e1 = await obs();
    await e1.send('video', video.config);
    await e1.picture();
    assert.deepStrictEqual(await pass(), [], 'first sight');
    t += 29 * MIN;
    e1.c.stop();   // OBS stops and starts again: donePublish, the stream kept for its reconnect
    await waitFor(() => !rtmp.activeStreams.has(e1.key), 'Live to see OBS stop');
    t += 59 * 1000;
    const e2 = await obs(e1);
    assert.strictEqual(Number(e2.streamId), Number(e1.streamId), 'the same stream goes on');
    await e2.picture();
    assert.strictEqual(e2.info.mediaFlow.count, e1.info.mediaFlow.count, 'as many media messages as before the reconnect');
    t += 1000;
    assert.deepStrictEqual(await pass(), [], 'media 1 s old on a new publication: live');
    assert.strictEqual(Number((await row(e2.streamId)).is_live), 1);
    await e2.picture();
    t += 1000;
    assert.deepStrictEqual(await pass(), [], 'two pictures on return: live');
    t += 30 * MIN;
    assert.deepStrictEqual(await pass(), [e2.streamId], 'the same publication silent for 30 minutes: dead air');
    await waitFor(() => e2.c.socket.destroyed, 'its connection to close');
    console.info('  ✓ dead air: a reconnect with the same count is new media; the same silent publication still ends');

    // ── age-during-start: the recorder's lookups and Media's answer wait; nothing came meanwhile → no part ──────────
    async function heldStart(ageMs, hold) {
        const x = await obs();
        await x.send('video', video.config);
        let release, entered = false;
        const gate = new Promise((r) => { release = r; });
        if (hold === 'lookup') elsewhere = async () => { entered = true; await gate; return false; };
        else createGate = async () => { entered = true; await gate; };
        const before = made.length;
        await x.picture();
        await waitFor(() => entered, `the start to wait on ${hold}`);
        elsewhere = async () => false;
        createGate = null;
        t += ageMs;   // no media while it waited
        release();
        await waitFor(() => recorder._awaitingMedia.has(x.streamId) || recorder.activeRecordings.get(x.streamId)?.mediaStartedAt
            || pulled.includes(made.slice(before).find(([, sid]) => sid === x.streamId)?.[0]), 'the start to decide');
        return { x, before };
    }
    const ofStream = (before, id) => made.slice(before).filter(([, sid]) => sid === id).map(([vid]) => vid);
    {
        const { x, before } = await heldStart(10001, 'lookup');
        assert.deepStrictEqual(ofStream(before, x.streamId), [], '10001 ms without media during the lookup: no part');
        assert.ok(recorder._awaitingMedia.has(x.streamId), 'the check waits for media again');
        await x.picture();
        await recorder.checkActiveRecordings({ now: later });
        await waitFor(() => ofStream(before, x.streamId).length === 1, 'the part once media came');
        await waitFor(() => pulled.includes(ofStream(before, x.streamId)[0]), 'Media pulls it');
        await db.endStream(x.streamId, 'ended'); x.c.stop();
    }
    {
        const { x, before } = await heldStart(10000, 'lookup');
        await waitFor(() => pulled.includes(ofStream(before, x.streamId)[0]), 'Media pulls it');
        assert.strictEqual(ofStream(before, x.streamId).length, 1, 'media 10000 ms old is still fresh: one part');
        await db.endStream(x.streamId, 'ended'); x.c.stop();
    }
    {
        const { x, before } = await heldStart(10001, 'create');
        const [shell] = ofStream(before, x.streamId);
        assert.ok(shell, 'the part was being made');
        await waitFor(() => deleted.includes(shell), 'the empty part to be dropped');
        assert.ok(!pulled.includes(shell), 'no pull of the cached last seconds');
        assert.strictEqual(recorder.activeRecordings.has(x.streamId), false);
        assert.ok(recorder._awaitingMedia.has(x.streamId), 'the check waits for media again');
        await x.picture();
        await recorder.checkActiveRecordings({ now: later });
        await waitFor(() => ofStream(before, x.streamId).length === 2, 'the next part once media came');
        await waitFor(() => pulled.includes(ofStream(before, x.streamId)[1]), 'Media pulls it');
        await db.endStream(x.streamId, 'ended'); x.c.stop();
    }
    console.info('  ✓ recorder: media that aged while the start waited makes no part (and no pull); fresh media does');

    console.log = console.info;
    console.info('rtmp-silent-obs: all checks passed');
    process.exit(0);
})().catch((err) => { console.error(err); console.error(logs.slice(-30).join('\n')); process.exit(1); });
