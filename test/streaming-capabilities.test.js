'use strict';
// GET/HEAD/OPTIONS of the real public mounting helper, followed by the unchanged, credentialed global CORS.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const express = require('express');
const { capabilities, mountPublicCapabilities } = require('../server/streaming/capabilities');
const { createAllowlistedCors } = require('../server/web/cors-allowlist');
const installed = require('openvibe-contracts');
const { version } = require('openvibe-contracts/package.json');
const ref = 'streaming.capabilities@1';
const route = '/api/v1/streaming/capabilities';
const foreign = 'https://reader.example';
const trusted = 'https://trusted.example';
const sibling = route + '/sibling';

const codecs = [
    { mimeType: 'audio/opus' }, { mimeType: 'video/VP8' }, { mimeType: 'video/H264' },
    { mimeType: 'video/H264' }, { mimeType: 'video/codec name beyond syntax' },
];
const config = {
    baseUrl: 'https://live.example',
    whip: { publicUrl: 'https://publish.example/', enabled: true },
    rtmp: { host: 'ingest.example', port: 1935 },
    mediasoup: { mediaCodecs: codecs },
};
const ready = { sfu: true, broadcast: true, whip: true, rtmp: true };
const wantedCodecs = ['opus', 'vp8', 'h264'];
const expected = {
    service: 'live',
    ingest: [
        { kind: 'webrtc', url: 'wss://live.example/ws/broadcast', codecs: wantedCodecs, enabled: true },
        { kind: 'whip', url: 'https://publish.example/whip', codecs: wantedCodecs, enabled: true },
        { kind: 'rtmp', url: 'rtmp://ingest.example/live', enabled: true },
    ],
    egress: [{ tech: 'webrtc', codecs: wantedCodecs, latency_class: 'realtime', enabled: true }],
    transcode: { allowed: false, targets: [] },
};
const none = { service: 'live', ingest: [], egress: [], transcode: { allowed: false, targets: [] } };

function supports(registry) {
    try { return registry.resolve(ref).id === 'streaming.capabilities' && typeof registry.validate === 'function'; }
    catch { return false; }
}

(async () => {
    assert.deepEqual(capabilities(config, ready), expected, 'verified ordinary playback and configured ingress with actual listeners only');
    assert.deepEqual(capabilities(config, {}), none, 'configuration alone proves no active capability');
    // The pinned RTMP driver's nested TCP server is authoritative, not construction of a driver or config.
    const rtmpEngine = require('../server/streaming/rtmp-server');
    const restored = rtmpEngine.nms;
    try {
        rtmpEngine.nms = null;
        assert.equal(rtmpEngine.hasIngestListener(), false);
        rtmpEngine.nms = { nrs: { tcpServer: { listening: false } } };
        assert.equal(rtmpEngine.hasIngestListener(), false, 'driver constructed but bind not complete');
        rtmpEngine.nms.nrs.tcpServer.listening = true;
        assert.equal(rtmpEngine.hasIngestListener(), true);
    } finally { rtmpEngine.nms = restored; }
    assert.deepEqual(capabilities(config, { ...ready, sfu: false }).ingest, [expected.ingest[2]], 'SFU failure leaves only independently listening RTMP');
    const noSignal = capabilities(config, { ...ready, broadcast: false });
    assert.deepEqual(noSignal.egress, [], 'no active broadcast signaling means no WebRTC viewer capability');
    assert.deepEqual(noSignal.ingest.map(x => x.kind), ['whip', 'rtmp'], 'WHIP is an independently mounted handler');
    assert.deepEqual(capabilities({ ...config, whip: { ...config.whip, enabled: false } }, ready).ingest.map(x => x.kind),
        ['webrtc', 'rtmp'], 'the public WHIP discovery switch does not invent an endpoint');
    assert.deepEqual(capabilities(config, { ...ready, whip: false, rtmp: false }).ingest.map(x => x.kind),
        ['webrtc'], 'missing SDP handler and failed bind are not enabled');
    for (const baseUrl of ['http://localhost:3000', 'https://localhost', 'not an origin', 'https://live.example/nested', 'https:live.example']) {
        const doc = capabilities({ ...config, baseUrl, whip: { publicUrl: baseUrl, enabled: true } }, ready);
        assert.deepEqual(doc, none, 'unverified or development addresses do not become public endpoints: ' + baseUrl);
    }
    for (const publicUrl of ['https://publish.example/?mode=lab', 'https://publish.example/#docs', 'https://localhost/']) {
        const out = capabilities({ ...config, whip: { publicUrl, enabled: true } }, ready);
        assert.deepEqual(out.ingest.map(x => x.kind), ['webrtc', 'rtmp'], 'never serialize unsuitable WHIP origin');
    }
    const behindEdge = capabilities({ ...config, rtmp: { host: 'ingest.example:8443', port: 1936 } }, ready);
    assert.equal(behindEdge.ingest[2].url, 'rtmp://ingest.example:8443/live', 'a configured external port is not appended twice');
    const atTheDoor = capabilities({ ...config, rtmp: { host: 'ingest.example', port: 1938, publicPort: 1935 } }, ready);
    assert.equal(atTheDoor.ingest[2].url, 'rtmp://ingest.example/live', 'Live listens elsewhere behind the door: streamers are still told the public port');
    for (const host of ['localhost', 'ingest.example/path', 'ingest.example?mode=lab', 'ingest.example:99999', '10.0.0.1']) {
        assert.deepEqual(capabilities({ ...config, rtmp: { host, port: 1935 } }, ready).ingest.map(x => x.kind),
            ['webrtc', 'whip'], 'no RTMP endpoint from an unsuitable configured authority');
    }
    assert.equal('codecs' in expected.ingest[2], false, 'RTMP transport does not prove an encoder profile');

    const [major, minor] = version.split('.').map(Number);
    assert.ok(supports(installed) || (major === 0 && minor < 475), `Contracts ${version} must resolve ${ref}`);
    const checkouts = process.env.LIVE_TEST_CAPABILITIES_CONTRACTS;
    const realRegistry = checkouts ? require(path.resolve(checkouts)) : supports(installed) ? installed : null;
    if (realRegistry) assert.equal(supports(realRegistry), true, 'exact local validator fixture must resolve the contract');
    const testRegistry = {
        resolve(name) { assert.equal(name, ref); return { id: 'streaming.capabilities', version: '1.0.0' }; },
        validate(name, doc) { assert.equal(name, ref); assert.deepEqual(doc, expected); return { valid: true }; },
    };
    if (realRegistry) {
        for (const doc of [expected, none, noSignal, behindEdge, capabilities(config, { ...ready, whip: false })]) {
            const checked = realRegistry.validate(ref, doc);
            assert.ok(checked.valid, JSON.stringify(checked.errors));
        }
    }

    const source = fs.readFileSync(path.join(__dirname, '../server/index.js'), 'utf8');
    const mounted = source.indexOf("require('./streaming/capabilities').mountPublicCapabilities(app,");
    assert.ok(mounted > source.indexOf('createWhipHostRedirect({') && mounted < source.indexOf('createAllowlistedCors({'),
        'actual app preserves WHIP host redirect and reaches only the capability mount before global CORS');

    async function runServer(contracts, test) {
        let current = ready;
        let validations = 0;
        let siblingCalls = 0;
        const app = express();
        mountPublicCapabilities(app, { config, readRuntime: () => current, contracts: {
            resolve: contracts.resolve.bind(contracts),
            validate: (name, doc) => { validations++; return contracts.validate(name, doc); },
        } });
        app.use(createAllowlistedCors({ isAllowedOrigin: (origin) => origin === trusted }));
        app.use((err, req, res, next) => err.message === 'Origin not allowed by CORS' ? res.status(403).json({ error: 'Origin not allowed' }) : next(err));
        app.get(sibling, (req, res) => {
            siblingCalls++;
            res.set('Cache-Control', 'private, no-store').json({ protectedFixture: true });
        });
        const server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
        try {
            const base = `http://127.0.0.1:${server.address().port}`;
            const request = (p = route, { method = 'GET', origin, headers = {} } = {}) =>
                fetch(base + p, { method, headers: { ...(origin ? { Origin: origin } : {}), ...headers } });
            await test({ request, set: (state) => { current = state; }, counts: () => ({ validations, siblingCalls }) });
        } finally {
            await new Promise(resolve => server.close(resolve));
        }
    }

    await runServer(realRegistry || testRegistry, async ({ request, counts, set }) => {
        for (const origin of [undefined, trusted, foreign]) {
            const res = await request(route, { origin, headers: { Cookie: 'fixture=yes' } });
            assert.equal(res.status, 200);
            assert.deepEqual(await res.json(), expected, 'anonymous metadata is identical for every origin and does not use cookies');
            assert.equal(res.headers.get('access-control-allow-origin'), '*');
            assert.equal(res.headers.has('access-control-allow-credentials'), false);
            assert.equal(res.headers.get('cross-origin-resource-policy'), 'cross-origin');
            assert.equal(res.headers.get('cache-control'), 'public, max-age=60, must-revalidate');
            assert.ok(!/(^|,)\s*Origin\b/i.test(res.headers.get('vary') || ''), 'public representation does not vary by origin');
        }
        const head = await request(route, { method: 'HEAD', origin: foreign });
        assert.equal(head.status, 200);
        assert.equal(head.headers.get('access-control-allow-origin'), '*');
        assert.equal(await head.text(), '');
        const opts = await request(route, { method: 'OPTIONS', origin: foreign,
            headers: { 'Access-Control-Request-Method': 'GET', 'Access-Control-Request-Headers': 'accept,content-type' } });
        assert.equal(opts.status, 204);
        assert.equal(opts.headers.get('access-control-allow-origin'), '*');
        assert.equal(opts.headers.has('access-control-allow-credentials'), false);
        for (const headers of [{ 'Access-Control-Request-Method': 'POST' }, { 'Access-Control-Request-Headers': 'Authorization' }]) {
            const bad = await request(route, { method: 'OPTIONS', origin: foreign, headers });
            assert.equal(bad.status, 403);
            assert.equal(bad.headers.has('access-control-allow-origin'), false);
        }
        for (const [p, method] of [[sibling, 'GET'], [route + '/', 'GET'], [route, 'POST']]) {
            const siblingRejection = await request(p, { origin: foreign, method });
            assert.equal(siblingRejection.status, 403, 'no exemption for another path or method');
            assert.equal(siblingRejection.headers.has('access-control-allow-origin'), false);
        }
        const allowed = await request(sibling, { origin: trusted });
        assert.equal(allowed.status, 200);
        assert.equal(allowed.headers.get('access-control-allow-origin'), trusted);
        assert.equal(allowed.headers.get('access-control-allow-credentials'), 'true');
        assert.equal(allowed.headers.get('cache-control'), 'private, no-store');
        assert.deepEqual(counts(), { validations: 4, siblingCalls: 1 });
        set({ drill: true });
        const drill = await request(route, { origin: foreign });
        assert.equal(drill.status, 503);
        assert.equal(drill.headers.get('cache-control'), 'no-store');
        assert.ok(!('ingest' in await drill.json()), 'restore drills advertise no ingest or playback');
    });

    const unknown = { resolve() { throw new Error('earlier Contracts pin'); }, validate() { assert.fail('no missing schema validation'); } };
    for (const registry of [unknown, ...(supports(installed) ? [] : [installed]), { ...testRegistry, validate: () => ({ valid: false }) }]) {
        await runServer(registry, async ({ request }) => {
            const res = await request(route, { origin: foreign });
            assert.equal(res.status, 503, 'unknown or invalid contract is never a cached success');
            assert.equal(res.headers.get('cache-control'), 'no-store');
            assert.deepEqual(await res.json(), { error: 'Streaming capabilities unavailable' });
        });
    }

    console.log(`streaming-capabilities: runtime/flags, validated public response, GET/HEAD/OPTIONS and untouched credentialed sibling (${realRegistry ? 'actual' : 'fixture'} registry)`);
})().catch(err => { console.error(err); process.exit(1); });
