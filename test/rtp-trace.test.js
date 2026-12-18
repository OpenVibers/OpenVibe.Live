'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { subscribeInboundMediaPayload } = require('../server/streaming/rtp-trace');

const yieldTurn = () => new Promise(resolve => setImmediate(resolve));

function producer({ delayed = false, codecs = [] } = {}) {
    const out = Object.assign(new EventEmitter(), {
        observer: new EventEmitter(),
        asked: [],
        pending: [],
        nativeRtp: false,
        closed: false,
        rtpParameters: { codecs },
        enableTraceEvent(types) {
            this.asked.push(types);
            const apply = () => { this.nativeRtp = types.includes('rtp'); };
            if (!delayed) { apply(); return Promise.resolve(); }
            return new Promise((resolve, reject) => this.pending.push((err) => {
                if (err) return reject(err);
                apply(); resolve();
            }));
        },
        packet(payloadSize = 80n, payloadType = 96, direction = 'in') {
            if (this.nativeRtp) this.emit('trace', { type: 'rtp', direction, info: { rtpPacket: { payloadSize, payloadType } } });
        },
        close() {
            this.closed = true; this.nativeRtp = false;
            this.observer.emit('close');
        },
    });
    return out;
}

(async () => {
    const shared = producer();
    let a = 0, b = 0;
    const one = subscribeInboundMediaPayload(shared, () => { a++; one(); });
    const two = subscribeInboundMediaPayload(shared, () => b++);
    assert.deepEqual(shared.asked, [['rtp']]);
    assert.equal(shared.listenerCount('trace'), 1);
    shared.packet(0n);
    shared.packet(80n, 96, 'out');
    shared.packet(80n, 127);
    assert.deepEqual([a, b], [0, 0], 'padding, probation, and outbound packets prove nothing');
    shared.packet();
    await yieldTurn();
    assert.deepEqual([a, b], [1, 1]);
    assert.deepEqual(shared.asked, [['rtp']], 'releasing owner A never disables owner B');
    shared.packet();
    assert.deepEqual([a, b], [1, 2], 'a packet can still reach the owner who kept its lease');
    two(); two();
    await yieldTurn();
    assert.deepEqual(shared.asked, [['rtp'], []]);
    assert.equal(shared.listenerCount('trace'), 0);

    const dynamic = producer({ codecs: [{ payloadType: 127, mimeType: 'video/VP8' }] });
    let observed = 0, closed = 0;
    subscribeInboundMediaPayload(dynamic, () => observed++, { onStop: () => closed++ });
    dynamic.packet(36n, 127);
    assert.equal(observed, 1, 'a real negotiated codec is valid even at payload type 127');
    dynamic.close();
    assert.equal(closed, 1);
    assert.equal(dynamic.listenerCount('trace'), 0);
    assert.equal(dynamic.listenerCount('transportclose'), 0);

    const handoff = producer({ delayed: true });
    const before = subscribeInboundMediaPayload(handoff, () => {});
    handoff.pending.shift()();
    await yieldTurn();
    before();
    const immediate = subscribeInboundMediaPayload(handoff, () => {});
    await yieldTurn();
    assert.deepEqual(handoff.asked, [['rtp']], 'a same-turn handoff does not toggle the worker');
    immediate();
    await yieldTurn();
    assert.deepEqual(handoff.asked, [['rtp'], []]);
    let laterPackets = 0;
    const later = subscribeInboundMediaPayload(handoff, () => laterPackets++);
    assert.equal(handoff.pending.length, 1, 'a newer enable cannot run concurrently with an older disable');
    handoff.pending.shift()();
    await yieldTurn();
    assert.deepEqual(handoff.asked, [['rtp'], [], ['rtp']]);
    handoff.pending.shift()();
    await yieldTurn();
    handoff.packet();
    assert.equal(laterPackets, 1, 'the completed disable never clobbers a later subscriber');
    later();
    await yieldTurn();
    handoff.pending.shift()();
    await yieldTurn();
    assert.equal(handoff.listenerCount('trace'), 0);

    const refused = producer({ delayed: true });
    let failed = 0;
    subscribeInboundMediaPayload(refused, () => {}, { onStop: () => failed++ });
    subscribeInboundMediaPayload(refused, () => {}, { onStop: () => failed++ });
    refused.pending.shift()(new Error('native trace refused'));
    await yieldTurn();
    assert.equal(failed, 2, 'native failure unhooks and stops both logical subscribers');
    assert.equal(refused.listenerCount('trace'), 0);
    console.log('rtp-trace: shared leases, native transition ordering, and real payload checks passed');
})().catch(err => { console.error(err); process.exitCode = 1; });
