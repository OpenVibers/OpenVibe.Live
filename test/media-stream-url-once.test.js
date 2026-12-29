'use strict';
// The media player asks GET /api/media/queue/:id/stream-url every 1.5 s while a request is being prepared. What this
// proves, on the real route and queue with only yt-dlp (server/media/media-downloader.js) stubbed:
//   - many polls, one after another and all at once, run one extraction for the request;
//   - in download mode, many polls run one download for it;
//   - an extraction that fails falls back to one download, which a direct call for it joins;
//   - once a run has settled, the next one for the request can start (nothing is left held);
//   - a request that can no longer play (skipped, played) or is held out of the queue while its charge is not settled
//     starts nothing, whatever its old download status says.
//   node --import ./test/helpers/pg-preload.mjs test/media-stream-url-once.test.js
const assert = require('node:assert/strict');
const express = require('express');
process.env.LIVE_DRILL = '1';
process.env.NODE_ENV = 'test';
console.warn = () => {};
const db = require('../server/db/database');
const queue = require('../server/media/media-queue');
const downloader = require('../server/media/media-downloader');

function deferred() {
    let resolve, reject;
    const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
    return { promise, resolve, reject };
}
const tick = () => new Promise((r) => setTimeout(r, 20));

(async () => {
    assert.ok(globalThis.__ovLiveTestDb, 'use the isolated Live test database');
    await db.initDb();
    await db.run(`INSERT INTO users (id, username, display_name) OVERRIDING SYSTEM VALUE VALUES (1, 'host', 'Host')`);
    const add = (id, status, downloadStatus = null) => db.run(`INSERT INTO media_requests
        (id, streamer_id, user_id, username, title, provider, input, canonical_url, status, download_status, cost, queue_position)
        OVERRIDING SYSTEM VALUE VALUES (?, 1, 1, 'host', 'Song', 'youtube', 'x', ?, ?, ?, 0, ?)`,
    [id, `https://www.youtube.com/watch?v=video${id}`, status, downloadStatus, id]);

    let mode = 'stream';
    const realSettings = queue.getSettings.bind(queue);
    queue.getSettings = async (id) => ({ ...(await realSettings(id)), download_mode: mode });
    queue.broadcast = async () => {};
    downloader.isAvailable = () => true;
    let extracts = 0, downloads = 0;
    let extractJob = deferred(), downloadJob = deferred();
    downloader.extractStreamUrl = async () => { extracts++; return extractJob.promise; };
    downloader.downloadToFile = async () => { downloads++; return downloadJob.promise; };

    const app = express();
    app.use('/api/media', require('../server/media/routes'));
    const server = app.listen(0, '127.0.0.1');
    await new Promise((resolve) => server.once('listening', resolve));
    const poll = async (id) => {
        const res = await fetch(`http://127.0.0.1:${server.address().port}/api/media/queue/${id}/stream-url`);
        assert.equal(res.status, 200);
        return res.json();
    };
    try {
        // Stream mode: polls one after another, then six at once, while yt-dlp has not answered.
        await add(10, 'pending');
        for (let i = 0; i < 4; i++) { await poll(10); await tick(); }
        await Promise.all(Array.from({ length: 6 }, () => poll(10)));
        await tick();
        assert.equal(extracts, 1, 'ten polls of a request being prepared run one extraction');
        assert.equal((await poll(10)).download_status, 'extracting');
        extractJob.resolve({ streamUrl: 'https://cdn.example/10.m4a' });
        await tick();
        const ready = await poll(10);
        assert.equal(ready.download_status, 'ready');
        assert.equal(ready.stream_url, 'https://cdn.example/10.m4a');
        assert.equal(extracts, 1);

        // A settled run holds nothing: the next call for the same request starts its own.
        extractJob = deferred();
        await db.updateMediaRequest(10, { download_status: null, stream_url: null });
        await poll(10); await tick();
        assert.equal(extracts, 2, 'after a run settles, the next one starts');
        extractJob.resolve({ streamUrl: 'https://cdn.example/10b.m4a' });
        await tick();

        // Download mode: one whole-file download however many polls.
        mode = 'download';
        await add(11, 'playing');
        for (let i = 0; i < 3; i++) { await poll(11); await tick(); }
        await Promise.all(Array.from({ length: 5 }, () => poll(11)));
        await tick();
        assert.equal(downloads, 1, 'eight polls in download mode run one download');
        assert.equal((await poll(11)).download_status, 'downloading');
        downloadJob.resolve({ filePath: '/tmp/cache/abc.mp4' });
        await tick();
        assert.equal((await poll(11)).download_status, 'ready');
        assert.equal(downloads, 1);

        // Extraction fails and falls back to a download; polls and a direct download call join it.
        mode = 'stream';
        extracts = 0; downloads = 0;
        extractJob = deferred(); downloadJob = deferred();
        await add(12, 'pending');
        await poll(12); await tick();
        extractJob.reject(new Error('HTTP Error 403'));
        await tick();
        assert.equal(downloads, 1, 'the failed extraction falls back to a download');
        const direct = queue.downloadFileForRequest(12);
        for (let i = 0; i < 3; i++) { await poll(12); await tick(); }
        assert.equal(downloads, 1, 'a direct download call and the polls join the running download');
        assert.equal(extracts, 1, 'and start no second extraction');
        downloadJob.resolve({ filePath: '/tmp/cache/def.mp4' });
        assert.equal((await direct).download_status, 'ready');
        await tick();

        // A request that can no longer play starts nothing, even one left 'extracting'.
        extracts = 0; downloads = 0;
        await add(13, 'skipped', 'extracting');
        await add(14, 'played', null);
        // A paid request whose charge is still running or could not be confirmed is held out of the queue as 'failed'.
        await add(15, 'failed', null);
        await db.updateMediaRequest(15, { charge_state: 'charging' });
        await add(16, 'failed', null);
        await db.updateMediaRequest(16, { charge_state: 'unknown' });
        for (let i = 0; i < 3; i++) { for (const id of [13, 14, 15, 16]) await poll(id); }
        await tick();
        assert.equal(extracts + downloads, 0, 'a skipped or played request, or one whose charge is not settled, starts no extraction');
    } finally {
        server.close();
    }
    console.log('media-stream-url-once: ok');
})().catch((err) => { console.error(err); process.exit(1); });
