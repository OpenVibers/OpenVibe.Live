'use strict';
// The one view store on Live's pages: media-client.viewCounts reads Media's public GET /api/v1/views/counts for the
// recordings, clips and live streams Live renders. It is batched, needs no token, and an unreachable Media is an
// absent count ({}) rather than a page that fails.
const assert = require('assert');
const http = require('http');

(async () => {
    let calls = 0;
    let status = 200;
    let peopleBefore = { total: 9, new: 5, returning: 4 };
    const seen = [];
    const media = http.createServer((req, res) => {
        calls += 1;
        if (new URL(req.url, 'http://x').pathname === '/api/v1/views/aggregate') {
            if (status !== 200) { res.statusCode = status; return res.end('down'); }
            res.setHeader('content-type', 'application/json');
            const q = new URL(req.url, 'http://x').searchParams;
            if (q.get('people') === '1') {
                const people = q.get('offset_days') === '7' ? peopleBefore : { total: 12, new: 7, returning: 5 };
                return res.end(JSON.stringify({ people }));
            }
            return res.end(JSON.stringify({ totals: { live_now: 7 }, live_busiest: { service: 'live', kind: 'stream', item_id: '7', live_now: 3 } }));
        }
        const refs = JSON.parse(new URL(req.url, 'http://x').searchParams.get('refs'));
        seen.push(...refs);
        if (status !== 200) { res.statusCode = status; return res.end('down'); }
        const counts = {};
        for (const r of refs) counts[`${r.service}:${r.kind}:${r.id}`] = { views: 4, engaged: 1, previews: 2, preview_share: 0.5, peak_concurrent: null };
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ counts }));
    });
    await new Promise((r) => media.listen(0, '127.0.0.1', r));
    process.env.MEDIA_URL = `http://127.0.0.1:${media.address().port}`;
    const mediaClient = require('../server/media-client');

    let out = await mediaClient.viewCounts([
        { service: 'media', kind: 'vod', id: '12' },
        { service: 'live', kind: 'stream', id: '7' },
    ]);
    assert.strictEqual(calls, 1, 'one batched read');
    assert.deepStrictEqual(out['media:vod:12'], { views: 4, engaged: 1, previews: 2, preview_share: 0.5, peak_concurrent: null });
    assert.deepStrictEqual(out['live:stream:7'], out['media:vod:12']);
    assert.deepStrictEqual(seen, [{ service: 'media', kind: 'vod', id: '12' }, { service: 'live', kind: 'stream', id: '7' }]);

    out = await mediaClient.viewCounts([]);
    assert.deepStrictEqual(out, {});
    assert.strictEqual(calls, 1, 'nothing to ask for makes no call');

    status = 503;
    out = await mediaClient.viewCounts([{ service: 'media', kind: 'clip', id: '3' }]);
    assert.deepStrictEqual(out, {}, 'a Media outage is an absent count');

    assert.strictEqual(await mediaClient.viewLiveNow(), null, 'watching now: a Media outage is no count, never a zero');
    assert.strictEqual(await mediaClient.viewNetworkPeople(), null, 'network people: a Media outage is no split, never a zero');
    status = 200;
    assert.deepStrictEqual(await mediaClient.viewLiveNow(),
        { count: 7, busiest: { service: 'live', kind: 'stream', item_id: '7', live_now: 3 } }, 'watching now: the public site total and its busiest item');
    assert.deepStrictEqual(await mediaClient.viewNetworkPeople(), { total: 12, new: 7, returning: 5 }, 'network people: this week');
    assert.deepStrictEqual(await mediaClient.viewNetworkPeople({ offsetDays: 7 }), { total: 9, new: 5, returning: 4 }, 'network people: the week before');
    // W3-USAGE-02 review (2): a count Media left out or sent as null is no answer, never a zero ("none last week").
    peopleBefore = { total: 9, new: 5 };
    assert.deepStrictEqual(await mediaClient.viewNetworkPeople({ offsetDays: 7 }), { total: 9, new: 5, returning: null }, 'a missing returning count is null');
    peopleBefore = { total: 9, new: null, returning: null };
    assert.deepStrictEqual(await mediaClient.viewNetworkPeople({ offsetDays: 7 }), { total: 9, new: null, returning: null }, 'null counts stay null');
    peopleBefore = { total: 9, new: 0, returning: 0 };
    assert.deepStrictEqual(await mediaClient.viewNetworkPeople({ offsetDays: 7 }), { total: 9, new: 0, returning: 0 }, 'a measured zero stays zero');
    peopleBefore = { total: null, new: 1, returning: 1 };
    assert.strictEqual(await mediaClient.viewNetworkPeople({ offsetDays: 7 }), null, 'no total is no split');

    await new Promise((r) => media.close(r));
    console.log('views-counts: ok');
})().catch((error) => { console.error(error); process.exit(1); });
