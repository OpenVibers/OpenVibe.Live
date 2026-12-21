'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { createOnscreenOcr, createOnscreenTracker } = require('../server/ai/viewers/onscreen');
const { OCR_SUBPROTOCOL, OCR_PATH } = require('../server/ai/viewers/ocr-ephemeral');

const frame = 'data:image/jpeg;base64,AAAA';
const expect = { id: null, retained: false, engine: 'local', cost_usd: 0, text: 'Local synthetic cue', confidence: 80,
    answer: { engine: 'local', confidence: 80, words: [] } };
const blank = { ...expect, text: '', empty: true, blank: true, confidence: 0, answer: { engine: 'local', confidence: 0, words: [] } };
const row = { id: 71, user_id: 81, is_live: true, ai_viewers_enabled: true, consent_version: '1',
    managed_kind: 'agent', managed_stream_id: 91, publication_key: 'fixture-key', privacy_generation: '1', protocol: 'rtmp',
    agent_visibility: 'public', agent_state: 'live', curtain_up: false, vision_policy: 'periodic' };
const deferred = () => { let done; return { promise: new Promise(resolve => { done = resolve; }), done }; };
const alive = async (p) => {
    const hold = setTimeout(() => {}, 2000);
    try { return await p; } finally { clearTimeout(hold); }
};

function setup(mode = {}) {
    const observations = { auth: 0, sockets: [], prepares: [], binary: [], captures: 0 };
    class Socket extends EventEmitter {
        constructor(protocol) {
            super();
            this.protocol = mode.badProtocol ? 'other.protocol' : protocol;
            this.readyState = 0;
            queueMicrotask(() => {
                if (mode.handshakeFailed) { this.emit('error', new Error('not an upgrade')); return; }
                this.readyState = 1;
                this.emit('open');
            });
        }

        text(message, binary = false) {
            this.emit('message', Buffer.from(typeof message === 'string' ? message : JSON.stringify(message)), binary);
        }

        send(data, { binary }, cb) {
            if (binary) {
                observations.binary.push({ socket: this, body: Buffer.from(data) });
                cb();
                if (mode.noResult) return;
                queueMicrotask(() => {
                    const result = { type: 'result', version: 1, nonce: this.nonce, ocr: expect };
                    this.text(mode.result ? mode.result(result) : result, mode.binaryResult);
                });
                return;
            }
            const msg = JSON.parse(data);
            assert.deepEqual(Object.keys(msg).sort(), ['nonce', 'type', 'version']);
            assert.equal(msg.type, 'prepare');
            assert.equal(msg.version, 1);
            assert.match(msg.nonce, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
            this.nonce = msg.nonce;
            observations.prepares.push({ socket: this, nonce: this.nonce });
            cb();
            if (mode.noReady) return;
            queueMicrotask(() => {
                if (mode.closeEarly) { this.terminate(); return; }
                const ready = { type: 'ready', version: 1, nonce: this.nonce, retention: { kind: 'none', days: 0 }, max_frame_bytes: 32 };
                this.text(mode.ready ? mode.ready(ready) : ready, mode.binaryReady);
            });
        }

        terminate() {
            if (this.readyState === 3) return;
            this.readyState = 3;
            queueMicrotask(() => this.emit('close'));
        }
    }
    const reader = createOnscreenOcr({
        visionUrl: mode.visionUrl ?? 'https://fixture.example',
        authHeaders: async () => {
            observations.auth++;
            return mode.noGrant ? {} : { Authorization: 'Bearer inert-fixture-live' };
        },
        timeoutMs: mode.timeoutMs ?? (mode.noReady || mode.noResult ? 60 : 1000),
        openSocket: (url, protocol, options) => {
            assert.equal(url, 'wss://fixture.example' + OCR_PATH);
            assert.equal(protocol, OCR_SUBPROTOCOL);
            assert.equal(options.headers.Authorization, 'Bearer inert-fixture-live');
            assert.equal(options.followRedirects, false);
            const s = new Socket(protocol);
            observations.sockets.push(s);
            return s;
        },
    });
    let state = row;
    const tracker = createOnscreenTracker({
        ocr: reader,
        resolveStream: async (_identity, { phase }) => mode.resolve ? mode.resolve(state, phase) : state,
        captureFrame: async (_source, gate) => {
            observations.captures++;
            return mode.capture ? mode.capture(gate) : frame;
        },
    });
    return { reader, tracker, observations, state: (v) => { state = v; } };
}

async function beforeFrameMatrix() {
    for (const mode of [
        { visionUrl: 'http://fixture.example' }, { visionUrl: 'wss://fixture.example/wrong-path' }, { noGrant: true },
        { handshakeFailed: true }, { badProtocol: true }, { closeEarly: true }, { noReady: true },
        { binaryReady: true }, { ready: () => 'not JSON' }, { ready: (m) => ({ ...m, type: 'ack' }) },
        { ready: (m) => ({ ...m, nonce: 'different' }) }, { ready: (m) => ({ ...m, version: 2 }) },
        { ready: (m) => ({ ...m, retention: { kind: 'temporary', days: 30 } }) },
        { ready: (m) => ({ ...m, retention: { kind: 'none', days: 1 } }) },
        { ready: (m) => ({ ...m, retention: { kind: 'none', days: '0' } }) },
        { ready: (m) => ({ ...m, retention: undefined }) }, { ready: (m) => ({ ...m, max_frame_bytes: 0 }) },
        { ready: (m) => ({ ...m, max_frame_bytes: '32' }) }, { ready: (m) => ({ ...m, max_frame_bytes: 2.5 }) },
        { ready: (m) => ({ ...m, max_frame_bytes: undefined }) }, { ready: (m) => ({ ...m, extra: true }) },
    ]) {
        const f = setup(mode);
        assert.equal(await alive(f.tracker.sample(row)), null);
        assert.equal(f.observations.captures, 0);
        assert.equal(f.observations.binary.length, 0);
        assert.equal(f.tracker.snapshot(row.id), null);
    }
    const bounded = setup({ ready: (m) => ({ ...m, max_frame_bytes: 2 }) });
    assert.equal(await bounded.tracker.sample(row), null);
    assert.equal(bounded.observations.captures, 1);
    assert.equal(bounded.observations.binary.length, 0);
}
async function results() {
    const positive = setup();
    const q = await positive.tracker.sample(row);
    assert.deepEqual(q.ocr, ['Local synthetic cue']);
    assert.equal(await positive.tracker.sample(row), null, 'repeated valid cue is quiet');
    assert.equal(positive.observations.sockets.length, 2);
    assert.notEqual(positive.observations.prepares[0].nonce, positive.observations.prepares[1].nonce);
    for (let i = 0; i < 2; i++) {
        assert.equal(positive.observations.binary[i].socket, positive.observations.prepares[i].socket);
        assert.deepEqual(positive.observations.binary[i].body, Buffer.alloc(3));
    }
    for (const mode of [
        { result: (m) => ({ ...m, ocr: blank }) }, { noResult: true }, { binaryResult: true },
        { result: (m) => ({ ...m, nonce: 'wrong' }) },
        { result: (m) => ({ ...m, type: 'error', ocr: undefined, code: 'temporary' }) },
        { result: (m) => ({ ...m, ocr: { ...expect, retained: true } }) },
        { result: (m) => ({ ...m, ocr: { ...expect, text: '', blank: true } }) },
        { result: (m) => ({ ...m, ocr: { ...expect, engine: 'paid', cost_usd: 1 } }) },
    ]) {
        const f = setup(mode);
        assert.equal(await alive(f.tracker.sample(row)), null);
        assert.equal(f.observations.binary.length, 1);
        assert.equal(f.tracker.snapshot(row.id), null);
    }
}

async function signalAndFreshAuthority() {
    for (const update of [
        { vision_policy: 'off' }, { curtain_up: true }, { slots: { 91: false } }, { publication_key: 'new-fixture-key' },
        { vision_policy: 'when_addressed' }, { user_id: 82 }, { consent_version: '2' }, { privacy_generation: '2' },
        'forget', 'close', 'clear',
    ]) {
        const entered = deferred();
        const resume = deferred();
        const f = setup({ capture: async () => { entered.done(); await resume.promise; return frame; } });
        const running = f.tracker.sample(row);
        await entered.promise;
        if (update === 'forget') f.tracker.forget(row.id);
        else if (update === 'clear') f.tracker.clear();
        else if (update === 'close') f.observations.sockets[0].terminate();
        else f.state({ ...row, ...update });
        resume.done();
        assert.equal(await running, null);
        assert.equal(f.observations.binary.length, 0, JSON.stringify(update));
        assert.equal(f.tracker.snapshot(row.id), null);
    }
    const checked = deferred();
    const resume = deferred();
    const f = setup({ resolve: async (state, phase) => {
        if (phase === 'before-upload') { checked.done(); await resume.promise; }
        return state;
    } });
    const work = f.tracker.sample(row);
    await checked.promise;
    f.observations.sockets[0].terminate();
    resume.done();
    assert.equal(await work, null);
    assert.equal(f.observations.binary.length, 0);
}

(async () => {
    await beforeFrameMatrix();
    await results();
    await signalAndFreshAuthority();
    console.log('ai-viewers-ocr-ephemeral: readiness, exactly one socket and frame, zero pre-authorization bytes, cancellation and no HTTP fallback');
})().catch(error => { console.error(error); process.exitCode = 1; });
