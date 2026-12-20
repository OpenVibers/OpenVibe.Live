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
const vm = require('vm');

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

process.env.OV_PUBLIC_DIR = pub;
const assets = require('../server/web/assets');
assets.setSharedDir(shared);
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex').slice(0, 12);

// 1. The manifest carries the Shared files that exist, by the hash of their bytes; one that is missing is left out.
const m = assets.manifest();
assert.strictEqual(m['/shared/ov-home.js'], sha('window.OpenVibeHome = { v: 2 };'), 'ov-home.js is in the manifest by its hash');
assert.strictEqual(m['/shared/shipped.js'], sha('window.OVShipped = {};'));
assert.ok(!('/shared/ov-window.js' in m), 'a Shared file that is not there is not named');
const html = assets.rewriteHtml(fs.readFileSync(path.join(pub, 'index.html'), 'utf8'));
const block = JSON.parse(/<script type="application\/json" id="ov-assets">([\s\S]*?)<\/script>/.exec(html)[1]);
assert.strictEqual(block.v['/shared/ov-home.js'], m['/shared/ov-home.js'], 'the page carries it to ov.url()');
assert.ok(html.includes(`/js/app.${sha('console.log("app");')}.js"`), 'documents name hashed filenames, not ?v=');

// The browser loader hands the runtime hashed paths so adoptExisting() matches the server tags (no duplicate
// injection) and dynamic loads (ov.url, features, fragments) use hashed filenames too.
{
    const source = fs.readFileSync(path.join(__dirname, '..', 'public/js/ov-loader.js'), 'utf8');
    let options = null;
    const runtime = { load() {}, boot() {}, installStubs() {}, url(p) { return p; } };
    const win = {};
    const manifestBlock = {
        v: { '/shared/ov-home.js': m['/shared/ov-home.js'], '/js/chat.js': sha('console.log("app");'), '/fragments/channel.html': 'a'.repeat(12) },
        features: { homeFeedGlimpse: { js: ['/shared/ov-home.js'] }, chat: { js: ['/js/chat.js'] } },
        routes: [],
    };
    const doc = { getElementById: (id) => (id === 'ov-assets' ? { textContent: JSON.stringify(manifestBlock) } : null) };
    const OVWebRuntime = { create(o) { options = o; return runtime; } };
    win.OVWebRuntime = OVWebRuntime;
    const ctx = vm.createContext({ window: win, document: doc, OVWebRuntime, location: { search: '' }, localStorage: { getItem: () => null }, console });
    vm.runInContext(source, ctx);
    assert.ok(options, 'the loader created the runtime');
    assert.strictEqual(options.features.homeFeedGlimpse.js[0], `/shared/ov-home.${m['/shared/ov-home.js']}.js`, 'feature scripts are hashed for adoptExisting');
    assert.strictEqual(options.features.chat.js[0], `/js/chat.${sha('console.log("app");')}.js`);
    assert.strictEqual(options.url('/shared/ov-home.js'), `/shared/ov-home.${m['/shared/ov-home.js']}.js`, 'ov.url emits a hashed filename');
    assert.strictEqual(options.url(`/shared/ov-home.${m['/shared/ov-home.js']}.js`), `/shared/ov-home.${m['/shared/ov-home.js']}.js`, 'an already-hashed path is unchanged');
    assert.strictEqual(options.url('/fragments/channel.html'), '/fragments/channel.aaaaaaaaaaaa.html', 'fragments are hashed too');
    assert.strictEqual(options.url('/not/in/manifest.js'), '/not/in/manifest.js', 'an unknown path is unchanged');
}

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
assert.ok(!used.has('/shared/ov-home.js'), 'the home uses the feature resolver, not a hand-inserted Feed script');
assert.deepStrictEqual(block.features.homeFeedGlimpse.js, ['/shared/ov-home.js'], 'the hashed registry gives the lazy feature the canonical renderer');
assert.ok(!assets.routeAssets('/').js.includes('/shared/ov-home.js'), 'home HTML does not load the lazy renderer at first paint');

fs.rmSync(base, { recursive: true, force: true });
console.log('shared urls: the Shared files public/js loads carry their hash (manifest + ov.url), none bare');
