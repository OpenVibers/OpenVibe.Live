'use strict';
// Real public Live document and local CSS, without running a Live server or any client script.
// The blocked-script document is first paint; a JS-disabled document checks native navigation.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { SHARED, OWN_LINKS, publicPage } = require('./helpers/finished-first-paint');
const { BUILTIN_THEMES } = require('openvibe-shared/builtin-themes');
const critical = require('../server/web/critical-css');
const h = require('openvibe-shared/browser-harness');
if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) {
    console.log('finished-first-paint-chrome: skipped (no Chrome)'); process.exit(0);
}
const root = path.resolve(__dirname, '..', 'public');
const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://localhost'), p = u.pathname;
    const core = p.endsWith('.core.css') ? critical.subset(p) : null;
    if (core) { res.writeHead(200, { 'content-type': 'text/css' }); return res.end(core.css); }
    const match = /^\/(shared|css|assets)\/([a-zA-Z0-9_./-]+\.(?:css|woff2|svg))$/.exec(p);
    if (match) {
        const dir = match[1] === 'shared' ? SHARED : path.join(root, match[1]);
        const file = path.resolve(dir, match[2]);
        if (file.startsWith(dir + path.sep) && fs.existsSync(file) && fs.statSync(file).isFile()) {
            const type = file.endsWith('.css') ? 'text/css' : file.endsWith('.woff2') ? 'font/woff2' : 'image/svg+xml';
            res.writeHead(200, { 'content-type': type }); return res.end(fs.readFileSync(file));
        }
    }
    if (!['/', '/content'].includes(p)) { res.writeHead(404); return res.end(); }
    // Scripts are blocked by CSP, so apply the exact released built-in theme variables directly.
    const theme = BUILTIN_THEMES.find(t => t.slug === u.searchParams.get('theme'));
    const vars = Object.entries(theme.variables).map(([k,v]) => k + ':' + v).join(';');
    const { res: rendered } = publicPage(p);
    const html = rendered.html.replace('<html ', '<html data-theme="' + theme.slug + '" data-theme-mode="' + theme.mode + '" ')
        .replace('</head>', '<style>:root{color-scheme:' + theme.mode + ';' + vars + '}</style></head>');
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8',
        'content-security-policy': "default-src 'none'; style-src 'self' 'unsafe-inline'; font-src 'self'; img-src 'self' data:; script-src 'none'; connect-src 'none'" });
    res.end(html);
});
const inspect = `(() => {
    const mount = document.querySelector('#navbar-mount'), nav = mount.querySelector('nav[data-ov-hydrate]');
    const fallback = mount.querySelector('noscript nav');
    const rect = el => { const r = el?.getBoundingClientRect(); return r ? { w:r.width,h:r.height,x:r.x,right:r.right,top:r.top,bottom:r.bottom } : {w:0,h:0,x:0,right:0,top:0,bottom:0}; };
    const burger = nav?.querySelector('#openvibe-burger'), sign = nav?.querySelector('#openvibe-login-btn');
    const fallbackLinks = [...(fallback?.querySelectorAll('a') || [])].filter(a => rect(a).h > 0).map(a => a.getAttribute('href'));
    const page = document.querySelector('main .page.active');
    return { mount:rect(mount), position:nav ? getComputedStyle(nav).position : null, mountMargin:getComputedStyle(mount).marginBottom, pageBox:rect(page), first:rect(page?.firstElementChild), nav:rect(nav), burger:rect(burger), sign:rect(sign), mark:rect(nav?.querySelector('.ov-mark svg')),
        active:nav?.querySelector('a.active')?.getAttribute('href'), fallback:rect(fallback), fallbackLinks,
        theme:document.documentElement.dataset.theme, mode:document.documentElement.dataset.themeMode,
        page:document.querySelector('main .page.active')?.id, width:innerWidth, scroll:document.documentElement.scrollWidth };
})()`;
(async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'live-first-paint-'));
    let browser;
    try {
        await new Promise(ok => server.listen(0, '127.0.0.1', ok));
        const base = 'http://127.0.0.1:' + server.address().port;
        browser = await h.launch({ tmpDir, args: ['--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1', '--no-proxy-server'] });
        for (const route of ['/', '/content']) for (const width of [390,1280,1600]) for (const theme of ['vibe','paper']) for (const js of [true,false]) {
            const context = await browser.newContext();
            const p = await h.openPage(browser, context, { width, height: 844, js });
            await p.goto(base + route + '?theme=' + theme, { maxMs: 7000 });
            const m = await p.evaluate(inspect);
            const label = route + ' ' + width + ' ' + theme + ' ' + (js ? 'first paint' : 'no JS') + ': ' + JSON.stringify(m);
            assert.equal(m.width, width, label);
            assert.equal(m.theme, theme, label);
            assert.equal(m.mode, theme === 'paper' ? 'light' : 'dark', label);
            assert.ok(m.scroll <= width + 1, label);
            assert.equal(m.page, route === '/' ? 'page-home' : 'page-content', label);
            if (js) {
                assert.ok(m.nav.h >= 55 && m.nav.h <= 57 && m.mark.w > 0 && m.burger.w > 0 && m.sign.w >= 44, label);
                assert.ok(m.burger.x >= 0 && m.burger.right <= width && m.sign.right <= width, label);
                assert.equal(m.active, route, label);
                assert.equal(m.fallback.h, 0, label);
                assert.equal(m.position, 'fixed', label);
                assert.ok(Math.abs(m.pageBox.top) <= 1, 'no added navbar flow: ' + label);
                if (route === '/content') assert.ok(m.mount.h <= 1 && Math.abs(m.first.top - 56) <= 1, 'existing content offset: ' + label);
                if (width === 390) assert.ok(m.burger.h >= 44 && m.burger.w >= 44, label);
            } else {
                assert.equal(m.nav.h, 0, label);
                assert.ok(m.fallback.bottom <= m.pageBox.top + 1, 'native fallback does not cover content: ' + label);
                assert.ok(m.fallback.h > 0 && OWN_LINKS.every(x => m.fallbackLinks.includes(x)), label);
            }
            console.log('finished-first-paint-chrome: ' + label);
            await context.dispose();
        }
    } finally {
        if (browser) await browser.close();
        await new Promise(resolve => server.close(resolve));
        fs.rmSync(tmpDir, { recursive:true, force:true });
    }
})().catch(err => { console.error(err); process.exitCode = 1; });
