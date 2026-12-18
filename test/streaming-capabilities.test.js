'use strict';
// GET /api/v1/streaming/capabilities (plan-streaming-core-1218 step 8): what Live accepts and serves, as
// streaming.capabilities@1, built from what this server runs. Checks a production-like config, development's http
// (URLs the contract cannot describe are left out), the real config's mediasoup codecs, the public route's headers,
// and the contract itself once openvibe-contracts 0.475.0 is pinned.
const assert = require('assert');
const http = require('http');
const express = require('express');
const { capabilities, route } = require('../server/streaming/capabilities');

const codecs = [{ kind: 'audio', mimeType: 'audio/opus' }, { kind: 'video', mimeType: 'video/VP8' }, { kind: 'video', mimeType: 'video/H264' }, { kind: 'video', mimeType: 'video/H264' }];
const prod = { baseUrl: 'https://openvibe.live', whip: { publicUrl: 'https://openvibe.live/', enabled: true }, rtmp: { host: 'ingest.openvibe.live', port: 1935 }, mediasoup: { mediaCodecs: codecs } };

(async () => {
    const c = capabilities(prod);
    assert.deepStrictEqual(c.ingest, [
        { kind: 'webrtc', codecs: ['opus', 'vp8', 'h264'], url: 'wss://openvibe.live/ws/broadcast', enabled: true },
        { kind: 'whip', codecs: ['opus', 'vp8', 'h264'], url: 'https://openvibe.live/whip', enabled: true },
        { kind: 'rtmp', codecs: ['h264', 'aac'], url: 'rtmp://ingest.openvibe.live/live', enabled: true },
        { kind: 'jsmpeg', codecs: ['mpeg1', 'mp2'], enabled: true },
    ], 'every ingest kind Live runs, codecs from mediasoup (each once)');
    assert.deepStrictEqual(c.egress.map((e) => `${e.tech}:${e.latency_class}`), ['webrtc:realtime', 'mse:low', 'jsmpeg:low'], 'the techs offers.js can offer');
    assert.deepStrictEqual(c.transcode, { allowed: false, targets: [] }, 'Live re-encodes nothing');
    assert.strictEqual(c.service, 'live');

    // WHIP switched off says so; RTMP on another port shows it.
    const off = capabilities({ ...prod, whip: { publicUrl: 'https://openvibe.live', enabled: false }, rtmp: { host: 'ingest.openvibe.live', port: 1936 } });
    assert.strictEqual(off.ingest.find((i) => i.kind === 'whip').enabled, false);
    assert.strictEqual(off.ingest.find((i) => i.kind === 'rtmp').url, 'rtmp://ingest.openvibe.live:1936/live');

    // Development: http/ws URLs are not describable, so they are left out rather than wrong.
    const dev = capabilities({ baseUrl: 'http://localhost:3000', whip: { publicUrl: 'http://localhost:3000', enabled: false }, rtmp: { host: 'localhost', port: 1935 }, mediasoup: { mediaCodecs: codecs } });
    assert.strictEqual(dev.ingest.find((i) => i.kind === 'webrtc').url, undefined);
    assert.strictEqual(dev.ingest.find((i) => i.kind === 'whip').url, undefined);
    assert.strictEqual(dev.ingest.find((i) => i.kind === 'rtmp').url, 'rtmp://localhost/live');
    assert.ok(!JSON.stringify(dev).includes('null'), 'no nulls in the document');

    // The real config: mediasoup's codecs are found (an empty list once hid them).
    const real = capabilities(require('../server/config'));
    assert.ok(real.ingest[0].codecs.length >= 2 && real.ingest[0].codecs.includes('opus'), `real mediasoup codecs: ${real.ingest[0].codecs}`);

    // The contract, from openvibe-contracts 0.475.0 on (schema() throws for one the pinned version lacks).
    const contracts = require('openvibe-contracts');
    let known = false;
    try { known = !!contracts.schema('streaming.capabilities@1'); } catch { known = false; }
    if (known) {
        for (const d of [c, off, dev, real]) {
            const r = contracts.validate('streaming.capabilities@1', d);
            assert.ok(r.valid, `streaming.capabilities@1: ${JSON.stringify(r.errors).slice(0, 400)}`);
        }
    }

    // The public route: JSON, cached a minute, readable from any page.
    const app = express();
    app.get('/api/v1/streaming/capabilities', route);
    const server = await new Promise((ok) => { const s = app.listen(0, '127.0.0.1', () => ok(s)); });
    try {
        const res = await new Promise((ok, no) => http.get(`http://127.0.0.1:${server.address().port}/api/v1/streaming/capabilities`, (r) => {
            let body = ''; r.on('data', (d) => { body += d; }); r.on('end', () => ok({ status: r.statusCode, headers: r.headers, body }));
        }).on('error', no));
        assert.strictEqual(res.status, 200);
        assert.strictEqual(res.headers['cache-control'], 'public, max-age=60');
        assert.strictEqual(res.headers['access-control-allow-origin'], '*');
        const doc = JSON.parse(res.body);
        assert.strictEqual(doc.service, 'live');
        assert.ok(!/stream_key|streamKey|token|secret/i.test(res.body), 'nothing private in the answer');
    } finally { server.close(); }
    console.log(`streaming-capabilities: ingest/egress from what Live runs, dev URLs left out, public route${known ? ', streaming.capabilities@1 valid' : ' (contract check waits for openvibe-contracts 0.475.0)'}`);
})().catch((e) => { console.error(e); process.exit(1); });
