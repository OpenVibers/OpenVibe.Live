/**
 * Content-hashed asset URLs (server/web/assets.js).
 *
 * Builds a throwaway release layout — base/releases/{old,new}/public — points the module at the new
 * release, and checks the three promises the module makes:
 *   1. documents name each asset by the hash of its current bytes in the FILENAME, with no manual counters;
 *   2. only a matching hashed filename (or the one-release ?v= alias) is served immutable; a stale or legacy
 *      query URL is no-cache and can never pin wrong bytes;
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
fs.writeFileSync(path.join(rel('old'), 'js', 'app-channel.js'), 'function channelProof() { return 1 + 2; }');
fs.writeFileSync(path.join(rel('new'), 'js', 'app-channel.js'), 'function channelProof() { return 3 + 4; }');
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
const OLD = sha('console.log("old");');
const NEW = sha('console.log("new");');
const CSS = sha('body{color:red}');

let failures = 0;
async function check(name, fn) {
    try { await fn(); console.log('  ✓', name); }
    catch (e) { failures++; console.log('  ✗', name, '\n     ', e.message); }
}

(async () => {
    await check('hashOf is the sha256 prefix of the current bytes', () => {
        assert.strictEqual(assets.hashOf('/js/app.js'), NEW);
        assert.strictEqual(assets.hashOf('/js/nope.js'), null);
    });

    await check('documents replace manual counters with content hashes, and leave unknown files alone', () => {
        const { html } = assets.document('index.html');
        assert.ok(html.includes(`/css/style.${CSS}.css"`), html);
        assert.ok(html.includes(`"/js/app.${NEW}.js"`), html);
        assert.ok(html.includes(`'/js/app.${NEW}.js'`), 'quoted paths inside inline scripts are versioned too');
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
        assert.ok(after.html.includes(`/css/style.${sha('body{color:blue}')}.css`));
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

    await check('current hashed filename → immutable at the browser and the CDN', async () => {
        const r = await get(`/js/app.${NEW}.js`);
        assert.strictEqual(r.body, 'console.log("new");');
        assert.match(r.headers['cache-control'], /immutable/);
        assert.match(r.headers['cdn-cache-control'], /immutable/);
        const alias = await get(`/js/app.js?v=${NEW}`);
        assert.strictEqual(alias.body, 'console.log("new");');
        assert.match(alias.headers['cache-control'], /immutable/, 'the one-release ?v= alias of the current hash still works');
    });

    await check('previous release hashed filename → the previous bytes, immutable', async () => {
        const r = await get(`/js/app.${OLD}.js`);
        assert.strictEqual(r.body, 'console.log("old");');
        assert.match(r.headers['cache-control'], /immutable/);
        assert.strictEqual(r.headers['x-ov-asset'], 'previous-release');
        const alias = await get(`/js/app.js?v=${OLD}`);
        assert.strictEqual(alias.body, 'console.log("old");');
        assert.strictEqual(alias.headers['x-ov-asset'], 'previous-release');
    });

    await check('legacy counter, unknown or conflicting hash → current bytes, never cacheable or immutable', async () => {
        for (const [p, expectImmutable] of [
            ['/js/app.js?v=184', false], ['/js/app.js?v=deadbeef0000', false], ['/js/app.js', false],
            [`/js/app.${'0'.repeat(12)}.js`, false], [`/js/app.${OLD}.js?v=${NEW}`, false],
        ]) {
            const r = await get(p);
            assert.strictEqual(r.body, 'console.log("new");', p);
            assert.strictEqual(r.headers['cache-control'], 'no-cache', p);
            assert.strictEqual(r.headers['cdn-cache-control'], 'no-store', p);
            assert.ok(!r.headers['cache-control'].includes('immutable') && !expectImmutable, `${p}: a stale query or unknown hash never pins wrong bytes`);
        }
    });

    await check('channel JS and CSS are minified before hashing, including prior release bytes', async () => {
        const jsHash = assets.hashOf('/js/app-channel.js');
        const current = await get(`/js/app-channel.${jsHash}.js`);
        assert.ok(current.body.length < fs.readFileSync(path.join(rel('new'), 'js', 'app-channel.js')).length);
        assert.strictEqual(sha(current.body), jsHash, 'the URL hashes the served bytes');
        assert.match(current.headers['cache-control'], /immutable/);
        const cssHash = assets.hashOf('/css/features/channel.css');
        const css = await get(`/css/features/channel.${cssHash}.css`);
        assert.strictEqual(sha(css.body), cssHash);
        const oldHash = sha(require('esbuild').transformSync(fs.readFileSync(path.join(rel('old'), 'js', 'app-channel.js'), 'utf8'), { loader: 'js', minify: true, target: 'es2020', legalComments: 'inline' }).code);
        const old = await get(`/js/app-channel.${oldHash}.js`);
        assert.strictEqual(sha(old.body), oldHash);
        assert.strictEqual(old.headers['x-ov-asset'], 'previous-release');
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
