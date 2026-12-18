'use strict';
// Full app-home.js in three 390px tabs sharing one loopback origin. No provider or production call.
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const assert = require('node:assert/strict');
const h = require('openvibe-shared/browser-harness');
if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) {
    console.log('d28-live-hero-three-tab-chrome: skipped (no Chrome)');
    process.exit(0);
}
const source = fs.readFileSync(path.join(__dirname, '../public/js/app-home.js'));
const copyFeature = fs.readFileSync(path.join(__dirname, '../public/js/home-slogans.js'));
const now = Date.now();
const oldText = 'Pre-reset copy';
const resetText = 'Static reset copy';
const old = { slogans: { ai: true, copy_state: 'ready', copy_revision: 1, audiences: ['old audience'], quips: [oldText], next_at: now + 3600000 } };
const reset = { slogans: { ai: false, copy_state: 'reset', copy_revision: 2, audiences: ['static audience'], quips: [resetText], next_at: null } };
const releases = {};
const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname === '/app-home.js') return res.writeHead(200, { 'content-type': 'text/javascript' }).end(source);
    if (url.pathname === '/home-slogans.js') {
        const sendCopy = () => res.writeHead(200, { 'content-type': 'text/javascript' }).end(copyFeature);
        if (url.searchParams.get('mode') === 'c') { releases.copy = sendCopy; return; }
        return sendCopy();
    }
    const send = (value) => res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end(JSON.stringify(value));
    if (url.pathname === '/fixture/a' || url.pathname === '/fixture/c') {
        releases[url.pathname] = () => send(old);
        return;
    }
    if (url.pathname === '/fixture/b') return send(reset);
    const mode = url.searchParams.get('mode');
    if (url.pathname !== '/' || !['a', 'b', 'c'].includes(mode)) return res.writeHead(404).end();
    res.writeHead(200, { 'content-type': 'text/html', 'cache-control': 'no-store' }).end(`<!doctype html>
<meta name="viewport" content="width=device-width,initial-scale=1">
<main class="active" id="page-home"><span id="hero-rotate"></span><p id="hero-quip">SSR static copy</p><div id="hero-slogan-timer"></div></main>
<script>
    const mode = ${JSON.stringify(mode)};
    window.api = () => fetch('/fixture/' + mode).then(r => r.json());
    window.ov = {
        scope: () => ({ onDispose() {} }),
        load(name) {
            if (name !== 'homeSlogans') return Promise.reject(new Error('unexpected lazy module: ' + name));
            return new Promise((resolve, reject) => {
                const script = document.createElement('script');
                script.src = '/home-slogans.js?mode=' + mode;
                script.onload = resolve;
                script.onerror = reject;
                document.head.append(script);
            });
        },
    };
</script>
<script src="/app-home.js"></script>
<script>
    window.renderHeroStats = (stats) => { window.fixtureStats = stats.marker; };
    loadHeroData().finally(() => window.fixtureLoaded = true);
</script>`);
});
const measure = `(() => ({
    text: document.querySelector('#hero-quip').textContent,
    keys: Object.keys(localStorage).filter(k => k.startsWith('ov:hero-copy:1:')).sort(),
    loaded: Boolean(window.fixtureLoaded),
    viewport: innerWidth,
    stats: window.fixtureStats || null,
}))()`;

(async () => {
    let browser;
    try {
        await new Promise((go) => server.listen(0, '127.0.0.1', go));
        const base = 'http://127.0.0.1:' + server.address().port;
        browser = await h.launch({ args: ['--no-proxy-server', '--disable-dev-shm-usage', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'] });
        const ctx = await browser.newContext();
        const open = async (mode) => {
            const page = await h.openPage(browser, ctx, { width: 390, height: 844 });
            await page.goto(base + '/?mode=' + mode, { maxMs: 8000 });
            return page;
        };

        const a = await open('a');
        await h.eventually(() => assert.equal(typeof releases['/fixture/a'], 'function'), { timeout: 4000 });
        const b = await open('b');
        await h.eventually(async () => {
            const state = await b.evaluate(measure);
            assert.equal(state.text, resetText);
            assert.deepEqual(state.keys, ['ov:hero-copy:1:2']);
        }, { timeout: 4000 });
        releases['/fixture/a']();
        await h.eventually(async () => {
            const state = await a.evaluate(measure);
            assert.equal(state.loaded, true);
            assert.equal(state.text, resetText, 'A must reject its stale ready reply after B publishes reset');
            assert.deepEqual(state.keys, ['ov:hero-copy:1:2']);
        }, { timeout: 4000 });
        assert.equal((await b.evaluate(measure)).text, resetText);

        // A tab with the previous release can still write the generic SWR key. The new tab must
        // ignore slogan bytes there and consult the separate, already confirmed revision floor.
        const oldCache = { ...old, stats: { marker: 'cached stats draw before copy loads' } };
        await a.evaluate(`localStorage.setItem('ovswr:0:/home/hero', JSON.stringify({ v: 2, at: Date.now(), d: ${JSON.stringify(oldCache)} }))`);
        const c = await open('c');
        await h.eventually(() => {
            assert.equal(typeof releases['/fixture/c'], 'function');
            assert.equal(typeof releases.copy, 'function');
        }, { timeout: 4000 });
        const firstPaint = await c.evaluate(measure);
        assert.equal(firstPaint.loaded, false);
        assert.equal(firstPaint.viewport, 390);
        assert.notEqual(firstPaint.text, oldText, 'no withdrawn cached copy is painted while the feature is unavailable');
        assert.equal(firstPaint.stats, 'cached stats draw before copy loads', 'critical hero stats do not wait for the lazy copy feature');
        releases.copy();
        await h.eventually(async () => {
            const before = await c.evaluate(measure);
            assert.equal(before.loaded, false);
            assert.equal(before.text, resetText, 'the feature reads the persisted reset before C’s API resolves');
        }, { timeout: 4000 });
        releases['/fixture/c']();
        await h.eventually(async () => {
            const after = await c.evaluate(measure);
            assert.equal(after.loaded, true);
            assert.equal(after.text, resetText, 'even a stale C API response cannot restore withdrawn copy');
            assert.deepEqual(after.keys, ['ov:hero-copy:1:2']);
        }, { timeout: 4000 });
        console.log('d28-live-hero-three-tab-chrome: reset survives a late sibling reply, an old SWR write, and a stale first fetch at 390px');
    } finally {
        await browser?.close();
        server.closeAllConnections();
        server.close();
    }
})().catch((error) => { console.error(error); process.exitCode = 1; });
