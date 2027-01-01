'use strict';
// Live's prePublish handler + the locked node-media-server parser + the real recorder.
// Database and Media calls are local doubles; nothing binds RTMP ports or talks to production.
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const FlvSession = require('node-media-server/src/node_flv_session');
const { createPublisher, context, audio, video } = require('./helpers/rtmp-first-media-session');
const stub = (name, exports) => {
    const id = require.resolve(name);
    require.cache[id] = { id, filename: id, loaded: true, exports };
};
const defer = () => {
    let resolve;
    const promise = new Promise((finish) => { resolve = finish; });
    return { promise, resolve };
};
const tick = () => new Promise(setImmediate);
const until = async (fn, label) => {
    const end = Date.now() + 1500;
    while (!fn()) {
        if (Date.now() > end) assert.fail(label);
        await new Promise((resolve) => setTimeout(resolve, 5));
    }
};
const realTimeout = global.setTimeout;
const users = new Map(), rows = new Map(), pubs = new Set();
const made = [], pulled = [], stamped = [], warnings = [];
let userLookup = async () => {};
let readMode = async () => 'vod';
let recordedElsewhere = async () => false;
let mediaStatus = async () => ({ vods: [] });
const reuses = [], cleaned = [], ended = [], historySlots = new Set();
const db = {
    async getUserByStreamKey(key) { await userLookup(); return users.get(key); },
    async ensureChannel() {},
    async createStream(data) {
        const id = rows.size + 1;
        rows.set(id, { id, is_live: 1, ...data });
        return { lastInsertRowid: id };
    },
    async getLiveStreamsByUserId(id) { return [...rows.values()].filter((row) => row.is_live && row.user_id === id); },
    async reuseRtmpStreamIfActive(id, user, slot, options) {
        const row = rows.get(id);
        reuses.push({ id, user, slot, resetStart: options.resetStart });
        const newerBlocks = [...rows.values()].some(other => slot != null && other.user_id === user && other.managed_stream_id === slot && other.id > id
            && !(historySlots.has(slot) && !other.awaitOpenrePublication && !other.media_seen_at));
        return !!row?.is_live && !row.ended_at && row.user_id === user && row.managed_stream_id === slot && !newerBlocks;
    },
    async endOtherLiveStreamsForSlot(slot, id) { cleaned.push({ slot, id }); return []; },
    async endStream(id, reason, options) {
        ended.push({ id, reason, options });
        const row = rows.get(id);
        if (row) { row.is_live = 0; row.ended_at = 'ended'; }
        return {};
    },
    async computeAndCacheStreamAnalytics() {},
    async getLiveStreams() { return [...rows.values()]; },
    async getStreamById(id) { return rows.get(id); },
    async resolveStreamRecordingMode(row) { return readMode(row); },
    async resolveStreamVodVisibility() { return 'public'; },
    async noteStreamMedia(id) { stamped.push(id); return true; },
    async run() {},
};
class FakeNms {
    constructor() { this.handlers = []; }
    on(name, fn) { context.nodeEvent.on(name, fn); this.handlers.push([name, fn]); }
    getSession(id) { return context.sessions.get(id); }
    run() {}
    stop() { for (const [name, fn] of this.handlers) context.nodeEvent.off(name, fn); }
}
stub('node-media-server', FakeNms);
stub('../server/db/database', db);
stub('../server/config', { rtmp: { port: 1935, chunkSize: 60000 } });
stub('../server/openre/authority', { refusesLiveIngest: async () => false });
stub('../server/openre/mirror', { ownsStream: (id) => recordedElsewhere(id) });
stub('../server/media-proxy/utc-timeline', { enabled: () => false });
stub('../server/streaming/live-events', { announceGoLive() {} });
stub('../server/media-client', {
    async createVod(vod) { made.push(vod); return { id: 'fixture-' + made.length }; },
    async ingestRtmp(id, url) { pulled.push({ id, url }); },
    async finalizeVod() {},
    listVods(args) { return mediaStatus(args); },
});
const recorder = require('../server/streaming/recorder');
recorder._installProducerWatch = () => {};
recorder._partStarted = () => {};
const rtmp = require('../server/streaming/rtmp-server');
const publish = (key, uid) => {
    users.set(key, { id: uid, username: key, display_name: key });
    const p = createPublisher({ active: false });
    pubs.add(p);
    p.publish(1, key);
    return p;
};
const close = (p, opts) => { p.close(opts); pubs.delete(p); };
const ready = (key, p) => until(() => rtmp.activeStreams.get(key)?.sessionId === p.session.id, 'publisher setup did not finish');
const publishPicture = (p) => { p.send(9, video.config); p.send(9, video.frame); };
function openFlv(key, pin) {
    const req = Object.assign(new EventEmitter(), { method: 'GET', nmsConnectionType: 'http',
        url: '/live/' + key + '.flv' + (pin ? '?ov_ocr_publication=' + pin : ''),
        socket: Object.assign(new EventEmitter(), { remoteAddress: '127.0.0.1' }) });
    let bytes = 0, ended = false;
    const res = { socket: { cork() {}, uncork() {} }, write(b) { bytes += b.length; }, end() { ended = true; } };
    const reader = new FlvSession({}, req, res);
    reader.run();
    return { reader, bytes: () => bytes, ended: () => ended };
}

const warn = console.warn;
console.warn = (...args) => warnings.push(args.join(' '));
(async () => {
    rtmp.start();

    // Setup is still blocked while audio and video configuration arrive. Neither AAC nor a
    // coded-video tag containing only an SPS is a picture, though NMS reports videoCodec.
    const setup = defer();
    userLookup = () => setup.promise;
    const a = publish('video-first', 1);
    a.send(8, audio.config);
    a.send(8, audio.frame);
    a.send(9, video.config);
    a.send(9, '1701000000000000046742c00a');
    assert.ok(a.session.videoCodec, 'NMS sets videoCodec on the configuration');
    setup.resolve();
    userLookup = async () => {};
    await ready('video-first', a);
    const firstId = rtmp.activeStreams.get('video-first').streamId;
    assert.deepEqual(stamped, [firstId], 'audio still counts as the first media');
    await recorder.reconcileLiveRecordings();
    assert.deepEqual(made, [], 'neither publish nor reconciling can pull before a picture or the audio timeout');
    a.send(9, video.frame);
    await until(() => pulled.length === 1, 'a genuine picture did not start the pull');
    assert.deepEqual(pulled, [{ id: 'fixture-1', url: 'rtmp://127.0.0.1:1935/live/video-first' }]);
    assert.equal(made[0].meta.mode, 'vod');
    assert.equal(rtmp.activeStreams.get('video-first').mediaFlow.count, 2, 'the watch goes on and counts media (flow): one sound, one picture');
    close(a);
    assert.equal(Object.hasOwn(a.session, 'rtmpHandler'), false, 'the observer is finished when the publisher leaves');

    // A real picture can also arrive while the stream lookup is still pending; do not miss it or wait 20 seconds.
    const slowSetup = defer();
    userLookup = () => slowSetup.promise;
    const early = publish('early-picture', 2);
    publishPicture(early);
    slowSetup.resolve();
    userLookup = async () => {};
    await until(() => pulled.length === 2, 'the picture sent during setup was lost');
    close(early);

    // A publisher leaves before sending a picture: discard its wait without ever asking Media.
    const configOnly = publish('config-only', 3);
    await ready('config-only', configOnly);
    configOnly.send(9, video.config);
    close(configOnly);
    await tick();
    assert.equal(made.length, 2);

    // Preserve the same 20-second limit for an audio-only stream; accelerate only this actual timer.
    const waits = [];
    global.setTimeout = (fn, delay, ...args) => delay === 20000
        ? (waits.push(delay), realTimeout(fn, 35, ...args)) : realTimeout(fn, delay, ...args);
    try {
        readMode = async () => 'clips';
        const sound = publish('audio-only', 4);
        await ready('audio-only', sound);
        sound.send(8, audio.config);
        sound.send(8, audio.frame);
        assert.equal(made.length, 2);
        await until(() => pulled.length === 3, 'the audio-only timeout did not start the pull');
        assert.deepEqual(waits, [20000]);
        assert.equal(made[2].clips_only, true);
        close(sound);
    } finally { global.setTimeout = realTimeout; }
    readMode = async () => 'none';
    const disabled = publish('record-off', 5);
    await ready('record-off', disabled);
    publishPicture(disabled);
    await tick();
    assert.equal(made.length, 3, 'recording-off still does not ask Media');
    close(disabled);

    // A fast reconnect on the same key inherits the logical stream but never the old publisher's first picture.
    const modeGate = defer();
    let loadingMode = false;
    readMode = () => { loadingMode = true; return modeGate.promise; };
    const old = publish('same-stream', 6);
    await ready('same-stream', old);
    const sharedId = rtmp.activeStreams.get('same-stream').streamId;
    assert.equal(rtmp.capturePublication('same-stream', sharedId + 1, 6), null, 'another publication ID cannot be read');
    assert.equal(rtmp.capturePublication('same-stream', sharedId, 5), null, 'another owner cannot be read');
    const oldProof = rtmp.capturePublication('same-stream', sharedId, 6);
    assert.ok(oldProof?.current());
    const firstRead = openFlv('same-stream', oldProof.id);
    assert.ok(firstRead.bytes() >= 13, 'real FLV handler joins the bound publisher');
    publishPicture(old);
    await until(() => loadingMode, 'the old publisher did not reach the recording mode read');
    close(old);
    assert.equal(oldProof.current(), false);
    assert.equal(firstRead.ended(), true, 'the old FLV reader does not survive the publisher leaving');
    readMode = async () => 'vod';
    const replacement = publish('same-stream', 6);
    await ready('same-stream', replacement);
    assert.equal(rtmp.activeStreams.get('same-stream').streamId, sharedId, 'reconnect uses the same Live stream id');
    assert.deepEqual(reuses.at(-1), { id: sharedId, user: 6, slot: null, resetStart: false });
    const newProof = rtmp.capturePublication('same-stream', sharedId, 6);
    assert.ok(newProof?.current());
    assert.notEqual(newProof.id, oldProof.id, 'physical publisher changes even on the same logical stream');
    const oldRead = openFlv('same-stream', oldProof.id);
    assert.equal(oldRead.bytes(), 0, 'an old in-flight request never reads the replacement feed');
    assert.ok(oldRead.ended(), 'deny rather than allowing Node Media Server to queue an idle player');
    const newRead = openFlv('same-stream', newProof.id);
    assert.ok(newRead.bytes() >= 13, 'the new publisher may be sampled after reauthorization');
    const normalRead = openFlv('same-stream', null);
    assert.ok(normalRead.bytes() >= 13, 'ordinary FLV clients do not need an OCR pin');
    newRead.reader.stop();
    normalRead.reader.stop();
    // The stale callback and a stale donePublish must not touch the replacement.
    modeGate.resolve('vod');
    context.nodeEvent.emit('donePublish', old.session.id, '/live/same-stream', {});
    replacement.send(9, video.config);
    await tick();
    assert.equal(made.length, 3);
    publishPicture(replacement);
    await until(() => pulled.length === 4, 'the new publisher did not record its own picture');
    close(replacement);

    // Cancel after recorder.startRecording has claimed the slot but before it can register (slow owner check).
    const ownerGate = defer();
    let checkingOwner = false;
    recordedElsewhere = () => { checkingOwner = true; return ownerGate.promise; };
    const lost = publish('owner-pending', 7);
    await ready('owner-pending', lost);
    const lostId = rtmp.activeStreams.get('owner-pending').streamId;
    publishPicture(lost);
    await until(() => checkingOwner, 'the recorder did not reach its preflight');
    close(lost);
    ownerGate.resolve(false);
    await tick();
    assert.equal(recorder.getActiveRecording(lostId), null);
    assert.equal(made.length, 4, 'a canceled recorder preflight cannot create a Media recording');

    // A socket-only close is also caught by the publication token, even without donePublish to cancel the claim.
    const socketGate = defer();
    let checkingSocketOwner = false;
    recordedElsewhere = () => { checkingSocketOwner = true; return socketGate.promise; };
    const abrupt = publish('socket-pending', 8);
    await ready('socket-pending', abrupt);
    const abruptId = rtmp.activeStreams.get('socket-pending').streamId;
    publishPicture(abrupt);
    await until(() => checkingSocketOwner, 'the recorder did not reach preflight on the closing socket');
    close(abrupt, { donePublish: false });
    socketGate.resolve(false);
    await tick();
    assert.equal(recorder.getActiveRecording(abruptId), null);
    assert.equal(made.length, 4, 'the closed socket no longer owns recording registration');
    context.publishers.delete('/live/socket-pending');

    // A failing mode lookup is contained within the recording start path.
    recordedElsewhere = async () => false;
    readMode = async () => { throw new Error('db down'); };
    const failed = publish('mode-error', 9);
    await ready('mode-error', failed);
    publishPicture(failed);
    await until(() => warnings.some((line) => /recording start.*db down/.test(line)), 'a mode error was not reported');
    assert.equal(made.length, 4);
    close(failed);

    // OBS selected its old waiting row before the Media read. A deliberate End and
    // a successor commit while that read waits. The real prePublish path must refuse
    // this encoder without binding its evidence, cleaning the new session, or recording.
    const { lastInsertRowid: staleId } = await db.createStream({ user_id: 10, protocol: 'rtmp', managed_stream_id: 92 });
    const reachedMedia = defer(), releaseMedia = defer();
    mediaStatus = async ({ stream_id }) => {
        assert.equal(stream_id, staleId);
        reachedMedia.resolve();
        return releaseMedia.promise;
    };
    const pending = publish('ended-during-lookup', 10);
    let refused = false;
    pending.session.reject = () => { refused = true; };
    await reachedMedia.promise;
    rows.get(staleId).is_live = 0;
    rows.get(staleId).ended_at = '2026-12-19 12:00:00';
    const { lastInsertRowid: nextId } = await db.createStream({ user_id: 10, protocol: 'rtmp', managed_stream_id: 92 });
    const marks = stamped.length;
    const cleanupCalls = cleaned.length;
    publishPicture(pending);
    releaseMedia.resolve({ vods: [] });
    await until(() => refused, 'stale RTMP setup did not refuse the publisher');
    assert.deepEqual(reuses.at(-1), { id: staleId, user: 10, slot: 92, resetStart: true });
    assert.equal(rtmp.activeStreams.has('ended-during-lookup'), false);
    assert.equal(stamped.length, marks, 'a refused encoder cannot stamp evidence on the old row');
    assert.equal(cleaned.length, cleanupCalls, 'a refused encoder never runs slot dedup');
    assert.equal(rows.get(nextId).is_live, 1);
    assert.equal(made.length, 4, 'a refused encoder never reaches Media recording');
    close(pending);

    // A publisher returning within the grace after a newer same-slot Go Live reservation exists must bind the
    // newer eligible part; the old held stream is superseded and keeps its scheduled cleanup (hold) when unused.
    mediaStatus = async () => ({ vods: [] });
    const { lastInsertRowid: heldOldId } = await db.createStream({ user_id: 11, protocol: 'rtmp', managed_stream_id: 93, title: 'Old held part' });
    const firstOnSlot = publish('held-new-res', 11);
    await ready('held-new-res', firstOnSlot);
    assert.equal(rtmp.activeStreams.get('held-new-res').streamId, heldOldId);
    close(firstOnSlot);
    await until(() => rtmp.resumeGrace.held('held-new-res')?.streamId === heldOldId, 'the old stream was not held for reconnect');
    const { lastInsertRowid: newerReservation } = await db.createStream({ user_id: 11, protocol: 'rtmp', managed_stream_id: 93, title: 'Newer Go Live reservation', awaitOpenrePublication: true });
    const returning = publish('held-new-res', 11);
    let returningRefused = false;
    returning.session.reject = () => { returningRefused = true; };
    await ready('held-new-res', returning);
    assert.equal(returningRefused, false, 'a returning encoder after a newer reservation is not disconnected');
    assert.equal(rtmp.activeStreams.get('held-new-res').streamId, newerReservation, 'the returning encoder binds the newer eligible reservation');
    assert.deepEqual(reuses.at(-1), { id: newerReservation, user: 11, slot: 93, resetStart: true });
    assert.equal(rtmp.resumeGrace.held('held-new-res')?.streamId, heldOldId, 'the superseded held stream keeps its scheduled cleanup');
    close(returning);

    // On a slot with OpenRestream history, the real query can still admit the older held row while a newer native
    // Go Live reservation awaits first media; the handler must try and bind the newer row anyway.
    historySlots.add(94);
    const { lastInsertRowid: historyOldId } = await db.createStream({ user_id: 12, protocol: 'rtmp', managed_stream_id: 94, title: 'History old held' });
    const historyFirst = publish('held-history-res', 12);
    await ready('held-history-res', historyFirst);
    assert.equal(rtmp.activeStreams.get('held-history-res').streamId, historyOldId);
    close(historyFirst);
    await until(() => rtmp.resumeGrace.held('held-history-res')?.streamId === historyOldId, 'the history old stream was not held');
    const { lastInsertRowid: historyNewer } = await db.createStream({ user_id: 12, protocol: 'rtmp', managed_stream_id: 94, title: 'Newer native Go Live reservation' });
    const historyReturning = publish('held-history-res', 12);
    let historyRefused = false;
    historyReturning.session.reject = () => { historyRefused = true; };
    await ready('held-history-res', historyReturning);
    assert.equal(historyRefused, false);
    assert.equal(rtmp.activeStreams.get('held-history-res').streamId, historyNewer, 'newer native reservation wins over the older held row after OpenRestream history');
    assert.equal(rtmp.resumeGrace.held('held-history-res')?.streamId, historyOldId, 'the unused old held row keeps scheduled cleanup');
    close(historyReturning);

    // The grace timer expires while reuse is awaiting the database: a successful reuse keeps the stream live.
    mediaStatus = async () => ({ vods: [] });
    {
        const { lastInsertRowid: expiryReuseId } = await db.createStream({ user_id: 13, protocol: 'rtmp', managed_stream_id: 95, title: 'Held reuse during expiry' });
        const first = publish('held-expiry-reuse', 13);
        await ready('held-expiry-reuse', first);
        close(first);
        await until(() => rtmp.resumeGrace.held('held-expiry-reuse')?.streamId === expiryReuseId, 'the stream was not held');
        const heldInfo = rtmp.resumeGrace.held('held-expiry-reuse');
        const reuseGate = defer();
        let awaitingReuse = false;
        const realReuse = db.reuseRtmpStreamIfActive;
        db.reuseRtmpStreamIfActive = async (id, user, slot, options) => {
            awaitingReuse = true;
            await reuseGate.promise;
            return realReuse(id, user, slot, options);
        };
        try {
            const returningAgain = publish('held-expiry-reuse', 13);
            let refused = false;
            returningAgain.session.reject = () => { refused = true; };
            await until(() => awaitingReuse, 'held reuse did not wait for the database');
            const expiry = rtmp._onResumeExpired(heldInfo);
            await tick();
            assert.equal(ended.filter((e) => e.id === expiryReuseId).length, 0, 'expiry waits for the reuse decision');
            reuseGate.resolve();
            await ready('held-expiry-reuse', returningAgain);
            await expiry;
            assert.equal(refused, false);
            assert.equal(rtmp.activeStreams.get('held-expiry-reuse').streamId, expiryReuseId, 'the returning encoder binds the held stream');
            assert.equal(rows.get(expiryReuseId).is_live, 1, 'expiry during reuse does not end the reused stream');
            assert.equal(ended.filter((e) => e.id === expiryReuseId).length, 0);
            close(returningAgain);
        } finally { db.reuseRtmpStreamIfActive = realReuse; }
    }

    // Expiry during a rejected reuse still performs the held stream's scheduled cleanup.
    {
        const { lastInsertRowid: rejectedId } = await db.createStream({ user_id: 14, protocol: 'rtmp', managed_stream_id: 96, title: 'Held rejected during expiry' });
        const first = publish('held-expiry-reject', 14);
        await ready('held-expiry-reject', first);
        close(first);
        await until(() => rtmp.resumeGrace.held('held-expiry-reject')?.streamId === rejectedId, 'the rejected stream was not held');
        const heldInfo = rtmp.resumeGrace.held('held-expiry-reject');
        const rejectGate = defer();
        let awaitingReuse = false;
        const realReuse = db.reuseRtmpStreamIfActive;
        db.reuseRtmpStreamIfActive = async () => {
            awaitingReuse = true;
            await rejectGate.promise;
            return false;
        };
        try {
            const returningAgain = publish('held-expiry-reject', 14);
            let refused = false;
            returningAgain.session.reject = () => { refused = true; };
            await until(() => awaitingReuse, 'rejecting reuse did not wait for the database');
            const expiry = rtmp._onResumeExpired(heldInfo);
            await tick();
            assert.equal(ended.filter((e) => e.id === rejectedId).length, 0, 'expiry waits for a rejected reuse');
            rejectGate.resolve();
            await until(() => refused, 'the rejected publisher was not refused');
            await expiry;
            assert.equal(ended.filter((e) => e.id === rejectedId).length, 1, 'scheduled cleanup still ends the held stream when reuse is rejected');
            assert.equal(rows.get(rejectedId).is_live, 0);
        } finally { db.reuseRtmpStreamIfActive = realReuse; }
    }

    // An OBS connected that sends nothing at all by the 20 s timeout (its codec configuration only): no part, not even an
    // empty one; its first media starts the part within one 15 s check.
    const first = require('../server/streaming/first-media');
    readMode = async () => 'vod';
    const pullsOf = (key) => pulled.filter((p) => p.url.endsWith('/' + key)).length;
    global.setTimeout = (fn, delay, ...args) => delay === 20000 ? realTimeout(fn, 35, ...args) : realTimeout(fn, delay, ...args);
    try {
        const quiet = publish('sends-nothing', 15);
        await ready('sends-nothing', quiet);
        quiet.send(9, video.config);
        const quietId = rtmp.activeStreams.get('sends-nothing').streamId;
        await until(() => recorder._awaitingMedia.has(quietId) || pullsOf('sends-nothing'), 'the 20 s timeout did not decide');
        assert.equal(pullsOf('sends-nothing'), 0, 'no part for a publisher that sent nothing by the timeout');
        quiet.send(8, audio.config);
        quiet.send(8, audio.frame);
        await recorder.checkActiveRecordings();
        await until(() => pullsOf('sends-nothing') === 1, 'its first media did not start the part within one check');
        close(quiet);
    } finally { global.setTimeout = realTimeout; }

    // Silent, then recording switched off while it waits: the check hands it to the reconcile once, not every 15 s.
    const media = require('../server/media-client');
    let t = Date.now();
    first._clock.now = () => t;
    const realReconcile = recorder.reconcileLiveRecordings;
    try {
        const off = publish('quiet-then-off', 16);
        await ready('quiet-then-off', off);
        publishPicture(off);
        const offId = rtmp.activeStreams.get('quiet-then-off').streamId;
        await until(() => recorder.activeRecordings.get(offId)?.vodId, 'its first part did not start');
        const part = recorder.activeRecordings.get(offId).vodId;
        t += 11000;
        media.ingestStatus = async (id) => ({ recording: id !== part, row_recording: false });
        assert.deepEqual(await recorder.checkActiveRecordings({ now: Date.now() + 60000 }), [offId], 'Media stopped recording the part');
        assert.ok(recorder._awaitingMedia.has(offId), 'no new part while it sends nothing');
        readMode = async () => 'none';
        let reconciles = 0;
        recorder.reconcileLiveRecordings = async function () { reconciles++; return realReconcile.call(this); };
        for (let i = 0; i < 4; i++) {
            t += 1000;
            off.send(9, video.frame);
            await recorder.checkActiveRecordings();
        }
        assert.equal(reconciles, 1, 'media back: one reconcile, which finds recording off; not one every check');
        assert.equal(recorder._awaitingMedia.has(offId), false);
        close(off);
    } finally {
        recorder.reconcileLiveRecordings = realReconcile;
        delete media.ingestStatus;
        first._clock.now = () => Date.now();
        readMode = async () => 'vod';
    }
    console.log('rtmp first picture: real parser, recorder readiness and rejected stale setup passed');
})().catch((err) => { console.error(err); process.exitCode = 1; }).finally(() => {
    console.warn = warn;
    for (const p of pubs) close(p);
    for (const info of rtmp.activeStreams.values()) clearInterval(info.heartbeatTimer);
    rtmp.resumeGrace.clear();
    rtmp.stop();
});
