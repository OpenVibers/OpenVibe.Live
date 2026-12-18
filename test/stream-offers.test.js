'use strict';
// server/streaming/offers.js (plan-streaming-core-1218 step 3): one place says how a channel stream can be played.
// endpointFor() keeps the endpoint today's player reads (it was copied into three routes); offersFor() says the same as a
// streaming.offer@1 document for the shared player. Checks every protocol, that no URL carries a query or credential,
// the http/ws form off https, and (once openvibe-contracts has streaming.offer@1, 0.475.0) the contract itself.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { endpointFor, offersFor } = require('../server/streaming/offers');

const LIVE = { baseUrl: 'https://openvibe.live' };
const relay = { getChannelInfo: (key) => (key === 'k-up' ? { videoPort: 9711, audioPort: 9712, viewers: 3 } : null) };
const webrtcEndpoint = async (id) => (id === 7 ? { roomId: 'stream-7', signalingUrl: 'wss://ingest.openre.stream/w/ses_01KA0000000000000000000000' } : { roomId: `stream-${id}` });

(async () => {
    // endpointFor: exactly what the routes set before (stream-player.js reads these).
    assert.deepStrictEqual(await endpointFor({ id: 3, protocol: 'jsmpeg' }, { key: 'k-up', jsmpegRelay: relay, webrtcEndpoint }), { videoPort: 9711, audioPort: 9712, viewers: 3 });
    assert.strictEqual(await endpointFor({ id: 3, protocol: 'jsmpeg' }, { key: 'k-down', jsmpegRelay: relay, webrtcEndpoint }), null, 'a relay channel that is not up: null, as before');
    assert.deepStrictEqual(await endpointFor({ id: 5, protocol: 'webrtc' }, { jsmpegRelay: relay, webrtcEndpoint }), { roomId: 'stream-5' });
    assert.deepStrictEqual(await endpointFor({ id: 9, protocol: 'rtmp' }, { jsmpegRelay: relay, webrtcEndpoint }), { flvUrl: '/api/streams/rtmp-proxy/9.flv' });
    assert.strictEqual(await endpointFor({ id: 9, protocol: 'carrier-pigeon' }, { jsmpegRelay: relay, webrtcEndpoint }), undefined, 'an unknown protocol sets nothing');

    const doc = (stream, endpoint, opts = LIVE) => offersFor(stream, endpoint, opts);
    const webrtc = doc({ id: 5, protocol: 'webrtc' }, { roomId: 'stream-5' });
    assert.deepStrictEqual(webrtc, { stream_id: '5', live: true, audience: 'public', offers: [{ tech: 'webrtc', url: 'wss://openvibe.live/ws/broadcast', latency_class: 'realtime', path: 'passthrough', container: 'rtp', dvr: false, audience: 'public', authorization: 'anonymous', delivery: 'direct' }] });
    assert.strictEqual(doc({ id: 7, protocol: 'webrtc' }, await webrtcEndpoint(7)).offers[0].url, 'wss://ingest.openre.stream/w/ses_01KA0000000000000000000000', 'OpenRestream\'s viewer signaling when the stream is mirrored');
    assert.strictEqual(doc({ id: 7, protocol: 'webrtc' }, { signalingUrl: 'wss://evil.example/x' }).offers[0].url, 'wss://openvibe.live/ws/broadcast', 'any other signaling URL is ignored');

    const jsmpeg = doc({ id: 3, protocol: 'jsmpeg' }, { videoPort: 9711 });
    assert.deepStrictEqual(jsmpeg.offers, [{ tech: 'jsmpeg', url: 'wss://openvibe.live:9711', latency_class: 'low', path: 'transcode', container: 'mpegts', codecs: ['mpeg1', 'mp2'], dvr: false, audience: 'public', authorization: 'anonymous', delivery: 'direct' }]);
    assert.deepStrictEqual(doc({ id: 3, protocol: 'jsmpeg' }, null).offers, [], 'no relay channel, no offer');
    assert.deepStrictEqual(doc({ id: 3, protocol: 'jsmpeg' }, { videoPort: 'x' }).offers, [], 'a port that is not a port, no offer');

    const rtmp = doc({ id: 9, protocol: 'rtmp' }, { flvUrl: '/api/streams/rtmp-proxy/9.flv' });
    assert.deepStrictEqual(rtmp.offers, [{ tech: 'mse', url: 'https://openvibe.live/api/streams/rtmp-proxy/9.flv', latency_class: 'low', path: 'remux', container: 'flv', mime: 'video/mp4; codecs="avc1.42E01E,mp4a.40.2"', codecs: ['h264', 'aac'], audience: 'public', authorization: 'anonymous', delivery: 'direct' }]);
    assert.deepStrictEqual(doc({ id: 9, protocol: 'carrier-pigeon' }, undefined).offers, []);

    // Development (http): the same offers on http/ws, which only loopback players accept.
    assert.strictEqual(doc({ id: 5, protocol: 'webrtc' }, {}, { baseUrl: 'http://localhost:3000' }).offers[0].url, 'ws://localhost:3000/ws/broadcast');
    assert.strictEqual(doc({ id: 3, protocol: 'jsmpeg' }, { videoPort: 9711 }, { baseUrl: 'http://localhost:3000' }).offers[0].url, 'ws://localhost:9711');

    // No offer URL ever carries a query, a fragment or user info (a credential has nowhere to go).
    for (const d of [webrtc, jsmpeg, rtmp]) for (const o of d.offers) {
        const u = new URL(o.url);
        assert.ok(!u.search && !u.hash && !u.username && !u.password, `clean URL: ${o.url}`);
    }

    // The contract itself, from openvibe-contracts 0.475.0 on (the pin round turns this on).
    const contracts = require('openvibe-contracts');
    // schema() throws for a contract the pinned version does not have (contracts.ids is the id helpers, not a list).
    let known = false;
    try { known = !!contracts.schema('streaming.offer@1'); } catch { known = false; }
    if (known) {
        for (const d of [webrtc, doc({ id: 7, protocol: 'webrtc' }, await webrtcEndpoint(7)), jsmpeg, rtmp]) {
            const r = contracts.validate('streaming.offer@1', d);
            assert.ok(r.valid, `streaming.offer@1: ${JSON.stringify(r.errors).slice(0, 400)}`);
        }
    }

    // The three viewer routes (channel, streams list, one stream) use the module; none keeps its own copy. The
    // broadcaster's ingest endpoint (stream key, rtmpUrl) is another thing and keeps its own.
    const routes = fs.readFileSync(path.join(__dirname, '..', 'server', 'streaming', 'routes.js'), 'utf8');
    assert.strictEqual((routes.match(/streamOffers\.endpointFor\(/g) || []).length, 3, 'the channel, streams and stream routes ask offers.js');
    assert.ok(!/\.endpoint = jsmpegRelay\.getChannelInfo\(/.test(routes), 'no per-protocol viewer endpoint copy left in routes.js');
    console.log(`stream-offers: endpoints as before (3 routes), one offer per protocol, clean URLs${known ? ', streaming.offer@1 valid' : ' (contract check waits for openvibe-contracts 0.475.0)'}`);
})().catch((e) => { console.error(e); process.exit(1); });
