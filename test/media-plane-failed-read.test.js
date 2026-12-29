'use strict';

/*
 * LIVE_MEDIA_PLANE (docs/media-plane.md): a database hiccup while Live re-attaches to the plane never stops a healthy
 * restream, RobotStreamer relay or recording. At the attach (webrtc-sfu.js _adoptPlane) Live reads the stream, the
 * restream's destination and the RobotStreamer setting to decide what the plane carries on. A read that fails is no
 * answer: the object goes on untouched, a start for it makes no second one, and the read is tried again until the
 * database answers; then the usual rules decide (a stream that ended meanwhile is stopped). The attach itself never
 * waits for those retries. Each of the three with a read that fails once, then all three with reads that fail for 30 s.
 * Also: the plane reads its release without running git synchronously at its start.
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const relay = require('../server/integrations/rs-passthrough-relay');
const service = require('../server/integrations/robotstreamer-service');
const restreams = require('../server/streaming/restream-manager');
const recorder = require('../server/streaming/recorder');
const sfu = require('../server/streaming/webrtc-sfu');
const db = require('../server/db/database');
const media = require('../server/media-client');
const { RemoteRelay, RemoteProcess } = require('../server/media-plane/client');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const hiccup = () => Object.assign(new Error('Connection terminated unexpectedly'), { code: '57P01' });

// What the plane was asked (close, kill, token …) and what it was asked to start.
const asked = [], started = [], closedPlain = [];
const plane = { attached: true, can: ['plain', 'restream', 'rs-relay'], objects: new Map(), spawn() { started.push('ffmpeg'); },
    relay(a) { started.push(`relay ${a.streamId}`); return new RemoteRelay(plane, { t: 'relay', id: `new-${a.streamId}`, pid: null, state: 'starting', appData: { rsRelay: a } }); },
    async request(m, a) { asked.push([a.fn, a.id].join(' ')); return { result: null, self: null }; } };
const closes = () => asked.filter((x) => x.startsWith('close') || x.startsWith('kill'));

const carriedRelay = (id, streamId) => Object.assign(new RemoteRelay(plane, { t: 'relay', id, pid: 7000 + streamId, state: 'sending',
    status: { state: 'live', robot_id: String(streamId + 100) }, appData: { rsRelay: { streamId, robotId: String(streamId + 100) } } }), { _held: true });
const carriedFfmpeg = (id, streamId, destId) => Object.assign(new RemoteProcess(plane, { t: 'process', id, pid: 8000 + destId, state: 'sending',
    startedAt: Date.now() - 60000, sendingAt: Date.now() - 59000, appData: { restream: { streamId, destId, videoProducerId: 'p1',
        videoTransportId: `v${destId}`, hasAudio: false } } }), { _held: true });
const carriedPart = (streamId, vodId) => ({ roomId: `stream-${streamId}`, transport: { id: `t-${vodId}`, closed: false, close() { this.closed = true; } },
    consumer: { producerId: 'p1', closed: false, paused: false }, streamId, vodId, part: 1, kind: 'video', mediaStartedAt: Date.now() - 60000 });

// The reads: `fails(id)` says whether the database has an answer for that stream yet; `ended` streams are not live.
let fails = () => false;
const ended = new Set();
const mediaCalls = [];
const saved = {
    getStreamById: db.getStreamById, getRestreamDestinationById: db.getRestreamDestinationById,
    clearRestreamDestinationCooldown: db.clearRestreamDestinationCooldown, getIntegrationForStream: service.getIntegrationForStream,
    closePlainConsumer: sfu.closePlainConsumer, ingestRtpStop: media.ingestRtpStop, deleteVod: media.deleteVod, finalizeVod: media.finalizeVod,
};
function fake() {
    db.getStreamById = async (id) => {
        if (fails(id, 'stream')) throw hiccup();
        return { id, user_id: 1, managed_stream_id: id, protocol: 'webrtc', title: 'Fixture', is_live: ended.has(id) ? 0 : 1 };
    };
    db.getRestreamDestinationById = async (id) => {
        if (fails(id, 'dest')) throw hiccup();
        return { id, platform: 'custom', enabled: 1, server_url: 'rtmp://127.0.0.1/app', stream_key: 'k' };
    };
    db.clearRestreamDestinationCooldown = async () => {};
    service.getIntegrationForStream = async (stream) => ({ enabled: 1, token: 'tok', robot_id: String(stream.id + 100) });
    sfu.closePlainConsumer = (roomId, id) => closedPlain.push(id);
    media.ingestRtpStop = async (vod) => { mediaCalls.push(`stop ${vod}`); };
    media.deleteVod = async (vod) => { mediaCalls.push(`delete ${vod}`); };
    media.finalizeVod = async (vod) => { mediaCalls.push(`finalize ${vod}`); };
}

// Journal lines: one at the failure and one at the answer per object, never one per try.
const lines = [];
for (const k of ['log', 'warn']) {
    const was = console[k];
    console[k] = (...a) => { lines.push(a.join(' ')); if (process.env.DEBUG_TEST) was(...a); };
}
const count = (re) => lines.filter((l) => re.test(l)).length;

/** The attach as webrtc-sfu.js _adoptPlane makes it, for one relay, one restream and one recording per stream. */
async function attach(streams) {
    const t = Date.now();
    await recorder.adoptPlaneRecordings(streams.map((s) => carriedPart(s, `vod-${s}`)));
    await restreams.adoptPlaneRestreams(streams.map((s) => carriedFfmpeg(`f${s}`, s, s)), new Map(streams.map((s) => [`v${s}`, { roomId: `stream-${s}` }])));
    await relay.adoptPlaneRelays(streams.map((s) => carriedRelay(`r${s}`, s)));
    return Date.now() - t;
}

function carriedOn(s, what) {
    const rec = recorder.activeRecordings.get(s);
    assert.equal(rec && rec.vodId, `vod-${s}`, `${what}: stream ${s}'s recording goes on in the same VOD`);
    const run = restreams.sessions.get(`${s}:${s}`);
    assert.equal(run && run.process && run.process.pid, 8000 + s, `${what}: stream ${s}'s restream is the plane's same FFmpeg`);
    const rs = relay.sessions.get(s);
    assert.equal(rs && rs.remote && rs.remote.id, `r${s}`, `${what}: stream ${s}'s RobotStreamer relay is the plane's same relay`);
    assert.equal(relay.status(s).state, 'live');
}

function nothingTouched(streams, what) {
    for (const s of streams) {
        assert.ok(!closes().some((x) => x.endsWith(`f${s}`) || x.endsWith(`r${s}`)), `${what}: nothing of stream ${s} is stopped in the plane: ${closes()}`);
        assert.ok(!closedPlain.includes(`v${s}`), `${what}: the restream's plain transport of stream ${s} stays`);
        assert.ok(!mediaCalls.includes(`stop vod-${s}`), `${what}: the recording of stream ${s} is not finished`);
    }
    assert.deepEqual(started, [], `${what}: nothing is started a second time`);
}

function reset() {
    for (const rec of recorder.activeRecordings.values()) recorder._stopWatching(rec);
    recorder.activeRecordings.clear();
    restreams.stopAll();
    restreams.sessions.clear();
    relay.stopAll();
    for (const s of relay.sessions.values()) { if (s.restartTimer) clearTimeout(s.restartTimer); clearInterval(s.sourceCheck); }
    relay.sessions.clear();
    asked.length = 0; started.length = 0; closedPlain.length = 0; mediaCalls.length = 0; lines.length = 0;
    ended.clear();
}

// One read fails, the next answers: each of the three goes on, the starts that came meanwhile make no second one.
async function failsOnce() {
    const once = (what) => {
        let failed = false;
        return (id, kind) => kind === what && id === 51 && !failed && (failed = true);
    };
    for (const what of ['stream', 'dest']) {
        reset();
        fails = once(what);
        const took = await attach([51]);
        assert.ok(took < 500, `the attach does not wait for the retry (${took} ms)`);
        nothingTouched([51], `${what} read failed once`);
        if (what === 'stream') {
            // The recorder read first: its part goes on at once, as the stream's recording.
            assert.equal(recorder.activeRecordings.get(51)?.vodId, 'vod-51', 'the recording is carried on while the database is asked again');
        } else {
            // The restream's read failed: a start for its destination meanwhile (the boot's resume) starts no FFmpeg.
            assert.equal(restreams.sessions.has('51:51'), false);
            assert.equal(await restreams.startRestream(51, { id: 51, platform: 'custom', enabled: 1, server_url: 'rtmp://127.0.0.1/app', stream_key: 'k' },
                { protocol: 'webrtc' }), null, 'a start meanwhile waits for the answer');
        }
        await sleep(1300);
        carriedOn(51, `${what} read failed once`);
        nothingTouched([51], `${what} read failed once, then answered`);
        assert.ok(asked.includes('token r51'), 'the relay gets its token again');
    }

    // The relay's read failed once: the boot's start for its stream, meanwhile, waits and becomes the carried relay.
    reset();
    let failed = false;
    fails = (id, kind) => kind === 'stream' && id === 52 && !failed && (failed = true);
    await relay.adoptPlaneRelays([carriedRelay('r52', 52)]);
    assert.equal(relay.sessions.has(52), false, 'not taken back before the answer');
    assert.equal(await relay.start({ id: 52 }, { robot_id: '152', token: 'tok' }), true);
    await sleep(20);
    assert.deepEqual(started, [], 'the start meanwhile makes no second relay');
    assert.ok(relay.sessions.get(52).waiting && !relay.sessions.get(52).remote);
    await sleep(1300);
    assert.equal(relay.sessions.get(52).remote?.id, 'r52', 'the waiting start is the carried relay');
    assert.deepEqual(started, [], 'and no second relay was made');
    assert.deepEqual(closes(), [], 'nothing was stopped');
    console.info('media-plane-failed-read: a read that fails once stops nothing (recording, restream, relay)');
}

// The database gives no answer for 30 s. Throughout, the three go on untouched; then the usual rules decide: stream 61
// is still live (taken back), stream 62 ended meanwhile (stopped, its recording finished).
async function failsFor30s() {
    reset();
    const until = Date.now() + 30000;
    fails = () => Date.now() < until;
    ended.add(62);
    const took = await attach([61, 62]);
    assert.ok(took < 500, `the attach does not wait for the retries (${took} ms)`);
    const restart = await restreams.startRestream(61, { id: 61, platform: 'custom', enabled: 1, server_url: 'rtmp://127.0.0.1/app', stream_key: 'k' }, { protocol: 'webrtc' });
    assert.equal(restart, null, 'a start for the carried restream waits');
    await relay.start({ id: 61 }, { robot_id: '161', token: 'tok' });
    for (const at of [5, 15, 29]) {
        await sleep(until - 30000 + at * 1000 - Date.now());
        nothingTouched([61, 62], `${at} s without an answer`);
        assert.equal(recorder.activeRecordings.get(61)?.vodId, 'vod-61', `${at} s: the recording is the stream's`);
    }
    assert.equal(count(/no answer from the database/), 6, 'one line per object at the failure');
    assert.equal(count(/database answered/), 0);
    await sleep(until + 4000 - Date.now());   // the try after 30 s (every 5 s by then)
    carriedOn(61, 'after 30 s without an answer');
    assert.deepEqual(started, [], 'nothing was started a second time');
    assert.ok(closes().includes('close f62') && closes().includes('close r62'), `stream 62 ended meanwhile: its FFmpeg and relay are stopped: ${closes()}`);
    assert.ok(!closes().some((x) => /[fr]61$/.test(x)), 'stream 61\'s are not');
    assert.ok(closedPlain.includes('v62') && !closedPlain.includes('v61'));
    assert.ok(!recorder.activeRecordings.has(62) && mediaCalls.includes('stop vod-62'), 'stream 62\'s recording is finished');
    assert.ok(!mediaCalls.includes('stop vod-61'));
    assert.equal(count(/database answered/), 6, 'one line per object at the answer, none per try');
    console.info(`media-plane-failed-read: 30 s without an answer stops nothing; after it, the live stream's are carried on and the ended one's stopped (${lines.length} journal lines)`);
}

// A start or a stop that comes while the answer is awaited: a stop is an answer (the stream ended, Stop pressed).
async function stopMeanwhile() {
    reset();
    fails = () => true;
    await attach([71]);
    restreams.stopAllForStream(71);
    relay.stop(71);
    assert.ok(closes().includes('close f71') && closes().includes('close r71'), `a stop meanwhile stops the waiting FFmpeg and relay: ${closes()}`);
    assert.ok(closedPlain.includes('v71'));
    recorder.stopRecording(71);
    await sleep(20);
    assert.ok(mediaCalls.includes('stop vod-71'), 'and the recording is finished');
    fails = () => false;
    await sleep(1300);
    assert.equal(restreams.sessions.size + relay.sessions.size + recorder.activeRecordings.size, 0, 'the answer after a stop takes nothing back');
}

async function planeRelease() {
    const { _planeRelease } = require('../server/media-plane/server');
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-release-'));
    try {
        const dir = path.join(tmp, '20261229T1500-0123456789ab');
        fs.mkdirSync(dir);
        const named = _planeRelease(dir);
        assert.ok(named instanceof Promise, 'the release is read without blocking the plane\'s start');
        assert.equal(await named, '20261229T1500-0123456789ab', 'a pinned release directory names it');
        const checkout = _planeRelease(path.resolve(__dirname, '..'));
        assert.ok(checkout instanceof Promise, 'git runs in the background, not synchronously');
        const commit = await checkout;
        assert.ok(commit === null || /^[0-9a-f]{12}$/.test(commit), `a checkout: its commit (${commit})`);
        assert.equal(await _planeRelease(path.join(tmp, 'none')), null, 'neither: unknown');
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
}

(async () => {
    process.env.LIVE_MEDIA_PLANE = '1';
    const ready = sfu.ready;
    sfu.worker = plane;
    sfu.ready = true;
    sfu.rooms.clear();
    fake();
    try {
        await planeRelease();
        await failsOnce();
        await stopMeanwhile();
        await failsFor30s();
    } finally {
        reset();
        Object.assign(db, { getStreamById: saved.getStreamById, getRestreamDestinationById: saved.getRestreamDestinationById,
            clearRestreamDestinationCooldown: saved.clearRestreamDestinationCooldown });
        Object.assign(media, { ingestRtpStop: saved.ingestRtpStop, deleteVod: saved.deleteVod, finalizeVod: saved.finalizeVod });
        service.getIntegrationForStream = saved.getIntegrationForStream;
        sfu.closePlainConsumer = saved.closePlainConsumer;
        sfu.worker = null;
        sfu.ready = ready;
        process.env.LIVE_MEDIA_PLANE = '';
    }
    console.info('media-plane-failed-read: ok');
})().catch((err) => { console.error(err); process.exit(1); });
