'use strict';
/**
 * OPS-06: the network ban check no longer holds every page while the database stalls.
 *
 * Every request (but /api/health) reads the visitor's network ban first. A database error already let the request
 * through; a stalled pool did not error, it waited (up to 5 s per connection on PostgreSQL, forever here), and the
 * home and /docs waited with it. The read now gets BAN_CHECK_WAIT_MS (1 s). Here getIpBan never answers: the home
 * and a docs page must still come back fast. The ban itself must not weaken: a ban that answers in time still
 * blocks, an error still lets the request through, and the sticky ban cookie (no database) still holds.
 *
 *   node test/ban-check-stalled-db.test.js
 */
const assert = require('node:assert/strict');
const crawl = require('./security-crawl');

const hang = () => new Promise(() => {});
const LIMIT_MS = 4000;   // the check gives up after 1 s; well under the 5 s a stalled pool waits for a connection

async function run() {
    const temp = crawl.tempEnv('ban-check-stalled-db');
    try {
        const server = await crawl.boot(temp, crawl.networkKeys(temp).env);
        const db = require('../server/db/database');
        const realGetIpBan = db.getIpBan;

        // The database never answers the ban read: the home and a docs page still answer, quickly.
        db.getIpBan = hang;
        for (const [path, text] of [['/', /<div id="seo-prerender"/], ['/docs/whip', /<h1 id="[^"]+">/]]) {
            const started = Date.now();
            const r = await server.request('GET', path, { timeoutMs: 8000 });
            const took = Date.now() - started;
            assert.ok(!r.timedOut, `${path} answered while the ban read hangs`);
            assert.equal(r.status, 200, path);
            assert.match(r.text, text, path);
            assert.ok(took < LIMIT_MS, `${path} waited ${took} ms on a stalled ban read`);
        }

        // The sticky ban cookie needs no database: it still sends the browser to the ban page.
        const sticky = await server.request('GET', '/docs/whip', { headers: { Cookie: 'ov_banned=1' }, timeoutMs: 8000 });
        assert.ok(!sticky.timedOut, 'the cookie check answered while the ban read hangs');
        assert.equal(sticky.status, 302);
        assert.equal(sticky.headers.location, '/banned');

        // A ban that answers within the limit still blocks: the page and the API.
        db.getIpBan = () => new Promise((resolve) => setTimeout(resolve, 100, { id: 1, ip_address: '127.0.0.1', reason: 'slow but on time', user_id: null }));
        const page = await server.request('GET', '/docs/whip', { timeoutMs: 8000 });
        assert.equal(page.status, 403, 'a ban read that answers in time still blocks the page');
        assert.match(page.text, /You are banned from OpenVibe\.Live\./);
        assert.match(page.text, /slow but on time/);
        const api = await server.request('GET', '/api/streams/live', { timeoutMs: 8000 });
        assert.equal(api.status, 403, 'and the API');

        // A failing read still lets the request through, as before.
        db.getIpBan = async () => { throw new Error('connection refused'); };
        const failed = await server.request('GET', '/docs/whip', { timeoutMs: 8000 });
        assert.equal(failed.status, 200, 'a database error lets the request through');

        // With the real read and no ban, nothing changes.
        db.getIpBan = realGetIpBan;
        const normal = await server.request('GET', '/docs/whip', { timeoutMs: 8000 });
        assert.equal(normal.status, 200);
        console.log('ban check with a stalled database: checks passed');
    } finally {
        temp.cleanup();
    }
}

run().then(() => process.exit(0), (err) => { console.error(err); process.exit(1); });
