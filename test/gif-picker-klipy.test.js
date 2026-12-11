'use strict';
// 12-07: OpenVibe.Chat answers GIF search with KLIPY (Tenor's API closed in 2026). Live's own GIF picker knew only Tenor
// and Giphy, so it said "GIF search is not configured yet" while search worked, and Live's image policy refused KLIPY's
// pictures. The picker runs here against the providers answer the live server gives.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const root = path.join(__dirname, '..');
const src = fs.readFileSync(path.join(root, 'public', 'js', 'gif-picker.js'), 'utf8');

(async () => {
    const answer = { providers: { klipy: true, tenor: false, giphy: false }, defaultProvider: 'klipy' };   // openvibe.live, 12-07
    const ctx = {
        console, URL, setTimeout, clearTimeout,
        document: { getElementById: () => null, querySelectorAll: () => [], querySelector: () => null, addEventListener() {} },
        window: {},
        fetch: async () => ({ json: async () => answer }),
    };
    vm.createContext(ctx);
    vm.runInContext(src, ctx);
    vm.runInContext('_renderGifProviderButtons = () => {};', ctx);   // drawing needs a page; the choice is what is tested

    await vm.runInContext('loadGifProviders(true)', ctx);
    assert.strictEqual(vm.runInContext('_gifProviders.klipy', ctx), true, 'KLIPY counts as a provider');
    assert.strictEqual(vm.runInContext('_gifProvider', ctx), 'klipy', 'and it is the one used');
    assert.strictEqual(vm.runInContext('Object.values(_gifProviders).some(Boolean)', ctx), true, 'so the picker is configured');
    assert.strictEqual(vm.runInContext("_getGifProviderLabel('klipy')", ctx), 'KLIPY', 'the footer says Powered by KLIPY');
    assert.strictEqual(vm.runInContext("isAllowedGifUrl('https://static.klipy.com/ii/abc/1e/07/x.gif')", ctx), true, "KLIPY's pictures render in chat");
    // 12-11: a pasted Tenor or Giphy link becomes a [gif:] of their media file (OpenVibe.Chat gif-links.js); the page lets it load.
    const csp = require('fs').readFileSync(require('path').join(__dirname, '../server/index.js'), 'utf8');
    assert.ok(csp.includes('"https://*.tenor.com", "https://*.giphy.com"'), 'Tenor and Giphy pictures may load in chat');
    assert.strictEqual(vm.runInContext("isAllowedGifUrl('https://media1.tenor.com/m/qyJeguT5F4IAAAAC/smoking-crackhead.gif')", ctx), true);
    assert.strictEqual(vm.runInContext("isAllowedGifUrl('https://evil.example/x.gif')", ctx), false, 'other hosts still do not');

    // a server that names a provider it has not enabled: the first enabled one is used instead
    answer.defaultProvider = 'tenor';
    await vm.runInContext('loadGifProviders(true)', ctx);
    assert.strictEqual(vm.runInContext('_gifProvider', ctx), 'klipy');

    const index = fs.readFileSync(path.join(root, 'server', 'index.js'), 'utf8');
    const img = (index.match(/imgSrc:\s*\[([^\]]*)\]/) || [])[1] || '';
    assert.ok(img.includes('"https://static.klipy.com"'), "Live's image policy allows KLIPY's GIFs");

    console.log('gif picker: KLIPY found, used, labelled and its pictures allowed: passed');
})().catch((e) => { console.error(e); process.exit(1); });
