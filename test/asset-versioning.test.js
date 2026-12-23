/**
 * Content-hashed asset URLs (server/web/assets.js).
 *
 * Builds a throwaway release layout — base/releases/{old,new}/public — points the module at the new
 * release, and checks the three promises the module makes:
 *   1. documents name each asset by the hash of its current bytes (and the form they are served in), with no manual counters;
 *   2. only a matching hash is served immutable; a stale or legacy ?v= is no-cache;
 *   3. a hash from the previous release is served from that release, so HTML rendered before a
 *      deploy never runs JS from after it.
 *
 *   node test/asset-versioning.test.js
 */
'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const crypto = require('crypto');

const base = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-assets-'));
const rel = (name) => path.join(base, 'releases', name, 'public');
for (const name of ['old', 'new']) {
    fs.mkdirSync(path.join(rel(name), 'js'), { recursive: true });
    fs.mkdirSync(path.join(rel(name), 'css'), { recursive: true });
    fs.mkdirSync(path.join(rel(name), 'css', 'features'), { recursive: true });
}
fs.writeFileSync(path.join(rel('old'), 'js', 'app.js'), 'console.log("old");');
fs.writeFileSync(path.join(rel('new'), 'js', 'app.js'), 'console.log("new");');
fs.writeFileSync(path.join(rel('new'), 'css', 'style.css'), 'body{color:red}');
fs.writeFileSync(path.join(rel('old'), 'js', 'app-channel.js'), 'function channelProof() { return 3; }');
fs.writeFileSync(path.join(rel('new'), 'js', 'app-channel.js'), '// a note for us\nfunction channelProof(someLongName) { return someLongName + 4; }');
fs.writeFileSync(path.join(rel('new'), 'css', 'features', 'channel.css'), '.channel-proof { color: red; }');
fs.writeFileSync(path.join(rel('new'), 'index.html'),
    '<link rel="stylesheet" href="/css/style.css?v=216"><script src="/js/app.js" defer></script>' +
    '<script>load(\'/js/app.js?v=9\')</script><img src="/js/missing.js"><!--ov:asset-manifest-->');
// The old release is older on disk, as it would be after a deploy.
const past = new Date(Date.now() - 3600e3);
fs.utimesSync(path.join(base, 'releases', 'old'), past, past);

process.env.OV_PUBLIC_DIR = rel('new');
const assets = require('../server/web/assets');
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex').slice(0, 12);
const named = (s, urlPath = '/js/app.js') => assets._hashBytes(Buffer.from(s), urlPath);
const OLD = named('console.log("old");');
const NEW = named('console.log("new");');
const CSS = named('body{color:red}', '/css/style.css');

let failures = 0;
async function check(name, fn) {
    try { await fn(); console.log('  ✓', name); }
    catch (e) { failures++; console.log('  ✗', name, '\n     ', e.message); }
}

(async () => {
    await check('hashOf names the current bytes and the small form they go out in; Shared files keep their plain hash', () => {
        assert.strictEqual(assets.hashOf('/js/app.js'), NEW);
        assert.match(NEW, /^[0-9a-f]{12}$/);
        assert.notStrictEqual(NEW, sha('console.log("new");'), 'an address that was cached with the raw file is not used again');
        assert.strictEqual(named('x', '/shared/navbar.js'), sha('x'), 'Shared loads its own siblings by the plain hash');
        assert.strictEqual(named('x', '/js/vendor/hls-1.7.4.min.js'), sha('x'));
        assert.strictEqual(assets.hashOf('/js/nope.js'), null);
    });

    await check('documents replace manual counters with content hashes, and leave unknown files alone', () => {
        const { html } = assets.document('index.html');
        assert.ok(html.includes(`/css/style.css?v=${CSS}"`), html);
        assert.ok(html.includes(`"/js/app.js?v=${NEW}"`), html);
        assert.ok(html.includes(`'/js/app.js?v=${NEW}'`), 'quoted paths inside inline scripts are versioned too');
        assert.ok(html.includes('"/js/missing.js"'));
        assert.ok(!html.includes('v=216') && !html.includes('v=9'));
    });

    await check('the manifest placeholder becomes a JSON block listing every asset', () => {
        const { html } = assets.document('index.html');
        const m = html.match(/<script type="application\/json" id="ov-assets">(.*?)<\/script>/);
        assert.ok(m, 'manifest block present');
        const json = JSON.parse(m[1]);
        assert.strictEqual(json.v['/js/app.js'], NEW);
        assert.strictEqual(json.v['/css/style.css'], CSS);
        assert.match(json.release, /^[0-9a-f]{12}$/, 'the client release the shell was rendered with');
        assert.strictEqual(json.release, assets.clientRelease());
    });

    await check('a path cannot escape public/', () => {
        assert.throws(() => assets.document('../../etc/passwd'));
        assert.strictEqual(assets.hashOf('/js/../../../../etc/passwd'), null);
    });

    await check('document version changes when a referenced asset changes', async () => {
        const before = assets.document('index.html').version;
        const releaseBefore = assets.clientRelease();
        fs.writeFileSync(path.join(rel('new'), 'css', 'style.css'), 'body{color:blue}');
        await new Promise((r) => setTimeout(r, 2100));
        const after = assets.document('index.html');
        assert.notStrictEqual(after.version, before);
        assert.ok(after.html.includes(`/css/style.css?v=${named('body{color:blue}', '/css/style.css')}`));
        assert.notStrictEqual(assets.clientRelease(), releaseBefore, 'any changed asset is a new client release');
        assert.ok(after.html.includes(`"release":"${assets.clientRelease()}"`), 'and the shell carries it');
    });

    // A real express app, because the cache policy lives in response headers.
    const express = require('express');
    const app = express();
    app.use('/js', assets.versionedStatic('/js'), express.static(path.join(rel('new'), 'js'), { setHeaders: assets.staticHeaders }));
    app.use('/css', assets.versionedStatic('/css'), express.static(path.join(rel('new'), 'css'), { setHeaders: assets.staticHeaders }));
    const server = http.createServer(app).listen(0);
    if (!server.listening) await new Promise((r) => server.once('listening', r));
    const get = (p) => new Promise((resolve, reject) => {
        http.get({ port: server.address().port, path: p }, (res) => {
            let body = '';
            res.on('data', (c) => { body += c; });
            res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
        }).on('error', reject);
    });

    await check('current hash → immutable at the browser and the CDN', async () => {
        const r = await get(`/js/app.js?v=${NEW}`);
        assert.strictEqual(r.body.trim(), 'console.log("new");');
        assert.match(r.headers['cache-control'], /immutable/);
        assert.match(r.headers['cdn-cache-control'], /immutable/);
    });

    await check('previous release hash → the previous bytes, immutable', async () => {
        const r = await get(`/js/app.js?v=${OLD}`);
        assert.strictEqual(r.body.trim(), 'console.log("old");');
        assert.match(r.headers['cache-control'], /immutable/);
        assert.strictEqual(r.headers['x-ov-asset'], 'previous-release');
    });

    await check('legacy counter or unknown hash → current bytes, never cacheable at the edge', async () => {
        for (const v of ['184', 'deadbeef0000', '']) {
            const r = await get(`/js/app.js${v ? '?v=' + v : ''}`);
            assert.strictEqual(r.body.trim(), 'console.log("new");');
            assert.strictEqual(r.headers['cache-control'], 'no-cache');
            assert.strictEqual(r.headers['cdn-cache-control'], 'no-store');
        }
    });

    // 2026-12-23: only three files were served small; the home page's others went out with every comment and indent.
    await check('every script and stylesheet goes out small: no comments, page functions keep their names', async () => {
        const js = '/js/app-channel.js', css = '/css/features/channel.css';
        const now = await get(`${js}?v=${assets.hashOf(js)}`);
        assert.ok(now.body.length < fs.statSync(path.join(rel('new'), js)).size, 'smaller than the file');
        assert.ok(!/a note for us/.test(now.body), 'comments stay here');
        assert.match(now.body, /function channelProof\(/, 'a function an onclick= names keeps its name');
        assert.match(now.headers['content-type'], /javascript/);
        assert.match(now.headers['cache-control'], /immutable/);
        const look = await get(`${css}?v=${assets.hashOf(css)}`);
        assert.strictEqual(look.body.trim(), '.channel-proof{color:red}');
        assert.match(look.headers['content-type'], /text\/css/);
        const bare = await get(js);
        assert.strictEqual(bare.body, now.body, 'asked for without a hash: the same bytes');
        assert.strictEqual(bare.headers['cache-control'], 'no-cache');
    });

    await check('a page open across the deploy gets its own release, by the new kind of hash and by the plain one it was rendered with', async () => {
        const old = fs.readFileSync(path.join(rel('old'), 'js', 'app-channel.js'));
        for (const v of [named(old, '/js/app-channel.js'), sha(old)]) {
            const r = await get(`/js/app-channel.js?v=${v}`);
            assert.match(r.body, /return 3/, v);
            assert.strictEqual(r.headers['x-ov-asset'], 'previous-release');
            assert.match(r.headers['cache-control'], /immutable/);
        }
    });

    await check('a file the minifier cannot read goes out as it is; a pinned library is never touched', async () => {
        const broken = 'function ( {';
        fs.writeFileSync(path.join(rel('new'), 'js', 'broken.js'), broken);
        const warn = console.warn; const said = []; console.warn = (m) => said.push(m);
        const r = await get('/js/broken.js');
        console.warn = warn;
        assert.deepStrictEqual([r.status, r.body], [200, broken]);
        assert.match(said.join(), /\/js\/broken\.js goes out as it is/);
        assert.deepStrictEqual(['/js/vendor/hls-1.7.4.min.js', '/js/x.min.js', '/fragments/home.html', '/js/app.js', '/shared/navbar.css'].map(assets.servedSmall), [false, false, false, true, true]);
    });

    await check('an answer that may be kept for a year is only ever for the bytes its address names, and a file that cannot be read is never kept', async () => {
        const fake = () => { const h = {}; const res = { get: (k) => h[k], setHeader: (k, v) => { h[k] = v; }, type: () => res, send: (b) => { res.body = b; return res; } }; assets.setImmutable(res); return { res, h }; };
        const file = path.join(rel('new'), 'js', 'app.js');
        const right = fake();
        await assets.sendSmall(right.res, assert.fail, file, '/js/app.js', NEW);
        assert.match(right.h['Cache-Control'], /immutable/);
        const switched = fake();   // the release changed between the check of ?v= and the read
        await assets.sendSmall(switched.res, assert.fail, file, '/js/app.js', OLD);
        assert.deepStrictEqual([switched.h['Cache-Control'], switched.h['CDN-Cache-Control']], ['no-cache', 'no-store']);
        const gone = fake(); let passed = 0;
        await assets.sendSmall(gone.res, () => { passed++; }, file + '.gone', '/js/app.js', NEW);
        assert.deepStrictEqual([passed, gone.h['Cache-Control'], gone.h['CDN-Cache-Control']], [1, 'no-cache', 'no-store']);
    });

    await check('the public static mount never serves index.html for "/" (it would skip rendering)', () => {
        const src = fs.readFileSync(path.join(__dirname, '../server/index.js'), 'utf8');
        const mount = src.match(/app\.use\(express\.static\(assets\.PUBLIC_DIR,[^\n]*/);
        assert.ok(mount, 'root static mount not found');
        assert.match(mount[0], /index:\s*false/);
    });

    await check('/live-notify.js (loaded by every site at a fixed address) is cached briefly, then revalidated in the background', () => {
        const src = fs.readFileSync(path.join(__dirname, '../server/index.js'), 'utf8');
        assert.match(src, /const LIVE_NOTIFY_CACHE = 'public, max-age=300, stale-while-revalidate=86400';/);
        assert.match(src, /path\.basename\(filePath\) === 'live-notify\.js'\) res\.setHeader\('Cache-Control', LIVE_NOTIFY_CACHE\)/);
    });

    server.close();
    fs.rmSync(base, { recursive: true, force: true });
    if (failures) { console.log(`\n${failures} failure(s)`); process.exit(1); }
    console.log('\nasset versioning: all checks passed');
})();
