/**
 * Pages that moved to OpenVibe.Network (server/web/moved-pages.js): openvibe.live/how-it-works, /how-openvibe-works and
 * /feed answered 404, and people type them and our own notes name them. They now 301 to
 * https://openvibe.network/how-it-works and to the Network's feed, with or without a trailing slash, the query kept; and
 * an in-app move to an address the client router does not know asks the server once (public/js/app.js routeFromURL),
 * so the SPA never answers these itself.
 *
 * Guessed addresses here: /videos and /recordings (the phone's bottom bar calls the Content feed "Videos") answered
 * 404 too and now 301 to /content on this site, the query kept, to a page that answers 200 under the real page-status
 * rule (server/web/page-status.js, mounted with the SEO middleware as server/index.js mounts them).
 *
 *   node test/moved-pages.test.js
 */
'use strict';
const assert = require('assert');
const fs = require('fs');
const http = require('http');
const path = require('path');
const vm = require('vm');
const express = require('express');

process.env.NODE_ENV = 'test';
const NET = 'https://openvibe.network';

(async () => {
    let failures = 0;
    const check = async (name, fn) => { try { await fn(); console.log(`  ✓ ${name}`); } catch (err) { failures++; console.log(`  ✗ ${name}\n    ${err.stack}`); } };

    const config = require('../server/config');
    const savedNet = config.openvibeToolsUrl;
    config.openvibeToolsUrl = NET;

    const moved = require('../server/web/moved-pages');
    const app = express();
    moved.register(app);
    app.use((req, res) => res.status(404).send('live 404'));   // what the SPA fallback answers for an unknown page
    const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
    const get = (p, method = 'GET') => new Promise((resolve, reject) => {
        const req = http.request({ host: '127.0.0.1', port: server.address().port, path: p, method }, (res) => {
            res.resume(); resolve({ status: res.statusCode, location: res.headers.location || null });
        });
        req.on('error', reject); req.end();
    });

    await check('the three addresses 301 to the Network, with and without a slash and a query', async () => {
        const want = { 'how-it-works': `${NET}/how-it-works`, 'how-openvibe-works': `${NET}/how-it-works`, feed: `${NET}/feed` };
        for (const [from, to] of Object.entries(want)) {
            assert.deepStrictEqual(await get(`/${from}`), { status: 301, location: to }, `/${from}`);
            assert.deepStrictEqual(await get(`/${from}/`), { status: 301, location: to }, `/${from}/`);
            assert.deepStrictEqual(await get(`/${from}?ref=notes&x=1`), { status: 301, location: `${to}?ref=notes&x=1` }, `/${from}?…`);
            assert.deepStrictEqual(await get(`/${from}/?ref=notes`), { status: 301, location: `${to}?ref=notes` }, `/${from}/?…`);
            assert.deepStrictEqual(await get(`/${from}?`), { status: 301, location: to }, `/${from}? (an empty query is dropped)`);
            assert.deepStrictEqual(await get(`/${from}`, 'HEAD'), { status: 301, location: to }, `HEAD /${from}`);
        }
        assert.deepStrictEqual(await get('/How-It-Works'), { status: 301, location: `${NET}/how-it-works` }, 'case does not matter');
    });

    await check('nothing else moves, and no address can leave for another host', async () => {
        for (const p of ['/feeds', '/feed//', '/feed/x', '/how-it-works/more', '/xhow-it-works', '/docs/how-it-works', '/content', '/',
            '/videos/12', '/videos//', '/videosx', '/recordings/a/b', '/vods', '/clips']) {
            assert.strictEqual((await get(p)).status, 404, p);
        }
        const r = await get('/feed?next=//evil.example/x');
        assert.strictEqual(new URL(r.location).host, 'openvibe.network', 'the query never names the host');
        const v = await get('/videos?next=//evil.example/x');
        assert.strictEqual(v.location, '/content?next=//evil.example/x', 'a page here stays a path on this site');
        assert.strictEqual(new URL(v.location, 'https://openvibe.live').host, 'openvibe.live');
        for (const to of Object.values(moved.ON_SITE)) assert.ok(/^\/[a-z]/.test(to), `${to} is a path on this site`);
        assert.strictEqual((await get('/feed', 'POST')).status, 404, 'only page loads');
    });

    await check('/videos and /recordings 301 to the Content feed here, with and without a slash and a query', async () => {
        for (const from of ['videos', 'recordings']) {
            assert.deepStrictEqual(await get(`/${from}`), { status: 301, location: '/content' }, `/${from}`);
            assert.deepStrictEqual(await get(`/${from}/`), { status: 301, location: '/content' }, `/${from}/`);
            assert.deepStrictEqual(await get(`/${from}?sort=top&type=clips`), { status: 301, location: '/content?sort=top&type=clips' }, `/${from}?…`);
            assert.deepStrictEqual(await get(`/${from}/?q=a%20b`), { status: 301, location: '/content?q=a%20b' }, `/${from}/?…`);
            assert.deepStrictEqual(await get(`/${from}?`), { status: 301, location: '/content' }, `/${from}? (an empty query is dropped)`);
            assert.deepStrictEqual(await get(`/${from}`, 'HEAD'), { status: 301, location: '/content' }, `HEAD /${from}`);
            assert.deepStrictEqual(await get(`/${from.toUpperCase()}`), { status: 301, location: '/content' }, 'case does not matter');
        }
    });

    await check('the bottom bar\'s Videos tab opens the page /videos and /recordings go to', () => {
        const nav = fs.readFileSync(path.join(__dirname, '../public/js/ov-navbar-live.js'), 'utf8');
        const videos = /label: 'Videos', href: '([^']+)'/.exec(nav.slice(nav.indexOf('function appBar(')));
        assert.ok(videos, 'the bottom bar has a Videos tab');
        assert.strictEqual(moved.ON_SITE.videos, videos[1]);
        assert.strictEqual(moved.ON_SITE.recordings, videos[1]);
    });

    await check('with the real SEO pages and SPA fallback: each page here is a 404 without the table, and its target answers 200', async () => {
        const db = require('../server/db/database');
        const media = require('../server/media-client');
        const pastesClient = require('../server/pastes-client');
        const assets = require('../server/web/assets');
        const pageStatus = require('../server/web/page-status');
        const seo = require('../server/seo');
        const log = console.log; const warn = console.warn;
        console.log = (...a) => { if (!/^\[/.test(String(a[0]))) log(...a); };
        console.warn = () => {};
        await db.initDb();
        media.listVods = async () => ({ vods: [] });
        media.listClips = async () => ({ clips: [] });
        media.request = async () => { throw new media.MediaApiError('stubbed', 0, null); };
        pastesClient.listPastes = async () => ({ pastes: [] });
        const listen = async (withTable) => {
            const a = express();
            if (withTable) moved.register(a);
            seo.register(a);
            const sendShell = require('../server/web/shell').createSendShell({ shellHtml: seo.shellHtml, sendDocument: () => false, assets });
            a.get('*', pageStatus.spaFallback(sendShell));
            return new Promise((resolve) => { const s = a.listen(0, '127.0.0.1', () => resolve(s)); });
        };
        const ask = (srv, p, html) => new Promise((resolve, reject) => {
            const req = http.request({ host: '127.0.0.1', port: srv.address().port, path: p, headers: { accept: html ? 'text/html' : '*/*' } }, (res) => {
                let body = ''; res.on('data', (c) => { body += c; });
                res.on('end', () => resolve({ status: res.statusCode, body, location: res.headers.location || null }));
            });
            req.on('error', reject); req.end();
        });
        const on = await listen(true); const off = await listen(false);
        try {
            const wrong = [];
            for (const from of Object.keys(moved.ON_SITE)) {
                const before = await ask(off, `/${from}`);
                if (before.status !== 404) wrong.push(`without the table /${from} → ${before.status}`);
                for (const html of [false, true]) {
                    const r = await ask(on, `/${from}?sort=top`, html);
                    if (r.status !== 301) { wrong.push(`/${from} → ${r.status}`); continue; }
                    const page = await ask(on, r.location, html);
                    if (page.status !== 200 || !/^<!doctype html/i.test(page.body.trimStart())) wrong.push(`/${from} → ${r.location} → ${page.status}`);
                }
            }
            for (const p of ['/vods', '/clips', '/content']) { const r = await ask(on, p); if (r.status !== 200) wrong.push(`${p} → ${r.status}`); }
            assert.deepStrictEqual(wrong, []);
        } finally { on.close(); off.close(); console.log = log; console.warn = warn; }
    });

    await check('the target follows the Network\'s configured public address', async () => {
        config.openvibeToolsUrl = 'http://localhost:3100/';
        try { assert.deepStrictEqual(await get('/feed/?a=1'), { status: 301, location: 'http://localhost:3100/feed?a=1' }); }
        finally { config.openvibeToolsUrl = NET; }
    });

    await check('the server mounts the redirects before the SEO pages and the SPA fallback', async () => {
        const src = fs.readFileSync(path.join(__dirname, '../server/index.js'), 'utf8');
        const at = src.indexOf("require('./web/moved-pages').register(app)");
        assert.ok(at > 0, 'moved-pages is registered');
        assert.ok(at < src.indexOf("require('./seo').register(app)"), 'before SEO');
        assert.ok(at < src.indexOf("require('./web/page-status').spaFallback("), 'before the SPA fallback');
    });

    await check('an in-app move to an unknown address asks the server once, and never while media is held', async () => {
        const src = fs.readFileSync(path.join(__dirname, '../public/js/app.js'), 'utf8');
        const start = src.indexOf('let OV_DOC_PATH = ');
        const end = src.indexOf('/** The page for an address no route knows');
        assert.ok(start > 0 && end > start, 'the router is in app.js');
        const run = (docPath, holds = false) => {
            const calls = [];
            const ctx = {
                calls,
                window: { location: { pathname: docPath }, scrollTo() {} },
                location: { pathname: docPath, search: '', hash: '', replace: (u) => calls.push(['replace', u]) },
                document: { getElementById: () => null, querySelectorAll: () => [], querySelector: () => null },
                ovTvSync() {}, setPageTitle() {}, teardownRoute() {}, showPage: (p) => calls.push(['page', p]), whenRouteReady() {},
                showNotFound: () => calls.push(['notFound']), _ovHoldsMedia: () => holds,
            };
            vm.createContext(ctx);
            vm.runInContext(src.slice(start, end), ctx);
            return { calls, go: (p, search = '') => { ctx.location.pathname = ctx.window.location.pathname = p; ctx.location.search = search; calls.length = 0; vm.runInContext('routeFromURL()', ctx); return calls.slice(); } };
        };
        const tab = run('/');
        assert.deepStrictEqual(tab.go('/feed', '?a=1'), [['replace', '/feed?a=1']], 'a link to /feed is a page load, so the server 301s it');
        assert.deepStrictEqual(tab.go('/how-it-works/'), [['replace', '/how-it-works/']]);
        assert.deepStrictEqual(tab.go('/how-it-works/'), [['notFound']], 'the same address again (the server answered 404): no second load');
        assert.deepStrictEqual(tab.go('/videos', '?sort=top'), [['replace', '/videos?sort=top']], 'a link to /videos is a page load, so the server 301s it');
        assert.deepStrictEqual(tab.go('/Recordings/'), [['replace', '/Recordings/']]);
        assert.deepStrictEqual(run('/', true).go('/videos'), [['notFound']], 'broadcasting: /videos never cuts the stream off');
        assert.deepStrictEqual(run('/typo').go('/typo'), [['notFound']], 'loaded at this address: the server already answered');
        assert.deepStrictEqual(run('/', true).go('/feed'), [['notFound']], 'broadcasting or in a call: no page load cuts it off');
        assert.deepStrictEqual(run('/').go('/'), [['page', 'home']], 'known pages stay in the app');
    });

    config.openvibeToolsUrl = savedNet;
    server.close();
    if (failures) { console.log(`\n${failures} failed`); process.exit(1); }
    console.log('\nmoved-pages: all passed');
    process.exit(0);   // the database the real-fallback check opened keeps the event loop alive
})().catch((err) => { console.error(err); process.exit(1); });
