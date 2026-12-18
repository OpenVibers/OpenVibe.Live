'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const harness = require('openvibe-shared/browser-harness');

if (process.env.OV_SKIP_BROWSER === '1' || !harness.findChrome()) {
    console.log('ai-clone-notice-chrome: skipped (no Chrome; set CHROME_BIN)');
    process.exit(0);
}
const read = file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
const client = read('public/js/staff-clone-notice.js');
const css = read('public/css/staff-clone-notice.css');
const authHook = read('public/js/app.js').split('function onAuthChange() {')[1]?.split('// Older notification links')[0];
assert.match(authHook, /LiveStaffCloneNotice\.sync\(currentUser\?\.id\)/, 'the real SPA attaches/clears the private notice from its auth change hook');
assert.match(authHook, /loadScript\('\/js\/staff-clone-notice\.js'\)/);
const html = `<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1">
<style>:root{--navbar-h:56px} body{margin:0} .container{box-sizing:border-box;padding-inline:16px}
#fixture-page{padding-top:var(--navbar-h)}</style>
<main id="app"><div id="fixture-page" class="page">Live fixture</div></main><script src="/js/staff-clone-notice.js" defer></script>`;

const notices = new Map([[4, 'notice-a'], [5, 'notice-b']]);
const dismissals = [];
let hold = null, holdNext = false;
const send = (res, notice) => {
    res.writeHead(200, { 'Cache-Control': 'private, no-store', 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ notice: notice ? { id: notice } : null }));
};
const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname === '/') { res.writeHead(200, { 'Content-Type': 'text/html' }); res.end(html); return; }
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
    if (!owner || String(owner) !== req.headers['x-ov-expected-account'] || req.headers.authorization) {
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
const until = async fn => {
    const stop = Date.now() + 5000;
    do { if (await fn()) return; await new Promise(resolve => setTimeout(resolve, 15)); } while (Date.now() < stop);
    assert.fail('browser assertion timed out');
};

(async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'live-clone-notice-'));
    let browser;
    try {
        await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
        browser = await harness.launch({ tmpDir: dir });
        const tab = await harness.openPage(browser, await browser.newContext(), { width: 390, height: 700 });
        await tab.goto('http://127.0.0.1:' + server.address().port + '/');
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
        await tab.close();
        console.log('ai-clone-notice-chrome: 390px in-app notice, private cookie, persistent dismissal and both auth races passed');
    } finally {
        hold?.();
        await browser?.close();
        server.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
})().catch(err => { console.error(err); process.exitCode = 1; });
