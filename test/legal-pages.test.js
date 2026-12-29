require('./helpers/no-db-guard.js');
/**
 * Live serves the shared legal pages (server/web/legal-pages.js, openvibe-shared/legal, profile streaming):
 *   - /terms, /privacy and /dmca answer 200 with OpenVibe.Live's streaming text, Terms with "What’s generally fine";
 *   - /tos, /tos.html, /privacy.html and /dmca.html answer 301 to the short addresses (slash, query, HEAD, case);
 *   - no link to an old address anywhere in Live's own pages, scripts, server code (menus, sitemap, llms.txt, emails)
 *     or in the documents served;
 *   - in Chrome at 390 and 1280 px, Paper (light) and Vibe (dark): the saved look from the first paint (look-boot,
 *     before the deferred theme loader), the theme after it, and no sideways scroll.
 *
 *   node test/legal-pages.test.js
 */
'use strict';
const assert = require('assert');
const { execFileSync } = require('child_process');
const fs = require('fs');
const http = require('http');
const path = require('path');
const express = require('express');

const ROOT = path.join(__dirname, '..');

(async () => {
    let failures = 0;
    const check = async (name, fn) => { try { await fn(); console.log(`  ✓ ${name}`); } catch (err) { failures++; console.log(`  ✗ ${name}\n    ${err.stack}`); } };

    let holdLoader = false;   // the moment before the deferred theme-loader.js has arrived
    let previousRelease = false;   // after deploy.sh --rollback: the release before 12-24 answers these two itself
    let heldADay = false;          // the copy of /terms a browser has is a day old (as an edge cache's Age says)
    const app = express();
    app.use((req, res, next) => {
        if (heldADay && /^\/terms\/?$/.test(req.path)) res.set('Age', String(2 * 86400));
        if (!previousRelease) return next();
        // What it answered (server/index.js before 12-24): /terms a 302 to /tos, /tos its own page.
        if (/^\/terms\/?$/i.test(req.path)) return res.redirect(302, '/tos');
        if (/^\/tos\/?$/i.test(req.path)) return res.type('html').send('<!doctype html><title>Previous terms</title><h1>Previous release terms</h1>');
        return next();
    });
    require('../server/web/moved-pages').register(app);
    require('../server/web/legal-pages').register(app);
    const shared = require('openvibe-shared/files');
    app.get('/theme-fixture', (req, res) => res.type('html').send('<!doctype html><script src="/shared/theme-loader.js" defer></script>'));
    app.get('/shared/:file', (req, res) => {
        const file = req.params.file;
        if (!shared.isBrowserFile(file) || (holdLoader && file === 'theme-loader.js')) return res.status(404).end();
        res.type(file.endsWith('.css') ? 'text/css' : 'text/javascript').send(fs.readFileSync(shared.path(file)));
    });
    app.use((req, res) => res.status(404).send('live 404'));   // what the SPA fallback answers for an unknown page
    const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
    const base = `http://127.0.0.1:${server.address().port}`;
    const get = (p, method = 'GET') => new Promise((resolve, reject) => {
        const req = http.request(`${base}${p}`, { method, headers: { accept: 'text/html' } }, (res) => {
            let body = ''; res.on('data', (c) => { body += c; });
            res.on('end', () => resolve({ status: res.statusCode, location: res.headers.location || null, type: res.headers['content-type'] || '', cache: res.headers['cache-control'] || '', body }));
        });
        req.on('error', reject); req.end();
    });
    const main = (html) => (html.match(/<main>([\s\S]*)<\/main>/) || [])[1] || '';

    const DOCS = { '/terms': 'Terms of Service', '/privacy': 'Privacy Policy', '/dmca': 'DMCA &amp; Copyright' };

    await check('/terms, /privacy and /dmca are the shared documents for OpenVibe.Live, profile streaming', async () => {
        for (const [p, heading] of Object.entries(DOCS)) {
            const r = await get(p);
            assert.strictEqual(r.status, 200, p);
            assert.match(r.type, /text\/html/, p);
            assert.ok(r.body.includes(`<p class="ov-legal-kicker">OpenVibe.Live</p><h1>${heading}</h1>`), `${p} is the shared ${heading} for OpenVibe.Live`);
            assert.ok(r.body.includes(`<link rel="canonical" href="https://openvibe.live${p}">`), `${p} names itself canonical`);
            assert.ok(r.body.includes('https://openvibe.live/shared/social/live.jpg'), `${p} wears Live's share card`);
            assert.strictEqual((await get(p, 'HEAD')).status, 200, `HEAD ${p}`);
        }
        const terms = (await get('/terms')).body;
        assert.ok(terms.includes('Streams, clips and chat') && terms.includes('Restreaming to other platforms') && terms.includes('Tips and Vibes'), 'the streaming clauses');
        assert.ok(terms.includes('A ban a streamer gives in their own channel or chat is the streamer’s'), 'a streamer’s ban');
        const privacy = (await get('/privacy')).body;
        assert.ok(privacy.includes('like RobotStreamer or Kick') && privacy.includes('When you restream, your stream goes to the platforms you connect'), 'privacy: relayed chat and restreams');
        assert.ok((await get('/dmca')).body.includes('mailto:dmca@openvibe.live') || (await get('/dmca')).body.includes('dmca@openvibe.live'), 'the copyright mailbox');
    });

    await check('the terms carry "What’s generally fine", and not the old harassment rule (the owner, 12-24)', async () => {
        const terms = main((await get('/terms')).body);
        const at = terms.indexOf('>What’s generally fine</h2>');
        assert.ok(at > 0, 'the section is there');
        const section = terms.slice(at, terms.indexOf('</section>', at));
        for (const item of ['Adult content between consenting adults (keep it legal)', 'Profanity, crude humor, offensive jokes',
            'Political speech, satire, criticism, parody', 'Weird streams, niche content, unconventional creators',
            'making things that mainstream platforms won’t host', 'We’re not Twitch.']) {
            assert.ok(section.includes(item), `"${item}"`);
        }
        assert.ok(!/targeted harassment/i.test(terms), 'the harassment rule is not carried over');
        assert.ok(terms.includes('href="#') && terms.includes('href="/privacy"'), 'its contents and the other policies link here');
    });

    await check('the four old addresses 301 for good to the short ones (slash, query, HEAD, case)', async () => {
        const want = { '/tos': '/terms', '/tos.html': '/terms', '/privacy.html': '/privacy', '/dmca.html': '/dmca' };
        for (const [from, to] of Object.entries(want)) {
            assert.deepStrictEqual(await get(from).then((r) => [r.status, r.location]), [301, to], from);
            assert.deepStrictEqual(await get(`${from}/`).then((r) => [r.status, r.location]), [301, to], `${from}/`);
            assert.deepStrictEqual(await get(`${from}?ref=mail&x=1`).then((r) => [r.status, r.location]), [301, `${to}?ref=mail&x=1`], `${from}?…`);
            assert.deepStrictEqual(await get(from, 'HEAD').then((r) => [r.status, r.location]), [301, to], `HEAD ${from}`);
            assert.deepStrictEqual(await get(from.toUpperCase()).then((r) => [r.status, r.location]), [301, to], from.toUpperCase());
        }
        for (const from of Object.keys(want)) assert.strictEqual((await get(from)).cache, 'no-cache', `${from}: a browser asks again before it follows the 301`);
        const odd = await get('/tos?next=//evil.example/x');
        assert.strictEqual(new URL(odd.location, 'https://openvibe.live').host, 'openvibe.live', 'a redirect never leaves the site');
        for (const p of ['/tosx', '/tos/more', '/terms.html', '/x/tos', '/privacy.htm']) assert.strictEqual((await get(p)).status, 404, `${p} is not an old address`);
        assert.strictEqual((await get('/how-it-works')).status, 301, '/how-it-works still goes to OpenVibe.Network');
        for (const f of ['tos.html', 'privacy.html', 'dmca.html', 'css/legal-theme.css']) assert.ok(!fs.existsSync(path.join(ROOT, 'public', f)), `public/${f} is gone`);
    });

    await check('the short addresses in another case 301 to the lowercase one (Live\'s own routes took any case before)', async () => {
        const want = { '/Terms': '/terms', '/TERMS/': '/terms', '/Privacy': '/privacy', '/PRIVACY/': '/privacy', '/Dmca': '/dmca', '/DMCA': '/dmca',
            '/Refunds': '/refunds', '/Contact/': '/contact', '/Stats': '/stats' };
        for (const [from, to] of Object.entries(want)) {
            assert.deepStrictEqual(await get(from).then((r) => [r.status, r.location]), [301, to], from);
            assert.deepStrictEqual(await get(from, 'HEAD').then((r) => [r.status, r.location]), [301, to], `HEAD ${from}`);
        }
        assert.deepStrictEqual(await get('/Privacy?ref=mail&x=1').then((r) => [r.status, r.location]), [301, '/privacy?ref=mail&x=1'], 'the query goes along');
        assert.deepStrictEqual(await get('/Terms?next=//evil.example/x').then((r) => new URL(r.location, 'https://openvibe.live').host), 'openvibe.live', 'never off-site');
        for (const p of ['/terms', '/privacy/', '/dmca', '/refunds', '/contact']) assert.strictEqual((await get(p)).status, 200, `${p} is served as it is`);
        assert.ok(/^https?:\/\/[^/]+\/how-it-works$/.test((await get('/How-It-Works')).location), '/How-It-Works is still the Network\'s');
        for (const p of ['/Termsx', '/Privacy/more', '/x/Terms']) assert.strictEqual((await get(p)).status, 404, `${p} is no address`);
    });

    await check('no link to an old address anywhere: pages, menus, scripts, sitemap, llms.txt, emails, docs, and the documents served', async () => {
        const OLD_LINK = /["'`(=]\s*\/tos(?=[\s"'`)?#/]|$)|openvibe\.live\/tos(?![\w.-])|(?:^|[\s"'`(=/])(?:tos|privacy|dmca)\.html\b/m;
        const files = execFileSync('git', ['ls-files', 'public', 'server', 'docs', 'scripts', 'README.md', 'deploy'], { cwd: ROOT, encoding: 'utf8' })
            .split('\n').filter((f) => /\.(js|html|json|md|txt|webmanifest|xml|conf)$/.test(f) && f !== 'server/web/legal-pages.js');
        assert.ok(files.length > 200, 'the scan reads the site');
        const hits = [];
        for (const f of files) {
            let text = '';
            try { text = fs.readFileSync(path.join(ROOT, f), 'utf8'); } catch { continue; }
            text.split('\n').forEach((line, i) => { if (OLD_LINK.test(line)) hits.push(`${f}:${i + 1}: ${line.trim().slice(0, 120)}`); });
        }
        assert.deepStrictEqual(hits, [], 'old legal addresses still linked');
        assert.ok(OLD_LINK.test(`<a href="/tos">`) && OLD_LINK.test(`location.replace('/tos')`) && OLD_LINK.test(`['/tos', 'monthly']`) && OLD_LINK.test('https://openvibe.live/tos')
            && OLD_LINK.test(`sendDocument(res, 'tos.html')`) && !OLD_LINK.test(`'/tosx'`) && !OLD_LINK.test('/terms'), 'the scan finds each form');
        for (const p of Object.keys(DOCS)) {
            const served = main((await get(p)).body);
            assert.ok(served.length > 1000 && !OLD_LINK.test(served), `${p} links no old address`);
        }
        const sitemap = fs.readFileSync(path.join(ROOT, 'server/seo/discovery.js'), 'utf8');
        for (const p of Object.keys(DOCS)) assert.ok(sitemap.includes(`['${p}', 'monthly'`), `the sitemap lists ${p}`);
        assert.ok(fs.readFileSync(path.join(ROOT, 'public/fragments/home.html'), 'utf8').includes('href="/terms"'), 'the home links /terms');
    });

    await check('server/index.js mounts it before the standalone .html pages, the static files and the SPA fallback', () => {
        const src = fs.readFileSync(path.join(ROOT, 'server/index.js'), 'utf8');
        const at = src.indexOf("require('./web/legal-pages').register(app);");
        assert.ok(at > 0, 'mounted');
        assert.ok(src.indexOf("require('./web/moved-pages').register(app);") < at, 'after the moved pages (/how-it-works stays the Network\'s)');
        for (const later of ["req.path.endsWith('.html')", 'app.use(express.static(assets.PUBLIC_DIR', 'spaFallback(']) {
            assert.ok(src.indexOf(later) > at, `before ${later}`);
        }
        assert.ok(!/app\.get\('\/(terms|privacy|dmca)'/.test(src), 'no route of its own answers the three any more');
    });

    await check('the look this browser last painted shows before the theme loader: look-boot comes before any style', async () => {
        // openvibe-shared 4.576.0: the same code as a file, theme-first.js, after the season's sheet (server/web/theme-paint.js).
        const pair = require('../server/web/theme-paint').urls();
        const BOOT = pair ? `<script src="${pair.js}"></script>` : require('openvibe-shared/look-boot').BOOT;
        for (const p of Object.keys(DOCS)) {
            const html = (await get(p)).body;
            const boot = html.indexOf(BOOT);
            assert.ok(boot > 0, `${p} carries look-boot`);
            assert.ok(boot < html.indexOf('<style>') && boot < html.indexOf('/shared/theme-loader.js'), `${p}: look-boot first`);
            assert.ok(html.indexOf('<meta charset="utf-8">') < boot, `${p}: the charset stays first`);
        }
    });

    const browser = require('openvibe-shared/browser-harness');
    if (process.env.OV_SKIP_BROWSER === '1' || !browser.findChrome()) {
        console.log('  - browser checks skipped (no Chrome)');
    } else {
        await check('in Chrome at 390 and 1280 px, Paper and Vibe: first paint, the theme, no sideways scroll', async () => {
            const { BUILTIN_THEMES } = require('openvibe-shared/builtin-themes');
            const { KEYS } = require('openvibe-shared/look-boot');
            const { localChromeArgs } = require('./helpers/chrome-ready');
            const themes = BUILTIN_THEMES.filter(({ id }) => id === 'paper' || id === 'vibe');
            assert.strictEqual(themes.length, 2);
            const rgb = (c) => (String(c).match(/[\d.]+/g) || []).slice(0, 3).map((n) => Math.round(Number(n)));
            const hex = (h) => String(h).replace('#', '').match(/../g).map((b) => parseInt(b, 16));
            const chrome = await browser.launch({ args: localChromeArgs });
            try {
                for (const width of [390, 1280]) {
                    for (const { id, mode, variables } of themes) {
                        const context = await chrome.newContext();
                        const page = await browser.openPage(chrome, context, { width, height: 900 });
                        try {
                            const label = (p) => `${p} at ${width}px in ${id}`;
                            // First paint: a kept look, the loader held back.
                            const paint = { k: KEYS.map((k) => variables[k] || ''), a: { 'data-theme': id, 'data-theme-mode': mode }, ts: '', u: 0, at: Date.now() };
                            await page.goto(`${base}/theme-fixture`);
                            await page.evaluate(`localStorage.setItem('ov_paint', ${JSON.stringify(JSON.stringify(paint))})`);
                            holdLoader = true;
                            for (const p of Object.keys(DOCS)) {
                                await page.goto(base + p);
                                const [shown, canvas] = await page.evaluate('[document.documentElement.dataset.themeMode, getComputedStyle(document.body).backgroundColor]');
                                assert.strictEqual(shown, mode, `${label(p)} before the loader: the kept look`);
                                assert.deepStrictEqual(rgb(canvas), hex(variables['--bg-primary']), `${label(p)} before the loader: its canvas`);
                            }
                            holdLoader = false;
                            // With the loader: the saved theme, and the page fits.
                            await page.goto(`${base}/theme-fixture`);
                            await page.evaluate(`OpenVibeThemeLoader.display.set({ seasonal: 'off' }, { local: true }); OpenVibeThemeLoader.save(${JSON.stringify(id)}, null, { sync: false })`);
                            for (const p of Object.keys(DOCS)) {
                                await page.goto(base + p);
                                await page.evaluate('new Promise((r) => setTimeout(r, 300))');
                                const m = await page.evaluate(`(() => ({
                                    theme: OpenVibeThemeLoader.getCurrent(), mode: document.documentElement.dataset.themeMode,
                                    canvas: getComputedStyle(document.body).backgroundColor,
                                    overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
                                    generally: [...document.querySelectorAll('main h2')].some((h) => h.textContent === 'What’s generally fine'),
                                    more: document.querySelectorAll('.ov-legal-more a').length,
                                }))()`);
                                assert.strictEqual(m.theme, id, `${label(p)} keeps the saved theme`);
                                assert.strictEqual(m.mode, mode, `${label(p)} paints it`);
                                assert.deepStrictEqual(rgb(m.canvas), hex(variables['--bg-primary']), `${label(p)} on its canvas`);
                                assert.strictEqual(m.overflow, 0, `${label(p)} has no sideways scroll`);
                                assert.strictEqual(m.generally, p === '/terms', `${label(p)}: "What’s generally fine" only on the terms`);
                                assert.ok(m.more >= 4, `${label(p)} links the other policies`);
                            }
                        } finally {
                            holdLoader = false;
                            await page.close();
                            await context.dispose();
                        }
                    }
                }
            } finally {
                await chrome.close();
            }
        });

        await check('in Chrome, after a rollback to the release before: the Terms link opens a page, no redirect loop', async () => {
            const { localChromeArgs } = require('./helpers/chrome-ready');
            const chrome = await browser.launch({ args: localChromeArgs });
            const context = await chrome.newContext();
            const page = await browser.openPage(chrome, context, { width: 390, height: 900 });
            try {
                heldADay = true;   // past the page's max-age and stale-while-revalidate: the browser asks for /terms again
                await page.goto(`${base}/tos`);   // the shared footer still links /tos: this release 301s it to /terms
                assert.strictEqual(await page.evaluate('location.pathname'), '/terms', 'this release: /tos → /terms');
                previousRelease = true;
                await page.goto(`${base}/tos`);
                assert.strictEqual((page.state.doc && page.state.doc.error) || null, null, 'the rolled-back /tos opens (no ERR_TOO_MANY_REDIRECTS)');
                assert.deepStrictEqual(await page.evaluate('[location.pathname, document.title]'), ['/tos', 'Previous terms'], 'the previous release\'s Terms');
            } finally {
                previousRelease = false;
                heldADay = false;
                await page.close();
                await context.dispose();
                await chrome.close();
            }
        });
    }

    server.close();
    console.log(failures ? `\nlegal-pages: ${failures} check(s) failed` : '\nlegal-pages: all checks passed');
    process.exit(failures ? 1 : 0);
})().catch((err) => { console.error(err.stack || err.message); process.exit(1); });
