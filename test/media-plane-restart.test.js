'use strict';

/*
 * LIVE_MEDIA_PLANE (docs/media-plane.md): a stream goes on while Live restarts.
 *
 * A real WHIP publisher (headless Chrome, a canvas) and a real WHEP viewer (the same Chrome) on one agent stream,
 * against the media plane (server/media-plane/server.js) and a Live (test/helpers/media-plane-live.js: Live's
 * database, SFU, WHIP and WHEP code), both processes on this machine. Live is stopped (SIGTERM, a deploy) and started
 * again, then killed (SIGKILL, a crash) and started again: the publisher's connection never leaves 'connected', the
 * viewer's decoded frames keep rising with no gap over 500 ms, and the stream's state comes back (live, publishing,
 * one viewer; the publisher's and the viewer's DELETE still reach their sessions). The stream keeps its row (number,
 * start time). Step 2, the recorder: the recording's RTP reaches the test's Media with no gap over 500 ms, in the one
 * VOD it started in, and is finished once, at the publisher's DELETE. The same with the switch off is today's
 * behaviour: the picture and the recording stop and the publisher loses its session. A plane from before step 2
 * carries no PlainRTP: then the recorder makes no Media VOD for a WebRTC stream. Step 3, the restreams: a fake
 * destination (an RTMP ingest that takes only its key) gets the restream through both restarts from the same FFmpeg
 * (one process, the same pid), with no gap over 500 ms; the key is in nothing the plane prints or answers. Step 3b, the
 * RobotStreamer passthrough: a fake RobotStreamer (test/helpers/fake-robotstreamer.js, on 127.0.0.1) gets the stream
 * through both restarts from the same relay, over its one socket and producer, with no gap over 500 ms, and exactly one
 * relay afterwards; the token is in nothing the plane or Live prints, lists or answers. Off: RobotStreamer sees the cut.
 */
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const harness = require('openvibe-shared/browser-harness');
const { fakeDestination, askPlane } = require('./helpers/media-plane-restream');
const { fakeRobotStreamer } = require('./helpers/fake-robotstreamer');
const { fakeMedia, startLive, stopLive, servePages } = require('./helpers/media-plane-scene');
const mediasoup = require('mediasoup');

// The recorder on a media plane, without processes: a plane from before step 2 (no 'plain' in its hello) gets no
// recording; one that carries plain RTP does, Live's shutdown leaves that recording running, and the next Live takes
// the newest part that still sends back, finishes an older one and drops one that never began. Off: as today.
async function recorderUnderThePlane() {
    const recorder = require('../server/streaming/recorder');
    const sfu = require('../server/streaming/webrtc-sfu');
    const db = require('../server/db/database');
    const media = require('../server/media-client');
    const made = [], calls = [];
    const getStream = db.getStreamById, start = recorder._startRtpRecording, elsewhere = recorder._recordedElsewhere;
    const saved = { createVod: media.createVod, ingestRtpStop: media.ingestRtpStop, deleteVod: media.deleteVod };
    db.getStreamById = async (id) => ({ id, is_live: id === 13 ? 0 : 1, protocol: 'webrtc', user_id: 1, title: 'Fixture' });
    recorder._recordedElsewhere = async () => false;
    recorder._startRtpRecording = async (id) => { made.push(id); };
    media.createVod = async () => { made.push('vod'); return { id: 1 }; };
    media.ingestRtpStop = async (vod) => { calls.push(['stop', vod]); };
    media.deleteVod = async (vod) => { calls.push(['delete', vod]); };
    try {
        process.env.LIVE_MEDIA_PLANE = '1';
        sfu.worker = { attached: true, can: [] };
        await recorder.startRecording(9, 'webrtc', {}, { mode: 'vod' });
        assert.deepEqual(made, [], 'a plane without plain RTP: no recording is started');
        assert.ok(!recorder.activeRecordings.has(9));
        sfu.worker = { attached: true, can: ['plain'] };
        await recorder.startRecording(11, 'webrtc', {}, { mode: 'vod' });
        assert.deepEqual(made, [11], 'a plane with plain RTP: the recording starts');

        // Shutdown on the plane: a running part is left to the plane; one still starting is stopped as today.
        const running = { vodId: 'v1', type: 'rtp', webrtcState: { roomId: 'stream-11' }, mediaStartedAt: 1 };
        recorder.activeRecordings.set(11, running);
        recorder.activeRecordings.set(12, { vodId: 'v2', type: 'rtp', webrtcState: null });
        recorder.stopAll();
        assert.equal(recorder.activeRecordings.size, 0);
        assert.ok(!running._cancel, 'the plane\'s part is not stopped');
        await sleep(20);
        assert.deepEqual(calls, [['stop', 'v2']], 'only the part the plane does not carry is finished');
        calls.length = 0;

        // The next Live: stream 11 has an older part (paused at a roll), the new one, and a third that never began.
        // Its WHIP transport carries the camera (p1) and, later, a second video track (p2).
        const producer = (id) => ({ id, kind: 'video', closed: false, paused: false });
        const room = { producers: new Map([['p1', { producer: producer('p1'), peerId: 'pub', transportId: 'tw' }]]),
            transports: new Map([['pub-tw', { id: 'tw', closed: false, iceState: 'connected', dtlsState: 'connected' }]]), consumers: new Map() };
        sfu.rooms.set('stream-11', room);
        const plain = (id) => ({ id, closed: false, close() { this.closed = true; } });
        const consumer = (paused) => ({ producerId: 'p1', closed: false, paused });
        await recorder.adoptPlaneRecordings([
            { roomId: 'stream-11', transport: plain('t1'), consumer: consumer(true), streamId: 11, vodId: 'old', part: 1, kind: 'video', mediaStartedAt: 100 },
            { roomId: 'stream-11', transport: plain('t2'), consumer: consumer(false), streamId: 11, vodId: 'new', part: 2, kind: 'video', mediaStartedAt: 200, startedAt: 150 },
            { roomId: 'stream-11', transport: plain('t3'), consumer: consumer(true), streamId: 11, vodId: 'never', part: 3, kind: 'video', startedAt: 300 },
            { roomId: 'stream-13', transport: plain('t4'), consumer: consumer(false), streamId: 13, vodId: 'ended', part: 1, kind: 'video', mediaStartedAt: 50 },
        ]);
        const rec = recorder.activeRecordings.get(11);
        assert.equal(rec && rec.vodId, 'new', 'the newest part that sends goes on');
        assert.equal(rec.part, 2);
        assert.equal(rec.mediaStartedAt, 200, 'its footage keeps its time 0');
        assert.equal(rec.webrtcState.videoTransportId, 't2');
        assert.ok(recorder.canServerClip(11), 'a live clip can be cut from it again');
        assert.ok(sfu.producerEvidenceCurrent('stream-11', rec.sources.video), 'the carried camera reads as healthy');
        const replaced = [], queue = recorder._queueTrackReplacement;
        recorder._queueTrackReplacement = (...a) => replaced.push(a[3]);
        room.producers.set('p2', { producer: producer('p2'), peerId: 'pub', transportId: 'tw' });
        sfu.emit('producer-added', { roomId: 'stream-11', producerId: 'p2', kind: 'video' });
        recorder._queueTrackReplacement = queue;
        assert.deepEqual(replaced, [], 'a second track on the same transport starts no extra part');
        assert.ok(!recorder.activeRecordings.has(13), 'a stream that ended meanwhile keeps no recording');
        await sleep(20);
        const sorted = (list) => list.map((c) => c.join(' ')).sort();
        assert.deepEqual(sorted(calls), sorted([['stop', 'old'], ['stop', 'never'], ['delete', 'never'], ['stop', 'ended']]),
            'the older part is finished, the one that never began is dropped, the ended stream\'s is finished');
        recorder._stopWatching(rec);
        recorder.activeRecordings.clear();

        process.env.LIVE_MEDIA_PLANE = '';
        sfu.worker = null;
        await recorder.startRecording(10, 'webrtc', {}, { mode: 'vod' });
        assert.deepEqual(made, [11, 10], 'switch off: the recording starts as today');
        recorder.activeRecordings.clear();
    } finally {
        Object.assign(media, saved);
        Object.assign(db, { getStreamById: getStream });
        Object.assign(recorder, { _startRtpRecording: start, _recordedElsewhere: elsewhere });
        process.env.LIVE_MEDIA_PLANE = '';
        sfu.worker = null;
        sfu.rooms.clear();
    }
}

// The plane away, without processes (docs/media-plane.md): a room made on Live's own worker stays there when the plane
// attaches. Nothing the plane carries is asked of it (recorder, restreams, studio and player tags, stills, speech, the
// RobotStreamer passthrough), its WHIP session is not dropped at the attach, and /api/ready counts it on Live's worker.
// The plane dying drops only the plane's rooms and sessions, and keeps their streams live. One log line per change.
async function fallbackWithoutProcesses() {
    const sfu = require('../server/streaming/webrtc-sfu');
    const { allocateRtpPair, holdRtpPair } = require('../server/streaming/rtp-ports');
    // A still as _keepStill keeps it: its pair held while it lives. freePair: the pair can be handed out again (then let go).
    const holdStill = (r, rtpPort) => { holdRtpPair(rtpPort, true); r.still = { rtpPort, rtcpPort: rtpPort + 1, transport: { id: `still-${rtpPort}` }, consumer: {} }; };
    const freePair = async (rtpPort) => {
        const got = await allocateRtpPair(rtpPort, 2).then((p) => p.rtpPort, (err) => err.message);
        holdRtpPair(rtpPort, false);
        return got;
    };
    const whip = require('../server/streaming/whip-handler');
    const recorder = require('../server/streaming/recorder');
    const restreams = require('../server/streaming/restream-manager');
    const relay = require('../server/integrations/rs-passthrough-relay');
    const room = (local) => ({ local, router: { close() {}, appData: {} }, producers: new Map(), consumers: new Map(), transports: new Map() });
    const db = require('../server/db/database');
    const lines = [], warn = console.warn, startLocal = sfu._startLocal, setT = global.setTimeout, getStream = db.getStreamById;
    try {
        process.env.LIVE_MEDIA_PLANE = '1';
        db.getStreamById = async (id) => ({ id, is_live: 0 });   // a session the attach drops ends its stream as today
        sfu.local = { pid: 1 };
        sfu._startLocal = async () => sfu.local;
        sfu.worker = { attached: true, can: ['plain', 'restream', 'broadcast', 'rs-relay', 'stills', 'capture'], spawn() {}, relay() {} };
        sfu.ready = true;
        sfu.rooms.set('stream-50', room(true));
        sfu.rooms.set('stream-51', room(false));
        for (const what of ['plain', 'broadcast', 'stills', 'capture']) {
            assert.equal(sfu.planeCan(what, 'stream-50'), false, `${what}: not on the plane for a room on Live's own worker`);
            assert.equal(sfu.planeCan(what, 'stream-51'), true, `${what}: on the plane for its rooms`);
        }
        assert.equal(sfu.holdTag('viewer', 'stream-50'), null, 'no take-back tag on Live\'s own worker');
        assert.ok(sfu.holdTag('viewer', 'stream-51'));
        assert.equal(recorder._planeRecords('stream-50'), false);
        assert.equal(restreams._planeRestreams('stream-50'), false);
        assert.equal(restreams._planeRestreams('stream-51'), true);
        assert.equal(relay._plane('stream-50'), null);
        assert.equal(relay._plane('stream-51'), sfu.worker);
        sfu._planeState = { attached: true, since: Date.parse('2026-12-29T10:00:00Z') };
        assert.deepEqual(sfu.mediaPlaneStatus(), { switch: 'on', attached: true, since: '2026-12-29T10:00:00.000Z', streams: { plane: 1, live: 1 } });

        // An attach keeps the room and the WHIP session on Live's own worker; the plane's list has nothing else.
        whip.sessions.set('r-local', { resourceId: 'r-local', streamId: 50, roomId: 'stream-50', producerIds: [], heartbeatTimer: null });
        whip.sessions.set('r-plane', { resourceId: 'r-plane', streamId: 51, roomId: 'stream-51', producerIds: [], heartbeatTimer: null });
        // The plane's room had a held still (its port pair kept while it lives): the plane no longer lists it, so its
        // pair is given back (before, it stayed held for the life of this Live).
        holdStill(sfu.rooms.get('stream-51'), 27398);
        await sfu._adoptPlane([]);
        assert.deepEqual(await freePair(27398), 27398, 'the still\'s port pair is free again after the attach');
        assert.deepEqual([...sfu.rooms.keys()], ['stream-50'], 'the plane\'s rooms come from its list; Live\'s own stays');
        assert.ok(whip.sessions.has('r-local'), 'the session on Live\'s own worker is not dropped at the attach');
        assert.ok(!whip.sessions.has('r-plane'), 'one the plane no longer holds is');

        // The plane dies with a stream on it: that room and session go, the stream is not ended, the other stays.
        console.warn = (...a) => lines.push(a.join(' '));
        global.setTimeout = () => setT(() => {}, 0);   // no attach again here
        const plane = sfu.worker;
        sfu.rooms.set('stream-52', room(false));
        holdStill(sfu.rooms.get('stream-52'), 27396);
        whip.sessions.set('r-52', { resourceId: 'r-52', streamId: 52, roomId: 'stream-52', producerIds: [], heartbeatTimer: null });
        const lost = new Promise((resolve) => sfu.once('plane-lost', resolve));
        sfu._planeLost(plane);
        global.setTimeout = setT;
        assert.deepEqual((await lost).roomIds, ['stream-52']);
        // Its still's stand-ins never hear their close (the connection is gone): the port pair is given back here, so a
        // plane that dies again and again does not use up the stills' 150 pairs.
        assert.deepEqual(await freePair(27396), 27396, 'the still\'s port pair is free again once the plane died');
        await sleep(10);
        assert.deepEqual([...sfu.rooms.keys()], ['stream-50']);
        assert.ok(!whip.sessions.has('r-52') && whip.sessions.has('r-local'), 'only the plane\'s session goes (its stream stays live: the browser run checks the row)');
        assert.equal(sfu.worker, sfu.local, 'new streams go to Live\'s own worker at once');
        assert.equal(sfu.ready, true);
        const st = sfu.mediaPlaneStatus();
        assert.deepEqual([st.attached, st.reason, st.streams], [false, 'lost', { plane: 0, live: 1 }]);
        // Asked again and again while it restarts, then refused for a version: one line for each change, none per try.
        for (const reason of ['not_running', 'not_running', 'not_running', 'version', 'version']) await sfu._planeAway(reason);
        assert.equal(lines.filter((l) => /media plane away/.test(l)).length, 2, lines.join('\n'));
        assert.match(lines[0], /away \(lost\)/);
        assert.match(lines[1], /away \(version\)/);
        assert.equal(sfu.mediaPlaneStatus().since, st.since, 'away since the plane went, not since the last try');

        // The way back while streams run (LIVE_MEDIA_PLANE=drain): the plane attached keeps its streams, a new one starts
        // on Live's own worker, Live's worker is never stopped for it, and /api/ready shows what is left on the plane.
        process.env.LIVE_MEDIA_PLANE = 'drain';
        const made = [];
        const router = (by) => async ({ appData }) => { made.push(by); return { appData, rtpCapabilities: {}, close() {} }; };
        sfu.local = { pid: 2, createRouter: router('live'), close() { made.push('live closed'); } };
        sfu.worker = { attached: true, can: ['plain'], createRouter: router('plane') };
        sfu._planeState = { attached: true, since: Date.now() };
        sfu.rooms.set('stream-53', room(false));
        const fresh = await sfu.getOrCreateRoom('stream-60');
        assert.deepEqual([made, fresh.local], [['live'], true], 'draining: a new stream goes to Live\'s own worker');
        assert.equal(sfu.planeCan('plain', 'stream-60'), false);
        assert.equal(sfu.planeCan('plain', 'stream-53'), true, 'the plane\'s stream keeps what the plane carries');
        sfu.closeRoom('stream-60');
        assert.deepEqual(made, ['live'], 'draining: Live\'s own worker stays for the next stream');
        const drain = sfu.mediaPlaneStatus();
        assert.deepEqual([drain.switch, drain.attached, drain.streams], ['drain', true, { plane: 1, live: 1 }]);
        sfu.rooms.delete('stream-53');
        assert.deepEqual(sfu.mediaPlaneStatus().streams, { plane: 0, live: 1 }, 'nothing left on the plane: it can be stopped');

        // Review of #2138: a RobotStreamer relay starts at go-live, before its stream has a room. Draining, that stream will be on
        // Live's own worker, so its relay runs in Live too: one on the plane would wait for a producer that never comes there.
        {
            const relay = require('../server/integrations/rs-passthrough-relay'), was = { ready: sfu.ready, can: sfu.worker.can };
            Object.assign(sfu.worker, { can: ['plain', 'rs-relay'], relay() {} }); sfu.ready = true;
            assert.equal(relay._plane('stream-62'), null, 'draining: the relay of a stream not there yet runs in Live');
            sfu.rooms.set('stream-53', room(false));
            assert.equal(relay._plane('stream-53') === sfu.worker, true, 'draining: a stream on the plane keeps its relay there');
            process.env.LIVE_MEDIA_PLANE = '1';
            assert.equal(relay._plane('stream-62') === sfu.worker, true, 'the switch on: on the plane');
            process.env.LIVE_MEDIA_PLANE = 'drain';
            sfu.rooms.delete('stream-53'); sfu.worker.can = was.can; sfu.ready = was.ready;
        }

        // Review of #2138: draining, Live's own worker died. The next new stream starts it again; it does not go to the plane.
        sfu.local = null;
        sfu._startLocal = async () => (sfu.local = { pid: 3, createRouter: router('live again'), close() { made.push('live again closed'); } });
        const again = await sfu.getOrCreateRoom('stream-61');
        assert.deepEqual([made.slice(1), again.local], [['live again'], true], 'draining: a dead own worker is started again for the next stream');
        sfu.closeRoom('stream-61');

        // Review of #2138: a room still opening on Live's own worker when the plane attaches keeps that worker, and the
        // worker stops once that stream ends.
        process.env.LIVE_MEDIA_PLANE = '1';
        sfu.rooms.clear();
        made.length = 0;
        let letGo;
        const held = new Promise((resolve) => { letGo = resolve; });
        sfu.local = { pid: 4, createRouter: async (o) => { await held; return router('live')(o); }, close() { made.push('live closed'); } };
        sfu.worker = sfu.local;
        const opening = sfu.getOrCreateRoom('stream-62');
        await sleep(5);
        sfu.worker = { attached: true, can: ['plain'], createRouter: router('plane') };   // the plane attaches meanwhile
        sfu._retireLocal();
        assert.deepEqual(made, [], 'Live\'s own worker is not stopped under a room still opening on it');
        letGo();
        const late = await opening;
        assert.deepEqual([made, late.local, sfu.local && sfu.local.pid], [['live'], true, 4], 'the room is made on it and stays there');
        sfu.closeRoom('stream-62');
        assert.deepEqual([made, sfu.local], [['live', 'live closed'], null], 'and it stops once that stream ends');
    } finally {
        console.warn = warn;
        global.setTimeout = setT;
        db.getStreamById = getStream;
        sfu._startLocal = startLocal;
        process.env.LIVE_MEDIA_PLANE = '';
        Object.assign(sfu, { worker: null, local: null, ready: false, _planeState: { attached: false, since: Date.now(), reason: 'starting' } });
        sfu.rooms.clear();
        whip.sessions.clear();
    }
}

// The restreams on a media plane, without processes: the next Live takes back the FFmpeg that still sends, as a live
// session the boot's resume leaves alone; it stops the one whose destination was turned off and the one whose stream
// ended, closes a plain transport no FFmpeg reads, and handles one that ended while it was away by today's restart
// rules. Live's shutdown leaves the plane's run alone. Off, or on a plane without 'restream': no plane run.
async function restreamsUnderThePlane() {
    const restreams = require('../server/streaming/restream-manager');
    const sfu = require('../server/streaming/webrtc-sfu');
    const db = require('../server/db/database');
    const { RemoteProcess } = require('../server/media-plane/client');
    const saved = { getRestreamDestinationById: db.getRestreamDestinationById, getStreamById: db.getStreamById,
        clearRestreamDestinationCooldown: db.clearRestreamDestinationCooldown };
    const closePlain = sfu.closePlainConsumer;
    const asked = [], closedPlain = [];
    const plane = { attached: true, can: ['plain', 'restream'], objects: new Map(), spawn() {},
        async request(m, a) { asked.push(`${a.fn} ${a.id}`); return { result: null, self: null }; } };
    db.getRestreamDestinationById = async (id) => ({ id, platform: 'custom', enabled: id === 6 ? 0 : 1 });
    db.getStreamById = async (id) => ({ id, is_live: id === 22 ? 0 : 1 });
    db.clearRestreamDestinationCooldown = async () => {};
    sfu.closePlainConsumer = (roomId, id) => closedPlain.push(id);
    const proc = (id, destId, streamId, more = {}) => new RemoteProcess(plane, { t: 'process', id, pid: 4000 + destId, state: 'sending',
        startedAt: Date.now() - 60000, sendingAt: Date.now() - 59000, appData: { restream: { streamId, destId, videoProducerId: 'p1',
            videoTransportId: `v${destId}`, hasAudio: false } }, ...more });
    try {
        sfu.worker = plane;
        assert.equal(restreams._planeRestreams(), true);
        const plains = new Map(['v5', 'v6', 'v7', 'v8', 'orphan'].map((id) => [id, { roomId: 'stream-21' }]));
        await restreams.adoptPlaneRestreams([
            proc('a', 5, 21), proc('b', 6, 21), proc('c', 7, 22), proc('d', 8, 21, { state: 'ended', exitCode: 1 }),
        ], plains);
        const kept = restreams.sessions.get('21:5');
        assert.equal(kept && kept.status, 'live', 'the FFmpeg that sends is a live session again');
        assert.equal(kept.process.pid, 4005);
        assert.equal(kept.webrtcState.videoProducerId, 'p1', 'it knows its producer (the source check, a producer that goes away)');
        assert.ok(!restreams.sessions.has('21:6') && !restreams.sessions.has('22:7'));
        const failed = restreams.sessions.get('21:8');
        assert.equal(failed && failed.status, 'error', 'one that ended while Live was away is a failed run');
        assert.ok(failed.restartTimer, 'and is restarted by today\'s rules');
        assert.deepEqual(asked.sort(), ['close b', 'close c', 'close d'], 'turned off, stream ended, ended: closed in the plane; the live one is left');
        assert.deepEqual(closedPlain.sort(), ['orphan', 'v6', 'v7', 'v8'], 'the stopped and the failed runs\' plain transports are closed, and one no FFmpeg reads');
        const started = [];
        restreams._getDestinationsForStream = async () => [{ id: 5, platform: 'custom', enabled: 1, server_url: 'rtmp://127.0.0.1/app', stream_key: 'k' }];
        restreams.startRestream = async (streamId, dest) => { started.push(dest.id); };
        await restreams._resumeForStream(21, 1, { protocol: 'webrtc' }, { cancelled: false });
        delete restreams._getDestinationsForStream;   // back to the prototype's
        delete restreams.startRestream;
        assert.deepEqual(started, [], 'the boot\'s resume starts no second FFmpeg for the carried run');
        asked.length = 0;
        restreams.stopAll();
        assert.deepEqual(asked, [], 'Live\'s shutdown leaves the plane\'s run alone');
        assert.equal(restreams.sessions.size, 0);
        // The plane's connection drops for a moment and comes back (a new connection): the same run goes on through it.
        const plane2 = { ...plane, objects: new Map(), async request(m, a) { asked.push(`again ${a.fn} ${a.id}`); return { result: null, self: null }; } };
        await restreams.adoptPlaneRestreams([proc('f', 5, 21)], new Map([['v5', { roomId: 'stream-21' }]]));
        const same = restreams.sessions.get('21:5').process;
        same.closed = true;   // client.js _lost
        await restreams.adoptPlaneRestreams([new RemoteProcess(plane2, { t: 'process', id: 'f', pid: 4005, state: 'sending', appData: same.appData })],
            new Map([['v5', { roomId: 'stream-21' }]]));
        assert.equal(restreams.sessions.get('21:5').process, same, 'the same stand-in goes on');
        assert.equal(plane2.objects.get('f'), same, 'and hears the new connection\'s events');
        assert.equal(same.kill('SIGTERM'), true);
        assert.deepEqual(asked.filter((x) => x.startsWith('again')), ['again kill f'], 'and asks through it');
        restreams.stopAll();
        restreams.sessions.clear();
        asked.length = 0;
        // Stop pressed while the plane's connection was down for a moment: the run is stopped at the next attach.
        await restreams.adoptPlaneRestreams([proc('e', 5, 21)], new Map([['v5', { roomId: 'stream-21' }]]));
        restreams.sessions.get('21:5').process.closed = true;   // the connection dropped (client.js _lost)
        restreams.stopRestream(21, 5);
        asked.length = 0;
        await restreams.adoptPlaneRestreams([proc('e', 5, 21)], new Map([['v5', { roomId: 'stream-21' }]]));
        assert.deepEqual(asked, ['close e'], 'a run stopped while the plane was away is stopped at the attach');
        assert.ok(!restreams.sessions.has('21:5'));
        sfu.worker = { attached: true, can: ['plain'], spawn() {} };
        assert.equal(restreams._planeRestreams(), false, 'a step-2 plane runs no restream');
        sfu.worker = { pid: 1 };
        assert.equal(restreams._planeRestreams(), false, 'switch off (Live\'s own worker): today\'s path');
    } finally {
        Object.assign(db, saved);
        sfu.closePlainConsumer = closePlain;
        sfu.worker = null;
        restreams.stopAll();
    }
}

// Step 4 without processes: the site's player and the browser studio (/ws/broadcast). Off, or on a plane that does
// not say 'broadcast': nothing is tagged and no key goes to the page (today's messages). On: the transport carries the
// hash of a key the page alone gets; at the next Live's attach it waits for that page, which takes it back with the
// key and the same role only (a wrong key, an id alone or the other role gets nothing, and does not use it up), and one
// nobody takes back is closed after LIVE_MEDIA_PLANE_CLAIM_MS.
async function broadcastUnderThePlane() {
    const sfu = require('../server/streaming/webrtc-sfu');
    const broadcast = require('../server/streaming/broadcast-server');
    const { EventEmitter } = require('node:events');
    const create = sfu.createTransport;
    const made = [];
    sfu.createTransport = async (roomId, peerId, options) => { made.push(options); return { id: 't-new', iceParameters: {}, iceCandidates: [], dtlsParameters: {} }; };
    const sent = [];
    const ws = { readyState: 1, bufferedAmount: 0, send: (m) => sent.push(JSON.parse(m)) };
    const studioMessage = async () => {
        sent.length = 0;
        await broadcast._handleSfuCreateTransport(ws, { streamId: 5, peerId: 'peer-1' });
        return sent.find((m) => m.type === 'sfu-transport-created');
    };
    const quiet = console.log;
    console.log = () => {};
    try {
        process.env.LIVE_MEDIA_PLANE = '';
        sfu.worker = null;
        const off = await studioMessage();
        assert.equal(sfu.holdTag('viewer'), null, 'switch off: no tag');
        assert.deepEqual(made.pop(), {}, 'switch off: the studio\'s transport is made as today');
        assert.equal(off.resumeKey, undefined, 'switch off: no key goes to the page');
        process.env.LIVE_MEDIA_PLANE = '1';
        sfu.worker = { attached: true, can: ['plain'] };
        assert.equal(sfu.holdTag('studio'), null, 'a plane from before step 4: no tag');
        sfu.worker = { attached: true, can: ['plain', 'broadcast'] };
        const on = await studioMessage();
        const tag = made.pop().appData.broadcast;
        assert.equal(tag.role, 'studio');
        assert.ok(typeof on.resumeKey === 'string' && on.resumeKey.length >= 32, 'the page gets a random key');
        assert.equal(tag.keyHash, crypto.createHash('sha256').update(on.resumeKey).digest('hex'), 'the plane keeps only its hash');
        assert.ok(!JSON.stringify(tag).includes(on.resumeKey), 'the key itself is never in the plane');
        sfu.createTransport = create;

        // The next Live attaches: a router, a viewer's transport with its consumer, a studio's with its producer, and one
        // more viewer who left during the restart.
        const keys = { viewer: 'k-viewer-'.padEnd(40, 'v'), studio: 'k-studio-'.padEnd(40, 's'), left: 'k-left-'.padEnd(40, 'l') };
        const hash = (k) => crypto.createHash('sha256').update(k).digest('hex');
        const obj = (t, id, parent, appData = {}, extra = {}) => Object.assign(new EventEmitter(), { _t: t, id, _parent: parent, appData, closed: false,
            observer: new EventEmitter(), tags: [], async tag(a) { this.tags.push(a); }, close() { this.closed = true; this.emit('transportclose'); this.observer.emit('close'); } }, extra);
        const router = obj('router', 'r1', null, { roomId: 'stream-5' });
        const viewerT = obj('transport', 'tv', 'r1', { peerId: 'peer-1', broadcast: { role: 'viewer', keyHash: hash(keys.viewer) } }, { iceState: 'connected', dtlsState: 'connected' });
        const studioT = obj('transport', 'ts', 'r1', { peerId: 'sfu-peer-2', broadcast: { role: 'studio', keyHash: hash(keys.studio) } }, { iceState: 'connected', dtlsState: 'connected' });
        const leftT = obj('transport', 'tl', 'r1', { peerId: 'peer-3', broadcast: { role: 'viewer', keyHash: hash(keys.left) } });
        const other = obj('transport', 'tx', 'r1', { peerId: 'peer-4' });
        const producer = obj('producer', 'p1', 'ts', {}, { kind: 'video' });
        const consumer = obj('consumer', 'c1', 'tv', {}, { kind: 'video', producerId: 'p1' });
        process.env.LIVE_MEDIA_PLANE_CLAIM_MS = '150';
        await sfu._adoptPlane([router, viewerT, studioT, leftT, other, producer, consumer]);
        const room = sfu.rooms.get('stream-5');
        assert.ok(room && !viewerT.closed && !studioT.closed && !leftT.closed, 'tagged transports are kept for their pages');
        assert.ok(other.closed, 'an untagged one closes, as in step 1');
        assert.ok(room.producers.has('p1') && room.consumers.has('c1'), 'with their producer and consumer');
        assert.notEqual(room.consumers.get('c1').peerId, 'peer-1', 'held under a peer id no new socket has');
        // Who is watching is known at once: the held player with its consumer counts before its page is back (the one
        // who left has no consumer and does not), and its page joining before it takes the transport back is not a second.
        assert.equal(broadcast.getViewerCount(5), 1, 'right after the attach the stream still has its one viewer, not 0');
        const pageWs = { readyState: 1, bufferedAmount: 0, send() {} };
        broadcast.rooms.set(5, { broadcaster: null, viewers: new Map([['peer-1', pageWs]]) });
        broadcast.clients.set(pageWs, { role: 'viewer', streamId: 5, peerId: 'peer-1' });
        assert.equal(broadcast.getViewerCount(5), 1, 'its page joined and has not taken the transport back: still one');
        broadcast.rooms.delete(5);
        broadcast.clients.delete(pageWs);
        // A restart now cuts neither: the studio's producer is on a tagged transport in the plane. Off: it would.
        assert.equal(sfu.carriedThroughRestart(5), true, 'a studio held in the plane goes on through a restart');
        assert.equal(sfu.carriedThroughRestart(6), false, 'a stream with no room in the plane (RTMP, JSMPEG) is cut');
        process.env.LIVE_MEDIA_PLANE = '';
        assert.equal(sfu.carriedThroughRestart(5), false, 'switch off: every stream is cut');
        process.env.LIVE_MEDIA_PLANE = '1';

        assert.equal(sfu.claimTransport('stream-5', 'tv', 'wrong'.padEnd(40, 'x'), 'viewer', 'peer-9'), null, 'a wrong key gets nothing');
        assert.equal(sfu.claimTransport('stream-5', 'tv', '', 'viewer', 'peer-9'), null, 'the id alone gets nothing');
        assert.equal(sfu.claimTransport('stream-5', 'ts', keys.studio, 'viewer', 'peer-9'), null, 'the studio\'s key on a viewer socket gets nothing');
        assert.equal(sfu.claimTransport('stream-6', 'tv', keys.viewer, 'viewer', 'peer-9'), null, 'nor from another stream');
        const viewer = sfu.claimTransport('stream-5', 'tv', keys.viewer, 'viewer', 'peer-1');
        assert.ok(viewer && viewer.transport === viewerT, 'its own key takes it back');
        assert.equal(sfu.heldViewers('stream-5'), 0, 'taken back, it counts on its socket, no longer as held');
        assert.deepEqual(viewer.consumers.map((c) => c.id), ['c1']);
        assert.equal(room.consumers.get('c1').peerId, 'peer-1');
        assert.ok(room.transports.get('peer-1-tv') === viewerT, 'under the new socket\'s peer id');
        assert.deepEqual(viewerT.tags, [{ peerId: 'peer-1' }], 'written down in the plane for the next restart');
        assert.equal(sfu.claimTransport('stream-5', 'tv', keys.viewer, 'viewer', 'peer-7'), null, 'taken once');
        const studio = sfu.claimTransport('stream-5', 'ts', keys.studio, 'studio', 'sfu-peer-1');
        assert.deepEqual(studio.producers.map((p) => p.id), ['p1'], 'the studio gets the same producer back');
        assert.equal(room.producers.get('p1').peerId, 'sfu-peer-1');

        const removed = [], released = [];
        sfu.on('producer-removed', (e) => removed.push(e.producerId));
        sfu.on('held-released', (e) => released.push(`${e.roomId} ${e.role}`));
        await sleep(250);
        assert.ok(leftT.closed, 'a transport nobody took back is closed after the time limit');
        assert.ok(!viewerT.closed && !studioT.closed, 'the ones taken back stay');
        assert.equal(sfu.claimTransport('stream-5', 'tl', keys.left, 'viewer', 'peer-8'), null, 'and cannot be taken after it');
        studioT.close();
        producer.emit('transportclose');   // what the plane sends for the producer of a transport that closed
        assert.deepEqual(removed, ['p1'], 'a taken-back studio that goes away tells the viewers its source is gone');

        // Another attach where nobody comes back: the time limit lets go of everything kept for them, the room too.
        removed.length = 0;
        const router2 = obj('router', 'r2', null, { roomId: 'stream-7' });
        const studio2 = obj('transport', 'ts2', 'r2', { peerId: 'sfu-peer-5', broadcast: { role: 'studio', keyHash: hash(keys.studio) } });
        const viewer2 = obj('transport', 'tv2', 'r2', { peerId: 'peer-6', broadcast: { role: 'viewer', keyHash: hash(keys.viewer) } });
        const producer2 = obj('producer', 'p2', 'ts2', {}, { kind: 'video' });
        const consumer2 = obj('consumer', 'c2', 'tv2', {}, { kind: 'video', producerId: 'p2' });
        // And a room whose studio's transport dies in the plane during the wait (its DTLS went with the old page).
        const router3 = obj('router', 'r3', null, { roomId: 'stream-8' });
        const studio3 = obj('transport', 'ts3', 'r3', { peerId: 'sfu-peer-7', broadcast: { role: 'studio', keyHash: hash(keys.studio) } });
        const producer3 = obj('producer', 'p3', 'ts3', {}, { kind: 'audio' });
        // The plane tells the producer first, then that its transport is gone (no close call from Live).
        const planeCloses = (t, p) => { p.closed = true; p.emit('transportclose'); t.closed = true; t.observer.emit('close'); };
        process.env.LIVE_MEDIA_PLANE_CLAIM_MS = '300';
        await sfu._adoptPlane([router2, studio2, viewer2, router3, studio3, producer2, consumer2, producer3]);
        const room2 = sfu.rooms.get('stream-7');
        assert.ok(room2 && sfu.rooms.has('stream-8'), 'both rooms are kept while their pages may come back');
        planeCloses(studio3, producer3);
        assert.deepEqual(removed, ['p3'], 'a held studio whose transport dies in the plane: its viewers learn the source is gone at once');
        assert.ok(router3.closed && !sfu.rooms.has('stream-8'), 'and its room, now empty, closes');
        await sleep(450);
        assert.ok(studio2.closed && viewer2.closed, 'nobody came back: both transports are closed');
        assert.deepEqual(removed, ['p3', 'p2'], 'the studio\'s viewers learn its source is gone');
        assert.equal(room2.producers.size + room2.consumers.size + room2.transports.size, 0, 'no producer, consumer or transport is kept for them');
        assert.ok(router2.closed && !sfu.rooms.has('stream-7'), 'the room left empty closes its router');
        assert.equal(sfu._held.size, 0, 'nothing is held any more');
        assert.equal(sfu.getViewerCount('stream-7'), 0);
        assert.equal(broadcast.getViewerCount(7), 0, 'the held viewer nobody took back leaves the count');
        assert.deepEqual(released.sort(), ['stream-5 viewer', 'stream-7 studio', 'stream-7 viewer', 'stream-8 studio'],
            'each one let go is told, so the page\'s count is sent again');
    } finally {
        console.log = quiet;
        sfu.createTransport = create;
        sfu.removeAllListeners('producer-removed');
        sfu.removeAllListeners('held-released');
        sfu._dropHeld();
        sfu.rooms.clear();
        sfu.worker = null;
        process.env.LIVE_MEDIA_PLANE = '';
        delete process.env.LIVE_MEDIA_PLANE_CLAIM_MS;
    }
}

// Step 5 without processes: thumbnails, AI frames and speech capture. Off, or on a plane without 'stills': no held
// consumer, the grab makes its own as today. On: the next Live takes the still consumer back (paused again if the Live
// before stopped in the middle of a grab) and the speech capture the plane runs, numbering on; it closes one that ended,
// a still or capture transport nothing reads, and a second still in the room. Grabs take the one still in turn, and a
// failed grab lets it go. Live's shutdown leaves the plane's capture running.
async function stillsUnderThePlane() {
    const sfu = require('../server/streaming/webrtc-sfu');
    const audio = require('../server/ai/stream-audio');
    const { EventEmitter } = require('node:events');
    const { RemoteProcess } = require('../server/media-plane/client');
    const quiet = console.log;
    console.log = () => {};
    const asked = [];
    const plane = { attached: true, can: ['plain', 'restream', 'broadcast', 'stills', 'capture'], objects: new Map(), spawn() {},
        async request(m, a) { asked.push(`${a.fn} ${a.id}`); return { result: null, self: null }; } };
    try {
        process.env.LIVE_MEDIA_PLANE = '';
        sfu.worker = { pid: 1 };
        sfu.rooms.set('stream-31', sfu._newRoom({ appData: { roomId: 'stream-31' }, close() {} }));
        assert.equal(await sfu.borrowStill('stream-31', 'p1'), null, 'switch off: no held still, the grab makes its own consumer as today');
        process.env.LIVE_MEDIA_PLANE = '1';
        sfu.worker = { attached: true, can: ['plain', 'restream', 'broadcast'] };
        assert.equal(await sfu.borrowStill('stream-31', 'p1'), null, 'a plane from before step 5: as today');
        assert.equal(sfu.planeCan('capture'), false, 'and it runs no speech capture');
        sfu.rooms.clear();
        sfu.worker = plane;

        const obj = (t, id, parent, appData = {}, extra = {}) => Object.assign(new EventEmitter(), { _t: t, id, _parent: parent, appData,
            closed: false, paused: false, observer: new EventEmitter(), async pause() { this.paused = true; }, async resume() { this.paused = false; },
            async requestKeyFrame() {}, close() { if (this.closed) return; this.closed = true; this.emit('transportclose'); this.observer.emit('close'); } }, extra);
        const rtp = (kind) => ({ kind, producerId: kind === 'video' ? 'p1' : 'pa',
            rtpParameters: { codecs: [{ payloadType: 101, mimeType: `${kind}/x`, clockRate: 90000 }], encodings: [{ ssrc: 1 }] } });
        const still = { still: { rtpPort: 27150, rtcpPort: 27151 } };
        const router = obj('router', 'r1', null, { roomId: 'stream-31' });
        const ts = obj('transport', 'ts', 'r1', still), cs = obj('consumer', 'cs', 'ts', {}, rtp('video'));
        const ts2 = obj('transport', 'ts2', 'r1', still), ts3 = obj('transport', 'ts3', 'r1', still), cs3 = obj('consumer', 'cs3', 'ts3', {}, rtp('video'));
        const capture = (id, streamId) => obj('transport', id, 'r1', { capture: { streamId, kind: 'speech' } });
        const tc = capture('tc', 31), tc2 = capture('tc2', 32), tc3 = capture('tc3', 33);
        const consumers = [obj('consumer', 'cc', 'tc', {}, rtp('audio')), obj('consumer', 'cc2', 'tc2', {}, rtp('audio')), obj('consumer', 'cc3', 'tc3', {}, rtp('audio'))];
        const run = (id, streamId, transportId, state) => new RemoteProcess(plane, { t: 'process', id, pid: 5000 + streamId, state,
            appData: { capture: { streamId, kind: 'speech', transportId, producerId: 'pa', firstIndex: 4, startedAt: Date.now() - 40000,
                runs: [{ firstIndex: 0, baseSec: 2 }, { firstIndex: 4, baseSec: 60 }] } } });
        // Held, as the plane's list gives them (#2128's snapshot): their end waits until Live watches them.
        const pc = Object.assign(run('pc', 31, 'tc', 'started'), { _held: true }), pc2 = Object.assign(run('pc2', 32, 'tc2', 'ended'), { _held: true });
        await sfu._adoptPlane([router, ts, ts2, ts3, tc, tc2, tc3, cs, cs3, ...consumers, pc, pc2]);
        const room = sfu.rooms.get('stream-31');
        assert.ok(room && room.still && room.still.transport === ts, 'the still consumer is taken back');
        assert.equal(cs.paused, true, 'paused again: the Live before stopped in the middle of a grab');
        assert.ok(ts2.closed && ts3.closed && !ts.closed, 'a still with no consumer and a second still in the room are closed');
        assert.ok(audio.isCapturing(31), 'the speech capture the plane runs is this Live\'s again: no second ffmpeg starts');
        assert.equal(pc._held, false, 'and watched: its end reaches the capture\'s listeners');
        assert.ok(!audio.isCapturing(32) && !audio.isCapturing(33));
        assert.ok(!tc.closed && tc2.closed && tc3.closed, 'the transports of an ended capture and of none are closed');
        assert.deepEqual(asked, ['close pc2'], 'the capture that ended meanwhile is closed in the plane, the running one left');

        // Grabs take the one still in turn; a good grab pauses it again, a failed one lets it go.
        const a = await sfu.borrowStill('stream-31', 'p1');
        assert.equal(a.info.transportId, 'ts');
        assert.equal(a.rtpPort, 27150, 'on its own port');
        let second = null;
        const waiting = sfu.borrowStill('stream-31', 'p1').then((b) => { second = b; });
        await a.start();
        assert.equal(cs.paused, false, 'start() resumes it');
        await sleep(20);
        assert.equal(second, null, 'one grab at a time');
        await a.release(true);
        await waiting;
        assert.equal(cs.paused, true, 'a good grab pauses it again');
        assert.equal(second.info.transportId, 'ts', 'the next grab gets the same consumer, not a new one');
        await second.release(false);
        assert.ok(ts.closed && !room.still, 'a failed grab lets it go; the next makes a fresh one');

        // Review of #2129. A fresh still is kept although the close of the one before is not heard yet.
        const to = obj('transport', 'to', 'r1', still), co = obj('consumer', 'co', 'to', {}, rtp('video'));
        room.still = { transport: to, consumer: Object.assign(co, { closed: true }), rtpPort: 27150, rtcpPort: 27151 };
        room.transports.set('plain-to', to);
        const tn = obj('transport', 'tn', 'r1', { still: { rtpPort: 27152, rtcpPort: 27153 } }), cn = obj('consumer', 'cn', 'tn', {}, rtp('video'));
        assert.ok(sfu._keepStill({ roomId: 'stream-31', transport: tn, consumer: cn, info: { transportId: 'tn' } }), 'the fresh still is kept');
        assert.ok(room.still.transport === tn && !tn.closed, 'as the room\'s still');
        assert.ok(to.closed && !room.transports.has('plain-to'), 'and the one before it is let go');
        tn.close();
        // An AI frame from the held still claims no port pair of its own (26700-26999) and gives the still back.
        const ports = require('../server/streaming/rtp-ports');
        const visionPath = require.resolve('../server/ai/stream-vision');
        const { allocateRtpPair, holdRtpPair } = ports;
        assert.ok(!Object.hasOwn(sfu, 'borrowStill') && !Object.hasOwn(sfu, 'waitForProducer'));
        let claims = 0, released = null;
        const warn = console.warn;
        try {
            console.warn = () => {};
            ports.allocateRtpPair = async (...a) => { claims++; return allocateRtpPair(...a); };
            delete require.cache[visionPath];
            sfu.waitForProducer = async () => ({ id: 'p1' });
            sfu.borrowStill = async () => ({ info: { transportId: 'ts', payloadType: 101, mimeType: 'video/VP8', clockRate: 90000 },
                rtpPort: 27150, rtcpPort: 27151, start: async () => { throw new Error('the test stops it here'); }, release: async (ok) => { released = ok; } });
            assert.equal(await require(visionPath).captureFrame({ id: 31, protocol: 'webrtc' }), null);
            assert.equal(claims, 0, 'a held grab claims no port');
            assert.equal(released, false, 'and gives the still back');
        } finally {
            console.warn = warn;
            Object.assign(ports, { allocateRtpPair, holdRtpPair });
            delete sfu.borrowStill;   // the class's own again
            delete sfu.waitForProducer;
            delete require.cache[visionPath];
        }

        asked.length = 0;
        assert.equal(audio.stopAllCaptures(), 0);
        assert.deepEqual(asked, [], 'Live\'s shutdown leaves the plane\'s speech capture running');
        assert.ok(!audio.isCapturing(31) && !tc.closed);
    } finally {
        console.log = quiet;
        audio.stopAllCaptures();
        sfu.removeAllListeners('producer-added');
        sfu.rooms.clear();
        sfu.worker = null;
        process.env.LIVE_MEDIA_PLANE = '';
    }
}

// The review of #2126 (12-29), without processes. 1: an FFmpeg that ends while the next Live is inside _adoptPlane
// (right behind the plane's list on the wire, or while the adoption waits for the database) reaches today's restart
// rules instead of nobody. 2: a kill asked while the plane's socket is down (a restart's stop of the old run) is
// recorded, and sent at the next attach, as a stop is.
async function restreamReviewFixes() {
    const restreams = require('../server/streaming/restream-manager');
    const sfu = require('../server/streaming/webrtc-sfu');
    const db = require('../server/db/database');
    const { Plane, RemoteProcess } = require('../server/media-plane/client');
    const saved = { getRestreamDestinationById: db.getRestreamDestinationById, getStreamById: db.getStreamById,
        clearRestreamDestinationCooldown: db.clearRestreamDestinationCooldown };
    const closePlain = sfu.closePlainConsumer;
    const sent = [];
    const plane = Object.assign(new Plane({ file: '/nonexistent', secret: 'x'.repeat(32) }),
        { attached: true, can: ['plain', 'restream'], socket: { write: (line) => sent.push(JSON.parse(line)) } });
    plane.spawn = () => {};
    const tag = (destId) => ({ restream: { streamId: 21, destId, videoProducerId: 'p1', videoTransportId: `v${destId}`, hasAudio: false } });
    const listed = (id, destId) => ({ t: 'process', id, pid: 4100 + destId, state: 'sending', startedAt: Date.now() - 60000, sendingAt: Date.now() - 59000, appData: tag(destId) });
    const exit = (id) => plane._line(JSON.stringify({ ev: 'exit', id, code: 1, signal: null }));
    db.getRestreamDestinationById = async (id) => {
        if (id === 10) exit('h');   // FFmpeg h ends while the adoption waits here
        return { id, platform: 'custom', enabled: 1, server_url: 'rtmp://127.0.0.1/app', stream_key: 'k' };
    };
    db.getStreamById = async (id) => ({ id, is_live: 1 });
    db.clearRestreamDestinationCooldown = async () => {};
    sfu.closePlainConsumer = () => {};
    try {
        sfu.worker = plane;
        const snapshot = plane.snapshot();
        plane._line(JSON.stringify({ id: sent[0].id, r: [listed('g', 9), listed('h', 10)] }));
        exit('g');   // FFmpeg g ended right behind the list
        const plains = new Map(['v9', 'v10'].map((id) => [id, { roomId: 'stream-21' }]));
        await restreams.adoptPlaneRestreams(await snapshot, plains);
        for (const key of ['21:9', '21:10']) {
            const session = restreams.sessions.get(key);
            assert.equal(session && session.status, 'error', `${key}: an FFmpeg that ended during the adoption is a failed run`);
            assert.ok(session.restartTimer, `${key}: and today's restart rules start it again`);
        }
        restreams.stopAll();
        restreams.sessions.clear();

        // 2. A restart stops the old run while the plane's socket is down: that kill reaches the plane at the attach.
        const asked = [];
        const fake = { attached: true, can: ['plain', 'restream'], objects: new Map(), spawn() {},
            async request(m, a) { asked.push(`${a.fn} ${a.id}`); return { result: null, self: null }; } };
        sfu.worker = fake;
        const run = (id) => new RemoteProcess(fake, listed(id, 11));
        await restreams.adoptPlaneRestreams([run('k')], new Map([['v11', { roomId: 'stream-21' }]]));
        const session = restreams.sessions.get('21:11');
        const old = session.process;
        old.closed = true;   // the connection dropped (client.js _lost)
        const restart = restreams._runRestart(session);
        await sleep(20);
        assert.deepEqual(asked, [], 'nothing reaches a plane that is not attached');
        await restreams.adoptPlaneRestreams([run('k')], new Map([['v11', { roomId: 'stream-21' }]]));
        assert.deepEqual(asked, ['kill k'], 'the restart\'s kill of the old run is sent at the attach');
        session.status = 'stopped';
        old._exit(null, 'SIGTERM');
        await restart;

        // 3 (review of #2128). The defensive stop at a spawn, of a run still attached, is recorded as every stop is:
        // a plane's run while the socket is down is stopped at the next attach. And a spawn on a plane names the
        // program, and for a plane one release older (before step 3b, which runs a path) the path as well.
        const spawned = [];
        fake.spawn = (a) => { spawned.push(a); return new RemoteProcess(fake, { t: 'process', id: `n${spawned.length}`, pid: null, state: 'starting', appData: a.appData }); };
        const stale = run('q');
        stale.closed = true;
        const s3 = { key: '21:12', streamId: 21, destId: 12, destination: { platform: 'custom' }, streamInfo: { protocol: 'webrtc' },
            status: 'starting', restartAttempts: 0, restartDelay: 10000, restartTimer: null, stableTimer: null, process: stale,
            dataTapCleanup: null, webrtcState: { onPlane: true, sdp: 'v=0', videoProducerId: 'p1', videoTransportId: 'v12', hasAudio: false } };
        restreams.sessions.set(s3.key, s3);
        restreams._spawnFFmpeg(s3, ['-hide_banner', '-i', '{sdp}', 'rtmp://127.0.0.1/app/k']);
        assert.ok(restreams._planeStops.has('q'), 'the run still attached at a spawn is stopped at the next attach');
        assert.deepEqual(spawned.map(({ program, bin }) => [program, bin]), [['ffmpeg', 'ffmpeg']], 'the program, and the path for an older plane');
        s3.status = 'stopped';
        restreams._planeStops.clear();
    } finally {
        Object.assign(db, saved);
        sfu.closePlainConsumer = closePlain;
        sfu.worker = null;
        restreams.stopAll();
        restreams.sessions.clear();
    }
}

// Review of #2128, the passthrough's adoption race: a start from before the attach (the boot's restore) whose restart
// check reads the stream row across the attach starts no second relay in the plane once the plane's relay is its
// session; a start from before the attach whose stream ended is dropped at the attach, with its timer; one for the
// robot the setting names now stays when the plane's relay was for another robot.
async function relayReviewFixes() {
    const relay = require('../server/integrations/rs-passthrough-relay');
    const service = require('../server/integrations/robotstreamer-service');
    const sfu = require('../server/streaming/webrtc-sfu');
    const db = require('../server/db/database');
    const { RemoteRelay } = require('../server/media-plane/client');
    const saved = { getStreamById: db.getStreamById, getIntegrationForStream: service.getIntegrationForStream };
    db.getStreamById = async (id) => ({ id, user_id: 1, managed_stream_id: id, protocol: 'whip', is_live: id === 42 ? 0 : 1 });
    service.getIntegrationForStream = async (stream) => ({ enabled: 1, token: 'tok', robot_id: String(stream.id + 100) });
    const started = [];
    const plane = { attached: true, can: ['plain', 'restream', 'rs-relay'], objects: new Map(),
        relay(a) { started.push(a.streamId); return new RemoteRelay(plane, { t: 'relay', id: `new-${a.streamId}`, pid: null, state: 'starting', appData: { rsRelay: a } }); },
        async request() { return { result: null, self: null }; } };
    const carried = (id, streamId, robotId = String(streamId + 100)) => Object.assign(new RemoteRelay(plane, { t: 'relay', id, pid: 6000 + streamId,
        state: 'sending', status: { state: 'live', robot_id: robotId }, appData: { rsRelay: { streamId, robotId } } }), { _held: true });
    const ready = sfu.ready;
    let answer = null;
    try {
        process.env.LIVE_MEDIA_PLANE = '1';
        sfu.worker = plane;
        sfu.ready = false;
        // 41: the early start's restart check is still reading the stream row when Live takes the plane's relay back.
        relay._sourceLiveOverride = () => new Promise((resolve) => { answer = resolve; });
        await relay.start({ id: 41 }, { robot_id: '141', token: 'tok' });
        await sleep(20);
        assert.ok(answer && !relay.sessions.get(41).restartTimer, 'the restart check is in flight');
        // 42 and 43: their early starts wait for their retry.
        relay._sourceLiveOverride = async () => true;
        await relay.start({ id: 42 }, { robot_id: '142', token: 'tok' });
        await relay.start({ id: 43 }, { robot_id: '143', token: 'tok' });
        await sleep(20);
        assert.ok(relay.sessions.get(42).restartTimer && relay.sessions.get(43).restartTimer);
        sfu.ready = true;
        await relay.adoptPlaneRelays([carried('f', 41), carried('g', 42), carried('h', 43, '999')]);
        assert.equal(relay.sessions.get(41).remote.id, 'f', 'the start from before the attach is the carried relay');
        answer(true);
        await sleep(20);
        assert.equal(relay.sessions.get(41).restartTimer, null, 'the check that was in flight arms no restart');
        assert.deepEqual(started, [], 'and starts no second relay in the plane');
        assert.equal(relay.sessions.has(42), false, 'an early start whose stream ended is dropped at the attach, with its timer');
        assert.ok(relay.sessions.get(43).restartTimer && !relay.sessions.get(43).remote, 'one for the robot the setting names now stays');
    } finally {
        delete relay._sourceLiveOverride;
        Object.assign(db, { getStreamById: saved.getStreamById });
        service.getIntegrationForStream = saved.getIntegrationForStream;
        for (const s of relay.sessions.values()) { if (s.restartTimer) clearTimeout(s.restartTimer); clearInterval(s.sourceCheck); }
        relay.sessions.clear();
        process.env.LIVE_MEDIA_PLANE = '';
        sfu.worker = null;
        sfu.ready = ready;
    }
}

// The RobotStreamer passthrough on a media plane (step 3b), without processes: the next Live takes back the relay the
// plane runs for a stream still live (it hands the token again, and the boot's start makes no second one); it stops the
// one whose stream ended, whose RobotStreamer setting was turned off, or which moved to another robot; Live's shutdown
// leaves the plane's relay alone, and a stop while the plane's socket was down reaches it at the attach. On a plane
// Live asks the plane to run a new one, with the token on the socket. Off, or a plane without 'rs-relay': in Live.
async function relaysUnderThePlane() {
    const relay = require('../server/integrations/rs-passthrough-relay');
    const service = require('../server/integrations/robotstreamer-service');
    const sfu = require('../server/streaming/webrtc-sfu');
    const db = require('../server/db/database');
    const { RemoteRelay } = require('../server/media-plane/client');
    const saved = { getStreamById: db.getStreamById, getIntegrationForStream: service.getIntegrationForStream };
    db.getStreamById = async (id) => ({ id, user_id: 1, managed_stream_id: id, protocol: 'whip', is_live: id === 32 ? 0 : 1 });
    service.getIntegrationForStream = async (stream) => ({ enabled: stream.id === 33 ? 0 : 1, token: 'tok-now', robot_id: stream.id === 34 ? '999' : String(stream.id + 100) });
    const asked = [], started = [];
    const plane = { attached: true, can: ['plain', 'restream', 'rs-relay'], objects: new Map(),
        relay(a) { started.push(a); return new RemoteRelay(plane, { t: 'relay', id: `new-${a.streamId}`, pid: null, state: 'starting', appData: { rsRelay: { streamId: a.streamId, robotId: a.robotId } } }); },
        async request(m, a) { asked.push([a.fn, a.id, ...(a.args || [])].join(' ')); return { result: null, self: null }; } };
    const carried = (id, streamId) => Object.assign(new RemoteRelay(plane, { t: 'relay', id, pid: 5000 + streamId, state: 'sending',
        status: { state: 'live', robot_id: String(streamId + 100), restarts: 0 }, appData: { rsRelay: { streamId, robotId: String(streamId + 100) } } }), { _held: true });
    const ready = sfu.ready;
    try {
        process.env.LIVE_MEDIA_PLANE = '1';
        sfu.worker = plane;
        // A start from before the attach (the boot's restore, as server/index.js does it before the SFU is up): it
        // fails with "SFU not ready" and waits for its retry, in this process, as today.
        sfu.ready = false;
        await relay.start({ id: 35 }, { robot_id: '135', token: 'tok-old' });
        await sleep(20);
        assert.ok(relay.sessions.get(35).restartTimer, 'the early start waits for its retry');
        sfu.ready = true;
        assert.deepEqual(started, [], 'and asked the plane for nothing yet');
        await relay.adoptPlaneRelays([carried('a', 31), carried('b', 32), carried('c', 33), carried('d', 34), carried('e', 35)]);
        assert.deepEqual(relay.status(31) && relay.status(31).state, 'live', 'the relay the plane runs is a live session again');
        assert.deepEqual(asked.filter((x) => x.startsWith('close')).sort(), ['close b', 'close c', 'close d'],
            'stream ended, RobotStreamer turned off, another robot: stopped in the plane');
        assert.ok(asked.includes('token a tok-now false') && asked.includes('token e tok-now false'), 'the token is handed again after the attach');
        assert.ok(!relay.sessions.has(32) && !relay.sessions.has(33) && !relay.sessions.has(34));
        assert.equal(relay.sessions.get(35).remote.id, 'e', 'the start from before the attach is the carried relay');
        assert.equal(relay.sessions.get(35).restartTimer, null, 'and its retry is off');
        assert.equal(await relay.start({ id: 31 }, { robot_id: '131', token: 'tok-now' }), true);
        assert.deepEqual(started, [], 'the boot\'s start makes no second relay');
        asked.length = 0;
        assert.equal(relay.stopAll(), 0, 'Live\'s shutdown closes none of the plane\'s relays');
        assert.deepEqual(asked, [], 'and asks the plane nothing');
        assert.equal(relay.sessions.size, 0);

        // A stop while the plane's socket was down: the relay is stopped at the next attach.
        await relay.adoptPlaneRelays([carried('a', 31)]);
        relay.sessions.get(31).remote.closed = true;   // client.js _lost
        relay.stop(31);
        asked.length = 0;
        await relay.adoptPlaneRelays([carried('a', 31)]);
        assert.deepEqual(asked, ['close a'], 'a relay stopped while the plane was away is stopped at the attach');

        // A new start on a plane: the plane runs it, with the token on the socket, and its status is the plane's.
        await relay.start({ id: 36 }, { robot_id: '136', token: 'tok-36' });
        assert.deepEqual(started.map(({ streamId, robotId, roomId, token }) => [streamId, robotId, roomId, token]), [[36, '136', 'stream-36', 'tok-36']]);
        relay.sessions.get(36).remote.emit('status', { state: 'live', robot_id: '136' });
        assert.equal(relay.status(36).state, 'live');
        relay.stop(36);

        sfu.worker = { ...plane, can: ['plain', 'restream'] };
        assert.equal(relay._plane(), null, 'a step-3 plane runs no relay: Live runs it, as before');
        sfu.worker = plane;
        sfu.ready = false;
        assert.equal(relay._plane(), null, 'nor before Live has taken back what the plane holds');
        sfu.ready = true;
        process.env.LIVE_MEDIA_PLANE = '';
        assert.equal(relay._plane(), null, 'switch off: today\'s path');
    } finally {
        Object.assign(db, { getStreamById: saved.getStreamById });
        service.getIntegrationForStream = saved.getIntegrationForStream;
        for (const s of relay.sessions.values()) if (s.restartTimer) clearTimeout(s.restartTimer);
        for (const s of relay.sessions.values()) clearInterval(s.sourceCheck);
        relay.sessions.clear();
        process.env.LIVE_MEDIA_PLANE = '';
        sfu.worker = null;
        sfu.ready = ready;
    }
}

const REPO = path.resolve(__dirname, '..');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const freePort = () => new Promise((resolve) => {
    const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
});

// Somebody else's socket after a restart: a viewer of the studio's stream asks for transports it was not given.
async function strangerAsks(origin, streamId, asks) {
    const WebSocket = require('ws');
    const ws = new WebSocket(`${origin.replace('http', 'ws')}/ws/broadcast?role=viewer&streamId=${streamId}`);
    const answers = [];
    try {
        await new Promise((resolve, reject) => {
            const t = setTimeout(() => reject(new Error(`no answer to the stranger: ${JSON.stringify(answers)}`)), 5000);
            ws.on('error', reject);
            ws.on('message', (d) => {
                const m = JSON.parse(String(d));
                if (m.type === 'welcome') for (const a of asks) ws.send(JSON.stringify(a));
                if (m.type === 'sfu-viewer-resumed') answers.push({ ok: m.ok, consumers: m.consumers });
                if (answers.length === asks.length) { clearTimeout(t); resolve(); }
            });
        });
    } finally { ws.close(); }
    return answers;
}


async function startPlane(env) {
    const child = spawn(process.execPath, [path.join(REPO, 'server', 'media-plane', 'server.js')], { cwd: REPO, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { out += d; });
    for (let i = 0; i < 200 && !/ready on/.test(out); i++) await sleep(50);
    assert.match(out, /ready on/, `the media plane did not start\n${out}`);
    // The socket answers nobody without the secret, and nothing before the hello.
    for (const first of [{ id: 0, m: 'hello', a: { secret: 'x'.repeat(64), protocol: 1 } }, { id: 1, m: 'state', a: {} }]) {
        const answer = await new Promise((resolve) => {
            const s = net.createConnection(env.LIVE_MEDIA_PLANE_SOCKET);
            let got = '';
            s.on('data', (d) => { got += d; });
            s.on('close', () => resolve(got));
            s.on('connect', () => s.write(JSON.stringify(first) + '\n'));
        });
        assert.equal(answer, '', `the media plane refuses ${first.m} without the secret`);
    }
    assert.equal(fs.statSync(env.LIVE_MEDIA_PLANE_SOCKET).mode & 0o777, 0o600, 'the socket is the service user\'s alone');
    return { child, log: () => out };
}

async function scenario({ plane, tmp, browser, pageUrl, seed, vp8, ffmpeg }) {
    const port = await freePort();
    const mediaFake = await fakeMedia();
    const key = `live_${crypto.randomBytes(12).toString('hex')}`;
    const dest = ffmpeg ? await fakeDestination(key) : null;
    const rs = await fakeRobotStreamer(tmp);
    const rsToken = `rs_${crypto.randomBytes(16).toString('hex')}`;
    const origin = `http://127.0.0.1:${port}`;
    const env = {
        ...process.env, PORT: String(port), DATA_DIR: path.join(tmp, 'data'), INDEXNOW_KEY: '',
        MEDIASOUP_LISTEN_IP: '127.0.0.1', MEDIASOUP_ANNOUNCED_IP: '127.0.0.1', MEDIASOUP_MIN_PORT: '46100', MEDIASOUP_MAX_PORT: '46199',
        MEDIA_URL: mediaFake.url, VOD_AUDIO_WAIT_MS: '500', OV_OAUTH_CLIENT_SECRET: '', OV_NETWORK_URL: 'http://127.0.0.1:9', OV_NETWORK_INTERNAL_URL: 'http://127.0.0.1:9',
        LIVE_MEDIA_PLANE: plane ? '1' : '', LIVE_MEDIA_PLANE_SOCKET: path.join(tmp, 'plane.sock'),
        LIVE_MEDIA_PLANE_SECRET: crypto.randomBytes(32).toString('hex'), NODE_ENV: 'test', RS_API_TEST_ORIGIN: rs.origin,
    };
    const planeProc = plane ? await startPlane(env) : null;
    let live = startLive({ ...env, SEED: String(seed), RS_TOKEN: rsToken, ...(dest ? { DEST_URL: dest.url, DEST_KEY: key } : {}) }, 'first start');
    const lives = [live];
    const page = await harness.openPage(browser, await browser.newContext());
    const studioPage = await harness.openPage(browser, await browser.newContext());
    const state = async () => (await fetch(`${origin}/fixture/state/${agentId}`)).json();
    const studioState = async () => (await fetch(`${origin}/fixture/studio/${studioId}`)).json();
    const restartCuts = async () => (await (await fetch(`${origin}/api/ready`)).json()).restart_cuts;
    let agentId, studioId;
    try {
        const first = await live.ready;
        assert.equal(first.ready, true, live.log());
        agentId = first.seeded.agentId;
        await page.goto(pageUrl, { maxMs: 5000 });
        const { whip, whep } = await page.evaluate(`__go(${JSON.stringify(origin)}, ${JSON.stringify(agentId)}, ${JSON.stringify(first.seeded.ticket)}, ${vp8})`, 40000);
        await sleep(1500);
        const before = await page.evaluate('__report(__now() - 1000)');
        assert.ok(before.frames > 10 && before.gap < 500, `the picture plays before the restart: ${JSON.stringify(before)} ${await page.evaluate('__debug()')}\n${live.log().slice(-4000)}`);
        for (let i = 0; i < 175 && mediaFake.report(0).packets < 60; i++) await sleep(200);
        const recording = mediaFake.report(Date.now() - 1000);
        assert.ok(recording.packets > 10 && recording.gap < 500 && recording.vods === 1, `the recording reaches Media before the restart: ${JSON.stringify(recording)}\n${live.log().slice(-4000)}`);
        // The restream (the WHIP ingest's resume) reaches the destination from one FFmpeg.
        for (let i = 0; dest && i < 200 && !(dest.report(Date.now() - 1000).chunks > 10); i++) await sleep(200);
        // The RobotStreamer passthrough (WHIP's ICE-connected start) reaches the fake RobotStreamer.
        for (let i = 0; i < 150 && !(rs.report(Date.now() - 1000).packets > 10); i++) await sleep(200);
        const robot = rs.report(Date.now() - 1000);
        assert.ok(robot.packets > 10 && robot.gap < 500 && robot.connections === 1 && robot.producers.length === 1,
            `the passthrough reaches RobotStreamer before the restart: ${JSON.stringify(robot)}\n${live.log().slice(-4000)}`);
        const was = await state();
        assert.equal(was.relay && was.relay.state, 'live');
        const restream = dest && { report: dest.report(Date.now() - 1000), pushers: dest.pushers(), sessions: was.restreams };
        if (dest) {
            assert.ok(restream.report.chunks > 10 && restream.report.gap < 500 && restream.report.connections === 1,
                `the restream reaches the destination before the restart: ${JSON.stringify(restream)}\n${live.log().slice(-4000)}`);
            assert.equal(restream.sessions.length, 1);
            assert.deepEqual(restream.pushers, [restream.sessions[0].pid], 'one FFmpeg, the session\'s');
        }
        assert.deepEqual({ ...was, stream: undefined, recording: undefined, restreams: undefined, relay: undefined, sessions: undefined }, { state: 'live', live: true, sfuReady: true, publishing: true, viewers: 1, stream: undefined, recording: undefined, restreams: undefined, relay: undefined, sessions: undefined });
        assert.equal(was.stream.rows, 1);

        // Step 4: a browser studio goes live and the site's player watches it.
        studioId = first.seeded.studio.streamId;
        await studioPage.goto(`${pageUrl}broadcast`, { maxMs: 5000 });
        await studioPage.evaluate('new Promise((r) => { const t = setInterval(() => { if (window.__player) { clearInterval(t); r(true); } }, 20); })', 10000);
        const studio = await studioPage.evaluate(`__studio(${JSON.stringify(origin)}, ${studioId}, ${JSON.stringify(first.seeded.studio.token)})`, 30000);
        const viewer = await studioPage.evaluate(`__player(${JSON.stringify(origin)}, ${studioId})`, 40000);
        await sleep(1500);
        const watching = await studioPage.evaluate('__breport(__now() - 1000)');
        assert.ok(watching.frames > 10 && watching.gap < 500, `the player plays the studio before the restart: ${JSON.stringify(watching)}\n${live.log().slice(-4000)}`);
        const studioWas = await studioState();
        assert.deepEqual({ live: studioWas.live, viewers: studioWas.viewers, broadcaster: studioWas.broadcaster, producers: studioWas.producers },
            { live: true, viewers: 1, broadcaster: true, producers: [studio.producerId] });

        const cutsBefore = await restartCuts();
        const results = [];
        for (const signal of plane ? ['SIGTERM', 'SIGKILL'] : ['SIGTERM']) {
            const t0 = await page.evaluate('__now()');
            const b0 = await studioPage.evaluate('__b.hold = true; __now()');
            const t0ms = Date.now();
            await stopLive(live, signal);
            // While Live is down the plane still runs the restream, and says so without the key.
            const heard = plane ? await askPlane(env) : null;
            await sleep(1000);   // Live is down
            live = startLive(env, `start after ${signal}`);
            lives.push(live);
            assert.equal((await live.ready).ready, true, live.log());
            // Before the pages are back, the new Live already knows the player watching the studio's stream (not 0 until
            // its page returns), and that a restart now would cut nothing.
            const known = { viewers: (await studioState()).viewers, cuts: await restartCuts() };
            // Before the pages are back: somebody else's socket asks for their transports, without their keys.
            const stranger = plane ? await strangerAsks(origin, studioId, [
                { type: 'sfu-viewer-resume', transportId: viewer.transportId, key: 'x'.repeat(32) },
                { type: 'sfu-viewer-resume', transportId: viewer.transportId },
                { type: 'sfu-viewer-resume', transportId: studio.transportId, key: await studioPage.evaluate('__b.studio.resume.key') },
            ]) : null;
            await studioPage.evaluate('__b.hold = false');
            await sleep(plane ? 2500 : 8000);
            results.push({ signal, known, report: await page.evaluate(`__report(${t0})`), recording: mediaFake.report(t0ms), state: await state(),
                broadcast: await studioPage.evaluate(`__breport(${b0})`), studio: await studioState(), stranger,
                dest: dest && { report: dest.report(t0ms), pushers: dest.pushers() }, rs: rs.report(t0ms), heard: heard && {
                    hasKey: heard.raw.includes(key), hasToken: heard.raw.includes(rsToken), hello: heard.hello,
                    relays: heard.list.filter((o) => o.t === 'relay').map((o) => ({ pid: o.pid, state: o.status && o.status.state })),
                    processes: heard.list.filter((o) => o.t === 'process').map((o) => ({ pid: o.pid, state: o.state, args: o.args })),
                } });
        }
        const deleteWhep = await fetch(new URL(whep, origin), { method: 'DELETE' });
        const deleteWhip = await fetch(new URL(whip, origin), { method: 'DELETE', headers: { Authorization: `Bearer ${first.seeded.ticket}` } });
        for (let i = 0; i < 20 && plane && mediaFake.report(0).stops < 1; i++) await sleep(100);
        for (let i = 0; dest && i < 80 && dest.pushers().length; i++) await sleep(100);
        for (let i = 0; i < 100 && rs.report(0).open; i++) await sleep(100);
        return { results, cutsBefore, was, restream, studio, viewer, studioWas, deleteWhep: deleteWhep.status, deleteWhip: deleteWhip.status, after: await state(), media: mediaFake.report(0),
            pushersAfterEnd: dest ? dest.pushers() : [], robot, rsAfterEnd: rs.report(0),
            keyIn: { plane: !!planeProc && planeProc.log().includes(key), live: lives.some((l) => l.log().includes(key)) },
            tokenIn: { plane: !!planeProc && planeProc.log().includes(rsToken), live: lives.some((l) => l.log().includes(rsToken)) } };
    } finally {
        mediaFake.close();
        if (dest) dest.close();
        await rs.close();
        await page.evaluate('__pub && __pub.close(); __view && __view.close()').catch(() => {});
        await page.close();
        await studioPage.evaluate('__b.hold = true; __b.studio.ws && __b.studio.ws.close(); __b.player.ws && __b.player.ws.close()').catch(() => {});
        await studioPage.close();
        await stopLive(live, 'SIGTERM');
        if (planeProc) await new Promise((resolve) => { planeProc.child.once('exit', resolve); planeProc.child.kill('SIGTERM'); });
    }
}

// The plane away, with processes (docs/media-plane.md). The switch is on and no plane was ever started: a WHIP stream
// (A) starts on Live's own worker, in the upper half of the RTP range, and is recorded; /api/ready is 200, degraded,
// `media_plane` away (not_running). The plane starts late: Live attaches, A stays on Live's worker with no gap in its
// picture or its recording, and the next stream (B) goes to the plane, in the lower half. The plane is killed in the
// middle: A never notices; B's publisher comes back with a new offer (as an encoder does after a restart of Live), is
// answered at once by Live's own worker, on the same stream row. One log line at each change, not one per try.
async function planeAwayScenario({ tmp, browser, pageUrl, vp8 }) {
    const port = await freePort();
    const mediaFake = await fakeMedia();
    const origin = `http://127.0.0.1:${port}`;
    const work = fs.mkdtempSync(path.join(tmp, 'away-'));
    const env = {
        ...process.env, PORT: String(port), DATA_DIR: path.join(work, 'data'), INDEXNOW_KEY: '',
        MEDIASOUP_LISTEN_IP: '127.0.0.1', MEDIASOUP_ANNOUNCED_IP: '127.0.0.1', MEDIASOUP_MIN_PORT: '46300', MEDIASOUP_MAX_PORT: '46399',
        MEDIA_URL: mediaFake.url, VOD_AUDIO_WAIT_MS: '500', OV_OAUTH_CLIENT_SECRET: '', OV_NETWORK_URL: 'http://127.0.0.1:9', OV_NETWORK_INTERNAL_URL: 'http://127.0.0.1:9',
        LIVE_MEDIA_PLANE: '1', LIVE_MEDIA_PLANE_SOCKET: path.join(work, 'plane.sock'), LIVE_MEDIA_PLANE_SECRET: crypto.randomBytes(32).toString('hex'), NODE_ENV: 'test',
    };
    const live = startLive({ ...env, SEED: '5', SEED_TWO: '1' }, 'away: first start');
    const pageA = await harness.openPage(browser, await browser.newContext());
    const pageB = await harness.openPage(browser, await browser.newContext());
    const ready = async () => { const r = await fetch(`${origin}/api/ready`); const b = await r.json(); return { http: r.status, degraded: b.degraded, sfu: b.checks.sfu.status, plane: { status: b.checks.media_plane.status, error: b.checks.media_plane.error, ...b.checks.media_plane.detail } }; };
    const state = async (id) => (await fetch(`${origin}/fixture/state/${id}`)).json();
    const rtpPort = async (page) => Number(/a=candidate:\S+ \d+ udp \d+ \S+ (\d+)/i.exec(await page.evaluate('__pub.remoteDescription.sdp'))[1]);
    // The recording of one VOD: packets and the longest time without one since t0.
    const vodReport = (id, t0) => {
        const at = (mediaFake.vods.get(id) || { at: [] }).at.filter((t) => t >= t0);
        let gap = at.length ? Date.now() - at[at.length - 1] : Infinity;
        for (let k = 1; k < at.length; k++) gap = Math.max(gap, at[k] - at[k - 1]);
        return { packets: at.length, gap };
    };
    let planeProc = null;
    try {
        const first = await live.ready;
        assert.equal(first.ready, true, live.log());
        const a = first.seeded, b = first.seeded.second;
        const out = { boot: await ready() };
        await pageA.goto(pageUrl, { maxMs: 5000 });
        const goA = await pageA.evaluate(`__go(${JSON.stringify(origin)}, ${JSON.stringify(a.agentId)}, ${JSON.stringify(a.ticket)}, ${vp8})`, 40000);
        await sleep(1500);
        out.aBefore = await pageA.evaluate('__report(__now() - 1000)');
        out.aPort = await rtpPort(pageA);
        for (let i = 0; i < 100 && vodReport(1, 0).packets < 60; i++) await sleep(200);
        out.recBefore = vodReport(1, Date.now() - 1000);
        out.withA = await ready();
        out.aWas = await state(a.agentId);

        // The plane starts late.
        const t0 = await pageA.evaluate('__now()'), t0ms = Date.now();
        planeProc = await startPlane(env);
        for (let i = 0; i < 60 && !(await ready()).plane.attached; i++) await sleep(100);
        out.attached = await ready();
        await pageB.goto(pageUrl, { maxMs: 5000 });
        await pageB.evaluate(`__go(${JSON.stringify(origin)}, ${JSON.stringify(b.agentId)}, ${JSON.stringify(b.ticket)}, ${vp8})`, 40000);
        await sleep(1500);
        out.bBefore = await pageB.evaluate('__report(__now() - 1000)');
        out.bPort = await rtpPort(pageB);
        out.both = await ready();
        out.bWas = await state(b.agentId);
        out.aAcrossAttach = await pageA.evaluate(`__report(${t0})`);
        out.recAcrossAttach = vodReport(1, t0ms);

        // The plane is killed in the middle, with B on it.
        const t1 = await pageA.evaluate('__now()'), t1ms = Date.now();
        await new Promise((resolve) => { planeProc.child.once('exit', resolve); planeProc.child.kill('SIGKILL'); });
        planeProc = null;
        await sleep(300);
        out.lost = await ready();
        out.bLost = await state(b.agentId);
        await pageB.evaluate('__pub.close(); __view.close()');
        const back = Date.now();
        const goB = await pageB.evaluate(`__go(${JSON.stringify(origin)}, ${JSON.stringify(b.agentId)}, ${JSON.stringify(b.ticket)}, ${vp8})`, 40000);
        out.bBackMs = Date.now() - back;
        await sleep(1500);
        out.bAfter = await pageB.evaluate('__report(__now() - 1000)');
        out.bPort2 = await rtpPort(pageB);
        out.bNow = await state(b.agentId);
        await sleep(3000);   // more of the plane asked again every 2 s
        // B's recording: Media gets its RTP again from Live's own worker (any VOD but A's).
        out.recB = [...mediaFake.vods.keys()].filter((id) => id !== 1).map((id) => vodReport(id, back + 1500)).reduce((x, y) => (y.packets > x.packets ? y : x), { packets: 0 });
        out.aAcrossKill = await pageA.evaluate(`__report(${t1})`);
        out.recAcrossKill = vodReport(1, t1ms);
        out.after = await ready();
        out.aNow = await state(a.agentId);
        const del = (go, ticket) => fetch(new URL(go.whip, origin), { method: 'DELETE', headers: { Authorization: `Bearer ${ticket}` } }).then((r) => r.status);
        out.deleteA = await del(goA, a.ticket);
        out.deleteB = await del(goB, b.ticket);
        out.log = live.log();
        return out;
    } finally {
        mediaFake.close();
        for (const page of [pageA, pageB]) {
            await page.evaluate('window.__pub && __pub.close(); window.__view && __view.close()').catch(() => {});
            await page.close();
        }
        await stopLive(live, 'SIGTERM');
        if (planeProc) await new Promise((resolve) => { planeProc.child.once('exit', resolve); planeProc.child.kill('SIGTERM'); });
    }
}

// LIVE_MEDIA_PLANE=drain with processes (docs/media-plane.md, The way back): a WHIP stream (A) on the plane; Live is
// restarted with drain. A is carried on by the plane with no gap, a new stream (B) starts on Live's own worker, and
// /api/ready says drain with { plane: 1, live: 1 }. A ends: { plane: 0, live: 1 }, so the plane can be stopped; it is,
// and B goes on without a gap.
async function drainScenario({ tmp, browser, pageUrl, vp8 }) {
    const port = await freePort();
    const mediaFake = await fakeMedia();
    const origin = `http://127.0.0.1:${port}`;
    const work = fs.mkdtempSync(path.join(tmp, 'drain-'));
    const env = {
        ...process.env, PORT: String(port), DATA_DIR: path.join(work, 'data'), INDEXNOW_KEY: '',
        MEDIASOUP_LISTEN_IP: '127.0.0.1', MEDIASOUP_ANNOUNCED_IP: '127.0.0.1', MEDIASOUP_MIN_PORT: '46300', MEDIASOUP_MAX_PORT: '46399',
        MEDIA_URL: mediaFake.url, VOD_AUDIO_WAIT_MS: '500', OV_OAUTH_CLIENT_SECRET: '', OV_NETWORK_URL: 'http://127.0.0.1:9', OV_NETWORK_INTERNAL_URL: 'http://127.0.0.1:9',
        LIVE_MEDIA_PLANE: '1', LIVE_MEDIA_PLANE_SOCKET: path.join(work, 'plane.sock'), LIVE_MEDIA_PLANE_SECRET: crypto.randomBytes(32).toString('hex'), NODE_ENV: 'test',
    };
    let planeProc = await startPlane(env);
    let live = startLive({ ...env, SEED: '5', SEED_TWO: '1' }, 'drain: first start');
    const pageA = await harness.openPage(browser, await browser.newContext());
    const pageB = await harness.openPage(browser, await browser.newContext());
    const ready = async () => { const b = await (await fetch(`${origin}/api/ready`)).json(); return { sfu: b.checks.sfu.status, plane: { status: b.checks.media_plane.status, ...b.checks.media_plane.detail } }; };
    const rtpPort = async (page) => Number(/a=candidate:\S+ \d+ udp \d+ \S+ (\d+)/i.exec(await page.evaluate('__pub.remoteDescription.sdp'))[1]);
    const del = (go, ticket) => fetch(new URL(go.whip, origin), { method: 'DELETE', headers: { Authorization: `Bearer ${ticket}` } }).then((r) => r.status);
    try {
        const first = await live.ready;
        assert.equal(first.ready, true, live.log());
        const a = first.seeded, b = first.seeded.second;
        const out = {};
        await pageA.goto(pageUrl, { maxMs: 5000 });
        const goA = await pageA.evaluate(`__go(${JSON.stringify(origin)}, ${JSON.stringify(a.agentId)}, ${JSON.stringify(a.ticket)}, ${vp8})`, 40000);
        await sleep(1500);
        out.aPort = await rtpPort(pageA);
        out.on = await ready();

        // Live restarted with drain.
        const t0 = await pageA.evaluate('__now()');
        await stopLive(live, 'SIGTERM');
        live = startLive({ ...env, LIVE_MEDIA_PLANE: 'drain' }, 'drain: start with drain');
        assert.equal((await live.ready).ready, true, live.log());
        out.drain = await ready();
        await pageB.goto(pageUrl, { maxMs: 5000 });
        const goB = await pageB.evaluate(`__go(${JSON.stringify(origin)}, ${JSON.stringify(b.agentId)}, ${JSON.stringify(b.ticket)}, ${vp8})`, 40000);
        await sleep(1500);
        out.bPort = await rtpPort(pageB);
        out.bBefore = await pageB.evaluate('__report(__now() - 1000)');
        out.both = await ready();
        out.aAcross = await pageA.evaluate(`__report(${t0})`);

        // A ends: nothing is left on the plane, which is then stopped. B goes on.
        out.deleteA = await del(goA, a.ticket);
        await sleep(500);
        out.aEnded = await ready();
        const t1 = await pageB.evaluate('__now()');
        await new Promise((resolve) => { planeProc.child.once('exit', resolve); planeProc.child.kill('SIGTERM'); });
        planeProc = null;
        await sleep(2000);
        out.bAcross = await pageB.evaluate(`__report(${t1})`);
        out.after = await ready();
        out.deleteB = await del(goB, b.ticket);
        out.log = live.log();
        return out;
    } finally {
        mediaFake.close();
        for (const page of [pageA, pageB]) {
            await page.evaluate('window.__pub && __pub.close(); window.__view && __view.close()').catch(() => {});
            await page.close();
        }
        await stopLive(live, 'SIGTERM');
        if (planeProc) await new Promise((resolve) => { planeProc.child.once('exit', resolve); planeProc.child.kill('SIGTERM'); });
    }
}

// Step 5 with processes: a WHIP stream with a picture and a tone, its speech capture started, a thumbnail and an AI
// frame taken. Then ten Live restarts (SIGTERM and SIGKILL in turn). While each Live is down the plane holds the same
// number of consumers and processes, and this machine runs the same number of ffmpeg, as after none; the speech
// capture is the same ffmpeg throughout and its segments keep coming; after each start a thumbnail and an AI frame are
// taken again within 10 s, and the capture is this Live's again (the timeline's tick starts no second one).
const ffmpegsIn = (dir) => fs.readdirSync('/proc').filter((d) => /^\d+$/.test(d)).filter((pid) => {
    try { return fs.readFileSync(`/proc/${pid}/comm`, 'utf8').trim() === 'ffmpeg' && fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').includes(dir); } catch { return false; }
}).length;

async function stillsScenario({ tmp, browser, pageUrl, vp8, restarts = 10 }) {
    const port = await freePort();
    const mediaFake = await fakeMedia();
    const origin = `http://127.0.0.1:${port}`;
    const work = fs.mkdtempSync(path.join(tmp, 'stills-'));
    fs.mkdirSync(path.join(work, 'tmp'));
    const env = {
        ...process.env, PORT: String(port), DATA_DIR: path.join(work, 'data'), TMPDIR: path.join(work, 'tmp'), INDEXNOW_KEY: '',
        MEDIASOUP_LISTEN_IP: '127.0.0.1', MEDIASOUP_ANNOUNCED_IP: '127.0.0.1', MEDIASOUP_MIN_PORT: '46200', MEDIASOUP_MAX_PORT: '46299',
        MEDIA_URL: mediaFake.url, VOD_AUDIO_WAIT_MS: '500', OV_OAUTH_CLIENT_SECRET: '', OV_NETWORK_URL: 'http://127.0.0.1:9', OV_NETWORK_INTERNAL_URL: 'http://127.0.0.1:9',
        AI_HEAR_SEGMENT_SEC: '5', LIVE_MEDIA_PLANE: '1', LIVE_MEDIA_PLANE_SOCKET: path.join(work, 'plane.sock'),
        LIVE_MEDIA_PLANE_SECRET: crypto.randomBytes(32).toString('hex'),
    };
    const planeProc = await startPlane(env);
    let live = startLive({ ...env, SEED: '3' }, 'stills: first start');
    const page = await harness.openPage(browser, await browser.newContext());
    const post = async (what, id) => (await fetch(`${origin}/fixture/${what}/${id}`, { method: 'POST' })).json();
    const held = async () => {
        const { list } = await askPlane(env);
        return { consumers: list.filter((o) => o.t === 'consumer').length, processes: list.filter((o) => o.t === 'process').map((o) => `${o.pid} ${o.state}`),
            ffmpeg: ffmpegsIn(work) };
    };
    try {
        const first = await live.ready;
        assert.equal(first.ready, true, live.log());
        const agentId = first.seeded.agentId;
        await page.goto(pageUrl, { maxMs: 5000 });
        await page.evaluate(`__go(${JSON.stringify(origin)}, ${JSON.stringify(agentId)}, ${JSON.stringify(first.seeded.ticket)}, ${vp8}, true)`, 40000);
        const speech = await post('speech', agentId);
        assert.ok(speech.capturing && !speech.was, `the speech capture starts: ${JSON.stringify(speech)}\n${live.log().slice(-3000)}`);
        const segments = () => (fs.existsSync(speech.spool) ? fs.readdirSync(speech.spool).filter((n) => /^seg-\d{6}\.wav$/.test(n)).sort() : []);
        for (let i = 0; i < 100 && segments().length < 1; i++) await sleep(100);
        const t0 = Date.now(), firstSegments = segments();
        const stills = await post('stills', agentId);
        assert.deepEqual(stills, { thumb: true, frame: true }, `a thumbnail and an AI frame before any restart\n${live.log().slice(-3000)}`);
        const rows = [];
        for (let n = 0; n <= restarts; n++) {
            await stopLive(live, n % 2 ? 'SIGKILL' : 'SIGTERM');
            rows.push(await held());
            if (n === restarts) break;
            await sleep(500);
            live = startLive(env, `stills: start ${n + 1}`);
            assert.equal((await live.ready).ready, true, live.log());
            const readyAt = Date.now();
            const tick = await post('speech', agentId);
            let again = await post('stills', agentId);
            for (let k = 0; k < 3 && !(again.thumb && again.frame) && Date.now() - readyAt < 10000; k++) again = await post('stills', agentId);
            rows[n].back = { ms: Date.now() - readyAt, ...again, tick };
        }
        const spoolNow = segments();
        return { rows, firstSegments, spoolNow, seconds: (Date.now() - t0) / 1000, log: live.log() };
    } finally {
        mediaFake.close();
        await page.evaluate('__pub && __pub.close(); __view && __view.close()').catch(() => {});
        await page.close();
        await stopLive(live, 'SIGTERM');
        await new Promise((resolve) => { planeProc.child.once('exit', resolve); planeProc.child.kill('SIGTERM'); });
    }
}

(async () => {
    await recorderUnderThePlane();
    await restreamsUnderThePlane();
    await broadcastUnderThePlane();
    await stillsUnderThePlane();
    await restreamReviewFixes();
    await relaysUnderThePlane();
    await relayReviewFixes();
    await fallbackWithoutProcesses();
    if (process.env.OV_SKIP_BROWSER === '1' || !harness.findChrome()) return console.log('media-plane-restart: skipped (no Chrome)');
    if (!fs.existsSync(mediasoup.workerBin)) return console.log('media-plane-restart: skipped (no mediasoup worker)');
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-plane-'));
    const server = await servePages();
    const pageUrl = server.url;
    let browser;
    try {
        browser = await harness.launch({ tmpDir: tmp, args: ['--allow-loopback-in-peer-connection', '--disable-features=WebRtcHideLocalIpsWithMdns', '--autoplay-policy=no-user-gesture-required'] });

        // The payload type a Live router gives VP8 (what the WHEP answer will carry).
        const worker = await mediasoup.createWorker({ logLevel: 'error' });
        const router = await worker.createRouter({ mediaCodecs: require('../server/config').mediasoup.mediaCodecs });
        const vp8 = router.rtpCapabilities.codecs.find((c) => c.mimeType === 'video/VP8').preferredPayloadType;
        worker.close();

        const ffmpeg = spawnSync('ffmpeg', ['-hide_banner', '-version'], { stdio: 'ignore' }).status === 0;
        if (!ffmpeg) console.log('media-plane-restart: restreams skipped (no ffmpeg)');
        const on = await scenario({ plane: true, tmp, browser, pageUrl, seed: 1, vp8, ffmpeg });
        for (const { signal, report, recording, state } of on.results) {
            assert.equal(report.pub, 'connected', `${signal}: the publisher's connection stays up: ${JSON.stringify(report)}`);
            assert.deepEqual(report.states.pub.map(([, s]) => s).filter((s) => s !== 'connecting' && s !== 'connected'), [], `${signal}: the publisher never left 'connected'`);
            assert.equal(report.view, 'connected', `${signal}: ${JSON.stringify(report)}`);
            assert.ok(report.frames > 60, `${signal}: frames keep being decoded: ${JSON.stringify(report)}`);
            assert.ok(report.gap <= 500, `${signal}: no gap over 500 ms in the picture: ${JSON.stringify(report)}`);
            assert.deepEqual({ ...state, stream: undefined, recording: undefined, restreams: undefined, relay: undefined, sessions: undefined }, { state: 'live', live: true, sfuReady: true, publishing: true, viewers: 1, stream: undefined, recording: undefined, restreams: undefined, relay: undefined, sessions: undefined }, `${signal}: the stream's state comes back`);
            assert.deepEqual(state.stream, on.was.stream, `${signal}: the stream keeps its row, number and start time (no new stream, no second go-live)`);
            assert.ok(recording.packets > 100 && recording.gap <= 500, `${signal}: the recording reaches Media with no gap over 500 ms: ${JSON.stringify(recording)}`);
            assert.equal(recording.vods, 1, `${signal}: no second VOD`);
            assert.equal(recording.stops, 0, `${signal}: the recording is not finished by the restart`);
            assert.equal(state.recording, on.was.recording, `${signal}: the restarted Live carries the same recording on`);
            console.log(`media-plane-restart: on, Live ${signal} + start: ${report.frames} frames, longest gap ${report.gap} ms, publisher ${report.pub}; recording ${recording.packets} packets, longest gap ${recording.gap} ms`);
            const { rs, heard: seen } = on.results.find((r) => r.signal === signal);
            const relayPid = on.results[0].heard.relays[0] && on.results[0].heard.relays[0].pid;
            assert.equal(state.relay && state.relay.state, 'live', `${signal}: the restarted Live carries the RobotStreamer passthrough on, live`);
            assert.deepEqual(seen.relays, [{ pid: relayPid, state: 'live' }], `${signal}: while Live is down the plane runs exactly one relay, the same process, live`);
            assert.ok(rs.packets > 60 && rs.gap <= 500, `${signal}: RobotStreamer gets the video with no gap over 500 ms: ${JSON.stringify(rs)}`);
            assert.deepEqual([rs.connections, rs.open, rs.producers], [1, 1, on.robot.producers], `${signal}: the same socket and producer on RobotStreamer: one relay, no restart`);
            assert.ok(seen.hello.can.includes('rs-relay'), `${signal}: the plane says it runs the passthrough`);
            assert.equal(seen.hasToken, false, `${signal}: the token is not in the plane's hello, list or events`);
            console.log(`media-plane-restart: on, Live ${signal} + start: RobotStreamer relay ${relayPid} carried on, ${rs.packets} packets, longest gap ${rs.gap} ms`);
            if (!on.restream) continue;
            const { dest, heard } = on.results.find((r) => r.signal === signal);
            const pid = on.restream.sessions[0].pid;
            assert.deepEqual(state.restreams.map((r) => [r.pid, r.status]), [[pid, 'live']], `${signal}: the restarted Live carries the same FFmpeg on, live`);
            assert.deepEqual(dest.pushers, [pid], `${signal}: exactly one FFmpeg for the destination, the same process`);
            assert.equal(dest.report.connections, 1, `${signal}: the destination never saw a second publisher`);
            assert.ok(dest.report.chunks > 30 && dest.report.gap <= 500, `${signal}: the restream reaches the destination with no gap over 500 ms: ${JSON.stringify(dest.report)}`);
            assert.ok(heard.hello.can.includes('restream'), `${signal}: the plane says it runs restreams`);
            assert.deepEqual(heard.processes, [{ pid, state: 'sending', args: undefined }], `${signal}: while Live is down the plane lists the FFmpeg, sending, without its arguments`);
            assert.equal(heard.hasKey, false, `${signal}: the key is not in the plane's hello or list`);
            console.log(`media-plane-restart: on, Live ${signal} + start: restream FFmpeg ${pid} carried on, ${dest.report.chunks} chunks, longest gap ${dest.report.gap} ms`);
        }
        assert.deepEqual([on.rsAfterEnd.open, on.rsAfterEnd.producers], [0, []], 'the stream ended: its relay is stopped and RobotStreamer\'s socket closed');
        assert.deepEqual(on.tokenIn, { plane: false, live: false }, 'the RobotStreamer token is in no log line of the plane or of Live');
        if (on.restream) {
            assert.deepEqual(on.pushersAfterEnd, [], 'the stream ended: its FFmpeg is stopped in the plane');
            assert.deepEqual(on.keyIn, { plane: false, live: false }, 'the stream key is in no log line of the plane or of Live');
        }
        // Step 4: the browser studio and the site's player.
        assert.ok(on.studio.resumable && on.viewer.resumable, 'on a plane that knows them, the studio and the player each get a key');
        assert.equal(on.cutsBefore, 0, 'both streams send into the plane: restart_cuts is 0, a deploy need not wait');
        on.results.forEach(({ signal, broadcast: b, studio, stranger, known }, n) => {
            const seen = JSON.stringify(b);
            assert.deepEqual(known, { viewers: 1, cuts: 0 }, `${signal}: before its page is back the player still counts as watching, and a restart still cuts nothing`);
            assert.deepEqual(stranger.map((a) => a.ok), [false, false, false], `${signal}: a wrong key, no key or the studio's key on a viewer socket gets nothing`);
            assert.ok(stranger.every((a) => a.consumers === undefined), `${signal}: and learns nothing`);
            assert.deepEqual(b.answers, { studio: Array(n + 1).fill(true), player: Array(n + 1).fill(true) }, `${signal}: the studio and the player took their transports back: ${seen}`);
            assert.ok(b.frames > 60 && b.gap <= 500, `${signal}: the player's decoded frames go on with no gap over 500 ms: ${seen}`);
            assert.ok(b.sent > 60 && b.sentGap <= 500, `${signal}: the studio's frames go on with no gap over 500 ms: ${seen}`);
            assert.equal(b.studio, 'connected', `${signal}: ${seen}`);
            assert.deepEqual(b.studioStates.filter((st) => st !== 'connecting' && st !== 'connected'), [], `${signal}: the studio's connection never left 'connected'`);
            assert.equal(b.player, 'connected', `${signal}: ${seen}`);
            assert.equal(b.producerId, on.studio.producerId, `${signal}: the same producer`);
            assert.equal(b.consumerId, on.viewer.consumerId, `${signal}: the same consumer`);
            assert.deepEqual(studio, on.studioWas, `${signal}: the stream keeps its number, start time and one row, its producer and one viewer`);
            console.log(`media-plane-restart: on, Live ${signal} + start: studio and player taken back, ${b.frames} frames, longest gap ${b.gap} ms (studio sent ${b.sent}, longest gap ${b.sentGap} ms); viewers ${studio.viewers}`);
        });
        assert.equal(on.media.vods, 1, 'one VOD for the whole stream');
        assert.equal(on.media.stops, 1, 'the recording is finished once, when the stream ends');
        assert.equal(on.deleteWhep, 200, 'the viewer\'s DELETE reaches its session after the restarts');
        assert.equal(on.deleteWhip, 200, 'the publisher\'s DELETE reaches its session after the restarts');
        assert.equal(on.after.state, 'ended');

        if (ffmpeg) {
            const st = await stillsScenario({ tmp, browser, pageUrl, vp8 });
            const [none] = st.rows;
            const seen = JSON.stringify(st.rows);
            assert.equal(none.processes.length, 1, `the plane runs the speech capture's ffmpeg: ${seen}`);
            st.rows.forEach((row, n) => {
                assert.equal(row.consumers, none.consumers, `after ${n} restart(s): as many consumers in the plane as after none: ${seen}`);
                assert.deepEqual(row.processes, none.processes, `after ${n} restart(s): the same speech capture ffmpeg, running: ${seen}`);
                assert.equal(row.ffmpeg, none.ffmpeg, `after ${n} restart(s): as many ffmpeg on this machine as after none: ${seen}`);
                if (!row.back) return;
                assert.ok(row.back.thumb && row.back.frame && row.back.ms <= 10000, `restart ${n + 1}: a thumbnail and an AI frame again within 10 s: ${seen}`);
                assert.deepEqual(row.back.tick, { was: true, capturing: true, spool: row.back.tick.spool }, `restart ${n + 1}: the capture is this Live's again, none started beside it`);
            });
            // Segments of 5 s, numbered on without a hole, as many as the time says: the capture never stopped.
            const numbers = st.spoolNow.map((f) => Number(f.slice(4, 10)));
            assert.deepEqual(numbers, numbers.map((_, k) => numbers[0] + k), `no segment missing: ${st.spoolNow.join(' ')}`);
            const made = numbers[numbers.length - 1] - Number(st.firstSegments[0].slice(4, 10));
            assert.ok(made >= Math.floor(st.seconds / 5) - 2, `speech segments kept coming through ${st.rows.length - 1} restarts: ${made} in ${st.seconds} s`);
            const longest = Math.max(...st.rows.filter((r) => r.back).map((r) => r.back.ms));
            console.log(`media-plane-restart: on, ${st.rows.length - 1} Live restarts: ${none.consumers} consumers and ${none.ffmpeg} ffmpeg each time, one speech capture (${made} segments in ${Math.round(st.seconds)} s), thumbnail and AI frame back within ${longest} ms`);
        }

        // The plane away: never started, started late, killed in the middle (docs/media-plane.md).
        const away = await planeAwayScenario({ tmp, browser, pageUrl, vp8 });
        const seenAway = JSON.stringify({ ...away, log: undefined });
        const upper = (p) => p >= 46350 && p <= 46399, lower = (p) => p >= 46300 && p <= 46349;
        assert.deepEqual([away.boot.http, away.boot.sfu, away.boot.plane.status, away.boot.plane.error, away.boot.plane.attached, away.boot.plane.streams],
            [200, 'ok', 'fail', 'away: not_running', false, { plane: 0, live: 0 }], `no plane: degraded, never down, and the SFU is up: ${seenAway}`);
        assert.ok(away.boot.degraded.includes('media_plane'));
        assert.ok(away.aBefore.frames > 10 && away.aBefore.gap < 500, `no plane: the stream plays on Live's own worker: ${seenAway}`);
        assert.ok(upper(away.aPort), `Live's own worker takes the upper half of the RTP range: ${away.aPort}`);
        assert.ok(away.recBefore.packets > 10 && away.recBefore.gap < 500, `no plane: the stream is recorded: ${seenAway}`);
        assert.deepEqual(away.withA.plane.streams, { plane: 0, live: 1 });
        assert.deepEqual([away.attached.plane.status, away.attached.plane.attached, away.attached.plane.streams], ['ok', true, { plane: 0, live: 1 }], `the plane started late is attached: ${seenAway}`);
        assert.ok(Date.parse(away.attached.plane.since) && !away.attached.degraded.includes('media_plane'));
        assert.ok(lower(away.bPort), `a stream begun after the attach is on the plane, in the lower half: ${away.bPort}`);
        assert.ok(away.bBefore.frames > 10 && away.bBefore.gap < 500, `B plays on the plane: ${seenAway}`);
        assert.deepEqual(away.both.plane.streams, { plane: 1, live: 1 }, 'each worker holds its stream');
        assert.equal(away.aAcrossAttach.pub, 'connected');
        assert.ok(away.aAcrossAttach.frames > 60 && away.aAcrossAttach.gap <= 500, `A goes on through the plane's arrival with no gap: ${seenAway}`);
        assert.ok(away.recAcrossAttach.packets > 60 && away.recAcrossAttach.gap <= 500, `A's recording goes on through the plane's arrival with no gap: ${seenAway}`);
        assert.deepEqual([away.lost.http, away.lost.sfu, away.lost.plane.attached, away.lost.plane.streams], [200, 'ok', false, { plane: 0, live: 1 }], `the plane killed: degraded, never down: ${seenAway}`);
        assert.match(away.lost.plane.error, /^away: (lost|not_running)$/);
        assert.deepEqual([away.bLost.live, away.bLost.publishing], [true, false], 'the plane\'s stream stays live while its publisher comes back');
        assert.ok(away.bBackMs < 10000, `B's publisher is answered at once by Live's own worker: ${away.bBackMs} ms`);
        assert.ok(upper(away.bPort2), `B is back on Live's own worker: ${away.bPort2}`);
        assert.ok(away.bAfter.frames > 10 && away.bAfter.gap < 500, `B plays again: ${seenAway}`);
        assert.deepEqual([away.bNow.live, away.bNow.publishing, away.bNow.stream], [true, true, away.bWas.stream], 'B keeps its stream row, number and start time');
        assert.ok(away.recB.packets > 30, `B's recording reaches Media again from Live's own worker: ${seenAway}`);
        assert.equal(away.aAcrossKill.pub, 'connected');
        assert.ok(away.aAcrossKill.frames > 60 && away.aAcrossKill.gap <= 500, `A never notices the plane die: ${seenAway}`);
        assert.ok(away.recAcrossKill.packets > 60 && away.recAcrossKill.gap <= 500, `A's recording never notices either: ${seenAway}`);
        assert.deepEqual(away.after.plane.streams, { plane: 0, live: 2 });
        assert.deepEqual(away.aNow.stream, away.aWas.stream, 'A keeps its row through it all');
        assert.deepEqual([away.deleteA, away.deleteB], [200, 200], 'both publishers\' DELETEs reach their sessions');
        const awayLines = away.log.split('\n').filter((l) => /media plane away/.test(l));
        assert.equal(awayLines.length, 2, `one log line at each change, not one per try:\n${awayLines.join('\n')}`);
        assert.match(awayLines[0], /away \(not_running\)/);
        assert.match(awayLines[1], /away \(lost\)/);
        assert.match(away.log, /media plane attached .*1 stay on Live's own worker until they end/);
        console.log(`media-plane-restart: plane away: A on Live's own worker (port ${away.aPort}) through the plane's late start (longest gap ${away.aAcrossAttach.gap} ms, recording ${away.recAcrossAttach.gap} ms) and its kill (${away.aAcrossKill.gap} ms); B on the plane (port ${away.bPort}), back on Live's worker (port ${away.bPort2}) ${away.bBackMs} ms after a new offer`);

        // The way back while streams run: Live restarted with drain.
        const drain = await drainScenario({ tmp, browser, pageUrl, vp8 });
        const seenDrain = JSON.stringify({ ...drain, log: undefined });
        assert.ok(lower(drain.aPort), `A is on the plane: ${seenDrain}`);
        assert.deepEqual([drain.on.plane.switch, drain.on.plane.streams], ['on', { plane: 1, live: 0 }], seenDrain);
        assert.deepEqual([drain.drain.plane.switch, drain.drain.plane.attached, drain.drain.plane.streams], ['drain', true, { plane: 1, live: 0 }],
            `Live restarted with drain attaches and keeps the plane's stream: ${seenDrain}`);
        assert.equal(drain.aAcross.pub, 'connected');
        assert.ok(drain.aAcross.frames > 60 && drain.aAcross.gap <= 500, `A goes on through the restart with drain, no gap: ${seenDrain}`);
        assert.ok(upper(drain.bPort), `draining, a new stream starts on Live's own worker: ${seenDrain}`);
        assert.ok(drain.bBefore.frames > 10 && drain.bBefore.gap < 500, `B plays on Live's own worker: ${seenDrain}`);
        assert.deepEqual(drain.both.plane.streams, { plane: 1, live: 1 }, seenDrain);
        assert.equal(drain.deleteA, 200);
        assert.deepEqual(drain.aEnded.plane.streams, { plane: 0, live: 1 }, `A ended: nothing left on the plane, it can be stopped: ${seenDrain}`);
        assert.equal(drain.bAcross.pub, 'connected');
        assert.ok(drain.bAcross.frames > 30 && drain.bAcross.gap <= 500, `the plane stopped: B goes on with no gap: ${seenDrain}`);
        assert.deepEqual([drain.after.sfu, drain.after.plane.switch, drain.after.plane.attached, drain.after.plane.streams], ['ok', 'drain', false, { plane: 0, live: 1 }], seenDrain);
        assert.equal(drain.deleteB, 200);
        assert.match(drain.log, /media plane attached .*new streams go to Live's own worker \(draining\)/);
        console.log(`media-plane-restart: drain: A carried on by the plane through Live's restart with drain (longest gap ${drain.aAcross.gap} ms); B on Live's own worker (port ${drain.bPort}); A ended, the plane stopped, B went on (longest gap ${drain.bAcross.gap} ms)`);

        const off = await scenario({ plane: false, tmp, browser, pageUrl, seed: 2, vp8, ffmpeg });
        const [{ report, recording, dest, rs }] = off.results;
        assert.ok(rs.gap > 500, `switch off: RobotStreamer loses the video, as today: ${JSON.stringify(rs)}`);
        assert.ok(report.gap > 500, `switch off: the picture stops, as today: ${JSON.stringify(report)}`);
        if (off.restream) {
            assert.ok(dest.report.gap > 500, `switch off: the restream stops, as today: ${JSON.stringify(dest.report)}`);
            assert.ok(!dest.pushers.includes(off.restream.sessions[0].pid), 'switch off: its FFmpeg ended with Live, as today');
        }
        assert.ok(recording.gap > 500, `switch off: the recording stops, as today: ${JSON.stringify(recording)}`);
        assert.notEqual(report.pub, 'connected', `switch off: the publisher loses its connection, as today: ${JSON.stringify(report)}`);
        assert.equal(off.deleteWhip, 404, 'switch off: the restarted Live has no session for the publisher');
        const [{ broadcast: offB }] = off.results;
        assert.ok(!off.studio.resumable && !off.viewer.resumable, 'switch off: no key is given to the studio or the player');
        assert.ok(offB.gap > 500, `switch off: the player's picture stops, as today: ${JSON.stringify(offB)}`);
        assert.deepEqual(offB.answers, { studio: [], player: [] }, 'switch off: nothing is asked back');
        assert.ok(off.cutsBefore >= 2, `switch off: a restart cuts both streams, restart_cuts says so: ${off.cutsBefore}`);
        console.log(`media-plane-restart: off, Live SIGTERM + start: longest gap ${report.gap} ms, publisher ${report.pub} (today's behaviour)`);
    } finally {
        if (browser) await browser.close();
        server.close();
        fs.rmSync(tmp, { recursive: true, force: true });
    }
})().catch((err) => { console.error(err); process.exitCode = 1; });
