'use strict';
/**
 * The admin capability diagnostic (plan-streaming-core order step 8 tail):
 * GET /api/admin/streaming-capabilities names, per ingest kind and egress
 * tech, whether it is advertised and the first gate that kept it out — the
 * same gates capabilities() applies, cross-checked against the builder's own
 * output for every combination. The mount sits behind auth+admin middleware.
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { capabilities, capabilityReport, mountAdminCapabilities } = require('../server/streaming/capabilities');

const config = {
    baseUrl: 'https://live.example',
    whip: { publicUrl: 'https://publish.example/', enabled: true },
    rtmp: { host: 'ingest.example', port: 1935 },
    mediasoup: { mediaCodecs: [{ mimeType: 'video/H264' }, { mimeType: 'audio/opus' }] },
};
const ready = { sfu: true, broadcast: true, whip: true, rtmp: true };

function consistent(cfg, rt, reportRt = rt) {
    const advertised = capabilities(cfg, rt);
    const report = capabilityReport(cfg, reportRt, advertised);
    assert.deepEqual(report.advertised, advertised, 'report carries the exact public doc');
    for (const row of report.ingest) {
        assert.equal(row.advertised, row.reason === null, `${row.kind}: advertised iff reason null`);
        assert.equal(advertised.ingest.some((i) => i.kind === row.kind), row.advertised,
            `${row.kind}: report agrees with the builder`);
    }
    for (const row of report.egress) {
        assert.equal(advertised.egress.some((e) => e.tech === row.tech), row.advertised,
            `${row.tech}: report agrees with the builder`);
    }
    assert.deepEqual(report.transcode, { allowed: false, targets: [], reason: 'transcode_not_configured' },
        'transcode mirrors the builder (not wired to config), never overclaims');
    return report;
}

const gate = (report, side, name) => report[side].find((r) => (r.kind || r.tech) === name).reason;

// All ready: everything advertised, drill false.
let report = consistent(config, ready);
assert.equal(gate(report, 'ingest', 'webrtc'), null);
assert.equal(gate(report, 'ingest', 'whip'), null);
assert.equal(gate(report, 'ingest', 'rtmp'), null);
assert.equal(report.drill, false);

// Each gate, in builder order.
assert.equal(gate(consistent({ ...config, baseUrl: 'http://localhost:3000' }, ready), 'ingest', 'webrtc'), 'no_public_origin');
assert.equal(gate(consistent({ ...config, baseUrl: 'http://localhost:3000' }, ready), 'ingest', 'rtmp'), 'no_public_origin');
assert.equal(gate(consistent(config, { ...ready, sfu: false }), 'ingest', 'webrtc'), 'sfu_not_ready');
assert.equal(gate(consistent(config, { ...ready, sfu: false }), 'ingest', 'whip'), 'sfu_not_ready');
assert.equal(gate(consistent(config, { ...ready, broadcast: false }), 'egress', 'webrtc'), 'broadcast_not_ready');
assert.equal(gate(consistent({ ...config, whip: { ...config.whip, enabled: false } }, ready), 'ingest', 'whip'), 'whip_disabled');
assert.equal(gate(consistent({ ...config, whip: { publicUrl: 'http://127.0.0.1:9000/', enabled: true } }, ready), 'ingest', 'whip'), 'no_public_whip_url');
assert.equal(gate(consistent(config, { ...ready, whip: false }), 'ingest', 'whip'), 'whip_not_ready');
assert.equal(gate(consistent({ ...config, rtmp: null }, ready), 'ingest', 'rtmp'), 'rtmp_not_configured');
assert.equal(gate(consistent(config, { ...ready, rtmp: false }), 'ingest', 'rtmp'), 'rtmp_not_listening');
// First failing gate wins: bad origin + sfu down still reports the origin.
assert.equal(gate(consistent({ ...config, baseUrl: 'not an origin' }, { ...ready, sfu: false }), 'ingest', 'webrtc'), 'no_public_origin');
// Null/empty runtime: every runtime gate fails closed, nothing advertised.
report = consistent(config, {}, null);
assert.equal(report.ingest.every((r) => !r.advertised), true);
assert.equal(report.drill, false);
// Drill is reported, not hidden (the handler still answers admins in a drill).
assert.equal(consistent(config, { ...ready, drill: true }).drill, true);

// The mount: guard order, no-store, contract gate, report body.
function mount({ contracts, runtime }) {
    const calls = [];
    const app = { get: (p, ...mw) => calls.push({ p, mw }) };
    const auth = (req, res, next) => next();
    const admin = (req, res, next) => next();
    mountAdminCapabilities(app, { config, readRuntime: () => (typeof runtime === 'function' ? runtime() : runtime), contracts, requireAuth: auth, requireAdmin: admin });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].p, '/api/admin/streaming-capabilities');
    assert.deepEqual(calls[0].mw.slice(0, 2), [auth, admin], 'auth then admin, before the handler');
    const handler = calls[0].mw[2];
    const res = {
        headers: {}, code: null, body: null,
        set(k, v) { this.headers[k] = v; return this; },
        status(c) { this.code = c; return this; },
        json(b) { this.body = b; return this; },
    };
    handler({}, res);
    return res;
}
const okContracts = { resolve: () => ({ id: 'streaming.capabilities', version: '1.2.0' }), validate: () => ({ valid: true }) };
let res = mount({ contracts: okContracts, runtime: ready });
assert.equal(res.headers['Cache-Control'], 'no-store');
assert.equal(res.body.service, 'live');
assert.equal(res.body.ingest.length, 3);
assert.equal(res.body.advertised.service, 'live');

res = mount({ contracts: okContracts, runtime: { ...ready, drill: true } });
assert.equal(res.body.drill, true, 'a drill still answers the operator view (marked)');
assert.equal(res.code, null, 'not the public 503');

res = mount({ contracts: { resolve: () => { throw new Error('nope'); }, validate: () => ({ valid: true }) }, runtime: ready });
assert.equal(res.code, 503, 'no registry: unavailable, never a guess');
assert.deepEqual(res.body, { error: 'Streaming capabilities unavailable' });

res = mount({ contracts: { resolve: () => ({ id: 'streaming.capabilities', version: '1.2.0' }), validate: () => ({ valid: false }) }, runtime: ready });
assert.equal(res.code, 503, 'invalid doc: unavailable, same contract gate as the public mount');

res = mount({ contracts: okContracts, runtime: () => { throw new Error('boom'); } });
assert.equal(res.code, 503, 'a throwing runtime read answers 503, not a crash');

// Wiring: index.js mounts it right after the public mount with the admin guard.
const index = fs.readFileSync(path.join(__dirname, '..', 'server/index.js'), 'utf8');
const pub = index.indexOf('mountPublicCapabilities(app');
const adm = index.indexOf('mountAdminCapabilities(app');
assert.ok(pub > 0 && adm > pub, 'admin mount follows the public mount in index.js');
assert.match(index.slice(adm, adm + 700), /requireAdmin: permissions\.requireAdmin/, 'admin guard wired from permissions');
const limiterAt = index.indexOf("app.use('/api/', apiLimiter)");
const banAt = index.indexOf('const ipBan = await readIpBan(req.ip)');
assert.ok(limiterAt > 0 && banAt > 0, 'rate limiter and network ban found in index.js');
assert.ok(adm > limiterAt && adm > banAt, 'admin mount sits with the other admin routes, behind the CORS allowlist, rate limits and the network ban');

// The docs say the operator view answers during a drill on purpose (and that the public route does not).
const streamsApi = fs.readFileSync(path.join(__dirname, '..', 'docs', 'streams-api.md'), 'utf8');
const adminDoc = streamsApi.slice(streamsApi.indexOf('**Admin diagnostic:**'));
assert.ok(streamsApi.includes('**Admin diagnostic:** `GET /api/admin/streaming-capabilities`'), 'streams-api.md documents the admin view');
assert.match(adminDoc.slice(0, 900), /still answers during a restore drill, on purpose/, 'the doc says a drill still answers the admin view');
assert.match(adminDoc.slice(0, 900), /"drill": true/, 'the doc names the drill flag in the answer');

console.log('streaming-capabilities-admin: all checks passed');
