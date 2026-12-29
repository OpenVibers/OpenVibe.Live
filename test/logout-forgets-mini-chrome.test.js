'use strict';
/**
 * Signing out forgets the small player's video in this tab (plan 216: Shared's mini.js keeps it in sessionStorage
 * 'ov-mini', and a public video may be carried here from another OpenVibe site).
 *   - the sign-out pass's page (GET /api/auth/logout, the real router) removes it before it sends the browser on, so
 *     the next page draws no small player; the tab's other session data stays; a second pass is harmless;
 *   - Live's own sign-out (app.js logout(), which the navbar calls instead of its own sign-out) removes it too, and
 *     stops a small player that is open.
 * At 390 and 1280 px.
 *   node test/logout-forgets-mini-chrome.test.js
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const harness = require('openvibe-shared/browser-harness');
const { gotoReady, localChromeArgs } = require('./helpers/chrome-ready');

process.env.NODE_ENV = 'test';
const quiet = console.log;
console.log = (...a) => { if (!/^\[/.test(String(a[0]))) quiet(...a); };
console.warn = () => {};

if (process.env.OV_SKIP_BROWSER === '1' || !harness.findChrome()) {
    quiet('logout-forgets-mini-chrome: skipped (no Chrome; set CHROME_BIN)');
    process.exit(0);
}

const ROOT = path.join(__dirname, '..');
const SHARED = path.dirname(require.resolve('openvibe-shared/package.json'));
const appJs = fs.readFileSync(path.join(ROOT, 'public/js/app.js'), 'utf8');
// Live's own sign-out, as the file has it (from its start to the next function).
const logoutSrc = appJs.slice(appJs.indexOf('function logout() {'), appJs.indexOf('\nasync function loadUser()'));
assert.ok(logoutSrc.startsWith('function logout() {') && logoutSrc.length < 4000, 'app.js has its logout()');

// A record as mini.js writes it: a public video of OpenVibe.Video, carried here.
const RECORD = { src: 'https://openvibe.video/f/abc.mp4', page: 'https://openvibe.video/watch?v=abc', title: 'A video', by: 'kim',
    t: 12, rate: 1, volume: 1, muted: false, playing: false, at: Date.now(), pub: true, from: 'openvibe.video', who: 'account:kim' };

const page = (body) => `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>t</title><body>${body}</body>`;

(async () => {
    const express = require('express');
    const cookieParser = require('cookie-parser');
    const app = express();
    app.use(cookieParser());
    app.use('/api/auth', require('../server/auth/routes'));
    app.get('/start', (_req, res) => res.type('html').send(page('<p>start</p>')));
    // The page the pass comes back to loads the small player, as a site that turned it on does.
    app.get('/after', (_req, res) => res.type('html').send(page('<p>after</p><script src="/shared/mini.js" defer></script>')));
    app.get('/shared/:file(mini\\.js|mini\\.css)', (req, res) => res.sendFile(path.join(SHARED, req.params.file)));
    const server = require('http').createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const base = 'http://127.0.0.1:' + server.address().port;

    let lastMark = null;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'live-logout-mini-'));
    let browser;
    try {
        browser = await harness.launch({ tmpDir: dir, args: localChromeArgs });
        for (const width of [390, 1280]) {
            const context = await browser.newContext();
            const tab = await harness.openPage(browser, context, { width, height: 800 });
            const at = `(${width} px)`;

            // The small player draws for a record (so "draws nothing" below means the record is gone).
            await gotoReady(tab, base + '/start');
            await tab.evaluate(`sessionStorage.setItem('ov-mini', ${JSON.stringify(JSON.stringify(RECORD))}); true`);
            await gotoReady(tab, base + '/after');
            await harness.eventually(async () => assert.ok(await tab.evaluate('!!document.querySelector(".ovmini")'), 'mini.js draws the record ' + at));

            // 1. The sign-out pass's page forgets it, keeps the rest of the tab's session data, and sends the browser on.
            const passThrough = async () => {
                await tab.send('Page.navigate', { url: base + '/api/auth/logout?next=%2Fafter' });
                await harness.eventually(async () => assert.ok(await tab.evaluate(
                    'location.pathname === "/after" && document.readyState === "complete" && !!window.OpenVibeMini'), 'back on /after ' + at), { timeout: 10000 });
            };
            await gotoReady(tab, base + '/start');
            await tab.evaluate(`sessionStorage.setItem('ov-mini', ${JSON.stringify(JSON.stringify(RECORD))});
                sessionStorage.setItem('ov-keep', '1'); localStorage.setItem('ov_token', 'x'); true`);
            await passThrough();
            await new Promise((r) => setTimeout(r, 300));   // mini.js resumes on load: give it the time to draw
            // Every sign-out tells this site's other open windows, also one that follows another: the mark is new each time.
            const mark = await tab.evaluate(`localStorage.getItem('ov_live_session_epoch')`);
            assert.ok(mark && mark !== lastMark, 'a new session mark ' + at); lastMark = mark;
            const after = await tab.evaluate(`({ mini: sessionStorage.getItem('ov-mini'), keep: sessionStorage.getItem('ov-keep'),
                hint: localStorage.getItem('ov_sso_hint'), token: localStorage.getItem('ov_token'), drawn: !!document.querySelector('.ovmini'),
                wide: document.documentElement.scrollWidth > innerWidth })`);
            assert.equal(after.mini, null, 'the sign-out page forgets the carried video ' + at);
            assert.equal(after.drawn, false, 'the next page draws no small player ' + at);
            assert.equal(after.keep, '1', "the tab's other session data stays " + at);
            assert.equal(after.hint, 'guest', 'the marker says signed out ' + at);
            assert.equal(after.token, null, 'the token is gone ' + at);
            assert.equal(after.wide, false, 'no sideways scroll ' + at);

            // 2. Twice: a second pass with nothing to forget is harmless.
            await passThrough();
            assert.equal(await tab.evaluate("sessionStorage.getItem('ov-mini')"), null, 'a second pass is harmless ' + at);

            // 2b. A `next` that closes the page's script runs nothing of its own: the browser goes on to that very path.
            await gotoReady(tab, base + '/start');
            await tab.evaluate("sessionStorage.removeItem('xss'); true");
            const evil = '/after?q=</script><script>sessionStorage.setItem("xss","1")</script><!--';
            await tab.send('Page.navigate', { url: base + '/api/auth/logout?next=' + encodeURIComponent(evil) });
            await harness.eventually(async () => assert.ok(await tab.evaluate(
                'location.pathname === "/after" && document.readyState === "complete"'), 'a next with a script in it still goes on ' + at), { timeout: 10000 });
            const landed = await tab.evaluate("({ xss: sessionStorage.getItem('xss'), q: new URLSearchParams(location.search).get('q') })");
            assert.equal(landed.xss, null, "the link's own script did not run on the sign-out page " + at);
            assert.equal(landed.q, '</script><script>sessionStorage.setItem("xss","1")</script><!--', 'the path went on as it was ' + at);

            // 3. Live's own sign-out (the navbar's Sign out on Live) forgets it and stops an open small player.
            await gotoReady(tab, base + '/start');
            const own = await tab.evaluate(`(async () => {
                window.__closed = 0; window.__posted = new Promise((resolve) => { window._signalLiveSessionChange = resolve; });
                window.OpenVibeMini = { close() { window.__closed++; } };
                window._setSsoHint = (v) => localStorage.setItem('ov_sso_hint', v);
                window.onAuthChange = window.toast = window.navigate = () => {}; window.currentPage = 'home'; window.currentUser = { id: 1 };
                sessionStorage.setItem('ov-mini', ${JSON.stringify(JSON.stringify(RECORD))});
                (0, eval)(${JSON.stringify(logoutSrc)});
                logout();
                await Promise.race([window.__posted, new Promise((r) => setTimeout(r, 3000))]);
                return { mini: sessionStorage.getItem('ov-mini'), closed: window.__closed };
            })()`);
            assert.equal(own.mini, null, "Live's own sign-out forgets the video " + at);
            assert.equal(own.closed, 1, "Live's own sign-out stops an open small player " + at);

            // Without the small player loaded (Live today), it still forgets the record.
            const bare = await tab.evaluate(`(async () => {
                delete window.OpenVibeMini; sessionStorage.setItem('ov-mini', ${JSON.stringify(JSON.stringify(RECORD))});
                logout(); return sessionStorage.getItem('ov-mini');
            })()`);
            assert.equal(bare, null, 'without mini.js loaded it still forgets the record ' + at);
            await tab.close?.();
        }
        quiet('logout-forgets-mini-chrome: the sign-out page and Live\'s own sign-out forget the small player\'s video at 390 and 1280 px');
    } finally {
        await browser?.close();
        server.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
    process.exit(0);
})().catch((err) => { quiet(err); process.exit(1); });
