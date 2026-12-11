'use strict';

/**
 * A multer storage engine that never holds a whole upload (12-11, the owner: uploads "streamed everywhere … never buffered
 * whole in a Node process"). The file's bytes arrive as a stream and leave in pieces of `pieceBytes` (8 MB), one at a
 * time and in order, through `send(piece, { index, file, req })`; `start({ file, req })` runs before the first byte is
 * taken (it may refuse by throwing), and `end({ pieces, bytes, file, req })` after the last piece. At most one piece and
 * the next one filling are in memory, whatever the upload's size. multer's own fileSize limit still applies.
 *
 *   multer({ storage: pieceStorage({ start, send, end }), limits: { fileSize } }).single('video')
 *   → req.file = { ...file, size, pieces, result: what end() returned }
 */
const PIECE = 8 * 1024 * 1024;

function pieceStorage({ start = async () => {}, send, end = async () => null, pieceBytes = PIECE } = {}) {
    if (typeof send !== 'function') throw new TypeError('pieceStorage needs send(piece, info)');
    return {
        _handleFile(req, file, cb) {
            let held = [];
            let heldBytes = 0;
            let bytes = 0;
            let index = 0;
            let failed = null;
            let finished = false;
            let chain = Promise.resolve();
            const fail = (err) => {
                if (failed || finished) return;
                failed = err;
                file.stream.unpipe();
                file.stream.resume();          // drain what is left, so multer can answer
                cb(err);
            };
            // Whole pieces of exactly pieceBytes while there are enough bytes (all of them at the end); the rest waits.
            const flush = (last = false) => {
                while (heldBytes && (last || heldBytes >= pieceBytes)) {
                    const all = Buffer.concat(held, heldBytes);
                    const take = last ? Math.min(all.length, pieceBytes) : pieceBytes;
                    const piece = all.subarray(0, take);
                    const rest = all.subarray(take);
                    held = rest.length ? [rest] : []; heldBytes = rest.length;
                    const n = index++;
                    chain = chain.then(() => send(piece, { index: n, file, req }));
                }
                return chain;
            };
            Promise.resolve().then(() => start({ file, req })).then(() => {
                file.stream.on('data', (data) => {
                    if (failed) return;
                    held.push(data); heldBytes += data.length; bytes += data.length;
                    if (heldBytes >= pieceBytes) {
                        // Backpressure: the next bytes wait until this piece has left.
                        file.stream.pause();
                        flush().then(() => { if (!failed) file.stream.resume(); }, fail);
                    }
                });
                file.stream.on('error', fail);
                // Over multer's fileSize: busboy cuts the stream and then ends it; a cut upload is never finished.
                file.stream.on('limit', () => fail(Object.assign(new Error('The file is too big'), { code: 'LIMIT_FILE_SIZE' })));
                file.stream.on('end', () => {
                    if (failed) return;
                    flush(true)
                        .then(() => end({ pieces: index, bytes, file, req }))
                        .then((result) => { if (failed) return; finished = true; cb(null, { size: bytes, pieces: index, result }); }, fail);
                });
            }, fail);
        },
        _removeFile(_req, _file, cb) { cb(null); },
    };
}

module.exports = { pieceStorage, PIECE };
