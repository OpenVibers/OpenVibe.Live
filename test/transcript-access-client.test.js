'use strict';
// The Live client contract for Media's side-effect-free transcript object access endpoint
// (POST /api/v1/transcripts/access): exact objects, forwarded viewer Authorization, private no-store on Media's
// side, and fail-closed errors when Media is unavailable or answers an invalid body.
const assert = require('assert');
const http = require('http');

(async () => {
    const seen = [];
    let mode = 'ok';
    const server = http.createServer((req, res) => {
        let raw = '';
        req.on('data', (c) => { raw += c; });
        req.on('end', () => {
            let body = null;
            try { body = JSON.parse(raw || '{}'); } catch { /* */ }
            seen.push({ method: req.method, path: req.url, auth: req.headers.authorization || null, viewer: req.headers['x-ov-viewer-subject'] || null, body });
            if (mode === 'down') { res.writeHead(404, { 'content-type': 'application/json' }); return res.end('{"error":"not found"}'); }
            if (mode === 'bad') { res.writeHead(200, { 'content-type': 'application/json' }); return res.end('{"results":[]}'); }
            const objects = Array.isArray(body && body.objects) ? body.objects : [];
            const owner = req.headers.authorization === 'Bearer owner-token';
            res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'private, no-store' });
            res.end(JSON.stringify({ results: objects.map((it) => (
                it.legacy_ref === 'legacy:live:vod:101' && owner
                    ? { allowed: true, object_id: 'med_01M41V0D101ABJECT000000002', app_id: 'live', kind: 'vod', legacy_ref: it.legacy_ref }
                    : { allowed: false }
            )) }));
        });
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    process.env.MEDIA_URL = `http://127.0.0.1:${server.address().port}`;
    const media = require('../server/media-client');
    try {
        const VIEWER = require('openvibe-contracts').ids.newId('user');
        const items = [{ legacy_ref: 'legacy:live:vod:100' }, { legacy_ref: 'legacy:live:vod:101' }];
        let r = await media.transcriptAccess(items, { authorization: 'Bearer owner-token' });
        assert.deepStrictEqual(seen[0], { method: 'POST', path: '/api/v1/transcripts/access', auth: 'Bearer owner-token', viewer: null, body: { objects: items } });
        r = await media.transcriptAccess(items, { authorization: 'Bearer owner-token', viewer: VIEWER });
        assert.deepStrictEqual([seen[1].auth, seen[1].viewer], ['Bearer owner-token', VIEWER], 'explicit viewer delegation reaches Media as a separate header');
        assert.deepStrictEqual(r, [
            { allowed: false },
            { allowed: true, object_id: 'med_01M41V0D101ABJECT000000002', app_id: 'live', kind: 'vod', legacy_ref: 'legacy:live:vod:101' },
        ], 'the forwarded Authorization reaches Media and exact results come back in order');
        r = await media.transcriptAccess(items, { authorization: null });
        assert.strictEqual(seen[2].auth, null, 'an anonymous caller asks Media anonymously');
        assert.strictEqual(seen[2].viewer, null, 'and carries no viewer delegation');
        assert.deepStrictEqual(r.map((x) => x.allowed), [false, false]);
        mode = 'bad';
        await assert.rejects(() => media.transcriptAccess(items), (e) => e.name === 'MediaApiError' && e.status === 503, 'an invalid Media body fails closed');
        mode = 'down';
        await assert.rejects(() => media.transcriptAccess(items), (e) => e.name === 'MediaApiError' && e.status === 404, 'a missing endpoint is not mistaken for an empty answer');
        assert.deepStrictEqual(await media.transcriptAccess([]), [], 'no ids asks nothing');
        console.log('transcript access client: exact objects, forwarded viewer Authorization, and fail-closed Media contract ok');
    } finally {
        await new Promise((r) => server.close(r));
    }
})().catch((e) => { console.error(e); process.exit(1); });
