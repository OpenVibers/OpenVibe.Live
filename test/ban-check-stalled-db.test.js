'use strict';
/**
 * OPS-06: the network ban check no longer holds every page while the database stalls, and it fails closed.
 *
 * Every request (but /api/health) reads the visitor's network ban first. A stalled pool did not error, it waited
 * (up to 5 s per connection on PostgreSQL, forever here), and the home and /docs waited with it. The read now gets
 * BAN_CHECK_WAIT_MS (0.9 s). A ban that cannot be verified (the read hangs past that, or fails) is not a permission:
 * the request gets a quick 503 (no-store, Retry-After), never the page or the API. Only the paths a banned network
 * may always reach (health, sign-in, the ban page's assets) still go through. A ban that answers in time still
 * blocks, and with the real read and no ban, everything answers as before.
 *
 *   node test/ban-check-stalled-db.test.js
 */
const assert = require('node:assert/strict');
const crawl = require('./security-crawl');

const hang = () => new Promise(() => {});
const LIMIT_MS = 4000;   // the check gives up after 0.9 s; well under the 5 s a stalled pool waits for a connection

async function timed(server, path, opts = {}) {
    const started = Date.now();
    const r = await server.request('GET', path, { timeoutMs: 8000, ...opts });
    r.took = Date.now() - started;
    assert.ok(!r.timedOut, `${path} answered while the ban read could not be verified`);
    assert.ok(r.took < LIMIT_MS, `${path} waited ${r.took} ms on the ban read`);
    return r;
}

function assertRefused(r, path, api) {
    assert.equal(r.status, 503, `${path}: an unverified ban is refused, not let through (got ${r.status})`);
    assert.equal(r.headers['cache-control'], 'no-store', `${path}: the refusal is never cached`);
    assert.ok(r.headers['retry-after'], `${path}: the refusal says when to retry`);
    if (api) assert.match(r.text, /"error"/, path);
    else assert.doesNotMatch(r.text, /seo-prerender|<h1 id=/, `${path}: no page content behind an unverified ban`);
}

async function run() {
    const temp = crawl.tempEnv('ban-check-stalled-db');
    try {
        const server = await crawl.boot(temp, crawl.networkKeys(temp).env);
        const db = require('../server/db/database');
        const realGetIpBan = db.getIpBan;

        for (const [label, read] of [
            ['the ban read hangs', hang],
            ['the ban read fails', async () => { throw new Error('connection refused'); }],
        ]) {
            db.getIpBan = read;
            // Pages and the API: refused quickly, fail closed.
            for (const path of ['/', '/docs/whip']) assertRefused(await timed(server, path), `${path} (${label})`, false);
            assertRefused(await timed(server, '/api/streams/live'), `/api/streams/live (${label})`, true);
            // The sticky ban cookie does not turn an unverified ban into a pass either.
            const sticky = await timed(server, '/docs/whip', { headers: { Cookie: 'ov_banned=1' } });
            assert.notEqual(sticky.status, 200, `the ban cookie is not let through (${label})`);
            // The paths a banned network may always reach still answer: health and the ban page's assets.
            const health = await timed(server, '/auth/health');
            assert.notEqual(health.status, 503, `/auth/health still answers (${label})`);
            const asset = await timed(server, '/assets/logo.svg');
            assert.equal(asset.status, 200, `/assets/logo.svg still answers (${label})`);
        }

        // A ban that answers within the limit still blocks: the page and the API.
        db.getIpBan = () => new Promise((resolve) => setTimeout(resolve, 100, { id: 1, ip_address: '127.0.0.1', reason: 'slow but on time', user_id: null }));
        const page = await timed(server, '/docs/whip');
        assert.equal(page.status, 403, 'a ban read that answers in time still blocks the page');
        assert.match(page.text, /You are banned from OpenVibe\.Live\./);
        assert.match(page.text, /slow but on time/);
        const api = await timed(server, '/api/streams/live');
        assert.equal(api.status, 403, 'and the API');

        // A read that answers "no ban" in time lets the request through.
        db.getIpBan = () => new Promise((resolve) => setTimeout(resolve, 100, null));
        assert.equal((await timed(server, '/docs/whip')).status, 200, 'no ban, answered in time: the page');

        // With the real read and no ban, nothing changes.
        db.getIpBan = realGetIpBan;
        const normal = await timed(server, '/docs/whip');
        assert.equal(normal.status, 200);
        assert.match(normal.text, /<h1 id="[^"]+">/);
        console.log('ban check with a stalled or failing database: checks passed');
    } finally {
        temp.cleanup();
    }
}

run().then(() => process.exit(0), (err) => { console.error(err); process.exit(1); });
