'use strict';
/**
 * media.objectBytes(id) (12-13, the Rundown covers): Media's GET /api/v2/:app/objects/:id/download answers a private object
 * with JSON { url } (a signed, short-lived address), not a redirect. The covers read that JSON as a picture and found no
 * frames in any recording. The bytes are fetched from the address, over Media's internal URL; a redirect or the bytes
 * themselves still work; no address is an error, never a "picture".
 *
 *   node test/media-object-bytes.test.js
 */
const assert = require('assert');
const http = require('http');

const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
let mode = 'json';
const seen = [];
const server = http.createServer((req, res) => {
    seen.push(req.url);
    if (req.url === '/api/v2/live/objects/med_A/download') {
        if (mode === 'json') { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ url: 'https://openvibe.media/o/med_A?exp=9&sig=abc' })); }
        if (mode === 'redirect') { res.writeHead(302, { location: '/o/med_A?exp=9&sig=abc' }); return res.end(); }
        if (mode === 'empty') { res.writeHead(200, { 'content-type': 'application/json' }); return res.end('{}'); }
        res.writeHead(200, { 'content-type': 'image/png' }); return res.end(PNG);
    }
    if (req.url === '/o/med_A?exp=9&sig=abc') { res.writeHead(200, { 'content-type': 'image/png' }); return res.end(PNG); }
    res.writeHead(404); res.end();
});

(async () => {
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    process.env.MEDIA_URL = `http://127.0.0.1:${server.address().port}`;
    process.env.MEDIA_APP_ID = 'live';
    const media = require('../server/media-client');
    try {
        let buf = await media.objectBytes('med_A');
        assert.deepStrictEqual(buf, PNG, 'the signed address is followed');
        assert.ok(seen.includes('/o/med_A?exp=9&sig=abc'), 'over Media\'s internal address, not the public host');
        mode = 'redirect';
        assert.deepStrictEqual(await media.objectBytes('med_A'), PNG, 'a redirect still works');
        mode = 'bytes';
        assert.deepStrictEqual(await media.objectBytes('med_A'), PNG, 'the bytes themselves still work');
        mode = 'empty';
        await assert.rejects(media.objectBytes('med_A'), (e) => e.status === 502, 'no address is an error, never a picture');
        console.log('media-object-bytes: the signed address followed internally; redirects and plain bytes kept; no address refused');
    } finally { server.close(); }
})().catch((e) => { console.error(e); process.exit(1); });
