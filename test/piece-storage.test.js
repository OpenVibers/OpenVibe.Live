'use strict';
// Uploads are never held whole (12-11: POST /api/vods/upload kept up to 2 GB in memory): the bytes leave in pieces, in
// order, after start() and before end(); an upload over the limit is never finished; a refused start takes no bytes.
const assert = require('assert');
const http = require('http');
const express = require('express');
const multer = require('multer');
const { pieceStorage } = require('../server/media-proxy/piece-storage');

function post(port, body, boundary) {
    return new Promise((resolve, reject) => {
        const req = http.request({ host: '127.0.0.1', port, method: 'POST', path: '/up', agent: false, headers: { 'Content-Type': `multipart/form-data; boundary=${boundary}`, 'Content-Length': body.length } }, (res) => {
            let text = '';
            res.on('data', (d) => { text += d; });
            res.on('end', () => resolve({ status: res.statusCode, text }));
        });
        req.on('error', (e) => (e.code === 'ECONNRESET' ? resolve({ status: 'reset', text: '' }) : reject(e)));
        req.end(body);
    });
}

function form(fields, bytes) {
    const boundary = 'ovpiece' + Date.now();
    const parts = [];
    Object.entries(fields).forEach(([k, v]) => parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`)));
    parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="video"; filename="a.webm"\r\nContent-Type: video/webm\r\n\r\n`));
    parts.push(bytes);
    parts.push(Buffer.from(`\r\n--${boundary}--\r\n`));
    return { body: Buffer.concat(parts), boundary };
}

(async () => {
    const seen = [];
    let refuse = false;
    const storage = pieceStorage({
        pieceBytes: 1024 * 1024,
        async start({ req }) { seen.push(['start', req.body.title]); if (refuse) throw Object.assign(new Error('Not your stream'), { status: 403 }); },
        async send(piece, { index }) { seen.push(['piece', index, piece.length, piece[0]]); await new Promise((r) => setTimeout(r, 5)); },
        async end({ pieces, bytes }) { seen.push(['end', pieces, bytes]); return 'vod-1'; },
    });
    const app = express();
    app.post('/up', (req, res) => multer({ storage, limits: { fileSize: 3 * 1024 * 1024 } }).single('video')(req, res, (err) => {
        if (err) return res.status(err.status || (err.code === 'LIMIT_FILE_SIZE' ? 413 : 500)).json({ error: err.code || err.message });
        res.json({ size: req.file.size, pieces: req.file.pieces, result: req.file.result });
    }));
    const server = app.listen(0);
    const port = server.address().port;
    try {
        // 2.5 MB: three pieces (1 MB, 1 MB, 0.5 MB), each one's first byte from where it starts.
        const bytes = Buffer.alloc(2.5 * 1024 * 1024);
        for (let i = 0; i < bytes.length; i += 1) bytes[i] = Math.floor(i / (1024 * 1024));
        const a = form({ title: 'Mine' }, bytes);
        const ok = await post(port, a.body, a.boundary);
        assert.strictEqual(ok.status, 200, ok.text);
        assert.deepStrictEqual(JSON.parse(ok.text), { size: bytes.length, pieces: 3, result: 'vod-1' });
        assert.deepStrictEqual(seen, [['start', 'Mine'], ['piece', 0, 1048576, 0], ['piece', 1, 1048576, 1], ['piece', 2, 524288, 2], ['end', 3, bytes.length]]);

        // Over the limit: never finished.
        seen.length = 0;
        const big = form({ title: 'Too big' }, Buffer.alloc(4 * 1024 * 1024));
        const over = await post(port, big.body, big.boundary);
        assert.strictEqual(over.status, 413, over.text);
        assert.ok(!seen.some((x) => x[0] === 'end'), `a cut upload is never finished: ${JSON.stringify(seen)}`);

        // A refused start takes no bytes.
        seen.length = 0; refuse = true;
        const no = form({ title: 'Theirs' }, Buffer.alloc(1024));
        const refused = await post(port, no.body, no.boundary);
        assert.strictEqual(refused.status, 403, refused.text);
        assert.deepStrictEqual(seen, [['start', 'Theirs']]);
    } finally { server.close(); }
    console.log('piece-storage: pieces in order, a cut upload never finished, a refused start takes nothing');
})().catch((e) => { console.error(e); process.exit(1); });
