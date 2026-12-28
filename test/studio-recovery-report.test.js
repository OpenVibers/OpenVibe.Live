'use strict';
// What the studio reports to the server when its send transport is lost and it produces again (PR #1484, 2026-12-17:
// it reported "ok" whatever happened, including a produce that failed, and for a state that held nothing or one that
// was still starting). The real functions from public/js/broadcast.js run here with only their leaves replaced.
// What this proves:
//   - producing fails (the media library will not load, the encoder refuses, the socket is closed, there is no stream):
//     the answer is false, and a recovery reports send-lost-failed, never send-lost-ok;
//   - producing makes a producer: the answer is true, and a recovery reports send-lost-ok;
//   - producing "succeeds" with neither a picture nor a sound: false, and send-lost-failed;
//   - a request that finds a state without a live producer (empty, or its producers closed) answers false and makes
//     nothing; one that finds a live producer answers true;
//   - a request that finds another attempt under way waits for it and answers with its outcome: no second attempt,
//     and a recovery reports what really came of that attempt;
//   - an attempt whose state was cleaned up while it ran answers false, and does not tear down the attempt that
//     replaced it;
//   - a recovery reports send-lost at once, with its reason and attempt.
//   node test/studio-recovery-report.test.js

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const page = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'broadcast.js'), 'utf8');
const between = (from, to) => {
    const a = page.indexOf(from);
    const b = page.indexOf(to, a);
    assert.ok(a >= 0 && b > a, 'found ' + from);
    return page.slice(a, b);
};
const source = [
    between('function _ensureSfuBroadcastReady(', 'function attachLocalStreamRecoveryHandlers('),
    between('function _sfuProduceLost(', 'function _resolveSfuMessage('),
    between('function _sfuStateProducing(', 'async function _handleSfuProduceRequest('),
    between('async function _handleSfuProduceRequest(', 'function _cleanupSfuProduce('),
    between('function _bcHoldSwitches(', 'function _replaceAllViewerTracks('),   // what is produced follows the stream's Mic and Camera switches
].join(String.fromCharCode(10));

// A promise the test holds back: release(fails) lets it finish, and the loader then throws when asked to fail.
const deferred = () => {
    let resolve;
    const promise = new Promise((r) => { resolve = r; });
    return { promise, fails: false, release(fails = false) { this.fails = !!fails; resolve(); } };
};
const turn = () => new Promise((resolve) => setImmediate(resolve));
const turns = async (n = 8) => { for (let i = 0; i < n; i++) await turn(); };
const until = async (cond) => {
    for (let i = 0; i < 200 && !cond(); i++) await turn();
    assert.ok(cond(), 'the attempt reached the point the test waits for');
};

// One sandbox per case: the functions' own state (retries, produce states) starts empty.
const run = (opts = {}) => {
    const events = [];
    const signals = [];
    const timers = [];
    const gates = [];          // one per call to the media library loader, when the test holds the library back
    const produceGates = [];   // one per transport.produce call, when the test holds producing back
    const transports = [];     // every send transport made
    const ss = opts.noStream ? null : {
        streamData: { id: 7 },
        localStream: opts.noTracks
            ? { getVideoTracks: () => [], getAudioTracks: () => [] }
            : { getVideoTracks: () => [{}], getAudioTracks: () => [] },
        signalingWs: { readyState: opts.socketClosed ? 3 : 1 },
    };
    const transport = {
        id: 't1', on() {}, _handler: null, closed: false,
        produce: async () => {
            if (opts.produceGate) { const gate = deferred(); produceGates.push(gate); await gate.promise; }
            if (opts.produceThrows) throw new Error('produce refused');
            return { id: 'p1', closed: false, rtpParameters: { codecs: [{ mimeType: 'video/VP8' }] } };
        },
    };
    const sandbox = {
        console: { log() {}, warn() {}, error() {} },
        WebSocket: { OPEN: 1 },
        setTimeout: (fn) => { timers.push(fn); return 0; },
        clearTimeout() {}, setInterval: () => 1, clearInterval() {},
        getStreamState: () => ss,
        // As the page's own: nothing goes out on a socket that is not open.
        sendBroadcastSignal: (s, msg) => { signals.push(msg); return !!(s && s.signalingWs && s.signalingWs.readyState === 1); },
        _sfuProduceStates: new Map(),
        _sfuProduceRetries: new Map(),
        _waitForSfuMessage: async () => ({ rtpCapabilities: {}, id: 't1', iceParameters: {}, iceCandidates: [], dtlsParameters: {} }),
        loadRobotStreamerMediasoup: async () => {
            if (opts.libraryGate) {
                const gate = deferred();
                gates.push(gate);
                await gate.promise;
                if (gate.fails) throw new Error('mediasoup-client failed to load');
            }
            if (opts.libraryFails) throw new Error('mediasoup-client failed to load');
            return { Device: class { async load() {} createSendTransport() { transports.push(transport); return transport; } } };
        },
        _goLiveMarkOnce() {},
        // As the page's own: the state goes inactive, its producers and transport are closed, and it is dropped.
        _cleanupSfuProduce: (id) => {
            const st = sandbox._sfuProduceStates.get(id);
            if (!st) return;
            st.active = false;
            for (const producer of [st.videoProducer, st.audioProducer]) if (producer) producer.closed = true;
            if (st.transport) st.transport.closed = true;
            sandbox._sfuProduceStates.delete(id);
        },
        sfuVideoProduceOptions: () => ({}),
        applyVideoSenderPrefs: async () => {},
        getTargetVideoBitrate: () => 2500000,
        getBroadcastFrameRate: () => 30,
        updateBroadcastStatusFromConnections() {},
        toast() {},
        _bcSendStats: async () => {},
        BC_SEND_STATS_MS: 5000,
        SFU_VIDEO_WAIT_MS: opts.noTracks ? 0 : 8000,
        // As the page's own: nothing is reported against a stream that is not there.
        _bcCamDiag: (s, event, detail) => { if (!s || !s.streamData || !s.streamData.id) return; events.push({ event, detail }); },
    };
    vm.createContext(sandbox);
    vm.runInContext(source, sandbox);
    return { sandbox, events, signals, timers, gates, produceGates, transports };
};

(async () => {
    // What producing answers.
    let r = run({ libraryFails: true });
    assert.strictEqual(await r.sandbox._handleSfuProduceRequest(7), false, 'a produce that failed answers false');
    assert.ok(r.signals.some((m) => m.type === 'sfu-produce-status' && m.status === 'error'), 'and the server is told it failed');

    r = run({ noStream: true });
    assert.strictEqual(await r.sandbox._handleSfuProduceRequest(7), false, 'no stream: false');
    r = run({ socketClosed: true });
    assert.strictEqual(await r.sandbox._handleSfuProduceRequest(7), false, 'the signalling socket is not open: false');
    r = run({ noTracks: true });
    assert.strictEqual(await r.sandbox._handleSfuProduceRequest(7), false, 'neither a picture nor a sound produced: false');
    r = run({ produceThrows: true });
    assert.strictEqual(await r.sandbox._handleSfuProduceRequest(7), false, 'the encoder refuses: false');

    r = run({});
    assert.strictEqual(await r.sandbox._handleSfuProduceRequest(7), true, 'a picture produced: true');
    assert.ok(r.signals.some((m) => m.type === 'sfu-produce-status' && m.status === 'ok'), 'and the server is told ok');

    // What a recovery reports.
    const recover = async (opts) => {
        const c = run(opts);
        c.sandbox._sfuProduceLost(7, 'disconnected 12 s');
        assert.deepStrictEqual(c.events.map((e) => e.event), ['send-lost'], 'the loss is reported at once, once');
        assert.strictEqual(c.events[0].detail.why, 'disconnected 12 s');
        assert.strictEqual(c.events[0].detail.attempt, 1);
        assert.strictEqual(c.timers.length, 1, 'the retry waits');
        c.timers.pop()();
        await turns();
        return c;
    };
    let c = await recover({});
    assert.deepStrictEqual(c.events.map((e) => e.event), ['send-lost', 'send-lost-ok'], 'produced again: send-lost-ok');
    for (const [name, opts] of [['producing failed', { libraryFails: true }], ['the encoder refused', { produceThrows: true }],
        ['nothing was produced', { noTracks: true }], ['the socket was gone', { socketClosed: true }]]) {
        c = await recover(opts);
        assert.deepStrictEqual(c.events.map((e) => e.event), ['send-lost', 'send-lost-failed'], name + ': send-lost-failed, never ok');
    }

    // A request that finds a state answers true only when that state has a live producer (12-17: any state was "ok").
    const state = (patch) => ({ active: true, transport: null, videoProducer: null, audioProducer: null, outcome: null, ...patch });
    for (const [name, patch] of [
        ['a state with no producer', {}],
        ['a state whose only producer is closed', { videoProducer: { id: 'p0', closed: true } }],
        ['a state whose producers are all closed', { videoProducer: { id: 'p0', closed: true }, audioProducer: { id: 'p1', closed: true } }],
        ['a state that is no longer active', { videoProducer: { id: 'p0', closed: false }, active: false }],
    ]) {
        r = run({});
        r.sandbox._sfuProduceStates.set(7, state(patch));
        assert.strictEqual(await r.sandbox._handleSfuProduceRequest(7), false, name + ': false');
        assert.ok(!r.signals.some((m) => m.status === 'already-producing'), name + ': the server is not told it is producing');
        assert.strictEqual(r.transports.length, 0, name + ': nothing is produced a second time');
    }
    r = run({});
    r.sandbox._sfuProduceStates.set(7, state({ audioProducer: { id: 'p0', closed: false } }));
    assert.strictEqual(await r.sandbox._handleSfuProduceRequest(7), true, 'a state with a live producer: true');
    assert.ok(r.signals.some((m) => m.type === 'sfu-produce-status' && m.status === 'already-producing'), 'and the server is told so');
    assert.strictEqual(r.transports.length, 0, 'and nothing is produced a second time');

    // A recovery that finds such a state reports a failure: the server's ask made nothing and left its state…
    c = run({ noTracks: true });
    c.sandbox._sfuProduceLost(7, 'disconnected 12 s');
    assert.strictEqual(await c.sandbox._handleSfuProduceRequest(7), false, 'the ask made nothing');
    c.timers.pop()();
    await turns();
    assert.deepStrictEqual(c.events.map((e) => e.event), ['send-lost', 'send-lost-failed'], 'a state without a live producer: send-lost-failed');

    // … or its producer was closed after it finished (a closed producer can never take a new track).
    c = run({});
    c.sandbox._sfuProduceLost(7, 'disconnected 12 s');
    assert.strictEqual(await c.sandbox._handleSfuProduceRequest(7), true, 'the ask produced');
    c.sandbox._sfuProduceStates.get(7).videoProducer.closed = true;
    c.timers.pop()();
    await turns();
    assert.deepStrictEqual(c.events.map((e) => e.event), ['send-lost', 'send-lost-failed'], 'a state whose producer is closed: send-lost-failed, never ok');

    // The server asks again just before the recovery produces: the recovery finds that attempt under way, waits for
    // it, and reports what came of it. No second attempt is started.
    for (const [name, fails, answer, reported] of [
        ['the attempt under way fails', true, false, 'send-lost-failed'],
        ['the attempt under way produces', false, true, 'send-lost-ok'],
    ]) {
        c = run({ libraryGate: true });
        c.sandbox._sfuProduceLost(7, 'disconnected 12 s');
        const asked = c.sandbox._handleSfuProduceRequest(7);     // the server's ask starts an attempt, held back in the library
        await until(() => c.gates.length === 1);
        c.timers.pop()();                                        // the recovery's turn
        const again = c.sandbox._handleSfuProduceRequest(7);     // what the recovery does, by hand
        await turns();
        assert.deepStrictEqual(c.events.map((e) => e.event), ['send-lost'], name + ': the recovery waits instead of reporting');
        assert.strictEqual(c.gates.length, 1, name + ': it does not start a second attempt');
        c.gates[0].release(fails);
        assert.strictEqual(await asked, answer, name + ': the attempt answers for itself');
        assert.strictEqual(await again, answer, name + ': and for whoever waited on it');
        await turns();
        assert.deepStrictEqual(c.events.map((e) => e.event), ['send-lost', reported], name + ': the recovery reports what came of it');
        assert.strictEqual(c.transports.length, fails ? 0 : 1, name + ': one transport at most');
    }

    // An attempt whose transport is lost while it runs: its state is cleaned up and another attempt starts. The first
    // answers false (it is not producing), and its failure does not tear down the second.
    c = run({ libraryGate: true });
    const first = c.sandbox._handleSfuProduceRequest(7);
    await until(() => c.gates.length === 1);
    c.sandbox._cleanupSfuProduce(7);                             // as _sfuProduceLost does before producing again
    const second = c.sandbox._handleSfuProduceRequest(7);
    await until(() => c.gates.length === 2);
    c.gates[0].release(true);                                    // the first attempt fails after it was replaced
    assert.strictEqual(await first, false, 'an attempt that was cleaned up answers false');
    assert.ok(c.sandbox._sfuProduceStates.has(7), 'the attempt that replaced it is left alone');
    c.gates[1].release(false);
    assert.strictEqual(await second, true, 'and it keeps producing');
    assert.strictEqual(c.transports.length, 1, 'one transport: the replaced attempt made none');

    // An attempt that got its producer after its state was cleaned up is not producing either.
    c = run({ produceGate: true });
    const late = c.sandbox._handleSfuProduceRequest(7);
    await until(() => c.produceGates.length === 1);
    c.sandbox._cleanupSfuProduce(7);
    c.produceGates[0].release();
    assert.strictEqual(await late, false, 'an attempt whose state was cleaned up while it ran answers false');

    // No stream any more (it ended while the transport was lost): nothing is retried, and nothing is reported against a
    // stream that is gone.
    c = run({ noStream: true });
    c.sandbox._sfuProduceLost(7, 'failed');
    c.timers.pop()();
    await turns();
    assert.deepStrictEqual(c.events, [], 'no stream: nothing is reported');
    assert.deepStrictEqual(c.signals, [], 'and nothing is asked of the server');

    console.log('studio-recovery-report: ok');
})().catch((e) => { console.error(e); process.exit(1); });
