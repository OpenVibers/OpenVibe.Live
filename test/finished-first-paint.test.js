'use strict';
const assert = require('node:assert/strict');
const crawl = require('./security-crawl');

async function run() {
    const temp = crawl.tempEnv('finished-first-paint');
    try {
        const server = await crawl.boot(temp, crawl.networkKeys(temp).env);
        for (const path of ['/', '/search']) {
            const response = await server.request('GET', path, { timeoutMs: 30000 });
            assert.equal(response.status, 200, path);
            const html = response.text;
            const nav = /<nav class="openvibe-navbar[^\"]*"[^>]*data-ov-hydrate="[^"]+"[^>]*>([\s\S]*?)<\/nav>/.exec(html);
            assert.ok(nav, `${path}: server bar can hydrate (title ${html.match(/<title>(.*?)<\/title>/)?.[1]}; first nav ${html.match(/<nav[^>]*>/)?.[0] || 'none'})`);
            assert.match(nav[1], /class="ov-mark[^\"]*"[^>]*><svg/, `${path}: mark is inline`);
            assert.match(nav[1], /id="openvibe-burger"[^>]*>[\s\S]*?<svg/, `${path}: menu icon is inline`);
            assert.match(nav[1], /class="openvibe-navbar-links"[\s\S]*?<svg/, `${path}: link icons are inline`);
            assert.doesNotMatch(html, /<i\b(?=[^>]*data-ov-(?:icon|brand)=)[^>]*>\s*<\/i>/, `${path}: no empty page icon`);
        }
        console.log('finished-first-paint: served Live pages have a drawn bar and icons');
    } finally { temp.cleanup(); }
}
run().then(() => process.exit(0), error => { console.error(error); process.exit(1); });
