/**
 * Moved and guessed addresses (server/web/moved-pages.js): every address in the table answers 301 to a page that
 * answers 200, its query kept, with and without a trailing slash, for a browser and for curl, GET and HEAD.
 *
 * The app is mounted as server/index.js mounts it: the redirects, the SEO middleware, then the real SPA fallback, so
 * "answers 200" is the real page-status rule (server/web/page-status.js). Media and Community are stubbed in-process.
 *
 *   node test/moved-pages.test.js
 */
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const http = require('http');

process.env.NODE_ENV = 'test';
const quiet = console.log;
console.log = (...a) => { if (!/^\[/.test(String(a[0]))) quiet(...a); };
console.warn = () => {};

const express = require('express');
const db = require('../server/db/database');
const media = require('../server/media-client');
const pastesClient = require('../server/pastes-client');
const assets = require('../server/web/assets');
const pageStatus = require('../server/web/page-status');
const seo = require('../server/seo');
const moved = require('../server/web/moved-pages');

function get(base, p, { html = false, method = 'GET' } = {}) {
    return new Promise((resolve, reject) => {
        const headers = { accept: html ? 'text/html,application/xhtml+xml' : '*/*' };
        const req = http.request(base + p, { method, headers }, (res) => {
            let body = '';
            res.on('data', (c) => { body += c; });
            res.on('end', () => resolve({ status: res.statusCode, body, location: res.headers.location || null }));
        });
        req.on('error', reject);
        req.end();
    });
}

async function listen(withRedirects) {
    const app = express();
    if (withRedirects) moved.register(app);
    seo.register(app);
    const sendShell = require('../server/web/shell').createSendShell({ shellHtml: seo.shellHtml, sendDocument: () => false, assets });
    app.get('*', pageStatus.spaFallback(sendShell));
    const server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    return { server, base: `http://127.0.0.1:${server.address().port}` };
}

let failures = 0;
async function check(name, fn) {
    try { await fn(); console.log('  ✓', name); }
    catch (e) { failures++; console.log('  ✗', name, '\n     ', e.message); }
}

async function main() {
    await db.initDb();
    media.listVods = async () => ({ vods: [] });
    media.listClips = async () => ({ clips: [] });
    media.request = async () => { throw new media.MediaApiError('stubbed', 0, null); };
    pastesClient.listPastes = async () => ({ pastes: [] });

    const on = await listen(true);
    const off = await listen(false);
    console.log('Moved and guessed addresses');
    const entries = Object.entries(moved.MOVED);

    await check('the table names /videos and /recordings, each to the page the bottom bar\'s Videos opens', () => {
        const nav = fs.readFileSync(path.join(__dirname, '../public/js/ov-navbar-live.js'), 'utf8');
        const bar = nav.slice(nav.indexOf('function appBar('));
        const videos = /label: 'Videos', href: '([^']+)'/.exec(bar);
        assert.ok(videos, 'the bottom bar has a Videos tab');
        assert.strictEqual(moved.MOVED['/videos'], videos[1]);
        assert.strictEqual(moved.MOVED['/recordings'], videos[1]);
    });

    await check('without the table every address is a 404 (each entry is needed)', async () => {
        const wrong = [];
        for (const [from] of entries) { const r = await get(off.base, from); if (r.status !== 404) wrong.push(`${from} → ${r.status}`); }
        assert.deepStrictEqual(wrong, []);
    });

    await check('every address answers 301 to a page that answers 200, query kept', async () => {
        const wrong = [];
        for (const [from, to] of entries) {
            for (const [ask, want] of [
                [from, to], [`${from}/`, to], [`${from}?sort=top&type=clips`, `${to}?sort=top&type=clips`],
                [`${from.toUpperCase()}?q=a%20b`, `${to}?q=a%20b`],
            ]) {
                for (const opts of [{}, { html: true }, { method: 'HEAD' }]) {
                    const r = await get(on.base, ask, opts);
                    const label = `${opts.method || 'GET'}${opts.html ? ' html' : ''} ${ask}`;
                    if (r.status !== 301 || r.location !== want) { wrong.push(`${label} → ${r.status} ${r.location}`); continue; }
                    const page = await get(on.base, r.location, { html: !!opts.html });
                    if (page.status !== 200 || !/^<!doctype html/i.test(page.body.trimStart())) wrong.push(`${label} → ${r.location} → ${page.status}`);
                }
            }
        }
        assert.deepStrictEqual(wrong, []);
    });

    await check('other paths are left alone: real pages keep 200, unknown ones keep 404, nothing leaves the site', async () => {
        for (const p of ['/vods', '/clips', '/content']) assert.strictEqual((await get(on.base, p)).status, 200, p);
        for (const p of ['/videos/12', '/videosx', '/recordings/a/b']) assert.strictEqual((await get(on.base, p)).status, 404, p);
        for (const [, to] of entries) assert.ok(/^\/[a-z]/.test(to) && !to.startsWith('//'), `${to} is a path on this site`);
        assert.strictEqual(moved.movedTo('/videos', '?'), '/content');
        assert.strictEqual(moved.movedTo('/nope', '?a=1'), null);
    });

    await check('server/index.js mounts the table before the SEO middleware and the fallback', () => {
        const src = fs.readFileSync(path.join(__dirname, '../server/index.js'), 'utf8');
        const at = src.indexOf("require('./web/moved-pages').register(app)");
        assert.ok(at > 0, 'moved-pages is registered');
        assert.ok(at < src.indexOf("require('./seo').register(app)"), 'before SEO');
        assert.ok(at < src.indexOf("app.get('*', require('./web/page-status').spaFallback("), 'before the fallback');
    });

    await check('inside the app, the router reloads exactly the table\'s addresses so the server answers them', () => {
        const src = fs.readFileSync(path.join(__dirname, '../public/js/app.js'), 'utf8');
        const body = src.slice(src.indexOf('function routeFromURL('), src.indexOf('function showNotFound('));
        const m = /segments\.length === 1 && \/\^\(([a-z|-]+)\)\$\/i\.test\(segments\[0\]\)\) \{\s*\/\/[^\n]*\n\s*location\.replace\(location\.pathname \+ location\.search/.exec(body);
        assert.ok(m, 'routeFromURL reloads the moved addresses');
        assert.deepStrictEqual(m[1].split('|').sort(), entries.map(([from]) => from.slice(1)).sort());
    });

    on.server.close();
    off.server.close();
    console.log(failures ? `\n${failures} check(s) failed` : '\nmoved pages: all checks passed');
    process.exit(failures ? 1 : 0);
}

main().catch((e) => { quiet(e.stack || e); process.exit(1); });
