/**
 * The last good copy of a server-rendered public page (server/seo/pages.js, plan card 79 OPS-06, LIVE_SEO_STALE=1).
 *
 * When a page's render throws, or its upstream stalls past config.seoStale.afterMs, a signed-out visitor gets the
 * last copy this process rendered for that page, marked stale (a <meta name="ov-stale">, a short note at the top of
 * the no-JS body, Cache-Control: no-store and an Age header), instead of the empty app page or an endless wait.
 * Checked on /recap/<id>, whose one upstream read (recap.getRecap) is stubbed here:
 *   - warm cache, upstream stalled → the copy, with its heading, body text and the site's links, in about afterMs;
 *   - the stalled render, once it finishes, refills the cache: the next visitor gets the fresh page;
 *   - warm cache, render throws → the copy;
 *   - unchanged: the switch off, a cold cache, a signed-in visitor, a copy older than maxAgeMs, and a page whose
 *     upstream now says "not found" all reach the app page, as before.
 *
 *   node test/seo-stale-copy.test.js
 */
'use strict';
const assert = require('assert');
const http = require('http');

process.env.NODE_ENV = 'test';
console.warn = () => {};

const express = require('express');
const config = require('../server/config');
const recap = require('../server/recap/recap');
const assets = require('../server/web/assets');
const pages = require('../server/seo/pages');

const report = (headline) => ({
    ai: false, vod: null,
    streamer: { username: 'alice', display_name: 'Alice', avatar_url: null },
    stream: { title: 'Build night', ended_at: '2026-12-01 20:00:00', duration_seconds: 3600 },
    write: { headline, summary: 'Alice built a desk and chat picked the wood.', grade: 'A' },
});
let upstream = async () => report('Alice builds a desk');
recap.getRecap = (id) => upstream(id);

const APP_PAGE = '<!doctype html><html><head></head><body><main id="app"></main>EMPTY APP PAGE</body></html>';
const app = express();
app.use((req, res, next) => { if (req.headers['x-test-signed-in']) req.liveIdentity = { userId: 3 }; next(); });
app.use(pages.middleware);
app.use((req, res) => res.status(200).type('html').send(APP_PAGE));

const realNow = Date.now;
let shift = 0;
Date.now = () => realNow() + shift;
const MIN = 60_000;

function get(port, path, headers = {}, timeoutMs = 3000) {
    return new Promise((resolve, reject) => {
        const started = realNow();
        const req = http.get({ host: '127.0.0.1', port, path, headers }, (res) => {
            let body = '';
            res.on('data', (c) => { body += c; });
            res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body, ms: realNow() - started }));
        });
        req.setTimeout(timeoutMs, () => { req.destroy(); resolve({ timedOut: true, ms: realNow() - started }); });
        req.on('error', reject);
    });
}
const hang = () => new Promise(() => {});
const later = (ms, v) => new Promise((r) => setTimeout(r, ms, v));

(async () => {
    const server = app.listen(0, '127.0.0.1');
    await new Promise((r) => server.once('listening', r));
    const { port } = server.address();
    const AFTER = 300;
    config.seoStale = { enabled: true, afterMs: AFTER, maxAgeMs: 60 * MIN };

    // Cold cache: nothing to fall back on, so a failure still reaches the app page.
    const realRoute = assets.renderRoute;
    assets.renderRoute = () => { throw new Error('render broke'); };
    let r = await get(port, '/recap/7');
    assert.ok(r.body.includes('EMPTY APP PAGE'), 'cold cache: a failed render still reaches the app page');
    assets.renderRoute = realRoute;

    // A good render fills the cache.
    r = await get(port, '/recap/7');
    assert.strictEqual(r.status, 200);
    assert.ok(r.body.includes('Alice builds a desk'), 'the fresh page has its heading');
    assert.ok(!r.body.includes('ov-stale') && !r.body.includes('data-ov-stale'), 'a fresh page is not marked stale');
    assert.match(r.headers['cache-control'], /^public, max-age=\d+/);

    // Six minutes on, the five-minute cache has run out. The upstream stalls: the copy comes in about afterMs.
    shift = 6 * MIN;
    let release;
    upstream = () => new Promise((resolve) => { release = () => resolve(report('Alice builds a second desk')); });
    r = await get(port, '/recap/7');
    assert.ok(!r.timedOut, 'a stalled upstream does not hold the page when a copy exists');
    assert.ok(r.ms >= AFTER - 20 && r.ms < AFTER + 1500, `the copy is sent after about afterMs (took ${r.ms} ms)`);
    assert.strictEqual(r.status, 200);
    assert.ok(!r.body.includes('EMPTY APP PAGE'), 'not the empty app page');
    assert.ok(r.body.includes('Alice builds a desk'), 'the copy has the page heading');
    assert.ok(r.body.includes('Alice built a desk and chat picked the wood.'), 'the copy has the body text');
    assert.ok(r.body.includes('<a href="/content">Content</a>') && r.body.includes('<a href="/moments">AI Moments</a>'), 'the copy has the site links');
    assert.match(r.body, /<meta name="ov-stale" content="\d{4}-\d\d-\d\dT[^"]+">/, 'the head says it is stale');
    assert.match(r.body, /<p role="status" data-ov-stale>This is a saved copy from \d{4}-\d\d-\d\d \d\d:\d\d UTC\. Some parts may be out of date\.<\/p>/, 'a no-JS reader is told');
    assert.strictEqual(r.headers['cache-control'], 'no-store', 'a stale copy is never cached downstream');
    assert.ok(Number(r.headers.age) >= 6 * 60, `Age says how old the copy is (${r.headers.age})`);

    // The stalled render finishes and refills the cache: the next visitor gets the fresh page.
    release();
    await later(50);
    upstream = hang;
    r = await get(port, '/recap/7');
    assert.ok(!r.timedOut && r.body.includes('Alice builds a second desk'), 'the late render refilled the cache');
    assert.ok(!r.body.includes('data-ov-stale'), 'and it is not marked stale');

    // Expire it again; a render that throws also gets the copy.
    shift += 6 * MIN;
    upstream = async () => report('unused');
    assets.renderRoute = () => { throw new Error('render broke'); };
    r = await get(port, '/recap/7');
    assert.ok(r.body.includes('Alice builds a second desk') && r.body.includes('data-ov-stale'), 'a failed render gets the copy');

    // Signed-in visitors are unchanged: no shared copy, the app page as before.
    r = await get(port, '/recap/7', { 'x-test-signed-in': '1' });
    assert.ok(r.body.includes('EMPTY APP PAGE') && !r.body.includes('data-ov-stale'), 'signed in: no stale copy');

    // The switch off: unchanged.
    config.seoStale = { enabled: false, afterMs: AFTER, maxAgeMs: 60 * MIN };
    r = await get(port, '/recap/7');
    assert.ok(r.body.includes('EMPTY APP PAGE'), 'switch off: the app page, as before');
    config.seoStale = { enabled: true, afterMs: AFTER, maxAgeMs: 60 * MIN };

    // A copy older than maxAgeMs is not sent.
    shift += 61 * MIN;
    r = await get(port, '/recap/7');
    assert.ok(r.body.includes('EMPTY APP PAGE'), 'a copy past maxAgeMs is not sent');
    assets.renderRoute = realRoute;

    // A page whose upstream now says "not found" is not replaced by its copy.
    upstream = async () => report('Alice builds a third desk');
    r = await get(port, '/recap/7');
    assert.ok(r.body.includes('Alice builds a third desk'), 'fresh again');
    shift += 6 * MIN;
    upstream = async () => null;
    r = await get(port, '/recap/7');
    assert.ok(r.body.includes('EMPTY APP PAGE') && !r.body.includes('third desk'), 'not found stays not found');

    server.close();
    Date.now = realNow;
    console.log('seo-stale-copy: ok');
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
