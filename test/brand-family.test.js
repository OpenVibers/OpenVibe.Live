'use strict';
/**
 * Plan 149: Live's favicon, touch icon, manifest and share card are the OpenVibe brand family's files from Live's
 * openvibe-shared pin, each at its revision (server/web/brand-family.js), not Live's old local copies.
 *
 * Boots the real server (route order matters: Shared's icons and manifest must be answered before Live's own /shared
 * list and the old addresses before public/), then checks the pages, every address they name, the old addresses, the
 * family check and its script.
 *
 *   node test/brand-family.test.js
 */
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const serve = require('openvibe-shared/serve');
const crawl = require('./security-crawl');

const ROOT = path.join(__dirname, '..');
const all = (html, re) => [...html.matchAll(re)].map((m) => m[1]);

async function run() {
    const temp = crawl.tempEnv('brand-family');
    let failures = 0;
    const check = async (name, fn) => { try { await fn(); console.log(`  ✓ ${name}`); } catch (err) { failures++; console.log(`  ✗ ${name}\n    ${err.stack}`); } };
    try {
        const server = await crawl.boot(temp, crawl.networkKeys(temp).env);
        const brand = require('../server/web/brand-family');
        const f = brand.files();
        const get = (p) => server.request('GET', p, { headers: { accept: 'text/html' } });

        await check('the family files are Shared\'s, each at a revision', () => {
            for (const [name, url] of Object.entries(f)) assert.match(url, /\/shared\/[a-z/-]+\/live[.-][a-z0-9.]+\?v=[0-9a-f]{8,}$/, name);
        });

        await check('each page names one favicon, touch icon and manifest, Shared\'s at their revisions, and a versioned share card', async () => {
            // The legal pages are openvibe-shared's since 12-24 (server/web/legal-pages.js); /tos is a 301 to /terms.
            for (const p of ['/', '/terms', '/privacy', '/dmca', '/docs/whip']) {
                const r = await get(p);
                assert.equal(r.status, 200, p);
                assert.deepEqual(all(r.text, /<link rel="icon"[^>]* href="([^"]+)"/g), [f.favicon], `${p}: favicon`);
                assert.deepEqual(all(r.text, /<link rel="apple-touch-icon" href="([^"]+)"/g), [f.touch], `${p}: touch icon`);
                assert.deepEqual(all(r.text, /<link rel="manifest" href="([^"]+)"/g), [f.manifest], `${p}: manifest`);
                assert.ok(!r.text.includes(brand.MARK), `${p}: the marker is filled`);
                assert.doesNotMatch(r.text, /"\/assets\/logo|"\/manifest\.webmanifest"/, `${p}: no old address`);
                for (const card of all(r.text, /<meta (?:property="og:image"|name="twitter:image") content="([^"]+)"/g)) assert.match(card, /\?v=[0-9a-f]+$/, `${p}: ${card}`);
                if (p !== '/docs/whip') assert.ok(r.text.includes(`content="${f.card}"`), `${p}: the site card at its revision`);
            }
        });

        await check('complete(): a shared page gets the tags its head lacks, once, and keeps the ones it has', () => {
            const shared = `<html><head><meta charset="utf-8">\n<link rel="icon" type="image/svg+xml" href="${f.favicon}">\n</head><body><a rel="manifest">x</a></body></html>`;
            const done = brand.complete(shared);
            assert.deepEqual(all(done, /<link rel="icon"[^>]* href="([^"]+)"/g), [f.favicon]);
            assert.deepEqual(all(done, /<link rel="apple-touch-icon" href="([^"]+)"/g), [f.touch]);
            assert.deepEqual(all(done, /<link rel="manifest" href="([^"]+)"/g), [f.manifest], 'a body link does not count');
            assert.ok(done.indexOf(f.manifest) < done.indexOf('</head>'), 'in the head');
            assert.equal(brand.complete(done), done, 'twice is once');
            assert.equal(brand.complete('<p>no head</p>'), '<p>no head</p>');
            assert.equal(brand.complete(Buffer.from('x')).toString(), 'x');
        });

        await check('each named address answers Shared\'s bytes, immutable at its revision', async () => {
            for (const [name, url] of Object.entries({ favicon: f.favicon, touch: f.touch, manifest: f.manifest })) {
                const r = await get(url);
                assert.equal(r.status, 200, `${name} ${url}`);
                assert.match(r.headers['cache-control'], /immutable/, name);
            }
            assert.match((await get(f.touch)).headers['content-type'], /^image\/png/);
            assert.equal((await get(f.touch)).headers.etag, `"${serve.hashOf('icons/live-192.png')}"`);
            // A page from an older pin asks for an older revision: today's bytes, never kept for good under that address.
            for (const url of [f.touch, f.manifest, f.favicon]) {
                const stale = await get(url.replace(/\?v=.*$/, '?v=000000000000'));
                assert.equal(stale.status, 200, url);
                assert.doesNotMatch(stale.headers['cache-control'], /immutable/, `${url} at another revision`);
            }
            assert.equal((await get(new URL(f.card).pathname + new URL(f.card).search)).status, 200, 'share card');
        });

        await check('every manifest icon is a versioned Shared icon that answers', async () => {
            const m = JSON.parse((await get(f.manifest)).text);
            assert.equal(m.name, 'OpenVibe.Live');
            assert.ok(m.icons.length >= 4);
            for (const icon of m.icons) {
                assert.match(icon.src, /^\/shared\/icons\/live-[a-z0-9-]+\.png\?v=[0-9a-f]+$/, icon.src);
                const r = await get(icon.src);
                assert.equal(r.status, 200, icon.src);
                assert.match(r.headers['content-type'], /^image\/png/, icon.src);
            }
            assert.equal((await get('/shared/icons/nope-1.png')).status, 404, 'an icon Shared does not have');
        });

        await check('the old addresses answer Shared\'s current bytes, short cache, CORS *', async () => {
            for (const [old, shared] of Object.entries(brand.LEGACY)) {
                const r = await get(old);
                assert.equal(r.status, 200, old);
                assert.doesNotMatch(r.headers['cache-control'] || '', /immutable/, `${old}: never immutable`);
                assert.equal(r.headers['access-control-allow-origin'], '*', old);
                const direct = await get(`/shared${shared}`);
                assert.equal(r.headers.etag, direct.headers.etag, `${old} = /shared${shared}`);
            }
            assert.equal(JSON.parse((await get('/manifest.webmanifest')).text).scope, '/', 'old installs keep their manifest');
        });

        // Express routes ignore case and a trailing slash: these used to reach the old-address handler with no entry,
        // leave req.url undefined, throw in the response's finish listener and stop the whole server (exit 1).
        await check('an old address in other letters or with a slash is a 404, and the server keeps answering', async () => {
            for (const p of ['/assets/logo.svg/', '/ASSETS/LOGO.SVG', '/Manifest.webmanifest', '/assets/logo-192.png/']) {
                const r = await get(p);
                assert.equal(r.status, 404, p);
                assert.notEqual(r.headers['content-type'], 'image/png', p);
            }
            assert.equal((await get('/assets/logo-192.png')).status, 200, 'the exact old address still answers');
        });

        await check('no local copy is left in public/', () => {
            assert.deepEqual(brand.localCopies(), []);
            const raw = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
            assert.equal(raw.split(brand.MARK).length, 2, 'the shell has the marker once');
        });

        const family = (over = {}) => ({
            family: 'openvibe-brand', version: 'abc', shared: require('openvibe-shared/package.json').version,
            files: Object.entries(brand.ours()).map(([name, url]) => ({ name, rev: new URL(url, 'https://x').searchParams.get('v') })),
            ...over,
        });

        await check('check(): a matching family passes; an old icon, an old Shared or a missing font does not', () => {
            assert.equal(brand.check(family()).ok, true);
            const old = family();
            old.files[0].rev = '000000000000';
            const r = brand.check(old);
            assert.equal(r.ok, false);
            assert.deepEqual(r.checked.filter((c) => !c.ok).map((c) => c.name), ['openvibe-app-icon-512.png']);
            assert.equal(brand.check(family({ shared: '4.1.0' })).ok, false, 'another Shared release');
            assert.equal(brand.check(family({ files: family().files.filter((x) => x.name !== 'ov-brand.woff2') })).ok, false, 'a file the family does not list');
            assert.throws(() => brand.check({ files: [] }), /not an OpenVibe brand family/);
        });

        await check('the script exits 0 for a matching family and 1 when a file differs', () => {
            const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'live-brand-family-'));
            try {
                const ok = path.join(dir, 'ok.json');
                const bad = path.join(dir, 'bad.json');
                fs.writeFileSync(ok, JSON.stringify(family()));
                fs.writeFileSync(bad, JSON.stringify(family({ shared: '4.1.0' })));
                const script = path.join(ROOT, 'scripts', 'brand-family-check.js');
                const a = spawnSync(process.execPath, [script, ok], { encoding: 'utf8' });
                assert.equal(a.status, 0, a.stdout + a.stderr);
                const b = spawnSync(process.execPath, [script, bad], { encoding: 'utf8' });
                assert.equal(b.status, 1, b.stdout + b.stderr);
                assert.match(b.stdout, /DIFF\s+openvibe-shared/);
            } finally { fs.rmSync(dir, { recursive: true, force: true }); }
        });
    } finally {
        temp.cleanup();
    }
    if (failures) throw new Error(`${failures} brand family check(s) failed`);
    console.log('brand family: Live\'s favicon, touch icon, manifest and share card are Shared\'s, at their revisions');
}

run().then(() => process.exit(0), (err) => { console.error(err); process.exit(1); });
