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
const { createAnalyticsCollector } = require('../server/analytics-collect');

const VISITOR_KEY = Buffer.alloc(32, 23).toString('base64url');
const CONFIG = { baseUrl: 'https://openvibe.live' };
const silent = { warn() {}, log() {}, error() {} };
const LIVE_ENV = {
    OV_NETWORK_INTERNAL_URL: 'http://network.test',
    OV_OAUTH_CLIENT_ID: 'live',
    OV_OAUTH_CLIENT_SECRET: 'shh',
};

function fakeFetch(calls, { tokenStatus = 200 } = {}) {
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
        return new Response(null, { status: 202 });
    };
}

function builder(over = {}) {
    return createAnalyticsCollector({ config: CONFIG, log: silent, env: { ...LIVE_ENV }, ...over });
}

async function get(port, path, headers = {}) {
    return new Promise((resolve, reject) => {
        http.get({ host: '127.0.0.1', port, path, headers }, (res) => {
            res.resume();
            res.on('end', () => resolve(res.statusCode));
        }).on('error', reject);
    });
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
    // The real mounts: watch redirects (video-handover) and the API detail routers.
    require('../server/web/video-handover').register(app);
    app.use('/api/vods', require('../server/media-proxy/vods'));
    app.use('/api/clips', require('../server/media-proxy/clips'));
    const server = app.listen(0, '127.0.0.1');
    await new Promise((r) => server.on('listening', r));
    try {
        assert.strictEqual(await get(server.address().port, '/api/ping'), 200);
        const UA = { 'user-agent': 'parity-agent' };
        for (const path of ['/vod/424242', '/vods/424242', '/clip/515151', '/clips/515151']) {
            assert.strictEqual(await get(server.address().port, path, { ...UA, 'cf-connecting-ip': '203.0.113.7' }), 301, `${path} redirect`);
        }
        assert.strictEqual(await get(server.address().port, '/vod/424242', { ...UA, 'cf-connecting-ip': '203.0.113.9' }), 301);
        await get(server.address().port, '/api/vods/424242', { ...UA, 'cf-connecting-ip': '203.0.113.7' });
        await get(server.address().port, '/api/clips/515151', { ...UA, 'cf-connecting-ip': '203.0.113.7' });
        await collector.flush().catch(() => {});
        // The collector batches on a timer; give the ingest one tick, then stop it flush-first.
        await new Promise((r) => setTimeout(r, 50));
        await collector.stop();
    } finally {
        server.close();
    }
    assert.ok(calls.tokens.length >= 1, 'a service token was minted');
    assert.match(calls.tokens[0].body, /scope=network\.analytics\.ingest|network\.analytics\.ingest/, 'token scoped to analytics ingest');
    assert.ok(calls.ingest.length >= 1, 'events were ingested');
    assert.strictEqual(calls.ingest[0].auth, 'Bearer svc-token-1');
    const body = JSON.stringify(calls.ingest[0].body);
    assert.ok(body.includes('openvibe.live'), 'event names the Live site');
    assert.ok(!body.includes('127.0.0.1'), 'no raw client address in the payload');
    const accounts = [];
    (function walk(v) { if (Array.isArray(v)) return v.forEach(walk); if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) { if (k === 'account') accounts.push(x); else walk(x); } })(calls.ingest[0].body);
    assert.ok(accounts.length >= 1 && accounts.every((a) => a === null), 'no account is named (account stays null without identify())');
    const events = calls.ingest.flatMap((c) => c.body.events || []);
    const byRoute = (r) => events.filter((e) => e.route === r);
    for (const template of ['/vod/:id', '/vods/:id', '/clip/:id', '/clips/:id', '/api/vods/:id', '/api/clips/:id']) {
        assert.ok(byRoute(template).length >= 1, `template recorded: ${template} (seen: ${[...new Set(events.map((e) => e.route))].join(', ')})`);
    }
    assert.ok(!events.some((e) => /424242|515151/.test(String(e.route))), 'no resolved identifier in any route template');
    const vVisitors = new Set(byRoute('/vod/:id').map((e) => e.visitor));
    assert.ok(vVisitors.size >= 2, 'same user agent behind the proxy still splits into distinct visitors by trusted address');
    const { liveRouteTemplate } = require('../server/analytics-collect');
    assert.strictEqual(liveRouteTemplate({ originalUrl: '/api/vods/424242/context?x=1' }), '/api/vods/:id/context', 'API subpaths keep their literal tail');
    assert.strictEqual(liveRouteTemplate({ originalUrl: '/vods' }), undefined, 'the /vods list keeps the SDK default template');

    // Refused token endpoint: the request still succeeds (counting never breaks serving).
    const calls2 = { tokens: [], ingest: [] };
    const collector2 = builder({
        fetchImpl: fakeFetch(calls2, { tokenStatus: 500 }),
        env: { ...LIVE_ENV, ANALYTICS_INGEST_URL: 'https://network.test/api/v1/analytics/ingest', ANALYTICS_VISITOR_KEY: VISITOR_KEY },
    });
    assert.ok(collector2, 'collector builds even though its token endpoint will fail');
    const app2 = express();
    app2.use(collector2);
    app2.get('/api/ping', (req, res) => res.json({ ok: true }));
    const server2 = app2.listen(0, '127.0.0.1');
    await new Promise((r) => server2.on('listening', r));
    try {
        assert.strictEqual(await get(server2.address().port, '/api/ping'), 200, 'request unaffected by token failure');
        await collector2.stop();
    } finally {
        server2.close();
    }

    console.log('analytics-collect: all checks passed');
})().catch((e) => { console.error(e); process.exit(1); });
