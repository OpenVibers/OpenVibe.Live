'use strict';
/**
 * A viewer's picture starts on a keyframe, and mediasoup sends no video until one comes (12-15, the owner: "make the
 * response times quicker"; a phone viewer's first frame took 11-15 s at 150 ms and a 4x CPU,
 * live-phone-harness/firstframe.js). The consumer asked for keyframes 0, 0.4 and 1.2 s after it was made, before the
 * viewer's connection could carry anything: the server's log showed #1 and #2 before "DTLS: connected", so the picture
 * waited for #3 (1.7 s from connection to picture). Now a transport that connects asks at once for every video it carries.
 */
const assert = require('assert');
const { EventEmitter } = require('events');

(async () => {
    const sfu = require('../server/streaming/webrtc-sfu');
    const asked = [];
    const consumerOf = (id, kind) => Object.assign(new EventEmitter(), { id, kind, closed: false, paused: false, producerId: 'p1',
        rtpParameters: { codecs: [] }, requestKeyFrame: async () => { asked.push(id); } });
    let made = null;
    const fakeTransport = () => {
        const t = Object.assign(new EventEmitter(), { id: 'tv1', closed: false, dtlsParameters: { role: 'server' }, iceParameters: {}, iceCandidates: [],
            consume: async ({ producerId }) => { made = consumerOf(`c-${producerId}`, producerId === 'pa' ? 'audio' : 'video'); return made; } });
        return t;
    };
    let transport = null;
    sfu.worker = { createRouter: async () => ({ rtpCapabilities: { codecs: [] }, canConsume: () => true, createWebRtcTransport: async () => (transport = fakeTransport()) }) };
    sfu.ready = true;
    const room = await sfu.getOrCreateRoom('stream-9');
    await sfu.createTransport('stream-9', 'peer-1');
    assert.ok(transport, 'a viewer transport');
    room.transports.set('peer-1-tv1', transport);
    await sfu.consume('stream-9', 'peer-1', 'tv1', 'pv', {});
    await sfu.consume('stream-9', 'peer-1', 'tv1', 'pa', {});
    // Another viewer's video on another transport is not asked for when this one connects.
    room.consumers.set('c-other', { consumer: consumerOf('c-other', 'video'), peerId: 'peer-2', transportId: 'tv2' });
    await new Promise((r) => setTimeout(r, 60));   // past the consumer's own first timed request (0 s; the next is at 0.4 s)
    asked.length = 0;
    transport.emit('dtlsstatechange', 'connecting');
    await new Promise((r) => setImmediate(r));
    assert.deepStrictEqual(asked, [], 'nothing asked while connecting');
    transport.emit('dtlsstatechange', 'connected');
    await new Promise((r) => setImmediate(r));
    assert.deepStrictEqual(asked.filter((x) => x === 'c-pv'), ['c-pv'], 'connected: a keyframe at once for the video it carries');
    assert.ok(!asked.includes('c-pa') && !asked.includes('c-other'), 'never for its sound, nor another transport');

    // Clean up: the timed requests of the two consumers.
    await new Promise((r) => setTimeout(r, 1300));
    sfu.rooms.clear(); sfu.worker = null; sfu.ready = false;
    console.log('viewer-keyframe-on-connect: a viewer transport that connects asks at once for a keyframe for its video');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
