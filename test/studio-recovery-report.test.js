'use strict';
// What the studio reports to the server when its send transport is lost and it produces again (PR #1484, 2026-12-17:
// it reported "ok" whatever happened, including a produce that failed). The real functions from
// public/js/broadcast.js run here with only their leaves replaced. What this proves:
//   - producing fails (the media library will not load, the encoder refuses, the socket is closed, there is no stream):
//     the answer is false, and a recovery reports send-lost-failed, never send-lost-ok;
//   - producing makes a producer: the answer is true, and a recovery reports send-lost-ok;
//   - producing "succeeds" with neither a picture nor a sound: false, and send-lost-failed;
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
    between('async function _handleSfuProduceRequest(', 'function _cleanupSfuProduce('),
].join(String.fromCharCode(10));

// One sandbox per case: the functions' own state (retries, produce states) starts empty.
const run = (opts = {}) => {
    const events = [];
    const signals = [];
    const timers = [];
    const ss = opts.noStream ? null : {
        streamData: { id: 7 },
        localStream: opts.noTracks
            ? { getVideoTracks: () => [], getAudioTracks: () => [] }
            : { getVideoTracks: () => [{}], getAudioTracks: () => [] },
        signalingWs: { readyState: opts.socketClosed ? 3 : 1 },
    };
    const transport = {
        id: 't1', on() {}, _handler: null,
        produce: async () => {
            if (opts.produceThrows) throw new Error('produce refused');
            return { id: 'p1', rtpParameters: { codecs: [{ mimeType: 'video/VP8' }] } };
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
            if (opts.libraryFails) throw new Error('mediasoup-client failed to load');
            return { Device: class { async load() {} createSendTransport() { return transport; } } };
        },
        _goLiveMarkOnce() {},
        _cleanupSfuProduce: (id) => { sandbox._sfuProduceStates.delete(id); },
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
    return { sandbox, events, signals, timers };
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
        await new Promise((resolve) => setImmediate(resolve));
        await new Promise((resolve) => setImmediate(resolve));
        return c;
    };
    let c = await recover({});
    assert.deepStrictEqual(c.events.map((e) => e.event), ['send-lost', 'send-lost-ok'], 'produced again: send-lost-ok');
    for (const [name, opts] of [['producing failed', { libraryFails: true }], ['the encoder refused', { produceThrows: true }],
        ['nothing was produced', { noTracks: true }], ['the socket was gone', { socketClosed: true }]]) {
        c = await recover(opts);
        assert.deepStrictEqual(c.events.map((e) => e.event), ['send-lost', 'send-lost-failed'], name + ': send-lost-failed, never ok');
    }

    // No stream any more (it ended while the transport was lost): nothing is retried, and nothing is reported against a
    // stream that is gone.
    c = run({ noStream: true });
    c.sandbox._sfuProduceLost(7, 'failed');
    c.timers.pop()();
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepStrictEqual(c.events, [], 'no stream: nothing is reported');
    assert.deepStrictEqual(c.signals, [], 'and nothing is asked of the server');

    console.log('studio-recovery-report: ok');
})().catch((e) => { console.error(e); process.exit(1); });
