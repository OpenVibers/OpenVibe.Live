'use strict';
// Live's media proxy for a creator's own watched numbers (Task 26, 12-16): GET /api/v1/views/counts?real=1 forwards
// the person's own Authorization token to Media (never a service token or cookie), caps at 12 refs a call, and caches
// each person's answers separately for 60 s; other people's refs carry no real numbers; responses are private.
const assert = require('assert');
const express = require('express');
const http = require('http');
const { createViewCounts } = require('../server/media-proxy/view-counts');

const OWNER = 'Bearer tok_owner_123456';
const OTHER = 'Bearer tok_other_123456';

async function listen(router) {
    const app = express();
    app.use('/api/v1/views', router);
    const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
    return { server, base: `http://127.0.0.1:${server.address().port}` };
}

(async () => {
    let now = 100000;
    const calls = [];
    const fetchImpl = async (url, init = {}) => {
        const u = new URL(String(url));
        const auth = init.headers && init.headers.Authorization;
        calls.push({ url: u, auth });
        const refs = JSON.parse(u.searchParams.get('refs') || '[]');
        const counts = {};
        for (const r of refs) {
            const key = `${r.service}:${r.kind}:${r.id}`;
            const base = { views: 100, peak_concurrent: null };
            // Media answers real numbers only for the token person's own item (id 1).
            if (auth === OWNER && r.service === 'media' && r.kind === 'vod' && r.id === '1') {
                base.real = { people: 3, watched: 7, engaged: 2, completed: 1, watch_seconds: 20, by_site: [] };
            }
            counts[key] = base;
        }
        return { ok: true, status: 200, json: async () => ({ counts }) };
    };
    const router = createViewCounts({ mediaUrl: 'https://media.test', fetchImpl, now: () => now, ttlMs: 60_000 });
    const { server, base } = await listen(router);
    const get = async (path, auth) => {
        const res = await fetch(`${base}/api/v1/views/counts${path}`, { headers: auth ? { Authorization: auth } : {} });
        return { status: res.status, headers: res.headers, body: await res.json().catch(() => null) };
    };

    try {
        // Signed out: refused, no Media call.
        const anon = await get('?refs=' + encodeURIComponent(JSON.stringify([{ service: 'media', kind: 'vod', id: '1' }])));
        assert.strictEqual(anon.status, 401);
        assert.strictEqual(calls.length, 0);

        // The owner: person's token forwarded, own ref carries real.watched, another ref carries no real.
        const refs = [{ service: 'media', kind: 'vod', id: '1' }, { service: 'media', kind: 'clip', id: '2' }];
        const first = await get('?refs=' + encodeURIComponent(JSON.stringify(refs)) + '&real=1', OWNER);
        assert.strictEqual(first.status, 200);
        assert.strictEqual(first.headers.get('cache-control'), 'private, no-store');
        assert.ok(String(first.headers.get('vary') || '').includes('Authorization'));
        assert.strictEqual(first.body.counts['media:vod:1'].real.watched, 7);
        assert.ok(!('real' in first.body.counts['media:clip:2']), 'another person\'s card carries no real numbers');
        assert.strictEqual(calls.length, 1);
        assert.strictEqual(calls[0].url.origin, 'https://media.test');
        assert.strictEqual(calls[0].url.pathname, '/api/v1/views/counts');
        assert.strictEqual(calls[0].url.searchParams.get('real'), '1');
        assert.strictEqual(calls[0].auth, OWNER, 'the person\'s own token is forwarded, never a service token');

        // Per-person cache 60 s: same person + refs does not call Media again; another person does.
        const again = await get('?refs=' + encodeURIComponent(JSON.stringify(refs)) + '&real=1', OWNER);
        assert.strictEqual(again.status, 200);
        assert.strictEqual(calls.length, 1, 'the owner\'s answer is cached');
        const other = await get('?refs=' + encodeURIComponent(JSON.stringify(refs)) + '&real=1', OTHER);
        assert.strictEqual(other.status, 200);
        assert.strictEqual(calls.length, 2, 'another person gets their own Media read, not the owner\'s cache');
        assert.strictEqual(calls[1].auth, OTHER);
        assert.ok(!('real' in other.body.counts['media:vod:1']), 'the visitor sees no real numbers even for the owner\'s item');

        now += 59_000;
        await get('?refs=' + encodeURIComponent(JSON.stringify(refs)) + '&real=1', OWNER);
        assert.strictEqual(calls.length, 2, 'still cached before 60 s');
        now += 2_000;
        await get('?refs=' + encodeURIComponent(JSON.stringify(refs)) + '&real=1', OWNER);
        assert.strictEqual(calls.length, 3, 'the cache expires after 60 s');

        // At most 12 refs in one call, even when more are asked for.
        const many = Array.from({ length: 15 }, (_, i) => ({ service: 'media', kind: 'vod', id: String(100 + i) }));
        const capped = await get('?refs=' + encodeURIComponent(JSON.stringify(many)) + '&real=1', OWNER);
        assert.strictEqual(capped.status, 200);
        const last = calls[calls.length - 1];
        assert.strictEqual(JSON.parse(last.url.searchParams.get('refs')).length, 12, 'Media reads at most 12 refs');
        assert.strictEqual(Object.keys(capped.body.counts).length, 12);

        // Bad input is refused without calling Media.
        const bad = await get('?refs=' + encodeURIComponent('{"not":"an array"}'), OWNER);
        assert.strictEqual(bad.status, 400);
        console.log('  ok - the watched-counts proxy forwards the person token, caps 12 refs, caches per person 60 s');
        console.log('view counts proxy: ok');
    } finally {
        server.close();
    }
})().catch((err) => { console.error(err); process.exit(1); });
