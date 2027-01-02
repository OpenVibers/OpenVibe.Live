'use strict';
// The home's row of apps (#1704) is openvibe-shared's markup, so its one link to Live itself, Build & Mod → /documentation,
// loaded the whole site again instead of changing page inside it like every other link on Live. app.js now hands the
// shared row's same-site links to handleLinkClick wherever the row appears. Checked in Chrome with the real row (server/web/home-app-row.js,
// openvibe-shared's ov-app-row.js and its styles) and the real app.js and app-home.js functions, at 390 and 1280 px in
// Paper and Vibe, with real mouse input (also keyboard/touch outside #hero-apps): a click changes page in the site once (the row set up twice still sends one), a
// Ctrl+click and the other apps' links stay links, a drag of the row opens nothing, and a row fetched for someone who
// came from another page works the same.
// The four cells with the row outside #hero-apps run in their own process, test/shell-app-row-links-chrome.test.js, so
// each file stays inside the runner's 120 s a file (test/run.js): all eight in one file took longer than that in CI.
//   node test/home-app-row-links-chrome.test.js
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const h = require('openvibe-shared/browser-harness');
const shared = require('openvibe-shared/files');

if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) {
    if (process.env.OV_REQUIRE_BROWSER === '1' || process.env.OV_REQUIRE_CHROME === '1') throw new Error('home-app-row-links-chrome: Chrome required');
    console.log('home-app-row-links-chrome: skipped (no Chrome)');
    process.exit(0);
}
const root = path.join(__dirname, '..');
const home = fs.readFileSync(path.join(root, 'public/js/app-home.js'), 'utf8');
const app = fs.readFileSync(path.join(root, 'public/js/app.js'), 'utf8');
const fn = (src, name) => {
    const at = src.search(new RegExp(`(?:async )?function ${name}\\(`));
    assert.ok(at >= 0, `${name} is there`);
    let depth = 0;
    for (let i = src.indexOf('{', src.indexOf(')', at)); i < src.length; i++) {
        if (src[i] === '{') depth++;
        else if (src[i] === '}' && --depth === 0) return src.slice(at, i + 1);
    }
    throw new Error(`unbalanced ${name}`);
};
const offSite = app.split('\n').find((l) => l.startsWith('const isOffSite = '));
assert.ok(offSite, 'isOffSite is in app.js');
// The real loader starts the row: the test calls the same function.
assert.ok(fn(home, 'loadHome').includes('_heroAppsRow();'), 'loadHome sets up the row');

const row = require('../server/web/home-app-row').row();
// Include the real common-shell handler only when it is installed by app.js.
const delegate = app.includes("document.addEventListener('click', appRowLinkClick);")
    ? fn(app, 'appRowLinkClick') + "\ndocument.addEventListener('click', appRowLinkClick);" : '';
// On an old head, reproduce the real home-only wiring, not a missing-function error.
const legacy = [...home.matchAll(/^function (_heroApps\w+)\(/gm)].map((m) => fn(home, m[1])).join('\n');
const slice = [
    // The page's navigate(): it records where it was sent, and the page stays.
    'window.__nav = [];',
    'function navigate(to) { window.__nav.push(to); }',
    fn(app, 'isModifiedLinkClick'), offSite, fn(app, 'handleLinkClick'),
].join('\n');

const page = (fetched, elsewhere) => `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<script src="/theme-loader.js"></script><link rel="stylesheet" href="/style.css"><link rel="stylesheet" href="/home.css">
<link rel="stylesheet" href="/shared/ov-app-row.css"><link rel="stylesheet" href="/shared/ov-icons.css">
</head><body><section id="page-home" class="active"><div class="hero"><div class="hero-content">
${elsewhere ? `<div class="hero-apps" id="other-apps">${row}</div>` : fetched ? '<div class="hero-apps" id="hero-apps"></div>' : `<div class="hero-apps" id="hero-apps" data-filled>${row}</div>`}
</div></div></section>
<script src="/shared/ov-app-row.js"></script>
<script>${slice}
${delegate}
${elsewhere ? '' : fn(home, '_heroAppsRow') + '\n' + legacy}
// What the browser itself would do with each click: whether a script took it, and where it would have gone. The page
// stays, so the next click is read on the same row.
window.__clicks = [];
window.addEventListener('click', (e) => {
    const a = e.target.closest && e.target.closest('a[href]');
    window.__clicks.push({ href: a && a.getAttribute('href'), taken: e.defaultPrevented });
    e.preventDefault();
});
window.__ready = (async () => {
    if (document.getElementById('other-apps')) window.OVAppRow?.mount(document.querySelector('#other-apps .ov-app-row'));
    else { await _heroAppsRow(); await _heroAppsRow(); }
})();
</script></body></html>`;

const types = { '.js': 'text/javascript', '.css': 'text/css' };
const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    const p = u.pathname;
    const file = (f) => { res.writeHead(200, { 'content-type': types[path.extname(f)] }); res.end(fs.readFileSync(f)); };
    if (p === '/theme-loader.js') return file(shared.path('theme-loader.js'));
    if (p.startsWith('/shared/') && /^[\w.-]+$/.test(p.slice(8))) return file(shared.path(p.slice(8)));
    if (p === '/style.css') return file(path.join(root, 'public/css/style.css'));
    if (p === '/home.css') return file(path.join(root, 'public/css/features/home.css'));
    if (p === '/fragments/home-app-row.html') { res.writeHead(200, { 'content-type': 'text/html' }); return res.end(row); }
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end(page(u.searchParams.has('fetched'), u.searchParams.has('elsewhere')));
});

(async () => {
    await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
    const base = `http://127.0.0.1:${server.address().port}`;
    const browser = await h.launch({ tmpDir: fs.mkdtempSync(path.join(os.tmpdir(), 'ov-app-row-links-')), args: ['--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'] });
    try {
        // Outside the home in all four cells (shell-app-row-links-chrome.test.js), or the home's SSR/fetched cells (this file).
        const cells = process.env.OV_APP_ROW_CELLS === 'outside'
            ? [[390, 'paper', 'light', false, true], [390, 'vibe', 'dark', false, true], [1280, 'paper', 'light', false, true], [1280, 'vibe', 'dark', false, true]]
            : [[390, 'paper', 'light', false], [390, 'vibe', 'dark', true], [1280, 'paper', 'light', true], [1280, 'vibe', 'dark', false]];
        for (const [width, theme, mode, fetched, elsewhere] of cells) {
            const label = `${width}px ${theme}${elsewhere ? ', row outside home' : fetched ? ', fetched row' : ''}`;
            const context = await browser.newContext();
            const p = await h.openPage(browser, context, { width, height: 800 });
            const mouse = (type, x, y, extra) => p.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', ...extra });
            // The middle of a shown, uncovered tile whose link goes to `href` (the row moves, so it is read at the time).
            const spot = (href) => p.evaluate(`(() => {
                for (const a of document.querySelectorAll('.ov-app-row a[href=${JSON.stringify(href)}]')) {
                    const r = a.querySelector('.ov-row-tile').getBoundingClientRect();
                    const x = r.left + r.width / 2, y = r.top + r.height / 2;
                    if (r.width && x > 20 && x < innerWidth - 20 && y > 0 && y < innerHeight && a.contains(document.elementFromPoint(x, y))) return { x, y };
                }
                return null;
            })()`);
            // Brings the tile into the middle with the row's own next button, then holds the pointer on it (the row
            // stands still under a mouse) and reads its place again.
            const reach = async (href) => {
                for (let i = 0; i < 20; i++) {
                    const at = await spot(href);
                    if (at) {
                        await mouse('mouseMoved', at.x, at.y);
                        await new Promise((ok) => setTimeout(ok, 400));
                        const still = await spot(href);
                        if (still) return still;
                    }
                    await p.evaluate("document.querySelector('.ov-app-row [data-row=\"next\"]').click()");
                    await new Promise((ok) => setTimeout(ok, 1000));
                }
                throw new Error(`${label}: no shown tile for ${href}`);
            };
            const read = () => p.evaluate('({ nav: window.__nav.splice(0), clicks: window.__clicks.splice(0) })');
            // What reach() pressed (the row's next button) is not part of the click read after it.
            const press = async (at, modifiers = 0) => {
                assert.deepStrictEqual((await read()).nav, [], label + ' nothing changed page before the click');
                await mouse('mousePressed', at.x, at.y, { clickCount: 1, modifiers });
                await mouse('mouseReleased', at.x, at.y, { clickCount: 1, modifiers });
            };
            try {
                await p.goto(`${base}/?ov-try=${theme}${elsewhere ? '&elsewhere' : fetched ? '&fetched' : ''}`, { maxMs: 5000 });
                await p.evaluate('window.__ready');
                assert.equal(await p.evaluate('document.documentElement.dataset.themeMode'), mode, label + ' applies the theme');
                assert.ok(await p.evaluate("document.querySelector('.ov-app-row').hasAttribute('data-mounted')"), label + ' the row is mounted');
                assert.ok(await p.evaluate('document.documentElement.scrollWidth <= innerWidth'), label + ' no sideways scroll');

                // Build & Mod: one change of page inside the site, though the row was set up twice.
                let at = await reach('/documentation');
                await press(at);
                let r = await read();
                assert.deepStrictEqual(r.nav, ['/documentation'], label + ' Build & Mod changes page inside the site, once');
                assert.deepStrictEqual(r.clicks, [{ href: '/documentation', taken: true }], label + ' and the browser does not load it again');

                if (elsewhere) {
                    // The row has the same native keyboard and touch activation away from home.
                    await p.evaluate("document.querySelector('.ov-app-row a[href=\"/documentation\"]:not([aria-hidden])').focus()");
                    await p.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
                    await p.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
                    assert.deepStrictEqual((await read()).nav, ['/documentation'], label + ' Enter changes page once');
                    at = await reach('/documentation');
                    await p.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: at.x, y: at.y }] });
                    await p.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
                    assert.deepStrictEqual((await read()).nav, ['/documentation'], label + ' touch changes page once');
                    await p.evaluate(`(() => { const a = document.createElement('a'); a.href = '/documentation'; a.textContent = 'Outside row'; document.body.append(a); a.click(); a.remove(); })()`);
                    assert.deepStrictEqual(await read(), { nav: [], clicks: [{ href: '/documentation', taken: false }] }, label + ' links outside a shared row remain untouched');
                }

                // Ctrl+click is the reader's own: a new tab, as for any link.
                await press(at, 2);
                r = await read();
                assert.deepStrictEqual(r.nav, [], label + ' Ctrl+click does not change this page');
                assert.deepStrictEqual(r.clicks, [{ href: '/documentation', taken: false }], label + ' Ctrl+click is left to the browser');

                // A drag of the row from the tile opens nothing; the next plain click does.
                at = await reach('/documentation');
                await read();
                await mouse('mousePressed', at.x, at.y, { clickCount: 1 });
                for (const dx of [10, 30, 60, 90]) await mouse('mouseMoved', at.x - dx, at.y, { buttons: 1 });
                await mouse('mouseReleased', at.x - 90, at.y, { clickCount: 1 });
                await new Promise((ok) => setTimeout(ok, 1200));
                assert.deepStrictEqual((await read()).nav, [], label + ' a drag of the row opens nothing');
                await press(await reach('/documentation'));
                assert.deepStrictEqual((await read()).nav, ['/documentation'], label + ' the click after a drag works');

                // Another app's link goes to its own site: no script takes it.
                const other = await p.evaluate("[...document.querySelectorAll('.ov-app-row .ov-row-track > a:not([aria-hidden])')].map((a) => a.getAttribute('href')).find((u) => /^https:/.test(u))");
                assert.ok(other, label + ' the row has an app on another site');
                await press(await reach(other));
                r = await read();
                assert.deepStrictEqual(r.nav, [], label + ' another app does not change page inside Live');
                // (theme-loader.js adds the reader's look to a link to another OpenVibe site: ?ov_look=…)
                assert.ok(r.clicks.length === 1 && r.clicks[0].href.split('?')[0] === other.split('?')[0] && !r.clicks[0].taken,
                    label + ' its link is left to the browser: ' + JSON.stringify(r.clicks).slice(0, 200));
                console.log('ok ' + label);
            } finally {
                await p.close();
                await context.dispose();
            }
        }
        console.log('home-app-row-links-chrome: Build & Mod changes page inside the site; other apps, Ctrl+click and drags stay as they were');
    } finally {
        await browser.close();
        server.close();
    }
})().catch((e) => { console.error(e); process.exit(1); });
