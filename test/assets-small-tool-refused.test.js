'use strict';
// 2026-12-23: scripts and stylesheets go out small through esbuild's own process. Where that process may not start (a
// restore drill refuses every program: server/drill.js; or the machine is out of processes) the page's scripts answered
// 500 and nothing on it worked. They go out as they are on disk instead, the tool is not asked again on every request,
// and once it starts again the files are small.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const cp = require('child_process');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-small-'));
fs.mkdirSync(path.join(dir, 'js'));
const names = ['a', 'b', 'c'];
for (const n of names) fs.writeFileSync(path.join(dir, 'js', `${n}.js`), `// a note for us\nfunction ${n}(someLongName) { return someLongName + 1; }\n`);
process.env.OV_PUBLIC_DIR = dir;

let refused = 0;
const spawn = cp.spawn;
cp.spawn = () => { refused++; throw Object.assign(new Error('spawn(esbuild) refused'), { code: 'EDRILL' }); };
const said = [];
const warn = console.warn; console.warn = (m) => said.push(String(m));
const now = Date.now; let ahead = 0; Date.now = () => now() + ahead;

const assets = require('../server/web/assets');
const get = (urlPath) => new Promise((resolve, reject) => {
    const h = {};
    const res = { locals: {}, get: (k) => h[k], set: (k, v) => { h[k] = v; }, setHeader: (k, v) => { h[k] = v; }, type: () => res, send: (b) => resolve({ body: String(b), h }) };
    assets.versionedStatic('/js')({ method: 'GET', path: urlPath.slice(3), query: { v: assets.hashOf(urlPath) } }, res, (err) => reject(err || new Error('fell through')));
});

(async () => {
    for (const n of names) {
        const r = await get(`/js/${n}.js`);
        assert.strictEqual(r.body, fs.readFileSync(path.join(dir, 'js', `${n}.js`), 'utf8'), `${n}.js goes out as it is`);
        assert.deepStrictEqual([r.h['Cache-Control'], r.h['CDN-Cache-Control']], ['no-cache', 'no-store'], 'and is not kept for a year under the small file\'s address');
    }
    assert.strictEqual(refused, 1, 'the tool is not asked again for every file');
    assert.strictEqual(said.length, 1, said.join('\n'));
    assert.match(said[0], /go out as they are: spawn\(esbuild\) refused/);

    cp.spawn = spawn;
    ahead = 61_000;
    const small = await get('/js/a.js');
    assert.doesNotMatch(small.body, /a note for us/, 'the tool starts again: the file is small');
    assert.match(small.body, /function a\(/);
    assert.match(small.h['Cache-Control'], /immutable/);

    console.warn = warn; Date.now = now;
    fs.rmSync(dir, { recursive: true, force: true });
    console.log('assets small, tool refused: all checks passed');
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
