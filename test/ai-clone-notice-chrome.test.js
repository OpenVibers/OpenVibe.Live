'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const harness = require('openvibe-shared/browser-harness');
const { gotoReady, localChromeArgs } = require('./helpers/chrome-ready');

if (process.env.OV_SKIP_BROWSER === '1' || !harness.findChrome()) {
    console.log('ai-clone-notice-chrome: skipped (no Chrome; set CHROME_BIN)');
    process.exit(0);
}
const read = file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
const client = read('public/js/staff-clone-notice.js');
const css = read('public/css/staff-clone-notice.css');
const app = read('public/js/app.js');
const authHook = app.split('function onAuthChange() {')[1]?.split('// Older notification links')[0];
assert.match(authHook, /LiveStaffCloneNotice\.sync\(currentUser\?\.id\)/, 'the real SPA attaches/clears the private notice from its auth change hook');
assert.match(authHook, /loadScript\('\/js\/staff-clone-notice\.js'\)/);
const logout = app.split('function logout() {')[1]?.split('async function loadUser()')[0];
assert.match(logout, /document\.cookie = 'ov_token=;[^']+';[\s\S]*localStorage\.removeItem\('token'\)/,
    'legacy logout clears the cookie before announcing storage-key removals to peers');
assert.match(app, /localStorage\.setItem\('ov_live_session_epoch', crypto\.randomUUID\(\)\)/,
    'the epoch producer writes random data, not credentials or identity');
assert.match(logout, /\.then\(res => \{ if \(res\.ok\) _signalLiveSessionChange\(\)/,
    'logout signals cookie-only peers only after the server responds successfully');
assert.match(app, /fedcmLogin: '\/api\/auth\/fedcm'[\s\S]*?if \(r && r\.ok\) \{[\s\S]*?_signalLiveSessionChange\(\);[\s\S]*?location\.reload\(\)/,
    'FedCM signals peers after the cookie-setting response and before reload');
assert.doesNotMatch(client, /document\.cookie|\b(?:oldValue|newValue)\b|(?:localStorage|sessionStorage)\.(?:getItem|setItem)/,
    'notice uses storage event keys only and never reads or publishes credentials');
const html = `<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1">
<style>:root{--navbar-h:56px} body{margin:0} .container{box-sizing:border-box;padding-inline:16px}
#fixture-page{padding-top:var(--navbar-h)}</style>
<main id="app"><div id="fixture-page" class="page">Live fixture</div></main><script src="/js/staff-clone-notice.js" defer></script>`;

const notices = new Map([[4, 'notice-a'], [5, 'notice-b']]);
const dismissals = [], reads = [];
let hold = null, holdNext = false;
const send = (res, notice) => {
    res.writeHead(200, { 'Cache-Control': 'private, no-store', 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ notice: notice ? { id: notice } : null }));
};
const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname === '/') { res.writeHead(200, { 'Content-Type': 'text/html' }); res.end(html); return; }
    if (url.pathname === '/peer') { res.writeHead(200, { 'Content-Type': 'text/html' }); res.end('<!doctype html>Other tab'); return; }
    if (url.pathname === '/js/staff-clone-notice.js') { res.writeHead(200, { 'Content-Type': 'application/javascript' }); res.end(client); return; }
    if (url.pathname === '/css/staff-clone-notice.css') { res.writeHead(200, { 'Content-Type': 'text/css' }); res.end(css); return; }
    if (url.pathname === '/test-session') {
        const id = url.searchParams.get('id');
        res.writeHead(204, { 'Set-Cookie': 'test_account=' + id + '; HttpOnly; SameSite=Strict; Path=/' });
        res.end();
        return;
    }
    if (!url.pathname.startsWith('/api/ai-viewers/clone-notice')) { res.writeHead(404); res.end(); return; }
    const owner = Number(/\btest_account=(\d+)(?:;|$)/.exec(req.headers.cookie || '')?.[1]);
    const expected = req.headers['x-ov-expected-account'];
    if (req.method === 'GET') reads.push({ owner, expected });
    if (!owner || String(owner) !== expected || req.headers.authorization) {
        res.writeHead(403); res.end(); return;
    }
    const notice = notices.get(owner);
    if (req.method === 'POST') {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const request = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (request.id === notice && req.headers.origin === 'http://' + req.headers.host) {
            notices.delete(owner);
            dismissals.push({ owner, id: request.id });
        }
        res.writeHead(204); res.end(); return;
    }
    if (holdNext) {
        holdNext = false;
        hold = () => send(res, notice);
        return;
    }
    send(res, notice);
});
const until = async (fn, message = 'browser assertion timed out') => {
    const stop = Date.now() + 5000;
    do { if (await fn()) return; await new Promise(resolve => setTimeout(resolve, 15)); } while (Date.now() < stop);
    assert.fail(message);
};

(async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'live-clone-notice-'));
    let browser;
    try {
        await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
        browser = await harness.launch({ tmpDir: dir, args: localChromeArgs });
        const context = await browser.newContext();
        const tab = await harness.openPage(browser, context, { width: 390, height: 700 });
        const base = 'http://127.0.0.1:' + server.address().port;
        await gotoReady(tab, base + '/');
        await tab.send('Page.bringToFront');
        await until(() => tab.evaluate('document.hasFocus()'));
        const shown = () => tab.evaluate("!!document.querySelector('#live-staff-clone-notice')");
        await tab.evaluate('LiveStaffCloneNotice.sync(null)');
        assert.equal(await tab.evaluate("document.querySelector('#live-staff-clone-notice')"), null);

        await tab.evaluate("fetch('/test-session?id=4').then(() => LiveStaffCloneNotice.sync(4))");
        assert.ok(await tab.evaluate("!document.cookie.includes('test_account')"), 'auth cookie is never readable by the notice module');
        await until(() => tab.evaluate("!!document.getElementById('live-staff-clone-notice-style')?.sheet"));
        assert.match(await tab.evaluate("document.querySelector('#live-staff-clone-notice p').textContent"), /AI chat viewer/);
        const layout = await tab.evaluate(`(() => {
            const notice = document.querySelector('#live-staff-clone-notice');
            const rect = notice.getBoundingClientRect();
            return { top: Math.round(rect.top), right: Math.round(rect.right), width: innerWidth,
                button: Math.round(notice.querySelector('button').getBoundingClientRect().height),
                coversContent: rect.bottom > document.querySelector('#fixture-page').getBoundingClientRect().top + 56 };
        })()`);
        assert.equal(layout.top, 56, 'the notice clears the fixed navbar');
        assert.ok(layout.right <= layout.width && layout.button >= 44 && !layout.coversContent, JSON.stringify(layout));
        await tab.evaluate("document.querySelector('#live-staff-clone-notice button').click()");
        await until(() => tab.evaluate("!document.querySelector('#live-staff-clone-notice')"));
        assert.deepEqual(dismissals, [{ owner: 4, id: 'notice-a' }]);
        await tab.evaluate('LiveStaffCloneNotice.sync(4)');
        assert.equal(await tab.evaluate("document.querySelector('#live-staff-clone-notice')"), null);

        // Simulate a response already returning despite the browser abort. The account generation
        // check must still reject a previous session's DOM and dismissal handler.
        await tab.evaluate(`(() => {
            const actual = window.fetch;
            window.fetch = (url, options) => actual(url, String(url).endsWith('/clone-notice') ? { ...options, signal: undefined } : options);
        })()`);
        notices.set(4, 'notice-after');
        holdNext = true;
        await tab.evaluate('void (window.delayedLogout = LiveStaffCloneNotice.sync(4))');
        await until(() => hold);
        await tab.evaluate("fetch('/test-session?id=0').then(() => LiveStaffCloneNotice.sync(null))");
        hold(); hold = null;
        await tab.evaluate('window.delayedLogout');
        assert.equal(await tab.evaluate("document.querySelector('#live-staff-clone-notice')"), null, 'delayed response cannot repaint after logout');

        await tab.evaluate("fetch('/test-session?id=4').then(() => undefined)");
        holdNext = true;
        await tab.evaluate('void (window.delayedSwitch = LiveStaffCloneNotice.sync(4))');
        await until(() => hold);
        await tab.evaluate("fetch('/test-session?id=5').then(() => LiveStaffCloneNotice.sync(5))");
        assert.ok(await tab.evaluate("!!document.querySelector('#live-staff-clone-notice')"));
        hold(); hold = null;
        await tab.evaluate('window.delayedSwitch');
        await tab.evaluate("document.querySelector('#live-staff-clone-notice button').click()");
        await until(() => dismissals.length === 2);
        assert.deepEqual(dismissals.at(-1), { owner: 5, id: 'notice-b' }, 'late response did not replace the new account notice');
        assert.equal(notices.get(4), 'notice-after');
        // Leave the first SPA alive while a second page in the same profile changes the cookie.
        // It does not call the first page's auth hook or change its displayed account ID.
        await tab.evaluate("fetch('/test-session?id=4').then(() => LiveStaffCloneNotice.sync(4))");
        assert.ok(await shown());
        const other = await harness.openPage(browser, context);
        await gotoReady(other, base + '/peer');
        await other.send('Page.bringToFront');
        // Some Chrome headless shells keep all tabs visible. Model the visibility events on that shell
        // while still making the change from a real second document sharing the same browser cookie jar.
        const tabSwitchHides = await tab.evaluate('document.hidden');
        const foregroundTab = async visible => {
            await (visible ? tab : other).send('Page.bringToFront');
            if (!tabSwitchHides) {
                await tab.evaluate(`Object.defineProperty(document, 'hidden', { configurable: true, value: ${!visible} });
                    document.dispatchEvent(new Event('visibilitychange'))`);
            }
            await until(() => tab.evaluate(visible ? '!document.hidden && document.hasFocus()' : 'document.hidden'));
        };
        await foregroundTab(false);
        assert.equal(await shown(), false, 'remove the private DOM while the original tab is in the background');

        const beforeSwitch = reads.length;
        await other.evaluate("fetch('/test-session?id=5').then(() => undefined)");
        await foregroundTab(true);
        await until(() => reads.length > beforeSwitch, 'a surviving tab must check the current cookie when shown');
        assert.deepEqual(reads.slice(beforeSwitch), [{ owner: 5, expected: '4' }]);
        assert.equal(await shown(), false, 'a sibling tab switched accounts; never reuse the old private DOM');

        // A fresh same-account response may render after coming back, but not while the tab is hidden.
        await foregroundTab(false);
        await other.evaluate("fetch('/test-session?id=4').then(() => undefined)");
        holdNext = true;
        await foregroundTab(true);
        await until(() => hold);
        assert.equal(await shown(), false, 'returning to a visible tab still waits for fresh authorization');
        await foregroundTab(false);
        hold(); hold = null;
        await tab.settle({ minMs: 0, quietMs: 30 });
        assert.equal(await shown(), false, 'a delayed response must not restore the notice while hidden');

        holdNext = true;
        await foregroundTab(true);
        await until(() => hold);
        assert.equal(await shown(), false, 'a second return cannot display the prior hidden response');
        hold(); hold = null;
        await until(shown);

        // Exercise the back/forward restore hooks explicitly; the Shared harness disables the browser cache.
        const beforeCache = reads.length;
        await tab.evaluate("window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true }))");
        assert.equal(await shown(), false, 'remove the private DOM before a document can be cached');
        await tab.evaluate("window.dispatchEvent(new Event('focus'))");
        assert.equal(reads.length, beforeCache, 'do not refresh a parked page before pageshow');
        holdNext = true;
        await tab.evaluate("window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }))");
        await until(() => hold, 'a back/forward restore must also recheck the current session');
        assert.equal(await shown(), false, 'cache restore waits for fresh authorization');
        hold(); hold = null;
        await until(shown);
        // Stay focused after the preceding revalidation: a background SSO callback can now set the
        // new cookie and change an existing auth storage key without a visibility/focus event here.
        let beforeStorage = reads.length;
        await tab.evaluate(`window.noticeDuringStorage = null;
            window.addEventListener('storage', event => {
                if (event.key === 'token') window.noticeDuringStorage = !!document.querySelector('#live-staff-clone-notice');
            });`);
        await other.evaluate("fetch('/test-session?id=5').then(() => localStorage.setItem('token', 'opaque-test-signal'))");
        await until(() => tab.evaluate('window.noticeDuringStorage !== null'), 'the focused page must receive the real cross-tab storage event');
        assert.equal(await tab.evaluate('window.noticeDuringStorage'), false, 'invalidate the DOM synchronously before revalidating a background switch');
        assert.ok(await tab.evaluate('!document.hidden && document.hasFocus()'), 'no foreground change was needed to invalidate it');
        await until(() => reads.length > beforeStorage);
        assert.deepEqual(reads.at(-1), { owner: 5, expected: '4' });
        assert.equal(await shown(), false, 'the peer changed the cookie after the last foreground fetch');

        // Cookie-only auth may provide just a non-sensitive epoch hint. It authorizes nothing by itself.
        await other.evaluate("fetch('/test-session?id=4').then(() => localStorage.setItem('ov_live_session_epoch', 'test-epoch-1'))");
        await until(shown);
        await tab.evaluate("window.unrelatedSeen = false; window.addEventListener('storage', event => { if (event.key === 'theme') window.unrelatedSeen = true; })");
        beforeStorage = reads.length;
        await other.evaluate("localStorage.setItem('theme', 'light')");
        await until(() => tab.evaluate('window.unrelatedSeen'));
        assert.equal(reads.length, beforeStorage, 'an unrelated storage change does not request a notice');
        assert.ok(await shown());

        // A response already on the wire must not resurrect a notice after clear() from a peer logout.
        holdNext = true;
        await tab.evaluate('void (window.delayedPeerLogout = LiveStaffCloneNotice.sync(4))');
        await until(() => hold);
        beforeStorage = reads.length;
        await other.evaluate("fetch('/test-session?id=0').then(() => localStorage.clear())");
        await until(() => reads.length > beforeStorage, 'clear() emits key=null and still invalidates');
        assert.deepEqual(reads.at(-1), { owner: 0, expected: '4' });
        hold(); hold = null;
        await tab.evaluate('window.delayedPeerLogout');
        assert.equal(await shown(), false, 'stale progress never redraws the notification after a peer logout');
        await other.close();
        await tab.close();
        console.log('ai-clone-notice-chrome: 390px, cookie auth without JS token, dismissal, auth races and foreground/background cross-tab revalidation passed');
    } finally {
        hold?.();
        await browser?.close();
        server.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
})().catch(err => { console.error(err); process.exitCode = 1; });
