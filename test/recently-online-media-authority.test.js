'use strict';

// Exercise the real Media client, including its shared GET cache, OAuth and body deadline.
const assert = require('node:assert/strict');
const http = require('node:http');
const { once } = require('node:events');
const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));

(async () => {
    let visibility = 'public', audience, responseStreamId, mediaCalls = 0, mode = 'normal';
    let pages;
    let releaseAuth, oauthStarted, bodyStarted, abandoned = 0;
    const server = http.createServer((req, res) => {
        const u = new URL(req.url, 'http://fixture.test');
        const json = (value) => {
            res.setHeader('Content-Type', 'application/json');
            res.end(JSON.stringify(value));
        };
        if (u.pathname === '/oauth/token') {
            req.resume();
            releaseAuth = () => json({ access_token: 'local-fixture', expires_in: 300 });
            if (oauthStarted) oauthStarted();
            return;
        }
        assert.strictEqual(u.pathname, '/api/v1/live/vods');
        assert.strictEqual(u.searchParams.get('include_parts'), '1');
        assert.strictEqual(u.searchParams.get('order'), 'oldest');
        mediaCalls++;
        if (mode === 'stall-body') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.write('{"vods":');
            res.on('close', () => abandoned++);
            if (bodyStarted) bodyStarted();
            return;
        }
        const id = Number(u.searchParams.get('stream_id'));
        if (pages) {
            const limit = Number(u.searchParams.get('limit'));
            const offset = Number(u.searchParams.get('offset')) || 0;
            const vods = pages.slice(offset, offset + limit).map(v => ({ ...v, stream_id: id, visibility: 'public' }));
            if (mode === 'partial-total') return json({ vods, total: pages.length });
            if (mode === 'partial-flag') return json({ vods, hasMore: offset + vods.length < pages.length });
            return json(mode === 'no-paging' ? { vods } : { vods, total: pages.length, hasMore: offset + vods.length < pages.length });
        }
        json({ vods: [{ id: 9, stream_id: responseStreamId ?? id, visibility, audience, duration_seconds: 12 }] });
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const url = `http://127.0.0.1:${server.address().port}`;
    process.env.MEDIA_URL = url;
    process.env.MEDIA_APP_ID = 'live';
    process.env.OV_NETWORK_INTERNAL_URL = url;
    delete process.env.OV_OAUTH_CLIENT_SECRET;
    const media = require('../server/media-client');
    const { publicPartsForStreams } = require('../server/media-proxy/lookups');
    const id = 1729;
    const query = { stream_id: id, limit: 20, order: 'oldest', include_parts: 1 };
    const fresh = (ids, budgetMs = 1000) => publicPartsForStreams(ids, { budgetMs, requireFresh: true });
    try {
        assert.strictEqual((await publicPartsForStreams([id])).get(id)[0].id, 9, 'warms the 5 minute cache and the real Media-client 10 second cache');
        visibility = 'private';
        assert.strictEqual((await media.listVods(query)).vods[0].visibility, 'public', 'check that the lower cache really is warm');
        assert.strictEqual(mediaCalls, 1, 'the lower cache did not ask Media again');
        assert.deepStrictEqual((await fresh([id])).get(id), [], 'a revoked VOD cannot use either warm cache');
        assert.strictEqual(mediaCalls, 2);
        visibility = 'public'; audience = 'people';
        assert.deepStrictEqual((await fresh([id])).get(id), [], 'named recipients are not a public audience');
        audience = 'public'; responseStreamId = 1730;
        assert.deepStrictEqual((await fresh([id])).get(id), [], 'another stream cannot prove this stream had a replay');
        responseStreamId = id;
        assert.strictEqual((await fresh([id])).get(id)[0].id, 9, 'genuinely public matching evidence still works');

        // Twenty zero-length parts do not prove no replay: part 21 can still be playable.
        const zeros = Array.from({ length: 20 }, (_, i) => ({ id: i + 1, duration_seconds: 0 }));
        pages = [...zeros, { id: 21, duration_seconds: 12 }];
        for (mode of ['partial-total', 'partial-flag', 'no-paging']) {
            const before = mediaCalls;
            const partial = await fresh([id]);
            assert.strictEqual(partial.get(id).length, 20);
            assert.strictEqual(partial.incomplete.has(id), true, mode);
            assert.strictEqual(mediaCalls - before, 1, 'unknown without opening another upstream page');
        }
        mode = 'normal';
        pages = zeros;
        const complete = await fresh([id]);
        assert.strictEqual(complete.get(id).length, 20);
        assert.strictEqual(complete.incomplete.has(id), false, 'an explicitly complete full page is known');
        pages = null;

        // Hold authorization until after the page budget. It may finish for other callers but must not start a late VOD request.
        process.env.OV_OAUTH_CLIENT_SECRET = 'local-fixture';
        media._reset();
        const seenAuth = new Promise(resolve => { oauthStarted = resolve; });
        const countBeforeAuth = mediaCalls;
        const authResult = fresh([id], 150);
        await Promise.race([seenAuth, authResult]);
        assert.ok(releaseAuth, 'a genuinely cold OAuth request is outstanding');
        assert.strictEqual((await authResult).has(id), false, 'hung token is unknown, not a verified empty list');
        releaseAuth();
        await sleep(35);
        assert.strictEqual(mediaCalls, countBeforeAuth, 'late authorization did not start a Media fetch');

        // All six workers are waiting on the response body; no seventh request may start after the shared cutoff.
        delete process.env.OV_OAUTH_CLIENT_SECRET;
        media._reset();
        mode = 'stall-body';
        const seenBody = new Promise(resolve => { bodyStarted = resolve; });
        const countBeforeBody = mediaCalls;
        const ids = Array.from({ length: 20 }, (_, i) => id + i);
        const bodyResult = fresh(ids, 200);
        await Promise.race([seenBody, bodyResult]);
        assert.strictEqual((await bodyResult).size, 0, 'headers alone carry no public authority');
        for (let i = 0; i < 15 && abandoned < 6; i++) await sleep(15);
        assert.strictEqual(mediaCalls - countBeforeBody, 6, 'one page budget caps the in-flight batch at six');
        assert.strictEqual(abandoned, 6, 'the same deadline aborts reading the bodies');
        console.log('recently-online Media authority: warmed revocation, binding, pagination, OAuth, body, and queue cutoff passed');
    } finally {
        server.closeAllConnections();
        server.close();
    }
})().catch(err => { console.error(err); process.exitCode = 1; });
