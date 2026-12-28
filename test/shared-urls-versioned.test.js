/**
 * The Shared files this site's scripts load by themselves carry their content hash (12-12).
 *
 * The home's feed glimpse loaded /shared/ov-home.js bare. Cloudflare and the browser keep a bare URL for up to ten
 * minutes, so after Shared 4.408.0 went live the menu Feed still drew 4.406.0's card head (the owner's "terrible
 * design") beside the new, hashed search.js. Two promises:
 *   1. the page's asset manifest (ov-assets) names each Shared file public/js loads, with the hash of its bytes, so
 *      ov.url() versions it;
 *   2. every script under public/js that sets a /shared/*.js src goes through ov.url(), and every such file is in the
 *      manifest's list (assets.SHARED_LOADED), so a new one cannot be added bare.
 *
 *   node test/shared-urls-versioned.test.js
 */
'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const base = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-shared-urls-'));
const pub = path.join(base, 'public');
const shared = path.join(base, 'shared');
fs.mkdirSync(path.join(pub, 'js'), { recursive: true });
fs.mkdirSync(shared, { recursive: true });
fs.writeFileSync(path.join(pub, 'js', 'app.js'), 'console.log("app");');
fs.copyFileSync(path.join(__dirname, '../public/features.json'), path.join(pub, 'features.json'));
fs.writeFileSync(path.join(pub, 'index.html'), '<script src="/js/app.js"></script><!--ov:asset-manifest-->');
fs.writeFileSync(path.join(shared, 'ov-home.js'), 'window.OpenVibeHome = { v: 2 };');
fs.writeFileSync(path.join(shared, 'shipped.js'), 'window.OVShipped = {};');
fs.writeFileSync(path.join(shared, 'ov-arrange.js'), 'window.OVArrange = {};');
fs.writeFileSync(path.join(shared, 'ov-terms.js'), 'window.OVTerms = {};');

process.env.OV_PUBLIC_DIR = pub;
const assets = require('../server/web/assets');
assets.setSharedDir(shared);
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex').slice(0, 12);

// 1. The manifest carries the Shared files that exist, by the hash of their bytes; one that is missing is left out.
const m = assets.manifest();
assert.strictEqual(m['/shared/ov-home.js'], sha('window.OpenVibeHome = { v: 2 };'), 'ov-home.js is in the manifest by its hash');
assert.strictEqual(m['/shared/shipped.js'], sha('window.OVShipped = {};'));
// The dashboard's Arrange editor (Overlays tab), loaded on its button: CI refused it bare (PR #1708's review).
assert.strictEqual(m['/shared/ov-arrange.js'], sha('window.OVArrange = {};'), 'ov-arrange.js is in the manifest by its hash');
assert.strictEqual(m['/shared/ov-terms.js'], sha('window.OVTerms = {};'), 'ov-terms.js is in the manifest by its hash');
assert.ok(!('/shared/ov-window.js' in m), 'a Shared file that is not there is not named');
const html = assets.rewriteHtml(fs.readFileSync(path.join(pub, 'index.html'), 'utf8'));
const block = JSON.parse(/<script type="application\/json" id="ov-assets">([\s\S]*?)<\/script>/.exec(html)[1]);
assert.strictEqual(block.v['/shared/ov-home.js'], m['/shared/ov-home.js'], 'the page carries it to ov.url()');

// 2. Every /shared/*.js a script under public/js loads by itself goes through ov.url() and is in the list.
const listed = new Set(assets.SHARED_LOADED);
const jsDir = path.join(__dirname, '..', 'public', 'js');
const bare = [];
const used = new Set();
for (const f of fs.readdirSync(jsDir).filter((x) => x.endsWith('.js'))) {
    const src = fs.readFileSync(path.join(jsDir, f), 'utf8');
    for (const line of src.split('\n')) {
        for (const mm of line.matchAll(/\.src\s*=\s*([^;]*?)'(\/shared\/[A-Za-z0-9_.-]+\.js)'/g)) {
            used.add(mm[2]);
            if (!/ov\.url\(\s*$/.test(mm[1]) && !/ov\.url\('\/shared\//.test(line)) bare.push(`${f}: ${mm[2]}`);
        }
    }
}
assert.deepStrictEqual(bare, [], `a Shared script set bare (use ov.url): ${bare.join(', ')}`);
for (const u of used) assert.ok(listed.has(u), `${u} is loaded by public/js but not in SHARED_LOADED (server/web/assets.js)`);
assert.ok(used.has('/shared/ov-arrange.js'), 'the dashboard loads the Arrange editor by ov.url()');
assert.ok(!used.has('/shared/ov-home.js'), 'the home uses the feature resolver, not a hand-inserted Feed script');
// The canonical Shared renderer first, then Live's own layout of its cards (public/js/home-feed-layout.js).
assert.deepStrictEqual(block.features.homeFeedGlimpse.js, ['/shared/ov-home.js', '/js/home-feed-layout.js'], 'the hashed registry gives the lazy feature the canonical renderer');
assert.ok(!assets.routeAssets('/').js.includes('/shared/ov-home.js'), 'home HTML does not load the lazy renderer at first paint');

fs.rmSync(base, { recursive: true, force: true });
console.log('shared urls: the Shared files public/js loads carry their hash (manifest + ov.url), none bare');
