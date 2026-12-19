'use strict';
/**
 * A recording part starts only on a producer that is really sending (server/streaming/recorder.js _startRtpRecording,
 * server/streaming/webrtc-sfu.js producerLiveness).
 *
 * Production, the week to 2026-12-17: 8 streams have a zero-byte part. The recorder took the newest producer that was
 * open — one whose transport had dropped, or never connected — so Media recorded nothing ("All N producer(s) are
 * stale", then the empty recording is deleted), and a roll started the next part on stale producers again. 3400 and
 * 3309 sent nothing for their whole stream.
 *
 * The real producerLiveness on fake rooms, and the real recorder against it:
 *   - what counts as sending, waiting and dead;
 *   - nothing starts on a producer that sends nothing; it starts when the bytes arrive;
 *   - the newest producer is the one to record: an older one that still sends is not taken while the new one may
 *     come up, and a dead newest one does not hold the start up;
 *   - a roll that finds nothing to record makes no part, and the next start continues its numbering;
 *   - a camera or microphone that starts sending later, on a producer that was already there, rolls the recording
 *     to a part that has it.
 *
 *   node --import ./test/helpers/pg-preload.mjs test/recorder-live-producer.test.js
 */
const assert = require('assert');
const { EventEmitter } = require('events');

process.env.VOD_AUDIO_WAIT_MS = '300';
process.env.VOD_VIDEO_WAIT_MS = '1000';
// The watch/probe/poll timers at test scale (defaults unchanged in server code): every wait below
// is sized to the same number of polls/deadlines as at production scale, just sooner.
process.env.VOD_SENDING_WATCH_MS = '50';
process.env.VOD_SENDING_RETRY_MS = '200';
process.env.VOD_MEDIA_POLL_MS = '30';
process.env.WEBRTC_RTP_PROBE_MS = '250';
process.env.WEBRTC_RTP_PROBE_REST_MS = '50';

const sfu = require('../server/streaming/webrtc-sfu');
const db = require('../server/db/database');
const media = require('../server/media-client');
const history = require('../server/streaming/stream-history');
const recorder = require('../server/streaming/recorder');

const CODECS = {
    video: { mimeType: 'video/VP8', payloadType: 96, clockRate: 90000 },
    audio: { mimeType: 'audio/opus', payloadType: 111, clockRate: 48000, channels: 2 },
};

function makeRoom() {
    return {
        router: { rtpCapabilities: { codecs: [
            { mimeType: 'video/VP8', preferredPayloadType: 96 },
            { mimeType: 'audio/opus', preferredPayloadType: 111 },
        ] } },
        transports: new Map(),
        producers: new Map(),
    };
}

/** A transport as the room keeps it, keyed '<peerId>-<transportId>'. */
function addTransport(room, id, { iceState = 'connected', dtlsState = 'connected', closed = false } = {}) {
    const transport = { iceState, dtlsState, closed };
    room.transports.set('b-' + id, transport);
    return transport;
}

/** A producer of the room; the returned state is what the test changes (bytes arriving, a pause, closing). */
function addProducer(room, id, kind, transportId, state = {}) {
    const s = { paused: false, closed: false, ...state };
    let bytes = s.bytes || 0;
    let traceTimer;
    const producer = Object.assign(new EventEmitter(), {
        id, kind, observer: new EventEmitter(),
        rtpParameters: { codecs: [CODECS[kind]] },
        getStats: async () => [{ byteCount: bytes }],
        enableTraceEvent: async (types) => {
            clearInterval(traceTimer);
            traceTimer = types.includes('rtp') ? setInterval(() => {
                if (s.flowing && !s.paused && !s.closed) s.bytes += 120;
            }, 30).unref() : null;
        },
    });
    Object.defineProperties(producer, {
        paused: { get: () => s.paused }, closed: { get: () => s.closed },
    });
    const packet = (payloadSize, payloadType = CODECS[kind].payloadType) => producer.emit('trace', {
        direction: 'in', type: 'rtp', info: { rtpPacket: { payloadSize, payloadType } },
    });
    Object.defineProperty(s, 'bytes', {
        get: () => bytes,
        set: (value) => { const added = value - bytes; bytes = value; if (added > 0) packet(BigInt(added)); },
    });
    s.padding = () => { bytes += 300; packet(0n); packet(40n, 127); };
    if (!s.detached) room.producers.set(id, { producer, peerId: 'b', transportId });
    s.producer = producer;
    return s;
}

// ── Media, the database and stream history: what the recorder calls, kept ──
const live = new Set();
const titles = new Map();
db.getStreamById = async (id) => ({ id, user_id: 1, title: titles.get(id) || 'Seattle', is_live: live.has(id) ? 1 : 0 });
db.resolveStreamVodVisibility = async () => 'public';
const vods = [];        // { id, body }
const ingests = [];     // { vodId, video, audio }
const consumers = [];   // { roomId, producerId, port }
const parts = [];       // what stream history was told
const partEnds = [];
const forwarding = new Map();
let vodSeq = 7000;
media.createVod = async (body) => { const id = ++vodSeq; vods.push({ id, body }); return { id }; };
media.ingestRtpStart = async (vodId, { video, audio }) => { ingests.push({ vodId, video, audio }); return { videoPort: video ? 12000 : null, audioPort: audio ? 12002 : null }; };
media.ingestRtpStop = async () => {};
media.finalizeVod = async () => {};
media.deleteVod = async () => {};
history.partStarted = async (stream, p) => { parts.push({ streamId: stream.id, ...p }); };
history.partEnded = async (streamId, vodId, time) => { partEnds.push({ streamId, vodId, time }); };
sfu.createPlainConsumer = async (roomId, producerId, ip, port, rtcpPort, opts) => {
    assert.strictEqual(opts?.paused, true, 'recorder wiring opens consumers paused');
    const transportId = 'plain-' + consumers.length;
    consumers.push({ roomId, producerId, port, transportId });
    forwarding.set(transportId, false);
    return { transportId, payloadType: producerId[0] === 'v' ? 96 : 111 };
};
sfu.setPlainConsumerPaused = async (_roomId, transportId, paused) => { forwarding.set(transportId, !paused); };
sfu.closePlainConsumer = (_r, transportId) => forwarding.delete(transportId);

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 3000) => { const end = Date.now() + ms; while (!fn()) { if (Date.now() > end) throw new Error('timed out'); await wait(10); } };
const nextIngest = async (ms = 3000) => { const n = ingests.length; await until(() => ingests.length > n, ms); return ingests[n]; };
const recorded = (roomId) => consumers.filter((c) => c.roomId === roomId).map((c) => c.producerId);
const start = (id) => { live.add(id); recorder.startRecording(id, 'webrtc', {}, { mode: 'vod' }); };

(async () => {
    // ── Timing overrides: a whole-millisecond value within bounds (1..default) is honoured;
    // zero, negative, fractional, non-numeric, infinite and oversized values fall back to the
    // production default instead of expiring every wait at once (which would lose late
    // camera/mic tracks) or erasing the watch's retry cooldown.
    {
        const saved = {};
        const names = ['VOD_AUDIO_WAIT_MS', 'VOD_VIDEO_WAIT_MS', 'VOD_SENDING_WATCH_MS', 'VOD_SENDING_RETRY_MS', 'VOD_MEDIA_POLL_MS'];
        for (const n of names) saved[n] = process.env[n];
        try {
            const SR = recorder.constructor;
            for (const bad of ['0', '-5', 'abc', '', 'Infinity', '0.5', '49.5', '999999999']) {
                for (const n of names) process.env[n] = bad;
                assert.strictEqual(SR.AUDIO_WAIT_MS, 5000, `AUDIO_WAIT_MS with ${JSON.stringify(bad)}`);
                assert.strictEqual(SR.VIDEO_WAIT_MS, 20000, `VIDEO_WAIT_MS with ${JSON.stringify(bad)}`);
                assert.strictEqual(SR.SENDING_WATCH_MS, 500, `SENDING_WATCH_MS with ${JSON.stringify(bad)}`);
                assert.strictEqual(SR.SENDING_RETRY_MS, 3000, `SENDING_RETRY_MS with ${JSON.stringify(bad)}`);
                assert.strictEqual(SR.MEDIA_POLL_MS, 150, `MEDIA_POLL_MS with ${JSON.stringify(bad)}`);
            }
            process.env.VOD_SENDING_WATCH_MS = '50';
            process.env.VOD_SENDING_RETRY_MS = '200';
            process.env.VOD_MEDIA_POLL_MS = '30';
            assert.deepStrictEqual([SR.SENDING_WATCH_MS, SR.SENDING_RETRY_MS, SR.MEDIA_POLL_MS], [50, 200, 30], 'valid overrides are honoured');
        } finally {
            for (const n of names) { if (saved[n] === undefined) delete process.env[n]; else process.env[n] = saved[n]; }
        }
        console.log('✅ timing overrides: invalid values fall back to defaults, valid ones are honoured');
    }

    // ── What counts as sending, waiting and dead ──
    const a = makeRoom();
    const observation = new Map();
    sfu.rooms.set('stream-1', a);
    addTransport(a, 't1');
    const t2 = Object.assign(new (require('events').EventEmitter)(), {
        id: 't2', appData: {}, iceCandidates: [], iceState: 'disconnected', dtlsState: 'connected', closed: false,
    });
    a.router.createWebRtcTransport = async () => t2;
    await sfu.createTransport('stream-1', 'b');
    addTransport(a, 't3', { iceState: 'failed' });
    addTransport(a, 't4', { dtlsState: 'connecting' });
    addTransport(a, 't5', { closed: true });
    const quiet = addProducer(a, 'v1', 'video', 't1', { bytes: 0 });           // up, nothing received yet
    const sending = addProducer(a, 'v2', 'video', 't1', { bytes: 1200 });      // up, bytes received
    addProducer(a, 'v3', 'video', 't1', { bytes: 900, paused: true });         // paused
    const reconnect = addProducer(a, 'v4', 'video', 't2', { bytes: 900 });                       // the connection dropped: may come back
    addProducer(a, 'v5', 'video', 't3', { bytes: 900 });                       // ICE failed
    addProducer(a, 'v6', 'video', 't4', { bytes: 900 });                       // DTLS still connecting
    addProducer(a, 'v7', 'video', 't5', { bytes: 900 });                       // transport closed
    addProducer(a, 'v8', 'video', 't9', { bytes: 900 });                       // no transport at all
    addProducer(a, 'v9', 'video', 't1', { bytes: 900, closed: true });         // closed: not there
    const mic = addProducer(a, 'a1', 'audio', 't1', { bytes: 40 });
    assert.ok((await sfu.producerLiveness('stream-1', 'video', observation)).every((p) => p.state !== 'sending'), 'historical counters are only baselines');
    await sfu.producerLiveness('stream-1', 'audio', observation);
    sending.bytes++;
    mic.bytes++;
    const video = await sfu.producerLiveness('stream-1', 'video', observation);
    assert.deepStrictEqual(video.map((p) => p.id), ['v8', 'v7', 'v6', 'v5', 'v4', 'v3', 'v2', 'v1'], 'newest first; a closed producer is not there');
    assert.deepStrictEqual(Object.fromEntries(video.map((p) => [p.id, p.state])), {
        v1: 'waiting', v2: 'sending', v3: 'waiting', v4: 'waiting', v5: 'dead', v6: 'waiting', v7: 'dead', v8: 'dead',
    });
    assert.deepStrictEqual(video.find((p) => p.id === 'v2'), { id: 'v2', peerId: 'b', transportId: 't1', state: 'sending' });
    assert.deepStrictEqual((await sfu.producerLiveness('stream-1', 'audio', observation)).map((p) => [p.id, p.state]), [['a1', 'sending']]);
    assert.deepStrictEqual(await sfu.producerLiveness('stream-404', 'video'), [], 'a room that does not exist');
    quiet.padding();
    assert.strictEqual((await sfu.producerLiveness('stream-1', 'video', observation)).find((p) => p.id === 'v1').state, 'waiting',
        'a growing framing/padding counter does not establish media');
    quiet.bytes += 5;
    assert.strictEqual((await sfu.producerLiveness('stream-1', 'video', observation)).find((p) => p.id === 'v1').state, 'sending', 'the first byte is enough');
    a.transports.get('b-t2').iceState = 'connected';
    assert.strictEqual((await sfu.producerLiveness('stream-1', 'video', observation)).find((p) => p.id === 'v4').state, 'waiting', 'a reconnect with historical bytes needs new media');
    assert.strictEqual((await sfu.producerLiveness('stream-1', 'video', observation)).find((p) => p.id === 'v4').state, 'waiting', 'frozen nonzero count stays silent');
    reconnect.bytes++;
    assert.strictEqual((await sfu.producerLiveness('stream-1', 'video', observation)).find((p) => p.id === 'v4').state, 'sending', 'a single new packet is enough');
    // An ICE outage and recovery can both happen between two recorder polls.
    t2.iceState = 'disconnected'; t2.emit('icestatechange', t2.iceState);
    t2.iceState = 'connected'; t2.emit('icestatechange', t2.iceState);
    reconnect.bytes++;
    assert.strictEqual((await sfu.producerLiveness('stream-1', 'video', observation)).find((p) => p.id === 'v4').state, 'waiting', 'do not credit a pre-reconnect delta');
    sending.paused = true;
    assert.strictEqual((await sfu.producerLiveness('stream-1', 'video', observation)).find((p) => p.id === 'v2').state, 'waiting', 'a paused producer sends nothing');
    sending.paused = false;
    sending.bytes++;
    assert.strictEqual((await sfu.producerLiveness('stream-1', 'video', observation)).find((p) => p.id === 'v2').state, 'waiting',
        'a pause invalidates prior progress even on the same connection');
    sfu.closeProducerProbes(observation);
    sfu.rooms.delete('stream-1');
    console.log('✅ liveness: sending needs the transport up and bytes; dead is a transport that is gone or failed');

    // ── 1. Only stale producers (3400, 3309 sent nothing for their whole stream): nothing is recorded ──
    const r1 = makeRoom();
    sfu.rooms.set('stream-201', r1);
    addTransport(r1, 't1'); // up, but only the historical video/audio counts remain
    addTransport(r1, 't2', { iceState: 'new', dtlsState: 'connecting' });
    const headerOnly = addProducer(r1, 'v1', 'video', 't1', { bytes: 50000 });
    addProducer(r1, 'v2', 'video', 't2', { bytes: 0 });
    addProducer(r1, 'a1', 'audio', 't1', { bytes: 900 });
    start(201);
    await until(() => recorder.activeRecordings.has(201));
    await wait(50);
    for (let i = 0; i < 5; i++) headerOnly.padding();
    await until(() => !recorder.activeRecordings.has(201), 2200);
    assert.strictEqual(vods.length, 0, 'no VOD for a producer that sends nothing');
    assert.strictEqual(ingests.length, 0);
    assert.deepStrictEqual(consumers, []);
    assert.ok(!recorder.activeRecordings.has(201), 'and nothing is left half started');
    assert.strictEqual(recorder._pendingParts.size, 0);
    console.log('✅ stale producers only: no VOD, no ingest, no consumer');

    // ── 2. Up, but not a byte yet: nothing starts; it starts when the bytes arrive ──
    const r2 = makeRoom();
    sfu.rooms.set('stream-202', r2);
    addTransport(r2, 't1');
    const cam2 = addProducer(r2, 'v1', 'video', 't1', { bytes: 0 });
    addProducer(r2, 'a1', 'audio', 't1', { bytes: 4000, flowing: true });
    start(202);
    await wait(250);
    assert.strictEqual(ingests.length, 0, 'a producer that has not sent a byte is not recorded');
    cam2.bytes = 900;
    const i2 = await nextIngest();
    assert.ok(i2.video && i2.audio);
    assert.deepStrictEqual(recorded('stream-202'), ['v1', 'a1']);
    console.log('✅ up but silent: nothing until the first byte, then it records');

    // ── 3. The newest producer is still coming up while an older one sends: the newer one is the one to record ──
    const r3 = makeRoom();
    sfu.rooms.set('stream-203', r3);
    addTransport(r3, 't1');
    const t3 = addTransport(r3, 't2', { iceState: 'new', dtlsState: 'connecting' });
    addProducer(r3, 'v1', 'video', 't1', { bytes: 80000, flowing: true });
    const cam3 = addProducer(r3, 'v2', 'video', 't2', { bytes: 0 });
    start(203);
    await wait(250);
    assert.strictEqual(ingests.length, 1, 'the old producer is not recorded while the new one may still come up');
    t3.iceState = 'connected'; t3.dtlsState = 'connected';
    cam3.flowing = true;
    await nextIngest();
    assert.deepStrictEqual(recorded('stream-203'), ['v2'], 'the new producer');
    console.log('✅ a newer producer still connecting: the older one is not taken, the newer one is recorded');

    // ── 4. The newest producer is dead: it does not hold the start up; the older one that sends is recorded ──
    const r4 = makeRoom();
    sfu.rooms.set('stream-204', r4);
    addTransport(r4, 't1');
    addTransport(r4, 't2', { iceState: 'failed' });
    addProducer(r4, 'v1', 'video', 't1', { bytes: 80000, flowing: true });
    addProducer(r4, 'v2', 'video', 't2', { bytes: 0 });
    addProducer(r4, 'a1', 'audio', 't1', { bytes: 4000, flowing: true });
    const t0 = Date.now();
    start(204);
    await nextIngest();
    assert.ok(Date.now() - t0 < 600, 'at once, without waiting out the dead producer (took ' + (Date.now() - t0) + ' ms)');
    assert.deepStrictEqual(recorded('stream-204'), ['v1', 'a1']);
    console.log('✅ a dead newest producer: the older sending one is recorded at once');

    // ── 5. A roll whose restart finds nothing to record: no empty part, and the next start continues at part 2 ──
    const r5 = makeRoom();
    sfu.rooms.set('stream-205', r5);
    const t5 = addTransport(r5, 't1');
    const t5b = addTransport(r5, 't2', { iceState: 'new', dtlsState: 'connecting' });
    addProducer(r5, 'v1', 'video', 't1', { bytes: 80000, flowing: true });
    addProducer(r5, 'a1', 'audio', 't1', { bytes: 4000, flowing: true });
    const cam5 = addProducer(r5, 'v2', 'video', 't2', { bytes: 0 });
    start(205);
    await nextIngest();
    assert.strictEqual(recorder.activeRecordings.get(205).part, 1);
    const partsBefore5 = parts.length;
    // The broadcaster re-produces video on a new transport, which never connects, and the old one fails.
    sfu.emit('producer-added', { roomId: 'stream-205', producerId: 'v2', kind: 'video', peerId: 'b' });
    t5.iceState = 'failed';
    await wait(1300);        // replacement times out, and no healthy old track remains
    assert.strictEqual(vods.length, 4, 'the roll made no VOD for a producer that sends nothing');
    assert.strictEqual(ingests.length, 4);
    assert.strictEqual(parts.length, partsBefore5, 'and stream history has no new part');
    assert.ok(!recorder.activeRecordings.has(205));
    t5b.iceState = 'connected'; t5b.dtlsState = 'connected';
    cam5.flowing = true;
    titles.set(205, 'Seattle at night');       // the streamer renamed the stream in the meantime
    start(205);
    await nextIngest();
    assert.strictEqual(recorder.activeRecordings.get(205).part, 2, 'the next part is part 2, not part 1 again');
    assert.strictEqual(vods[4].body.title, 'Seattle (Part 2)', 'under the title the rolled recording had, like the roll itself');
    assert.strictEqual(vods[4].body.meta.part, 2);
    assert.deepStrictEqual(recorded('stream-205'), ['v1', 'a1', 'v2']);
    console.log('✅ a roll with nothing to record: no empty part; the next start is part 2 on the new producer');

    // The part the roll was waiting for has started: nothing is left pending, so a later start (Media stopped
    // recording the part, and the reconcile starts the next one) is part 1, as it is today.
    recorder.onVodSettled(recorder.activeRecordings.get(205).vodId);
    start(205);
    await nextIngest();
    assert.strictEqual(recorder.activeRecordings.get(205).part, 1);
    assert.strictEqual(vods[5].body.title, 'Seattle at night', 'a part that is not a roll takes the stream title as it is now');
    console.log('✅ once the pending part has started, nothing is left pending');

    // ── 6. A camera that was already there and starts sending later rolls the recording to a part with the picture ──
    const r6 = makeRoom();
    sfu.rooms.set('stream-206', r6);
    addTransport(r6, 't1');
    const cam6 = addProducer(r6, 'v1', 'video', 't1', { bytes: 0 });      // there, but the browser is not sending it
    addProducer(r6, 'a1', 'audio', 't1', { bytes: 4000, flowing: true });
    start(206);
    const i6 = await nextIngest();
    assert.strictEqual(i6.video, undefined, 'no picture to record yet: the sound alone');
    assert.strictEqual(recorder.activeRecordings.get(206).audioOnly, true);
    const first6 = recorder.activeRecordings.get(206);
    const create6 = sfu.createPlainConsumer;
    const stop6 = media.ingestRtpStop;
    let unblockAudio, releaseOld, waitingAudio = false;
    const gateAudio = new Promise((r) => { unblockAudio = r; });
    const finishOld = new Promise((r) => { releaseOld = r; });
    const stopIds = [];
    sfu.createPlainConsumer = async (...args) => {
        const created = await create6(...args);
        if (args[0] === 'stream-206' && args[1] === 'a1') {
            waitingAudio = true;
            await gateAudio;
        }
        return created;
    };
    media.ingestRtpStop = async (id) => {
        stopIds.push(id);
        if (id === first6.vodId) await finishOld;
    };
    try {
        await wait(200);    // the watch takes a baseline; then a single sparse frame is enough
        cam6.bytes = 500;
        const i6b = await nextIngest();
        assert.ok(i6b.video && i6b.audio, 'the next part has the picture and the sound');
        await until(() => waitingAudio);
        const staged = consumers.filter((c) => c.roomId === 'stream-206').slice(1);
        assert.deepStrictEqual(staged.map((c) => forwarding.get(c.transportId)), [false, false]);
        assert.strictEqual(forwarding.get(first6.webrtcState.audioTransportId), true, 'old audio remains live during delayed wiring');
        assert.strictEqual(recorder.activeRecordings.get(206), first6, 'provisional VOD is not advertised');
        unblockAudio();
        await until(() => recorder.activeRecordings.get(206)?.part === 2);
        const second6 = recorder.activeRecordings.get(206);
        assert.strictEqual(forwarding.has(first6.webrtcState.audioTransportId), false);
        assert.deepStrictEqual(staged.map((c) => forwarding.get(c.transportId)), [true, true]);
        assert.strictEqual(partEnds.find((p) => p.vodId === first6.vodId).time, second6.mediaStartedAt, 'the part clocks share the cutoff');
        assert.strictEqual(recorder.isFinalizingStream(206), false, 'older finalizing part must not block stopping the active part');
        assert.deepStrictEqual(await recorder.finalizeStream(206), { vodId: second6.vodId });
        assert.deepStrictEqual(stopIds, [first6.vodId, second6.vodId], 'ending while old Media stop is held still stops part two');
        assert.strictEqual(recorder.isFinalizingStream(206), true);
    } finally {
        unblockAudio();
        releaseOld();
        sfu.createPlainConsumer = create6;
        media.ingestRtpStop = stop6;
    }
    await until(() => !recorder.isFinalizingStream(206));
    console.log('✅ a camera that starts sending later rolls the recording to a part with the picture');

    // ── 6b. A camera that arrives but never sends does not roll a sound-only recording ──
    const r6b = makeRoom();
    sfu.rooms.set('stream-210', r6b);
    addTransport(r6b, 't1');
    addTransport(r6b, 't2', { iceState: 'new', dtlsState: 'connecting' });
    addProducer(r6b, 'a1', 'audio', 't1', { bytes: 4000, flowing: true });
    addProducer(r6b, 'v1', 'video', 't2', { bytes: 0 });
    start(210);
    await nextIngest();
    const before6b = ingests.length;
    sfu.emit('producer-added', { roomId: 'stream-210', producerId: 'v1', kind: 'video', peerId: 'b' });
    await wait(1300);
    assert.strictEqual(ingests.length, before6b, 'no second part for a camera that sends nothing');
    assert.strictEqual(recorder.activeRecordings.get(210).part, 1);
    console.log('✅ a camera that arrives but never sends: the sound-only recording goes on in one part');

    // ── 7. A microphone that was already there and starts sending later rolls the recording to a part with sound ──
    const r7 = makeRoom();
    sfu.rooms.set('stream-207', r7);
    addTransport(r7, 't1');
    addProducer(r7, 'v1', 'video', 't1', { bytes: 80000, flowing: true });
    const mic7 = addProducer(r7, 'a1', 'audio', 't1', { bytes: 0 });
    start(207);
    const i7 = await nextIngest();
    assert.strictEqual(i7.audio, undefined, 'no sound to record yet');
    mic7.flowing = true;
    const i7b = await nextIngest(5000);
    assert.ok(i7b.audio, 'the next part has the sound');
    assert.strictEqual(recorder.activeRecordings.get(207).part, 2);
    console.log('✅ a microphone that starts sending later rolls the recording to a part with sound');

    // ── 7b. A microphone that arrives but never sends does not roll the recording ──
    const r7b = makeRoom();
    sfu.rooms.set('stream-211', r7b);
    addTransport(r7b, 't1');
    addTransport(r7b, 't2', { iceState: 'new', dtlsState: 'connecting' });
    addProducer(r7b, 'v1', 'video', 't1', { bytes: 80000, flowing: true });
    addProducer(r7b, 'a1', 'audio', 't2', { bytes: 0 });
    start(211);
    await nextIngest();
    const before7b = ingests.length;
    sfu.emit('producer-added', { roomId: 'stream-211', producerId: 'a1', kind: 'audio', peerId: 'b' });
    await wait(1300);
    assert.strictEqual(ingests.length, before7b, 'no second part for a microphone that sends nothing');
    assert.strictEqual(recorder.activeRecordings.get(211).part, 1);
    console.log('✅ a microphone that arrives but never sends: no second part without sound');

    // ── 7c. An old video RTP observation is not valid across a transport reconnect ──
    // A late mic must not cut this video-only part over to audio-only. Keep the old part while
    // the same camera is reprobed, including a timeout; later fresh RTP lets both tracks cut over.
    const r7c = makeRoom();
    const room7c = 'stream-221';
    sfu.rooms.set(room7c, r7c);
    const camTransport7c = addTransport(r7c, 'tv');
    addTransport(r7c, 'ta');
    const camera7c = addProducer(r7c, 'v1', 'video', 'tv', { flowing: true });
    const mic7c = addProducer(r7c, 'a1', 'audio', 'ta');
    start(221);
    await until(() => recorder.activeRecordings.get(221)?.mediaStartedAt);
    const old7c = recorder.activeRecordings.get(221);
    const priorCount = () => vods.filter(v => Number(v.body.stream_id) === 221).length;
    assert.strictEqual(priorCount(), 1);
    assert.strictEqual(old7c.audioProducerId, null);
    camera7c.flowing = false;
    camTransport7c.dtlsState = 'connecting';
    sfu._invalidateRecorderTransport(camTransport7c);
    camTransport7c.dtlsState = 'connected';
    mic7c.flowing = true;
    await until(() => old7c._handoff || recorder.activeRecordings.get(221) !== old7c);
    assert.strictEqual(recorder.activeRecordings.get(221), old7c, 'a late mic cannot drop the incumbent camera');
    await until(() => !old7c._handoff);
    assert.strictEqual(priorCount(), 1, 'without renewed video evidence no provisional audio-only part is made');
    assert.strictEqual(forwarding.get(old7c.webrtcState.videoTransportId), true, 'the old video output is left in place');
    camera7c.flowing = true;
    await until(() => recorder.activeRecordings.get(221)?.part === 2, 7000);
    const recovered7c = recorder.activeRecordings.get(221);
    assert.deepStrictEqual([recovered7c.videoProducerId, recovered7c.audioProducerId], ['v1', 'a1']);
    const ingest7c = ingests.find(p => p.vodId === recovered7c.vodId);
    assert.ok(ingest7c.video && ingest7c.audio, 'new part carries both tracks after fresh camera media');
    assert.strictEqual(priorCount(), 2);
    console.log('✅ a late mic retains the old part until the reconnected camera really sends again');

    // ── 8. A stop ends what was being waited for: no part afterwards, and a later session starts at part 1 ──
    const r8 = makeRoom();
    sfu.rooms.set('stream-208', r8);
    addTransport(r8, 't1');
    addTransport(r8, 't2', { iceState: 'new', dtlsState: 'connecting' });
    addProducer(r8, 'v1', 'video', 't1', { bytes: 80000, flowing: true });
    addProducer(r8, 'a1', 'audio', 't1', { bytes: 4000, flowing: true });
    addProducer(r8, 'v2', 'video', 't2', { bytes: 0 });
    start(208);
    await nextIngest();
    const before8 = ingests.length;
    sfu.emit('producer-added', { roomId: 'stream-208', producerId: 'v2', kind: 'video', peerId: 'b' });   // rolls to part 2
    await wait(50);
    assert.strictEqual(recorder.activeRecordings.get(208).part, 1, 'a producer-added event does not stop the active part');
    assert.strictEqual(recorder._pendingParts.has(208), false, 'no pending part until replacement is proven or all old tracks fail');
    recorder.stopRecording(208);          // the stream ends before the roll's restart
    live.delete(208);
    await wait(1300);
    assert.strictEqual(ingests.length, before8, 'nothing started after the stop');
    live.add(208);
    start(208);
    await nextIngest();
    assert.strictEqual(recorder.activeRecordings.get(208).part, 1, 'a new session starts at part 1');
    assert.strictEqual(vods[vods.length - 1].body.title, 'Seattle');
    console.log('✅ a stop ends the pending part: nothing afterwards, and a new session starts at part 1');

    // A single frame from the established encoder is retained through the wait for a newer, silent one.
    const r10 = makeRoom();
    sfu.rooms.set('stream-214', r10);
    addTransport(r10, 't1');
    addTransport(r10, 't2', { iceState: 'new', dtlsState: 'connecting' });
    const lowFps = addProducer(r10, 'v1', 'video', 't1', { bytes: 8000 });
    addProducer(r10, 'v2', 'video', 't2', { bytes: 0 });
    start(214);
    await wait(250);
    lowFps.bytes += 120;
    await nextIngest();
    assert.deepStrictEqual(recorded('stream-214'), ['v1'], 'one sparse frame remains evidence at the fallback deadline');

    // Video can drop during the wait for audio. Do not create a VOD or announce a server-clippable recording.
    const r11 = makeRoom();
    sfu.rooms.set('stream-215', r11);
    const t11 = addTransport(r11, 't1');
    addProducer(r11, 'v1', 'video', 't1', { flowing: true });
    const vBefore11 = vods.length;
    start(215);
    await until(() => recorder.activeRecordings.has(215));
    assert.strictEqual(recorder.canServerClip(215), false, 'reservation without a Media VOD is not server-clip ready');
    await wait(230);  // video qualifies on the second media poll, then the audio wait is still running
    t11.iceState = 'disconnected';
    await until(() => !recorder.activeRecordings.has(215));
    assert.strictEqual(vods.length, vBefore11, 'do not create a VOD from evidence invalidated during the audio wait');

    // Transport is invalidated during wiring; the Media shell is removed and no part starts.
    const r12 = makeRoom();
    sfu.rooms.set('stream-216', r12);
    const t12 = addTransport(r12, 't1');
    addProducer(r12, 'v1', 'video', 't1', { flowing: true });
    const vBefore12 = vods.length;
    const partsBefore12 = parts.length;
    const oldCreateConsumer = sfu.createPlainConsumer;
    const oldDeleteVod = media.deleteVod;
    const deleted = [];
    media.deleteVod = async (id) => { deleted.push(id); };
    sfu.createPlainConsumer = async (...args) => {
        const result = await oldCreateConsumer(...args);
        if (args[0] === 'stream-216') t12.iceState = 'disconnected';
        return result;
    };
    try {
        start(216);
        await until(() => deleted.length > 0);
        assert.strictEqual(deleted[0], vods[vBefore12].id, 'blank VOD was discarded');
        assert.strictEqual(parts.length, partsBefore12, 'no history part for the disconnected producer');
        assert.strictEqual(recorder.canServerClip(216), false);
    } finally {
        sfu.createPlainConsumer = oldCreateConsumer;
        media.deleteVod = oldDeleteVod;
    }

    // A failed camera handoff must never stop the already-playing audio or publish the proposed part.
    const r13 = makeRoom();
    sfu.rooms.set('stream-217', r13);
    const videoT13 = addTransport(r13, 'v');
    addTransport(r13, 'a');
    const cam13 = addProducer(r13, 'v1', 'video', 'v');
    addProducer(r13, 'a1', 'audio', 'a', { flowing: true });
    start(217);
    await nextIngest();
    const oldRec = recorder.activeRecordings.get(217);
    const pBefore13 = parts.length;
    sfu.createPlainConsumer = async (...args) => {
        const result = await oldCreateConsumer(...args);
        if (args[0] === 'stream-217' && args[1] === 'v1') {
            assert.strictEqual(recorder.activeRecordings.get(217), oldRec, 'the good audio is still recording during handoff');
            videoT13.iceState = 'disconnected';
        }
        return result;
    };
    try {
        await wait(200);
        cam13.bytes = 120;
        await until(() => videoT13.iceState === 'disconnected');
        await wait(50);
        assert.strictEqual(recorder.activeRecordings.get(217), oldRec, 'failed replacement leaves good audio in place');
        assert.strictEqual(parts.length, pBefore13, 'no part for the failed replacement');
        assert.strictEqual(recorder.canServerClip(217), true);
    } finally { sfu.createPlainConsumer = oldCreateConsumer; }

    // A real SFU produce() event on a new transport must not replace working video (or its good audio) until
    // the new camera sends. The healthy original microphone is kept through the staged replacement.
    const r14 = makeRoom();
    const stream14 = 'stream-218';
    sfu.rooms.set(stream14, r14);
    addTransport(r14, 't1');
    const b14 = addTransport(r14, 't2');
    addProducer(r14, 'v1', 'video', 't1', { flowing: true });
    addProducer(r14, 'a1', 'audio', 't1', { flowing: true });
    start(218);
    await nextIngest();
    const old14 = recorder.activeRecordings.get(218);
    const pending14 = addProducer(r14, 'v2', 'video', 't2', { detached: true });
    b14.produce = async () => pending14.producer;
    await sfu.produce(stream14, 'b', 't2', 'video', pending14.producer.rtpParameters);
    await wait(370);
    assert.strictEqual(recorder.activeRecordings.get(218), old14, 'healthy old part survives a still-silent camera');
    assert.strictEqual(forwarding.get(old14.webrtcState.audioTransportId), true);
    assert.strictEqual(forwarding.get(old14.webrtcState.videoTransportId), true);
    pending14.bytes += 120;
    await until(() => recorder.activeRecordings.get(218)?.part === 2);
    assert.strictEqual(recorder.activeRecordings.get(218).audioProducerId, 'a1', 'unchanged good audio is carried forward');
    assert.strictEqual(recorder.activeRecordings.get(218).videoProducerId, 'v2');

    // Likewise, a new microphone cannot interrupt working video just because the old microphone died.
    const r15 = makeRoom();
    const stream15 = 'stream-219';
    sfu.rooms.set(stream15, r15);
    addTransport(r15, 't1');
    addTransport(r15, 't2');
    const c15 = addTransport(r15, 't3');
    addProducer(r15, 'v1', 'video', 't1', { flowing: true });
    const oldMic = addProducer(r15, 'a1', 'audio', 't2', { flowing: true });
    start(219);
    await nextIngest();
    const old15 = recorder.activeRecordings.get(219);
    oldMic.closed = true;
    const replacementMic = addProducer(r15, 'a2', 'audio', 't3', { detached: true });
    c15.produce = async () => replacementMic.producer;
    await sfu.produce(stream15, 'b', 't3', 'audio', replacementMic.producer.rtpParameters);
    await wait(100);
    assert.strictEqual(recorder.activeRecordings.get(219), old15, 'healthy video is not stopped on microphone producer-added');
    assert.strictEqual(forwarding.get(old15.webrtcState.videoTransportId), true);
    replacementMic.bytes += 120;
    await until(() => recorder.activeRecordings.get(219)?.part === 2);
    assert.strictEqual(recorder.activeRecordings.get(219).videoProducerId, 'v1');
    assert.strictEqual(recorder.activeRecordings.get(219).audioProducerId, 'a2');

    // Both old tracks disappeared. See one packet on each new track even when the sibling sends first.
    const r22 = makeRoom();
    const stream22 = 'stream-222';
    sfu.rooms.set(stream22, r22);
    addTransport(r22, 'old');
    const next22 = addTransport(r22, 'new');
    addProducer(r22, 'v1', 'video', 'old', { flowing: true });
    const oldAudio22 = addProducer(r22, 'a1', 'audio', 'old', { flowing: true });
    start(222);
    await nextIngest();
    const before22 = parts.length;
    r22.producers.delete('v1');
    oldAudio22.closed = true;
    const cam22 = addProducer(r22, 'v2', 'video', 'new', { detached: true });
    const mic22 = addProducer(r22, 'a2', 'audio', 'new', { detached: true });
    next22.produce = async ({ kind }) => (kind === 'audio' ? mic22 : cam22).producer;
    await sfu.produce(stream22, 'b', 'new', 'video', cam22.producer.rtpParameters);
    await sfu.produce(stream22, 'b', 'new', 'audio', mic22.producer.rtpParameters);
    await wait(200); // both candidates are now being inspected; neither had sent at admission
    assert.strictEqual(recorder.activeRecordings.get(222).part, 1, 'a reconnect cannot announce a part without RTP');
    mic22.bytes += 60;
    await wait(25);
    cam22.bytes += 120;
    await until(() => recorder.activeRecordings.get(222)?.part === 2, 1600);
    assert.deepStrictEqual(recorded(stream22), ['v1', 'a1', 'v2', 'a2'], 'both replacements were staged into one part');
    assert.strictEqual(parts.length, before22 + 1, 'both produce events cause a single new part');
    assert.strictEqual(parts.at(-1).part, 2);

    // One sibling really is gone and has no replacement. Do not get stuck on the old part.
    const r23 = makeRoom();
    const stream23 = 'stream-223';
    sfu.rooms.set(stream23, r23);
    const old23 = addTransport(r23, 'old');
    const next23 = addTransport(r23, 'new');
    addProducer(r23, 'v1', 'video', 'old', { flowing: true });
    addProducer(r23, 'a1', 'audio', 'old', { flowing: true });
    start(223);
    await nextIngest();
    old23.dtlsState = 'failed'; // the opposite producer remains in the map, with permanently failed transport
    const cam23 = addProducer(r23, 'v2', 'video', 'new', { detached: true });
    next23.produce = async () => cam23.producer;
    await sfu.produce(stream23, 'b', 'new', 'video', cam23.producer.rtpParameters);
    await wait(45);
    cam23.bytes += 120;
    await until(() => recorder.activeRecordings.get(223)?.part === 2, 1500);
    assert.deepStrictEqual(recorded(stream23), ['v1', 'a1', 'v2'], 'only the sending replacement was bound');
    assert.strictEqual(recorder.activeRecordings.get(223).audioProducerId, null);


    // Both replacement events arrive, but only the second queued track sends one packet.
    for (const [id, firstKind, superseded] of [[224, 'video', false], [225, 'audio', false], [227, 'video', true]]) {
        const roomId = 'stream-' + id;
        const room = makeRoom();
        sfu.rooms.set(roomId, room);
        const oldTransport = addTransport(room, 'old');
        const freshTransport = addTransport(room, 'new');
        addProducer(room, 'v1', 'video', 'old', { flowing: true });
        addProducer(room, 'a1', 'audio', 'old', { flowing: true });
        start(id);
        await until(() => recorder.activeRecordings.get(id)?.mediaStartedAt);
        const startsBefore = parts.length;
        oldTransport.dtlsState = 'failed';
        const camera = addProducer(room, 'v2', 'video', 'new', { detached: true });
        const mic = addProducer(room, 'a2', 'audio', 'new', { detached: true });
        freshTransport.produce = async ({ kind }) => (kind === 'audio' ? mic : camera).producer;
        const byKind = { video: camera, audio: mic };
        const secondKind = firstKind === 'video' ? 'audio' : 'video';
        for (const kind of [firstKind, secondKind]) {
            await sfu.produce(roomId, 'b', 'new', kind, byKind[kind].producer.rtpParameters);
        }
        const proven = byKind[secondKind];
        await until(() => proven.producer.listenerCount('trace') === 1, 800);
        proven.bytes += 120; // The first kind stays silent; this is the proven track's only packet.
        if (superseded) {
            const later = addProducer(room, 'v3', 'video', 'new', { detached: true });
            freshTransport.produce = async () => later.producer;
            await sfu.produce(roomId, 'b', 'new', 'video', later.producer.rtpParameters);
        }
        await until(() => recorder.activeRecordings.get(id)?.part === 2, 2400);
        assert.deepStrictEqual(recorded(roomId), ['v1', 'a1', proven.producer.id], firstKind + ' queued first: keep the proven sibling');
        assert.strictEqual(parts.length, startsBefore + 1, 'one committed successor');
        assert.strictEqual(recorder.activeRecordings.get(id).sources[firstKind], null, 'no unproven track was attached');
        await until(() => !proven.producer.listenerCount('trace'), 400);
        await recorder.finalizeStream(id);
        live.delete(id);
    }

    // A timed-out replacement cannot end the currently recorded part when its transport can recover.
    const room24 = makeRoom();
    sfu.rooms.set('stream-226', room24);
    const old24 = addTransport(room24, 'old');
    const fresh24 = addTransport(room24, 'new');
    addProducer(room24, 'v1', 'video', 'old', { flowing: true });
    addProducer(room24, 'a1', 'audio', 'old', { flowing: true });
    start(226);
    await until(() => recorder.activeRecordings.get(226)?.mediaStartedAt);
    const incumbent24 = recorder.activeRecordings.get(226);
    old24.iceState = 'disconnected';
    const camera24 = addProducer(room24, 'v2', 'video', 'new', { detached: true });
    fresh24.produce = async () => camera24.producer;
    await sfu.produce('stream-226', 'b', 'new', 'video', camera24.producer.rtpParameters);
    assert.ok(incumbent24._replacementWorker, 'replacement was queued');
    await until(() => !incumbent24._replacementWorker, 1600);
    assert.strictEqual(recorder.activeRecordings.get(226), incumbent24, 'no cutover before a recoverable part has a successor');
    assert.deepStrictEqual(recorded('stream-226'), ['v1', 'a1']);
    await recorder.finalizeStream(226);
    live.delete(226);


    // Both replacements send once, but a newer silent primary arrives while the proven first
    // one is awaiting I/O. Preserve the exact sibling evidence through preflight or rollback.
    for (const [id, firstKind, phase] of [[228, 'video', 'preflight'], [229, 'audio', 'preflight'], [230, 'video', 'cutover']]) {
        const roomId = 'stream-' + id;
        const room = makeRoom();
        sfu.rooms.set(roomId, room);
        const oldTransport = addTransport(room, 'old');
        const freshTransport = addTransport(room, 'new');
        addProducer(room, 'v1', 'video', 'old', { flowing: true });
        addProducer(room, 'a1', 'audio', 'old', { flowing: true });
        start(id);
        await until(() => recorder.activeRecordings.get(id)?.mediaStartedAt);
        const old = recorder.activeRecordings.get(id);
        oldTransport.dtlsState = 'failed';
        const startedBefore = parts.length;
        const camera = addProducer(room, 'v2', 'video', 'new', { detached: true });
        const mic = addProducer(room, 'a2', 'audio', 'new', { detached: true });
        const byKind = { video: camera, audio: mic };
        const secondKind = firstKind === 'video' ? 'audio' : 'video';
        const proven = byKind[secondKind];
        const originalGet = db.getStreamById;
        const originalPause = sfu.setPlainConsumerPaused;
        let release;
        let rolledBack = false;
        const gate = new Promise((resolve) => { release = resolve; });
        let blocked = false;
        db.getStreamById = async (streamId) => {
            if (streamId === id && phase === 'preflight' && !blocked) {
                blocked = true;
                await gate;
            }
            return originalGet(streamId);
        };
        sfu.setPlainConsumerPaused = async (room, transportId, paused) => {
            await originalPause(room, transportId, paused);
            if (room !== roomId || transportId !== old.webrtcState.videoTransportId || phase !== 'cutover') return;
            if (!paused && blocked) rolledBack = true;
            if (paused && !blocked) {
                blocked = true;
                await gate;
            }
        };
        try {
            freshTransport.produce = async ({ kind }) => byKind[kind].producer;
            for (const kind of [firstKind, secondKind]) {
                await sfu.produce(roomId, 'b', 'new', kind, byKind[kind].producer.rtpParameters);
            }
            await until(() => camera.producer.listenerCount('trace') === 1 && mic.producer.listenerCount('trace') === 1, 800);
            proven.bytes += 60;
            byKind[firstKind].bytes += 120;
            await until(() => blocked, 1400);
            assert.strictEqual(recorder.activeRecordings.get(id), old, 'the provisional part does not own the stream');
            assert.strictEqual(parts.length, startedBefore, 'no provisional recording is announced');
            const staged = consumers.filter((c) => c.roomId === roomId).slice(2);
            const later = addProducer(room, firstKind[0] + '3', firstKind, 'new', { detached: true });
            freshTransport.produce = async () => later.producer;
            await sfu.produce(roomId, 'b', 'new', firstKind, later.producer.rtpParameters);
            release();
            await until(() => !old._replacementWorker, 2700);
            const successor = recorder.activeRecordings.get(id);
            assert.strictEqual(successor?.part, 2, firstKind + ' staged first: keep the proven sibling after ' + phase);
            assert.strictEqual(successor.sources[secondKind].id, proven.producer.id);
            assert.strictEqual(successor.sources[firstKind], null, 'neither superseded nor silent primary is attached');
            assert.strictEqual(parts.length, startedBefore + 1, 'only one committed successor');
            if (phase === 'cutover') {
                assert.ok(rolledBack && staged.length === 2, 'failed cutover resumed the incumbent and staged both tracks');
                assert.ok(staged.every((c) => !forwarding.has(c.transportId)), 'rolled-back consumers are closed');
            } else assert.deepStrictEqual(recorded(roomId), ['v1', 'a1', proven.producer.id]);
            await until(() => [camera, mic].every((p) => p.producer.listenerCount('trace') === 0), 400);
            // The successor may still watch the new silent track; stopping it releases that lease too.
            await recorder.finalizeStream(id);
            await until(() => !later.producer.listenerCount('trace'), 400);
        } finally {
            release();
            db.getStreamById = originalGet;
            sfu.setPlainConsumerPaused = originalPause;
            await recorder.finalizeStream(id);
            live.delete(id);
            sfu.rooms.delete(roomId);
        }
    }

    // A finite startup observation must cover its whole window, including the old 5–6s blind spot.
    const r16 = makeRoom();
    sfu.rooms.set('stream-220', r16);
    addTransport(r16, 't1');
    const verySlowCam = addProducer(r16, 'v1', 'video', 't1', { bytes: 8000 });
    const waitBefore16 = process.env.VOD_VIDEO_WAIT_MS;
    process.env.VOD_VIDEO_WAIT_MS = '900';
    try {
        start(220);
        await wait(550);
        verySlowCam.bytes += 120;
        await until(() => recorder.activeRecordings.get(220)?.mediaStartedAt, 600);
        assert.strictEqual(recorder.activeRecordings.get(220).videoProducerId, 'v1', 'a single late packet is observed');
    } finally { process.env.VOD_VIDEO_WAIT_MS = waitBefore16; }

    // A pending part for a stream that is no longer live is dropped by the reconcile.
    recorder._pendingParts.set(212, { mode: 'vod', part: 2, baseTitle: 'Seattle', why: 'x' });
    db.getLiveStreams = async () => [];
    await recorder.reconcileLiveRecordings();
    assert.strictEqual(recorder._pendingParts.size, 0, 'a pending part for a stream that ended is dropped');

    // ── 9. A stopped recording does not watch any more ──
    const r9 = makeRoom();
    sfu.rooms.set('stream-209', r9);
    addTransport(r9, 't1');
    const cam9 = addProducer(r9, 'v1', 'video', 't1', { bytes: 0 });
    addProducer(r9, 'a1', 'audio', 't1', { bytes: 4000, flowing: true });
    start(209);
    await nextIngest();
    recorder.stopRecording(209);
    const before9 = ingests.length;
    cam9.bytes = 500;
    await wait(400);
    assert.strictEqual(ingests.length, before9, 'no part for a recording that was stopped');
    assert.ok(!recorder.activeRecordings.has(209));
    console.log('✅ a stopped recording does not watch for a producer that starts sending');

    // The same when Media reports the VOD settled (onVodSettled), which ends the recording without a stop.
    const r9b = makeRoom();
    sfu.rooms.set('stream-213', r9b);
    addTransport(r9b, 't1');
    const cam9b = addProducer(r9b, 'v1', 'video', 't1', { bytes: 0 });
    addProducer(r9b, 'a1', 'audio', 't1', { bytes: 4000, flowing: true });
    start(213);
    await nextIngest();
    recorder.onVodSettled(recorder.activeRecordings.get(213).vodId);
    const before9b = ingests.length;
    cam9b.bytes = 500;
    await wait(600);       // a watch that outlived it polls within 50 ms, and its roll restarts after the 200 ms retry gate
    assert.strictEqual(ingests.length, before9b, 'no part for a recording Media reported finished');
    console.log('✅ nor does one Media reported finished');

    for (const id of [202, 203, 204, 205, 206, 207, 208, 210, 211, 214, 217, 218, 219, 220, 221, 222, 223]) recorder.stopRecording(id);
    for (const id of [201, 202, 203, 204, 205, 206, 207, 208, 209, 210, 211, 213, 214, 215, 216, 217, 218, 219, 220, 221, 222, 223]) sfu.rooms.delete('stream-' + id);
    sfu.removeListener('producer-added', recorder._producerWatch);
    console.log('\n✅ recorder live producer: a part starts only on a producer that is really sending');
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
