'use strict';
// Actual OCR tracker + capture adapter. The camera, decoder, DB authority, and Vision reply are inert.
const assert = require('node:assert/strict');
const cp = require('node:child_process');
const fs = require('node:fs');
const { EventEmitter } = require('node:events');
const { createOnscreenTracker } = require('../server/ai/viewers/onscreen');
const stub = (name, exports) => {
    const id = require.resolve(name);
    require.cache[id] = { id, filename: id, loaded: true, exports };
};

const id = 881;
const owner = 882;
const ownerKey = 'synthetic-owner-slot';
const currentId = 'synthetic-current';
const mockJpeg = Buffer.alloc(600, 0x65);
const expectedFrame = 'data:image/jpeg;base64,' + mockJpeg.toString('base64');
const verified = { id: 'verified-stream-video', state: 'sending' };
const wrong = { id: 'stale-stream-video', state: 'sending' };
const history = [];
let rtmpAlive, sfuAlive, avail, rotated, onFrame, onRead, onActivate, resolveGrant, ocrCalls;

function reset() {
    history.length = 0; rtmpAlive = sfuAlive = avail = true;
    rotated = false; ocrCalls = 0;
    onFrame = onRead = onActivate = () => {};
    resolveGrant = () => true;
}

stub('../server/db/database', { getUserById: async () => {
    history.push('default-key lookup');
    return { stream_key: 'other-synthetic-feed' };
} });
stub('../server/streaming/rtp-ports', { allocateRtpPair: async () => ({ rtpPort: 28000, rtcpPort: 28001 }) });
stub('../server/streaming/webrtc-sfu', {
    async waitForProducer() { return null; }, // the old permissive selector does not prove a live source
    async producerLiveness(room, kind) {
        assert.deepEqual([room, kind], ['stream-' + id, 'video']);
        if (!avail) throw Error('synthetic unavailable video');
        return [wrong, verified];
    },
    producerEvidenceCurrent(room, candidate) { assert.equal(room, 'stream-' + id); return !!sfuAlive && candidate === verified; },
    closeProducerProbes() {},
    async createPlainConsumer(room, producer, host, port, rtcp, options) {
        assert.deepEqual([room, producer, host, port, rtcp, options],
            ['stream-' + id, verified.id, '127.0.0.1', 28000, 28001, { paused: true }]);
        history.push('paused consumer');
        return { transportId: 'selected', payloadType: 96, clockRate: 90000 };
    },
    async setPlainConsumerPaused(room, transport, paused) {
        assert.deepEqual([room, transport, paused], ['stream-' + id, 'selected', false]);
        history.push('activated consumer');
        onActivate();
    },
    closePlainConsumer(room, transport) {
        assert.deepEqual([room, transport], ['stream-' + id, 'selected']);
        history.push('released consumer');
    },
});
stub('../server/streaming/rtmp-server', {
    capturePublication(key, stream, user) {
        history.push('RTMP lookup');
        return rtmpAlive && key === ownerKey && stream === id && user === owner
            ? { id: currentId, current: () => rtmpAlive && !rotated } : null;
    },
});

const realSpawn = cp.spawn;
cp.spawn = (cmd, args) => {
    assert.equal(cmd, 'ffmpeg');
    const input = args[args.indexOf('-i') + 1];
    history.push(input.endsWith('.sdp') ? 'verified RTP sampled' : input);
    fs.writeFileSync(args.at(-1), mockJpeg);
    onFrame();
    const inert = new EventEmitter();
    inert.kill = () => inert.emit('close', null);
    queueMicrotask(() => inert.emit('close', 0));
    return inert;
};

const fixture = (extra = {}) => ({
    id, user_id: owner, is_live: 1, ai_viewers_enabled: 1, vision_policy: 'periodic',
    managed_kind: 'normal', publication_key: ownerKey, protocol: 'webrtc', ...extra,
});
function tracker(extra, grants = {}) {
    return createOnscreenTracker({
        resolveStream: async () => resolveGrant() ? fixture(extra) : null,
        revalidate: grants.revalidate,
        ocr: { async open({ signal }) {
            return { signal, close() {}, async sendFrame(frame, { stillEligible }) {
                if (!await stillEligible(signal)) return null;
                assert.equal(frame, expectedFrame);
                ocrCalls++;
                await onRead();
                return { id: null, retained: false, engine: 'local', cost_usd: 0, text: 'Synthetic title', answer: {} };
            } };
        } },
    });
}
const sample = (t) => t.sample({ id, user_id: owner });

(async () => {
    reset(); avail = false;
    assert.equal(await sample(tracker()), null, 'missing WebRTC video must not read the owner’s other RTMP feed');
    assert.deepEqual(history, []);
    assert.equal(ocrCalls, 0);

    reset();
    assert.equal(await sample(tracker({ protocol: 'jsmpeg' })), null, 'unsupported source is not a permission to fall back');
    assert.deepEqual(history, []);

    reset();
    assert.deepEqual((await sample(tracker())).ocr, ['Synthetic title']);
    assert.deepEqual(history, ['paused consumer', 'activated consumer', 'verified RTP sampled', 'released consumer']);
    assert.equal(ocrCalls, 1);

    reset(); onActivate = () => { resolveGrant = () => false; };
    assert.equal(await sample(tracker()), null, 'revocation during transport activation prevents decode');
    assert.deepEqual(history, ['paused consumer', 'activated consumer', 'released consumer']);
    assert.equal(ocrCalls, 0);

    reset(); onFrame = () => { sfuAlive = false; };
    assert.equal(await sample(tracker()), null, 'a departed SFU source cannot upload a captured artifact');
    assert.equal(ocrCalls, 0);

    for (const [label, opt, gone] of [
        ['wrong RTMP key', { protocol: 'rtmp', publication_key: 'other-key' }, false],
        ['absent managed RTMP key', { protocol: 'rtmp', managed_stream_id: 32, publication_key: null }, false],
        ['stale RTMP publisher', { protocol: 'rtmp' }, true],
    ]) {
        reset(); if (gone) rtmpAlive = false;
        assert.equal(await sample(tracker(opt)), null, label);
        assert.ok(!history.some(x => x.startsWith('http') || x === 'default-key lookup'), label + ': no unverified read');
        assert.equal(ocrCalls, 0, label);
    }

    reset();
    const rt = { protocol: 'rtmp' };
    assert.deepEqual((await sample(tracker(rt))).ocr, ['Synthetic title']);
    assert.match(history[1], /\/live\/synthetic-owner-slot\.flv\?ov_ocr_publication=synthetic-current$/);
    assert.equal(ocrCalls, 1);

    reset();
    onFrame = () => { rotated = true; };
    assert.equal(await sample(tracker(rt)), null, 'same-key RTMP replacement during capture cannot upload');
    assert.equal(ocrCalls, 0);

    for (const transport of ['webrtc', 'rtmp']) {
        reset(); onRead = () => { sfuAlive = false; rotated = true; };
        const old = tracker({ protocol: transport });
        assert.equal(await sample(old), null, transport + ' source replacement during OCR cannot emit or update state');
        assert.equal(ocrCalls, 1);
        assert.equal(old.snapshot(id), null);
    }
    console.log('onscreen publication: no cross-source fallback, current SFU and exact RTMP pin, capture and emission fences');
})().catch((err) => { console.error(err); process.exitCode = 1; }).finally(() => { cp.spawn = realSpawn; });
