'use strict';
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const sfu = require('../server/streaming/webrtc-sfu');
const { subscribeInboundMediaPayload } = require('../server/streaming/rtp-trace');

const next = () => new Promise(setImmediate);

(async () => {
    const events = [];
    const id = 'recorder-shared-trace-fixture';
    const producer = Object.assign(new EventEmitter(), {
        kind: 'video', observer: new EventEmitter(), rtpParameters: { codecs: [{ mimeType: 'video/VP8', payloadType: 96 }] },
        async enableTraceEvent(types) { events.push(types); },
    });
    const transport = { iceState: 'connected', dtlsState: 'connected' };
    sfu.rooms.set(id, { transports: new Map([['b-t', transport]]), producers: new Map([
        ['video', { producer, peerId: 'b', transportId: 't' }],
    ]) });
    const samples = new Map();
    const check = () => sfu.producerLiveness(id, 'video', samples, { deadline: Date.now() + 1500 });
    let delivered = 0;
    let releaseSibling;
    const packet = (payloadSize) => producer.emit('trace', {
        type: 'rtp', direction: 'in', info: { rtpPacket: { payloadType: 96, payloadSize } },
    });
    try {
        // Both orderings: later subscribers cannot disable a trace another path is still using.
        assert.equal((await check())[0].state, 'waiting');
        releaseSibling = subscribeInboundMediaPayload(producer, () => { delivered++; });
        assert.equal(producer.listenerCount('trace'), 1);
        packet(0);
        assert.equal((await check())[0].state, 'waiting');
        assert.equal(delivered, 0);
        packet(128);
        await next();
        assert.equal((await check())[0].state, 'sending');
        packet(128);
        assert.equal(delivered, 2, 'recorder releasing first leaves the shared trace running');
        assert.deepEqual(events, [['rtp']]);
        releaseSibling();
        await next();
        assert.deepEqual(events, [['rtp'], []]);

        sfu.closeProducerProbes(samples);
        releaseSibling = subscribeInboundMediaPayload(producer, () => { delivered++; });
        assert.equal((await check())[0].state, 'waiting');
        releaseSibling();
        await next();
        assert.deepEqual(events, [['rtp'], [], ['rtp']], 'sibling releasing first leaves the recorder listening');
        packet(128);
        assert.equal((await check())[0].state, 'sending');
        await next();
        assert.deepEqual(events, [['rtp'], [], ['rtp'], []]);
        assert.equal(producer.listenerCount('trace'), 0);
        console.log('recorder-shared-rtp-trace: recorder and sibling share one native trace and release independently');
    } finally {
        releaseSibling?.();
        sfu.closeProducerProbes(samples);
        sfu.rooms.delete(id);
    }
})().catch(err => { console.error(err); process.exitCode = 1; });
