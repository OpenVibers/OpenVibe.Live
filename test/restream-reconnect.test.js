/**
 * A studio reconnect on a WebRTC stream: what a restream does when the room's producers change under it.
 *
 * Production, the 48 h to 2026-12-17: 75 restarts were caused by the source (51 by a video producer going away, 24
 * by an audio producer appearing) and every one waited 5 s or 7.5 s — 10 s when the rapid-crash rule doubled it —
 * although nothing was wrong with the destination. A reconnect also leaves the old producers open on a dead
 * transport, so "the newest producer open" was the wrong one about half the time: stream 3400 ran on producers
 * that sent nothing ("No response from the ingest within 20s", exit 0, idle, and never came back while the stream
 * was live), and streams 3407 and 3408 kept the old producer after the broadcaster came back.
 *
 *   node test/restream-reconnect.test.js
 */
'use strict';
const assert = require('assert');
const path = require('path');
const fs = require('fs');
const { EventEmitter } = require('events');
const childProcess = require('child_process');

process.env.NODE_ENV = 'test';
const quiet = console.log;
const logs = [];
console.log = (...a) => logs.push(a.join(' '));
console.warn = (...a) => logs.push(a.join(' '));
console.error = (...a) => logs.push(a.join(' '));

// ── A fake ffmpeg: killing it closes it on the next tick with code 0, as the real one does on SIGTERM ──
const spawned = [];
childProcess.spawn = (bin, args) => {
    const proc = new EventEmitter();
    proc.stdout = new EventEmitter(); proc.stdout.destroy = () => {};
    proc.stderr = new EventEmitter(); proc.stderr.destroy = () => {};
    proc.stdin = { end() {}, destroy() {} };
    proc.args = args;
    proc.killed = false;
    proc.exitCode = null;              // as on a real ChildProcess: null until it has exited
    proc.signalCode = null;
    proc.on('close', (code) => { if (code !== null && code !== undefined) proc.exitCode = code; else proc.signalCode = 'SIGTERM'; });
    proc.kill = () => { if (!proc.killed) { proc.killed = true; setImmediate(() => proc.emit('close', 0)); } return true; };
    spawned.push(proc);
    return proc;
};

// Every SDP file this test makes the manager write, to prove at the end that none of them was left behind.
const sdpWritten = [];
const realWriteFileSync = fs.writeFileSync;
fs.writeFileSync = (file, data, enc) => {
    if (String(file).includes('openvibe-restream-')) sdpWritten.push(String(file));
    return realWriteFileSync(file, data, enc);
};

// ── A fake SFU: one room whose producers send `rate` bytes between two readings ──
const sfu = new EventEmitter();
sfu.ready = true;
const room = { producers: new Map() };
const openConsumers = new Map();          // transportId → consumer
const closedTransports = [];
let consumerGate = null;                  // { kind, promise }: that kind's consumer waits for it (a stop landing mid-start)
let gateRelease = null;                    // releases the hold above, so a failed check never leaves a start stuck
function addProducer(id, kind, { rate = 1000, paused = false, iceState = 'connected' } = {}) {
    room.producers.set(id, { kind, rate, paused, iceState, bytes: 0 });
    return room.producers.get(id);
}
sfu.hasProducers = () => room.producers.size > 0;
sfu.producerBytesById = async (roomId, kind) => {
    const out = new Map();
    for (const [id, p] of room.producers) {
        if (p.kind !== kind) continue;
        p.bytes += p.rate;                // what arrived since the last reading
        out.set(id, { kind, bytes: p.bytes, paused: p.paused, iceState: p.iceState, dtlsState: 'connected' });
    }
    return out;
};
sfu.findProducerByKind = (roomId, kind) => {
    // The real rule: the newest producer whose transport ICE is up, else the newest one.
    let newest = null, healthy = null;
    for (const [id, p] of room.producers) {
        if (p.kind !== kind) continue;
        newest = { id, peerId: 'broadcaster' };
        if (p.iceState === 'connected' || p.iceState === 'completed') healthy = { id, peerId: 'broadcaster' };
    }
    return healthy || newest;
};
sfu.createPlainConsumer = async (roomId, producerId, ip, rtpPort) => {
    const p = room.producers.get(producerId);
    if (!p) throw new Error(`Producer ${producerId} not found`);
    if (consumerGate && consumerGate.kind === p.kind) await consumerGate.promise;
    const consumer = {
        transportId: `plain-${rtpPort}`, consumerId: `c-${rtpPort}`, producerId, kind: p.kind,
        payloadType: p.kind === 'video' ? 96 : 111, ssrc: 1000 + rtpPort, clockRate: 90000,
    };
    openConsumers.set(consumer.transportId, consumer);
    return consumer;
};
sfu.closePlainConsumer = (roomId, transportId) => { closedTransports.push(transportId); openConsumers.delete(transportId); };

// ── The broadcaster and the database ──
let broadcasterConnected = true;
const produceRequests = [];
const broadcastServer = { requestSfuProduce: (streamId) => { produceRequests.push(streamId); return broadcasterConnected; } };
const dest = { id: 1, platform: 'custom', enabled: 1, auto_start: 1, server_url: 'rtmp://ingest.example/live', stream_key: 'k' };
let dbGate = null;
const db = {
    getRestreamDestinationById: async () => { if (dbGate) await dbGate; return dest; },
    getStreamById: async (id) => ({ id, is_live: true }),
    restreamDestinationCooldownMs: () => 0,
    clearRestreamDestinationCooldown: async () => {},
    markRestreamDestinationFailure: async () => ({ cooldownMinutes: 0 }),
};

const stub = (rel, exportsObj) => {
    const f = require.resolve(path.join(__dirname, '..', 'server', rel));
    require.cache[f] = { id: f, filename: f, loaded: true, exports: exportsObj };
};
stub('streaming/webrtc-sfu', sfu);
stub('streaming/broadcast-server', broadcastServer);
stub('db/database', db);

const Manager = require('../server/streaming/restream-manager').constructor;
const m = new Manager();
m.timings = { settleMs: 20, patienceMs: 80, audioWaitMs: 60, sourceRestartMs: 30, roomCheckMs: 20, sourceCheckMs: 60, producerWaitMs: 1500, exitWaitMs: 1000 };
const STREAM = 7;
const ROOM = 'stream-7';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const tick = () => new Promise((r) => setImmediate(r));

function reset() {
    m.stopAll();
    for (const timer of m._roomCheckTimers.values()) clearTimeout(timer);
    m._roomCheckTimers.clear();
    room.producers.clear();
    openConsumers.clear();
    closedTransports.length = 0;
    spawned.length = 0;
    logs.length = 0;
    produceRequests.length = 0;
    broadcasterConnected = true;
    if (gateRelease) { gateRelease(); gateRelease = null; }
    consumerGate = null;
    dbGate = null;
    m._starting.clear();
}

let failures = 0;
const check = async (name, fn) => {
    reset();
    await tick();                  // the stopped runs' exits
    try { await fn(); quiet(`  ✓ ${name}`); }
    catch (err) { failures++; quiet(`  ✗ ${name}\n    ${err.stack}`); }
};

(async () => {
    // A check that fails with a start still in flight leaves nothing for the event loop to do, and the process
    // would end quietly with code 0. Hold it open until the summary has been written and the real code is set.
    const keepAlive = setInterval(() => {}, 1000);

    await check('a start takes the producer that is sending', async () => {
        addProducer('v1', 'video');
        addProducer('a1', 'audio');
        const session = await m.startRestream(STREAM, dest, { protocol: 'webrtc' });
        assert.strictEqual(spawned.length, 1, 'one FFmpeg');
        assert.strictEqual(session.webrtcState.videoProducerId, 'v1');
        assert.strictEqual(session.webrtcState.audioProducerId, 'a1');
        assert.strictEqual(session.webrtcState.hasAudio, true);
        assert.ok(session.sourceTimer, 'the source check runs while the output is up');
        assert.strictEqual(produceRequests.length, 1, 'the studio was asked to produce once');
    });

    await check('a silent producer left open by a reconnect is not the one a start takes', async () => {
        addProducer('v-live', 'video');
        addProducer('a-live', 'audio');
        addProducer('v-dead', 'video', { rate: 0 });      // newest, ICE still "up", sends nothing
        addProducer('a-dead', 'audio', { rate: 0 });
        assert.strictEqual(sfu.findProducerByKind(ROOM, 'video').id, 'v-dead', 'the SFU\'s own choice is the dead one');
        const session = await m.startRestream(STREAM, dest, { protocol: 'webrtc' });
        assert.strictEqual(spawned.length, 1);
        assert.strictEqual(session.webrtcState.videoProducerId, 'v-live');
        assert.strictEqual(session.webrtcState.audioProducerId, 'a-live');
    });

    await check('a producer that sends nothing at all is taken after the patience window (a paused camera)', async () => {
        addProducer('v-still', 'video', { rate: 0 });
        const began = Date.now();
        const session = await m.startRestream(STREAM, dest, { protocol: 'webrtc' });
        assert.strictEqual(session.webrtcState.videoProducerId, 'v-still');
        assert.ok(Date.now() - began >= m.timings.patienceMs, 'it waited first');
        assert.strictEqual(session.webrtcState.hasAudio, false, 'no audio in the room');
    });

    await check('no producer at all: the start fails, is retried in 5 s, and is not counted as a crash', async () => {
        const session = await m.startRestream(STREAM, dest, { protocol: 'webrtc' });
        assert.strictEqual(spawned.length, 0);
        assert.strictEqual(session.status, 'error');
        assert.strictEqual(session.lastError, 'No video producer available');
        assert.strictEqual(session.rapidCrashCount, 0, 'nothing crashed');
        assert.ok(logs.some((l) => l.includes('Scheduling restart for 7:1 in 5.0s')), `base delay, not doubled: ${logs.filter((l) => l.includes('Scheduling')).join(' / ')}`);
        assert.strictEqual(session.restartAttempts, 1);
    });

    await check('the SFU\'s own choice wins when it is sending; otherwise the newest sending producer', async () => {
        const v1 = addProducer('v1', 'video');
        const v2 = addProducer('v2', 'video');            // the newer transport
        assert.strictEqual((await m._sendingProducers(ROOM)).video, 'v2');
        v2.rate = 0;
        assert.strictEqual((await m._sendingProducers(ROOM)).video, 'v1', 'the newer producer stopped sending');
        v1.rate = 0;
        assert.strictEqual((await m._sendingProducers(ROOM)).video, null, 'nobody is sending');
        assert.strictEqual((await m._sendingProducers(ROOM)).audio, null, 'no audio producer');
        v2.rate = 1000; v2.paused = true;
        assert.strictEqual((await m._sendingProducers(ROOM)).video, null, 'a paused producer is not sending');
        v2.paused = false; v2.iceState = 'disconnected';
        assert.strictEqual((await m._sendingProducers(ROOM)).video, null, 'nor is one whose transport dropped');
    });

    await check('a producer born during the sample counts as sending', async () => {
        addProducer('v1', 'video', { rate: 0 });
        setTimeout(() => addProducer('v2', 'video'), m.timings.settleMs / 2);
        assert.strictEqual((await m._sendingProducers(ROOM)).video, 'v2');
    });

    await check('a reconnect moves the output once, within a second, and the old producer going away does not knock it off', async () => {
        addProducer('v1', 'video');
        addProducer('a1', 'audio');
        const session = await m.startRestream(STREAM, dest, { protocol: 'webrtc' });
        const first = spawned[0];
        session.status = 'live';
        // The studio reconnects: the old producers stop sending, new ones appear.
        room.producers.get('v1').rate = 0;
        room.producers.get('a1').rate = 0;
        addProducer('v2', 'video');
        addProducer('a2', 'audio');
        sfu.emit('producer-added', { roomId: ROOM, kind: 'video', producerId: 'v2', peerId: 'broadcaster' });
        sfu.emit('producer-added', { roomId: ROOM, kind: 'audio', producerId: 'a2', peerId: 'broadcaster' });
        await sleep(400);
        assert.ok(first.killed, 'the run on the old producers was stopped');
        assert.strictEqual(spawned.length, 2, `one new run, not two (got ${spawned.length})`);
        assert.strictEqual(session.webrtcState.videoProducerId, 'v2');
        assert.strictEqual(session.webrtcState.audioProducerId, 'a2');
        assert.ok(logs.some((l) => l.includes('Scheduling restart for 7:1') && l.includes('source changed')), 'a source-change restart, not a back-off');
        // The old socket finally closes and its producer goes away: the output is on v2 and must stay there.
        const second = spawned[1];
        room.producers.delete('v1');
        room.producers.delete('a1');
        sfu.emit('producer-removed', { roomId: ROOM, kind: 'video', producerId: 'v1' });
        await sleep(250);
        assert.strictEqual(spawned.length, 2, 'nothing was restarted for another producer going away');
        assert.ok(!second.killed, 'the healthy run was left alone');
        assert.strictEqual(session.webrtcState.videoProducerId, 'v2');
    });

    await check('the replaced FFmpeg is gone before the next one connects', async () => {
        addProducer('v1', 'video');
        addProducer('a1', 'audio');
        const session = await m.startRestream(STREAM, dest, { protocol: 'webrtc' });
        const first = spawned[0];
        first.kill = () => { first.killed = true; return true; };   // a run that takes its time to die
        session.status = 'live';
        room.producers.delete('v1');
        addProducer('v2', 'video');
        sfu.emit('producer-removed', { roomId: ROOM, kind: 'video', producerId: 'v1' });
        await sleep(250);                                         // the restart fired and is waiting for the old run
        assert.strictEqual(spawned.length, 1, 'no second FFmpeg while the first is alive');
        first.emit('close', null);
        await sleep(150);
        assert.strictEqual(spawned.length, 2, 'one new run, once the old one is gone');
        assert.strictEqual(session.webrtcState.videoProducerId, 'v2');
    });

    await check('a replaced FFmpeg that will not die never overlaps the next run', async () => {
        addProducer('v1', 'video');
        addProducer('a1', 'audio');
        const session = await m.startRestream(STREAM, dest, { protocol: 'webrtc' });
        const first = spawned[0];
        first.kill = (sig) => { first.killed = sig || true; return true; };
        session.status = 'live';
        room.producers.delete('v1');
        addProducer('v2', 'video');
        m.timings.exitWaitMs = 150;
        sfu.emit('producer-removed', { roomId: ROOM, kind: 'video', producerId: 'v1' });
        await sleep(400);
        assert.strictEqual(spawned.length, 1, 'the timeout does not start a second output while the old FFmpeg lives');
        assert.strictEqual(first.killed, 'SIGKILL', 'the timeout asks the old FFmpeg to die');
        first.emit('close', null);                                // confirmed exit releases the pending replacement
        await sleep(150);
        assert.strictEqual(spawned.length, 2, 'one replacement starts only after the old process is confirmed gone');
    });

    await check('the producer a run is on going away restarts it at once', async () => {
        addProducer('v1', 'video');
        const session = await m.startRestream(STREAM, dest, { protocol: 'webrtc' });
        const first = spawned[0];
        session.status = 'live';
        room.producers.delete('v1');
        addProducer('v2', 'video');
        sfu.emit('producer-removed', { roomId: ROOM, kind: 'video', producerId: 'v1' });
        await sleep(250);
        assert.ok(first.killed);
        assert.strictEqual(spawned.length, 2);
        assert.strictEqual(session.webrtcState.videoProducerId, 'v2');
    });

    await check('a microphone that moves while the camera stays puts the output on the new one', async () => {
        addProducer('v1', 'video');
        addProducer('a1', 'audio');
        const session = await m.startRestream(STREAM, dest, { protocol: 'webrtc' });
        session.status = 'live';
        room.producers.get('a1').rate = 0;                 // the old microphone: open, silent
        addProducer('a2', 'audio');
        sfu.emit('producer-added', { roomId: ROOM, kind: 'audio', producerId: 'a2', peerId: 'broadcaster' });
        await sleep(300);
        assert.strictEqual(spawned.length, 2, 'one new run');
        assert.strictEqual(session.webrtcState.videoProducerId, 'v1', 'same camera');
        assert.strictEqual(session.webrtcState.audioProducerId, 'a2');
    });

    await check('an audio producer appearing is not a restart by itself: only once the room\'s audio has really moved', async () => {
        addProducer('v1', 'video');
        addProducer('a1', 'audio');
        const session = await m.startRestream(STREAM, dest, { protocol: 'webrtc' });
        const first = spawned[0];
        session.status = 'live';
        // A new socket has produced its microphone but nothing has come from it yet; this run's own is still live.
        addProducer('a2', 'audio', { rate: 0 });
        sfu.emit('producer-added', { roomId: ROOM, kind: 'audio', producerId: 'a2', peerId: 'broadcaster' });
        await sleep(200);
        assert.strictEqual(spawned.length, 1, 'the run that already carries audio was left alone');
        assert.ok(!first.killed);
        assert.strictEqual(session.webrtcState.audioProducerId, 'a1');
        // The old socket goes quiet and the new one is what the room sends: the run moves to it.
        room.producers.get('a1').rate = 0;
        room.producers.get('a2').rate = 1000;
        await sleep(300);
        assert.strictEqual(spawned.length, 2, 'one new run, on the microphone that is sending');
        assert.strictEqual(session.webrtcState.audioProducerId, 'a2');
    });

    await check('a newer producer does not pull a run off one that is still sending, however its transport flaps', async () => {
        addProducer('v1', 'video');
        addProducer('a1', 'audio');
        const session = await m.startRestream(STREAM, dest, { protocol: 'webrtc' });
        const first = spawned[0];
        session.status = 'live';
        // The studio reconnects while its old socket is still alive: both producers send.
        const v2 = addProducer('v2', 'video');
        const a2 = addProducer('a2', 'audio');
        sfu.emit('producer-added', { roomId: ROOM, kind: 'video', producerId: 'v2', peerId: 'broadcaster' });
        sfu.emit('producer-added', { roomId: ROOM, kind: 'audio', producerId: 'a2', peerId: 'broadcaster' });
        for (const iceState of ['connected', 'disconnected', 'connected', 'checking', 'connected']) {
            v2.iceState = iceState;
            a2.iceState = iceState;
            await sleep(150);
        }
        assert.strictEqual(spawned.length, 1, 'the run that is still receiving was left alone');
        assert.ok(!first.killed);
        assert.strictEqual(session.webrtcState.videoProducerId, 'v1');
        // The old socket finally goes quiet: now the run moves, once.
        room.producers.get('v1').rate = 0;
        room.producers.get('a1').rate = 0;
        await sleep(300);
        assert.strictEqual(spawned.length, 2, 'one new run');
        assert.strictEqual(session.webrtcState.videoProducerId, 'v2');
        assert.strictEqual(session.webrtcState.audioProducerId, 'a2');
    });

    await check('audio appearing after a video-only start: one quick restart, with audio', async () => {
        addProducer('v1', 'video');
        const session = await m.startRestream(STREAM, dest, { protocol: 'webrtc' });
        assert.strictEqual(session.webrtcState.hasAudio, false, 'started without audio');
        session.status = 'live';
        addProducer('a1', 'audio');
        sfu.emit('producer-added', { roomId: ROOM, kind: 'audio', producerId: 'a1', peerId: 'broadcaster' });
        await sleep(300);
        assert.strictEqual(spawned.length, 2, 'exactly one more run');
        assert.strictEqual(session.webrtcState.hasAudio, true);
        assert.strictEqual(session.webrtcState.audioProducerId, 'a1');
        assert.strictEqual(session.restartAttempts, 0, 'not counted as a failed attempt');
    });

    await check('a start waits for the microphone that arrives just after the camera', async () => {
        addProducer('v1', 'video');
        setTimeout(() => {
            addProducer('a1', 'audio');
            sfu.emit('producer-added', { roomId: ROOM, kind: 'audio', producerId: 'a1', peerId: 'broadcaster' });
        }, 30);
        const session = await m.startRestream(STREAM, dest, { protocol: 'webrtc' });
        await sleep(200);
        assert.strictEqual(spawned.length, 1, 'one run, started with audio, no restart');
        assert.strictEqual(session.webrtcState.hasAudio, true);
        assert.strictEqual(session.webrtcState.audioProducerId, 'a1');
    });

    await check('a source-change restart replaces a back-off restart and leaves the crash counters alone', async () => {
        const session = {
            key: '7:1', streamId: STREAM, destId: 1, destination: dest, streamInfo: { protocol: 'webrtc' },
            status: 'live', process: null, startedAt: Date.now(), liveConfirmedThisRun: false, everLive: true,
            restartAttempts: 7, restartDelay: 80000, rapidCrashCount: 3, restartTimer: null, stableTimer: null, dataTapCleanup: null,
        };
        m.sessions.set(session.key, session);
        await m._scheduleRestart(session);                       // a failure on the destination side
        assert.ok(session.nextRestartAt - Date.now() > 60000, 'the back-off is long');
        m._restartForSourceChange(session, 'Source producer reconnected');
        assert.strictEqual(session.restartAttempts, 0);
        assert.strictEqual(session.restartDelay, 5000);
        assert.strictEqual(session.rapidCrashCount, 0);
        assert.ok(session.nextRestartAt - Date.now() <= m.timings.sourceRestartMs + 100, 'it goes out in a fraction of a second');
        assert.strictEqual(logs.filter((l) => l.includes('Scheduling restart for 7:1')).length, 2);
        session.status = 'stopped';
        m._killProcess(session);
        m.sessions.delete(session.key);
    });

    await check('stopped while it waits for a producer: nothing is spawned and nothing is left behind', async () => {
        const sdpBefore = sdpWritten.length;
        const start = m.startRestream(STREAM, dest, { protocol: 'webrtc' });
        await sleep(50);                                          // the room is empty: it is in the wait loop
        m.stopRestream(STREAM, dest.id);
        await start;
        await sleep(100);
        assert.strictEqual(spawned.length, 0, 'no FFmpeg');
        assert.strictEqual(openConsumers.size, 0, 'no PlainTransport');
        assert.strictEqual(sdpWritten.length, sdpBefore, 'no SDP file');
    });

    for (const kind of ['video', 'audio']) {
        await check(`stopped while the ${kind} consumer is being made: what exists is closed, nothing is spawned`, async () => {
            addProducer('v1', 'video');
            addProducer('a1', 'audio');
            consumerGate = { kind, promise: new Promise((r) => { gateRelease = r; }) };
            const sdpBefore = sdpWritten.length;
            const start = m.startRestream(STREAM, dest, { protocol: 'webrtc' });
            start.catch(() => {});
            let openBefore;
            try {
                await sleep(120);                                 // everything before the held consumer is done
                openBefore = openConsumers.size;
                assert.strictEqual(openBefore, kind === 'video' ? 0 : 1, 'the consumers before the held one exist');
                m.stopRestream(STREAM, dest.id);
            } finally {
                gateRelease();
                gateRelease = null;
            }
            await start;
            await tick();
            assert.strictEqual(spawned.length, 0, 'no FFmpeg');
            assert.strictEqual(openConsumers.size, 0, 'every PlainTransport was closed');
            assert.strictEqual(closedTransports.length, openBefore + 1, 'the held one, and any earlier one, were closed');
            assert.strictEqual(sdpWritten.length, sdpBefore, 'no SDP file');
        });
    }

    await check('stopped during the RTMP start-up delay: nothing is spawned', async () => {
        // The delay before an RTMP source's FFmpeg is a module constant: shorten that one timer.
        const realSetTimeout = global.setTimeout;
        global.setTimeout = (fn, ms, ...rest) => realSetTimeout(fn, ms >= 3000 ? 10 : ms, ...rest);
        try {
            const start = m.startRestream(STREAM, dest, { protocol: 'rtmp', streamKey: 'abc' });
            await tick();                                        // the session exists, the delay is running
            assert.strictEqual(m.sessions.size, 1);
            m.stopRestream(STREAM, dest.id);
            await start;
            await sleep(40);
            assert.strictEqual(spawned.length, 0, 'no FFmpeg');
            assert.strictEqual(m.sessions.size, 0, 'no session');
        } finally {
            global.setTimeout = realSetTimeout;
        }
    });

    await check('a restart stopped while the database answers starts nothing', async () => {
        addProducer('v1', 'video');
        addProducer('a1', 'audio');
        const session = await m.startRestream(STREAM, dest, { protocol: 'webrtc' });
        session.status = 'live';
        let release;
        dbGate = new Promise((r) => { release = r; });
        m._restartForSourceChange(session, 'Source producer reconnected');
        await sleep(80);                                          // the restart fired and is waiting on the database
        m.stopRestream(STREAM, dest.id);
        release();
        await sleep(100);
        assert.strictEqual(spawned.length, 1, 'no second FFmpeg');
    });

    await check('a restart stopped while the database answers starts nothing (RTMP source)', async () => {
        // An RTMP source has no producer wait to fall back on: the restart's own check is what stops it.
        const session = {
            key: '7:1', streamId: STREAM, destId: 1, destination: dest, streamInfo: { protocol: 'rtmp', streamKey: 'abc' },
            status: 'live', process: null, startedAt: Date.now(), restartAttempts: 0, restartDelay: 5000,
            restartTimer: null, stableTimer: null, dataTapCleanup: null,
        };
        m.sessions.set(session.key, session);
        let release;
        dbGate = new Promise((r) => { release = r; });
        m._restartForSourceChange(session, 'Source producer reconnected');
        await sleep(80);                                          // the restart fired and is waiting on the database
        m.stopRestream(STREAM, dest.id);
        release();
        await sleep(100);
        assert.strictEqual(spawned.length, 0, 'no FFmpeg');
    });

    await check('a run the ingest never answered for is retried, not left idle', async () => {
        // The 20 s no-data rule is a module constant: fire that one timer at once.
        const realSetTimeout = global.setTimeout;
        global.setTimeout = (fn, ms, ...rest) => realSetTimeout(fn, ms >= 20000 ? 0 : ms, ...rest);
        try {
            addProducer('v1', 'video');
            const session = await m.startRestream(STREAM, dest, { protocol: 'webrtc' });
            assert.strictEqual(session.status, 'starting');
            await sleep(80);
            assert.strictEqual(session.status, 'error', 'not idle');
            assert.match(session.lastError, /No response from the ingest within 20s/);
            assert.ok(session.restartTimer, 'a restart is waiting');
        } finally {
            global.setTimeout = realSetTimeout;
        }
    });

    await check('a run that ends by itself with code 0 goes idle, as before', async () => {
        addProducer('v1', 'video');
        const session = await m.startRestream(STREAM, dest, { protocol: 'webrtc' });
        session.status = 'live';
        spawned[0].emit('close', 0);
        await tick();
        assert.strictEqual(session.status, 'idle');
        assert.strictEqual(session.restartTimer, null);
    });

    // Nothing may be left behind by any of the above.
    reset();
    await sleep(50);
    fs.writeFileSync = realWriteFileSync;
    for (const file of sdpWritten) assert.ok(!fs.existsSync(file), `SDP file left behind: ${file}`);
    assert.strictEqual(openConsumers.size, 0, 'no PlainTransport left open');
    assert.strictEqual(m.sessions.size, 0, 'no session left');
    clearInterval(keepAlive);
    quiet(failures
        ? `restream reconnect: ${failures} check(s) FAILED`
        : `restream reconnect: all checks passed (${sdpWritten.length} SDP files written, all removed)`);
    process.exit(failures ? 1 : 0);
})().catch((err) => { quiet(err.stack); process.exit(1); });
