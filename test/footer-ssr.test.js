'use strict';
/**
 * The page the server sends has the network's footer in it (the owner, 12-27): the home, a channel, the videos page and
 * a legal page each carry one footer with exactly one link to every site of openvibe-shared's directory
 * (crawl-sites.json), before any script runs, and on Live's own pages Live's columns too, in the variant the browser's
 * footer-live.js picks for that path (so its first render draws the same thing over it).
 *
 *   node test/footer-ssr.test.js
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const http = require('http');
const express = require('express');
const shared = require('openvibe-shared/files');
const assets = require('../server/web/assets');
const legalPages = require('../server/web/legal-pages');
const footerLive = require('../public/js/footer-live.js');

assets.setSharedDir(shared.dir);
const SITES = JSON.parse(fs.readFileSync(path.join(shared.dir, 'crawl-sites.json'), 'utf8')).sites;
assert.ok(SITES.length >= 30, 'the directory lists the network');

const trim = (u) => String(u).replace(/&amp;/g, '&').replace(/\/+$/, '');

/** The one footer of a page, its variant and its links (href list). */
function footerOf(html, label) {
    const opens = html.match(/<footer id="ov-footer"/g) || [];
    assert.strictEqual(opens.length, 1, `${label}: one footer`);
    const start = html.indexOf('<footer id="ov-footer"');
    const end = html.indexOf('</footer>', start);
    assert.ok(end > start, `${label}: the footer is closed`);
    const el = html.slice(start, end);
    const variant = (/data-variant="(\w+)"/.exec(el) || [])[1];
    const hrefs = [...el.matchAll(/<a\b[^>]*\bhref="([^"]+)"/g)].map((m) => trim(m[1]));
    assert.ok(html.slice(0, start).includes('<link id="ovf-css" rel="stylesheet" href="/shared/footer.css?v='),
        `${label}: the footer's stylesheet comes before it`);
    return { el, variant, hrefs };
}

function everySiteOnce(f, label) {
    for (const s of SITES) {
        const n = f.hrefs.filter((h) => h === trim(s.url)).length;
        assert.strictEqual(n, 1, `${label}: ${s.id} (${s.url}) linked once, found ${n}`);
    }
}

// Live's own pages: the SPA shell as the server renders it for each path (the document every page route sends:
// server/web/document-response.js and both of server/seo/pages.js's renderers go through renderRoute).
const shell = assets.document('index.html').html;
assert.ok(shell.includes('<footer id="ov-footer" class="ovf"></footer>'), 'index.html keeps the element the server fills');
for (const [p, want] of [['/', 'full'], ['/@goosely', 'full'], ['/vods', 'full'], ['/chat', 'compact']]) {
    const html = assets.renderRoute(shell, p);
    const f = footerOf(html, p);
    assert.strictEqual(f.variant, want, `${p}: the ${want} footer`);
    assert.strictEqual(f.variant, footerLive.variantFor(p, require('openvibe-shared/footer')), `${p}: the variant the browser picks`);
    everySiteOnce(f, p);
    for (const h of ['Watch', 'Create', 'For AI agents &amp; developers']) assert.ok(f.el.includes(`<h2>${h}</h2>`), `${p}: Live's ${h} column`);
    for (const own of ['/broadcast', '/llms.txt', '/terms', '/privacy', '/dmca', '/updates']) assert.ok(f.hrefs.includes(own), `${p}: links ${own}`);
    assert.ok(!/openvibe\.live\/(?:tos|privacy|dmca)/.test(f.el), `${p}: legal links are this site's own, the same on every host`);
}
// A query or a hash does not change the variant.
assert.strictEqual(footerOf(assets.renderRoute(shell, '/chat?room=x'), '/chat?').variant, 'compact');

// A footer that cannot be printed never costs the page: it goes out with the empty element the script fills.
{
    const sharedFooter = require('openvibe-shared/footer');
    const ssr = sharedFooter.ssr;
    const warn = console.warn;
    sharedFooter.ssr = () => { throw new Error('stub: the shared footer broke'); };
    console.warn = () => {};
    try {
        const html = assets.renderRoute(shell, '/');
        assert.ok(html.includes('<footer id="ov-footer" class="ovf"></footer>'), 'the page still goes out, with the empty footer');
    } finally { sharedFooter.ssr = ssr; console.warn = warn; }
}

// A legal page (openvibe-shared/legal, mounted by server/web/legal-pages.js) has the shared one.
(async () => {
    const app = express();
    legalPages.register(app);
    const srv = http.createServer(app).listen(0, '127.0.0.1');
    await new Promise((r) => srv.once('listening', r));
    try {
        const res = await fetch(`http://127.0.0.1:${srv.address().port}/terms`);
        assert.strictEqual(res.status, 200);
        const html = await res.text();
        everySiteOnce(footerOf(html, '/terms'), '/terms');
    } finally {
        srv.close();
    }
    console.log('footer ssr: the home, a channel, the videos page and the terms carry every site once, before any script');
})().catch((e) => { console.error(e); process.exit(1); });
