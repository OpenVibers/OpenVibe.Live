'use strict';
/**
 * Server request analytics wiring (plan-analytics-1219 P1): Live's requests counted by
 * openvibe-sdk/analytics collect() and delivered to Network's P1 ingest, like every other
 * service's collector. With ANALYTICS_INGEST_URL unset the builder returns null and
 * nothing is mounted; configured, requests are counted with a service token scoped
 * network.analytics.ingest, visitors are salted daily hashes (never a raw address) and
 * no account is named; a half-configured env (ingest without a visitor key) stays off
 * instead of throwing at boot, and a failing token endpoint never breaks a request.
 *
 *   node test/analytics-collect.test.js
 */
const assert = require('assert');
const http = require('http');
const express = require('express');
const { gracefulStop } = require('openvibe-sdk/service');
const { createAnalyticsCollector, withAnalyticsFlush } = require('../server/analytics-collect');

const VISITOR_KEY = Buffer.alloc(32, 23).toString('base64url');
const CONFIG = { baseUrl: 'https://openvibe.live' };
const silent = { warn() {}, log() {}, error() {} };
const LIVE_ENV = {
    OV_NETWORK_INTERNAL_URL: 'http://network.test',
    OV_OAUTH_CLIENT_ID: 'live',
    OV_OAUTH_CLIENT_SECRET: 'shh',
};

function fakeFetch(calls, { tokenStatus = 200, onIngest } = {}) {
    return async (url, init = {}) => {
        const u = String(url);
        if (u.includes('/oauth/token')) {
            calls.tokens.push({ url: u, body: String(init.body || '') });
            if (tokenStatus !== 200) return new Response('no', { status: tokenStatus });
            return new Response(JSON.stringify({ access_token: 'svc-token-1', expires_in: 300 }), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        calls.ingest.push({
            url: u,
            auth: init.headers && typeof init.headers.get === 'function' ? init.headers.get('authorization') : (init.headers || {}).authorization,
            body: JSON.parse(String(init.body || '{}')),
        });
        if (onIngest) await onIngest();
        return new Response(null, { status: 202 });
    };
}

function builder(over = {}) {
    return createAnalyticsCollector({ config: CONFIG, log: silent, env: { ...LIVE_ENV }, ...over });
}

async function request(port, path, headers = {}, method = 'GET') {
    return new Promise((resolve, reject) => {
        http.request({ host: '127.0.0.1', port, path, headers, method }, (res) => {
            res.resume();
            res.on('end', () => resolve(res.statusCode));
        }).on('error', reject).end();
    });
}

async function verifyShutdown() {
    const modes = ['disabled', 'healthy', 'failed', 'stalled'];
    for (const [tight, mode] of [false, true].flatMap((tight) => modes.map((mode) => [tight, mode]))) {
        const caseName = (tight ? 'short' : 'ordinary') + ' shutdown budget, collector ' + mode;
        const drainMs = tight ? 100 : 4000;
        const deadlineMs = tight ? 750 : 5000;
        let shutdownDeadline;
        let slowRequest;
        let entered;
        const calls = { tokens: [], ingest: [] };
        let release;
        let announce;
        const held = new Promise((resolve) => { release = resolve; });
        const started = new Promise((resolve) => { announce = resolve; });
        const collector = mode === 'disabled' ? builder() : builder({
            env: { ...LIVE_ENV, ANALYTICS_INGEST_URL: 'https://network.test/api/v1/analytics/ingest', ANALYTICS_VISITOR_KEY: VISITOR_KEY },
            fetchImpl: fakeFetch(calls, {
                tokenStatus: mode === 'failed' ? 500 : 200,
                onIngest: mode === 'stalled' ? () => { announce(); return held; }
                    : mode === 'healthy' ? () => new Promise((resolve) => setTimeout(resolve, 25)) : undefined,
            }),
        });
        const app = express();
        if (collector) app.use(collector);
        app.get('/api/ping', (_req, res) => res.send('ok'));
        const slowEntered = new Promise((resolve) => { entered = resolve; });
        app.get('/held', () => entered());
        const phases = [];
        const finish = (name) => async () => {
            if (tight) await new Promise((resolve) => setTimeout(resolve, 12));
            phases.push(name);
        };
        const server = http.createServer(app);
        const stopper = gracefulStop({
            server, signals: false, drainMs, deadlineMs, exit() {}, log: silent,
            // Model a slow required stop step and a request that uses the entire HTTP drain.
            stop: tight ? [() => new Promise((resolve) => setTimeout(resolve, 450))] : [],
            close: withAnalyticsFlush(() => collector, [
                finish('legacy analytics'),
                finish('telemetry retention'),
                finish('telemetry'),
                finish('database'),
            ], { shutdownDeadline: () => shutdownDeadline, log: silent }),
        });
        await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
        try {
            assert.strictEqual(await request(server.address().port, '/api/ping'), 200, mode + ': the request succeeds');
            if (mode === 'stalled') {
                void collector.flush();
                let watchdog;
                try {
                    await Promise.race([started, new Promise((_resolve, reject) => {
                        watchdog = setTimeout(() => reject(new Error('test ingest did not start')), 3000);
                    })]);
                } finally {
                    clearTimeout(watchdog);
                }
                assert.strictEqual(await request(server.address().port, '/api/ping'), 200);
                assert.strictEqual(collector.stats().buffered, 2, 'one in-flight event and one queued');
            }
            if (tight) {
                slowRequest = http.get({ host: '127.0.0.1', port: server.address().port, path: '/held' });
                slowRequest.on('error', () => {}); // the real SDK cuts the unfinished request at drainMs
                await slowEntered;
            }
            shutdownDeadline = performance.now() + deadlineMs;
            assert.strictEqual(await stopper.stop(), 0, caseName + ': required close did not hit the shutdown deadline');
            assert.deepStrictEqual(phases, ['legacy analytics', 'telemetry retention', 'telemetry', 'database'], caseName);
            if (mode === 'disabled' || mode === 'failed') assert.strictEqual(calls.ingest.length, 0, mode);
            if (mode === 'healthy') assert.strictEqual(collector.stats().delivered, 1, 'healthy shutdown flushes the queue');
            if (mode === 'stalled') {
                assert.strictEqual(collector.stats().buffered, 2, 'critical close completed while optional delivery was still stalled');
            }
        } finally {
            slowRequest?.destroy();
            release();
            if (collector) await collector.stop();
            if (server.listening) await new Promise((resolve) => server.close(resolve));
        }
    }

    const stages = [];
    const expired = withAnalyticsFlush(() => ({ stop() { stages.push('optional'); } }), [
        () => stages.push('required'),
    ], { shutdownDeadline: () => performance.now(), log: silent });
    for (const step of expired) await step();
    assert.deepStrictEqual(stages, ['required'], 'optional work is skipped if it would cut into required close time');
}

(async () => {
    // Unset: off, nothing mounted.
    assert.strictEqual(builder({ env: { ...LIVE_ENV } }), null, 'no ingest URL: collector off');
    assert.strictEqual(builder({
        env: { ...LIVE_ENV, LIVE_DRILL: '1', ANALYTICS_INGEST_URL: 'https://network.test/api/v1/analytics/ingest', ANALYTICS_VISITOR_KEY: VISITOR_KEY },
    }), null, 'restore drill: collector off even when fully configured (no background work)');

    // Half-configured: ingest without a visitor key (or without a service secret) stays off, never throws at boot.
    assert.strictEqual(builder({ env: { ...LIVE_ENV, ANALYTICS_INGEST_URL: 'https://network.test/api/v1/analytics/ingest' } }), null,
        'ingest without visitor key: collector off');
    assert.strictEqual(builder({
        env: { ANALYTICS_INGEST_URL: 'https://network.test/api/v1/analytics/ingest', ANALYTICS_VISITOR_KEY: VISITOR_KEY },
    }), null, 'ingest + key but no service secret: collector off');

    // Configured: a request is counted, token scoped to the ingest capability, visitor hashed, no account named.
    const calls = { tokens: [], ingest: [] };
    const collector = builder({
        fetchImpl: fakeFetch(calls),
        env: { ...LIVE_ENV, ANALYTICS_INGEST_URL: 'https://network.test/api/v1/analytics/ingest', ANALYTICS_VISITOR_KEY: VISITOR_KEY },
    });
    assert.ok(collector, 'configured collector exists');
    const app = express();
    app.use(collector);
    app.get('/api/ping', (req, res) => res.json({ ok: true }));
    // The real handovers and Media routers, with only fictional upstream rows and no network calls.
    const stub = (path, exports) => { require.cache[require.resolve(path)] = { loaded: true, exports }; };
    stub('../server/db/database', {});
    stub('../server/streaming/recorder', { getActiveRecording: () => null });
    stub('../server/media-client', {
        getVod: async () => null,
        getClip: async () => null,
        listVods: async () => ({ vods: [] }),
        listClips: async () => ({ clips: [] }),
    });
    require('../server/web/paste-handover').register(app);
    require('../server/web/video-handover').register(app);
    // These two handlers in server/index.js redirect; only the route metadata is relevant here.
    app.get('/p/:slug/raw', (_req, res) => res.redirect('https://community.test'));
    app.get('/p/:slug/screenshot', (_req, res) => res.redirect('https://media.test'));
    app.use('/api/vods', require('../server/media-proxy/vods'));
    app.use('/api/clips', require('../server/media-proxy/clips'));
    const server = app.listen(0, '127.0.0.1');
    await new Promise((r) => server.on('listening', r));
    const cases = [
        ['GET', '/api/ping', 200, '/api/ping'],
        ['GET', '/vod/424242?t=123456', 301, '/vod/:id'],
        ['GET', '/vod/424242', 301, '/vod/:id', { 'cf-connecting-ip': '203.0.113.9' }],
        ['GET', '/vod/424242', 301, '/vod/:id', { 'x-forwarded-for': '203.0.113.7, 192.0.2.1' }],
        ['HEAD', '/VOD/424242/', 301, '/vod/:id', { 'sec-gpc': '1' }],
        ['GET', '/VoDs/424242', 301, '/vods/:id'],
        ['GET', '/ClIp/515151', 301, '/clip/:id'],
        ['GET', '/clips/515151/', 301, '/clips/:id'],
        ['GET', '/api/vods/424242', 404, '/api/vods/:id'],
        ['HEAD', '/aPi/CLIPS/515151', 404, '/api/clips/:id'],
        ['GET', '/api/vods/424242/context', 404, '/api/vods/:id/context'],
        ['GET', '/API/VODS/StReAm/616161/ReCoRdInG', 401, '/api/vods/stream/:streamId/recording'],
        ['GET', '/api/vods/stream/616161/live', 404, '/api/vods/stream/:streamId/live'],
        ['POST', '/api/vods/stream/616161/chunk', 401, '/api/vods/stream/:streamId/chunk'],
        ['POST', '/api/vods/stream/616161/finalize', 401, '/api/vods/stream/:streamId/finalize'],
        ['GET', '/api/vods/clips/stream/616161', 200, '/api/vods/clips/stream/:streamId'],
        ['POST', '/API/VODS/ClIpS/515151/TrIm', 401, '/api/vods/clips/:id/trim'],
        ['GET', '/api/vods', 200, '/api/vods'],
        ['GET', '/api/clips/', 200, '/api/clips'],
        ['GET', '/api/vods/MINE', 401, '/api/vods/mine'],
        ['GET', '/api/clips/settings/channel', 401, '/api/clips/settings/channel'],
        ['GET', '/api/vods/424242/synthetic-private-tail', 404, null],
        ['GET', '/p/synthetic-paste', 301, '/p/:slug'],
        ['GET', '/P/synthetic-paste/RAW', 302, '/p/:slug/raw'],
        ['GET', '/p/synthetic-paste/screenshot', 302, '/p/:slug/screenshot'],
    ];
    try {
        for (const [method, path, status, , ip = { 'cf-connecting-ip': '203.0.113.7' }] of cases) {
            assert.strictEqual(await request(server.address().port, path, { 'user-agent': 'parity-agent', ...ip }, method),
                status, method + ' ' + path);
        }
        await collector.stop();
    } finally {
        await new Promise((resolve) => server.close(resolve));
    }
    assert.ok(calls.tokens.length >= 1, 'a service token was minted');
    assert.match(calls.tokens[0].body, /scope=network\.analytics\.ingest|network\.analytics\.ingest/, 'token scoped to analytics ingest');
    assert.ok(calls.ingest.length >= 1, 'events were ingested');
    assert.strictEqual(calls.ingest[0].auth, 'Bearer svc-token-1');
    const body = JSON.stringify(calls.ingest.map((c) => c.body));
    const events = calls.ingest.flatMap((c) => c.body.events || []);
    assert.deepStrictEqual(events.map((e) => [e.method, e.status, e.route]),
        cases.map(([method, , status, route]) => [method, status, route]), 'only real route patterns leave Live');
    assert.ok(events.every((e) => e.site === 'openvibe.live' && e.account === null));
    assert.doesNotMatch(body, /127\\.0\\.0\\.1|203\\.0\\.113\\.[79]|192\\.0\\.2\\.1|synthetic-|"(route|url)"[^,]*(424242|515151|616161|123456)/,
        'no raw client address, URL, or resolved identifier is sent');
    // Same user agent + trusted IP across proxy headers hashes to the same visitor; a different IP doesn't.
    assert.match(events[1].visitor, /^[0-9a-f]{64}$/);
    assert.notStrictEqual(events[1].visitor, events[2].visitor);
    assert.strictEqual(events[1].visitor, events[3].visitor);
    assert.strictEqual(events[4].anonymous, true);
    assert.strictEqual(events[4].visitor, null);
    assert.strictEqual(events[4].session, null);
    await verifyShutdown();

    console.log('analytics-collect: all checks passed');
})().catch((e) => { console.error(e); process.exit(1); });
