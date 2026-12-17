'use strict';
// POST /api/csp-report and the credentialed CORS allow-list (server/web/cors-allowlist.js, mounted by server/index.js).
// A CSP violation report is sent by the browser itself, from whatever origin the page had; it carries no credentials
// and is only counted. The allow-list refused the ones that did not come from the site's own origin (12-10 to 12-16:
// 8,442 from Applebot, each a 403). They are now counted whatever Origin they carry, and nothing else about the
// allow-list changed: every other path and method from a foreign origin is still refused with 403 before any route,
// an allowed origin still gets its credentialed grant, and a report from a foreign origin gets no grant back.
//   node --import ./test/helpers/pg-preload.mjs test/csp-report-cors.test.js
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const express = require('express');
const { createAllowlistedCors } = require('../server/web/cors-allowlist');

const REPORT = { 'csp-report': { 'violated-directive': 'img-src', 'blocked-uri': 'https://images.example/cat.png' } };
const FOREIGN = ['null', 'https://example.com', 'https://openvibe.live.evil.example', 'http://openvibe.live', 'chrome-extension://abcdefghijklmnopabcdefghijklmnop'];

(async () => {
    const rejected = [];
    const counted = [];
    const app = express();
    app.use(createAllowlistedCors({
        isAllowedOrigin: (origin) => origin === 'https://openvibe.live' || origin === 'https://www.openvibe.live',
        onRejected: (origin) => rejected.push(origin),
    }));
    app.use(express.json({ limit: '1mb' }));
    // As server/index.js: a refused origin is a 403 before any route runs.
    app.use((err, req, res, next) => {
        if (err && err.message === 'Origin not allowed by CORS') return res.status(403).json({ error: 'Origin not allowed' });
        return next(err);
    });
    // The report route, as server/index.js has it: the directive and the blocked origin, then 204.
    app.post('/api/csp-report', express.json({ type: ['application/csp-report', 'application/reports+json', 'application/json'], limit: '16kb' }), (req, res) => {
        const r = (req.body && (req.body['csp-report'] || (Array.isArray(req.body) && req.body[0] && req.body[0].body))) || {};
        const directive = String(r['violated-directive'] || r.effectiveDirective || 'unknown').split(' ')[0].slice(0, 40);
        let blocked = String(r['blocked-uri'] || r.blockedURL || 'inline');
        try { blocked = new URL(blocked).origin; } catch { blocked = blocked.slice(0, 40); }
        counted.push(`${directive} ${blocked}`);
        res.status(204).end();
    });
    app.get('/api/streams', (req, res) => res.json({ streams: [] }));
    app.put('/api/streams/1', (req, res) => res.json({ ok: true }));
    app.post('/whip/abc', (req, res) => res.status(201).end());
    app.post('/whep/abc', (req, res) => res.status(200).end());
    const server = app.listen(0, '127.0.0.1');
    await new Promise((r) => server.once('listening', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    const call = async (method, p, headers = {}, body = method === 'GET' || method === 'HEAD' || method === 'OPTIONS' ? undefined : REPORT) => {
        const r = await fetch(base + p, { method, headers: { 'Content-Type': 'application/csp-report', ...headers }, body: typeof body === 'string' || body === undefined ? body : JSON.stringify(body) });
        return { status: r.status, text: await r.text(), allow: r.headers.get('access-control-allow-origin'), credentials: r.headers.get('access-control-allow-credentials') };
    };
    try {
        // A report from an origin that is not on the list: counted, answered 204, nothing granted, nothing logged.
        for (const origin of FOREIGN) {
            const r = await call('POST', '/api/csp-report', { Origin: origin });
            assert.strictEqual(r.status, 204, `${origin}: ${r.status} ${r.text}`);
            assert.strictEqual(r.text, '');
            assert.strictEqual(r.allow, null, `${origin}: no grant`);
            assert.strictEqual(r.credentials, null, `${origin}: no credentials`);
        }
        assert.deepStrictEqual(counted, FOREIGN.map(() => 'img-src https://images.example'), 'every report reached the counter');
        assert.deepStrictEqual(rejected, [], 'and none was logged as a refused origin');

        // A query string changes nothing; the site's own origin still gets its credentialed grant; no Origin is let through.
        let r = await call('POST', '/api/csp-report?keys=1', { Origin: 'null' });
        assert.strictEqual(r.status, 204);
        assert.strictEqual(r.allow, null);
        r = await call('POST', '/api/csp-report', { Origin: 'https://openvibe.live' });
        assert.strictEqual(r.status, 204);
        assert.strictEqual(r.allow, 'https://openvibe.live');
        assert.strictEqual(r.credentials, 'true');
        r = await call('POST', '/api/csp-report');
        assert.strictEqual(r.status, 204);
        assert.strictEqual(r.credentials, 'true', 'a report without an Origin goes through the allow-list as before');
        assert.strictEqual(counted.length, 8);

        // Reports of other shapes are counted the same way.
        for (const body of ['[]', '{"csp-report":{}}', '{"csp-report":{"violated-directive":"script-src-elem","blocked-uri":"inline"}}', '[{"body":{"effectiveDirective":"style-src","blockedURL":"https://fonts.example/x.woff"}}]']) {
            r = await call('POST', '/api/csp-report', { Origin: 'null', 'Content-Type': 'application/json' }, body);
            assert.strictEqual(r.status, 204, body);
        }
        assert.deepStrictEqual(counted.slice(8), ['unknown inline', 'unknown inline', 'script-src-elem inline', 'style-src https://fonts.example']);

        // Everything else from a foreign origin is still refused with 403 before any route runs.
        const before = counted.length;
        for (const [method, p] of [['GET', '/api/streams'], ['PUT', '/api/streams/1'], ['POST', '/api/streams'], ['GET', '/api/csp-report'], ['OPTIONS', '/api/csp-report'], ['POST', '/api/csp-report/'], ['DELETE', '/api/csp-report']]) {
            r = await call(method, p, { Origin: 'https://example.com' });
            assert.strictEqual(r.status, 403, `${method} ${p}: ${r.status}`);
            assert.deepStrictEqual(JSON.parse(r.text), { error: 'Origin not allowed' });
            assert.strictEqual(r.allow, null);
        }
        assert.deepStrictEqual(rejected, Array(7).fill('https://example.com'), 'each refusal was logged');
        assert.strictEqual(counted.length, before, 'and nothing reached the report route');

        // WHIP and WHEP are still outside the allow-list.
        assert.strictEqual((await call('POST', '/whip/abc', { Origin: 'https://example.com' })).status, 201);
        assert.strictEqual((await call('POST', '/whep/abc', { Origin: 'https://example.com' })).status, 200);
        assert.strictEqual(rejected.length, 7, 'and are not logged as refused origins');

        // server/index.js mounts the allow-list first, then the report route with its own 16 KiB parser and limiter,
        // ahead of the global JSON parser and /api/ limiter.
        const index = fs.readFileSync(path.join(__dirname, '..', 'server', 'index.js'), 'utf8');
        const mounted = index.indexOf("require('./web/cors-allowlist')");
        const route = index.indexOf("app.post('/api/csp-report'");
        const limiter = index.indexOf("app.use('/api/', apiLimiter)");
        const globalJson = index.indexOf("app.use(express.json({ limit: '1mb'");
        assert.ok(mounted > 0, 'server/index.js mounts server/web/cors-allowlist.js');
        assert.ok(mounted < route, 'before the report route');
        assert.ok(index.indexOf('const cspReportLimiter') > 0 && index.indexOf('const cspReportLimiter') < route, 'the report route has its own limiter');
        assert.ok(globalJson > route && limiter > route, 'and both the global parser and API limiter are behind it');
        assert.ok(!index.includes('allowlistedCors'), 'the inline allow-list is gone from server/index.js');
    } finally {
        server.close();
    }
    console.log('csp report cors: a report from any origin is counted; everything else from a foreign origin is still refused');
    process.exit(0);
})().catch((e) => { console.error(e.stack || e); process.exit(1); });
