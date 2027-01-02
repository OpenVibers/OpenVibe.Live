/** One active cache preparation per key, using only inert jobs and in-memory files. */
'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const crypto = require('node:crypto');
const path = require('node:path');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');

const source = fs.readFileSync(path.join(__dirname, '../server/media/media-downloader.js'), 'utf8');
const begin = source.indexOf(' * Download media to a local file for buffered playback.');
const end = source.indexOf(' * Get the local cache file path for a URL (if cached).', begin);
assert.ok(begin >= 0 && end > begin, 'cache preparation entry point is present');
const code = source.slice(source.indexOf('*/', begin) + 2, source.lastIndexOf('/**', end));
const files = new Map(), jobs = [];
const cacheDir = '/inert-cache';
const fileFor = key => path.join(cacheDir, `${crypto.createHash('sha256').update(key).digest('hex').slice(0, 16)}.mp4`);
const put = (key, size = 1) => files.set(fileFor(key), { size, mtimeMs: Date.now() });
const ctx = vm.createContext({
    path, crypto, CACHE_DIR: cacheDir, CACHE_MAX_AGE_MS: 1000, DOWNLOAD_TIMEOUT_MS: 1,
    YTDLP_PATH: 'inert-job', commonArgs: () => [], cookieArgs: () => [], extraArgs: () => [], ytdlpEnv: () => ({}),
    console: { log() {}, warn() {} },
    fs: { existsSync: p => files.has(p), statSync: p => files.get(p), unlinkSync: p => files.delete(p) },
    spawn() { const job = new EventEmitter(); job.stderr = new EventEmitter(); jobs.push(job); return job; },
});
vm.runInContext(code + '\nthis.prepare = downloadToFile;', ctx);
const tick = async () => { await Promise.resolve(); await Promise.resolve(); };
const prepare = key => ctx.prepare(key);

(async () => {
    const a = 'invented-key-a', b = 'invented-key-b';
    const first = prepare(a);
    await tick();
    assert.equal(jobs.length, 1);
    const same = prepare(a);
    await tick();
    assert.equal(jobs.length, 1, 'same key joins the unfinished preparation');
    put(a); // even a visible in-memory partial file must not settle a joined caller
    let settled = false;
    const partial = prepare(a).then(x => { settled = true; return x; });
    await tick();
    assert.equal(settled, false);
    const distinct = prepare(b);
    await tick();
    assert.equal(jobs.length, 2, 'a different key can prepare independently');
    put(b); jobs[1].emit('close', 0);
    assert.equal((await distinct).filePath, fileFor(b));
    assert.equal(settled, false);
    jobs[0].emit('close', 0);
    for (const result of await Promise.all([first, same, partial])) {
        assert.equal(result.filePath, fileFor(a));
        assert.equal(result.cached, false);
    }
    assert.equal((await prepare(a)).cached, true, 'settled file is now an ordinary cache hit');
    assert.equal(jobs.length, 2);

    const c = 'invented-key-c';
    const failed1 = prepare(c), failed2 = prepare(c);
    const failed = Promise.allSettled([failed1, failed2]);
    await tick();
    assert.equal(jobs.length, 3);
    jobs[2].emit('close', 1);
    assert.deepEqual((await failed).map(x => x.status), ['rejected', 'rejected']);
    const retry = prepare(c);
    await tick();
    assert.equal(jobs.length, 4, 'failed preparation does not retain an in-flight entry');
    put(c); jobs[3].emit('close', 0);
    assert.equal((await retry).cached, false);
    assert.equal((await prepare(c)).cached, true);
    console.log('media-download-url-once: shared, distinct, cache hit and retry controls passed');
})().catch(err => { console.error(err.message); process.exitCode = 1; });
