'use strict';
/**
 * M7-PIP (owner, 12-20), in real Chrome: a viewer's picture-in-picture follows its source and its setting
 * without a reload.
 *   - a PiP added on Go Live while the viewer watches a slot that had none appears;
 *   - the source ending draws it away, and the source coming back as a NEW stream (new stream id, same slot)
 *     brings it back, connected to the new stream;
 *   - the setting removed draws it away; a rename reaches the box that stays (no reconnect);
 *   - the main stream restarting (attach with a new stream id) keeps the PiP.
 * The harness stubs the shared float engine and the FLV player (the box's presence and the stream it
 * connected to are what is asserted, not decoded frames) and drives the poll list + the page's push events
 * (openvibe:stream-live / stream-ended / pips-changed, as live-notify.js forwards them).
 *
 *   node test/stream-pip-live-chrome.test.js
 *   PLAYWRIGHT_PATH=/path/to/playwright CHROME_BIN=/usr/bin/google-chrome OV_REQUIRE_BROWSER=1 node test/stream-pip-live-chrome.test.js
 * Skips (exit 0) when Playwright or Chrome is unavailable, unless OV_REQUIRE_BROWSER=1.
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');

function findPlaywright() {
    for (const where of [process.env.PLAYWRIGHT_PATH, process.env.PLAYWRIGHT_MODULE, 'playwright', 'playwright-core', '/home/workstation/openvibe/work/OpenVibe.Games/node_modules/playwright']) {
        if (!where) continue;
        try { return require(where); } catch { /* next */ }
    }
    return null;
}
const playwright = findPlaywright();
const chrome = process.env.CHROME_BIN || '/usr/bin/google-chrome';
const root = path.join(__dirname, '..');
if (!playwright || !fs.existsSync(chrome)) {
    const why = !playwright ? 'no Playwright' : 'no Chrome';
    if (process.env.OV_REQUIRE_BROWSER === '1') {
        process.stderr.write(`stream-pip-live-chrome: FAIL (not skipped): ${why}\n`);
        process.exit(1);
    }
    console.log(`stream-pip-live-chrome: skipped (${why}; set PLAYWRIGHT_PATH / CHROME_BIN)`);
    process.exit(0);
}

const pipJs = fs.readFileSync(path.join(root, 'public/js/stream-pip.js'), 'utf8');
const pipCss = fs.readFileSync(path.join(root, 'public/css/features/pip.css'), 'utf8');
const page = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>PiP live updates</title>
<style>body{margin:0;background:#0a0f1c;font:14px system-ui}#video-container{position:relative;width:960px;height:540px;background:#111}</style>
<div id="video-container"><video id="main" muted playsinline></video></div>
<script>
// The shared float engine, stubbed: geometry is not under test here, presence and sessions are.
window.OVFloat = { attach(el, opts) {
    const geom = { ...(opts.defaults || {}), x: .72, y: .7, w: .25, mode: 'dock', tuck: null, muted: true, at: 0 };
    el.style.position = 'absolute'; el.style.left = '60%'; el.style.top = '60%'; el.style.width = '240px'; el.style.height = '135px';
    opts.frame && opts.frame.appendChild(el);
    return { geom: () => ({ ...geom }), set(p) { Object.assign(geom, p); },
        settle() {}, save() {}, destroy() {}, tuck() {}, untuck() {}, reset() {}, toggleMode() {}, setAspect() {}, metrics: () => ({ rw: 960 }) };
} };
// The RTMP player, stubbed: records which stream each box connected to.
window.__flvUrls = [];
window.flvjs = { isSupported: () => true, Events: { ERROR: 'error' },
    createPlayer(cfg) { window.__flvUrls.push(cfg.url); return { on() {}, attachMediaElement() {}, load() {}, destroy() {} }; } };
// The poll list, driven by the test.
window.__pipsList = [];
window.__polls = 0;
window.fetch = async () => { window.__polls++; return { ok: true, json: async () => ({ pips: JSON.parse(JSON.stringify(window.__pipsList)) }) }; };
window.__push = (name, detail) => window.dispatchEvent(new CustomEvent('openvibe:' + name, { detail }));
window.__pip = (over) => Object.assign({ source_msid: 222, title: 'Cam2', username: 'alex', slug: null, stream_id: 900, live: true, protocol: 'rtmp', defaults: { x: .7, y: .7, w: .25 }, muted: true }, over || {});
</script>
<style>${pipCss}</style>
<script>${pipJs}</script>`;

const server = http.createServer((req, res) => { res.writeHead(200, { 'Content-Type': 'text/html' }); res.end(page); });

(async () => {
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const url = `http://127.0.0.1:${server.address().port}/`;
    const browser = await playwright.chromium.launch({ executablePath: chrome, args: ['--no-sandbox'] });
    try {
        const pg = await browser.newPage({ viewport: { width: 1280, height: 800 } });
        const errors = [];
        pg.on('pageerror', (e) => errors.push(e.message));
        await pg.goto(url);
        const box = () => pg.evaluate(() => {
            const el = document.querySelector('.ov-pip:not(.is-leaving)');
            return el ? { title: el.querySelector('.ov-pip-title')?.textContent.trim() || '', src: el.dataset.pipSource } : null;
        });

        // 1. Attach with NO pips: the page must still watch (the old code returned and never polled again).
        await pg.evaluate(async () => { await window.streamPip.attach({ id: 555, managed_stream_id: 111, pip_overlays: [] }); });
        assert.strictEqual(await box(), null, 'no PiP configured, no box');
        assert.strictEqual(await pg.evaluate(() => window.__polls), 0, 'no poll at attach; push will drive it');

        // 2. The streamer adds the source on Go Live while it is OFFLINE (pips-changed: the page learns the
        // slot, draws nothing), then it goes live: stream-live for its slot brings the box.
        await pg.evaluate(() => { window.__pipsList = [window.__pip({ live: false, stream_id: null })]; window.__push('pips-changed', { managed_id: 111 }); });
        await pg.waitForFunction(() => window.__polls >= 1, null, { timeout: 8000 });
        assert.strictEqual(await box(), null, 'listed but offline: still no box');
        await pg.evaluate(() => { window.__pipsList = [window.__pip()]; window.__push('stream-live', { managed_id: 222, stream_id: 900 }); });
        await pg.waitForFunction(() => !!document.querySelector('.ov-pip:not(.is-leaving)'), null, { timeout: 8000 });
        assert.ok((await box()).title.includes('Cam2'), 'the added PiP appears with its title');
        assert.match(await pg.evaluate(() => window.__flvUrls.join(' ')), /900\.flv/, 'connected to the source stream');

        // 3. The source ends: stream-ended draws the box away.
        await pg.evaluate(() => { window.__pipsList = [window.__pip({ live: false, stream_id: null })]; window.__push('stream-ended', { managed_id: 222, stream_id: 900 }); });
        await pg.waitForFunction(() => !document.querySelector('.ov-pip:not(.is-leaving)'), null, { timeout: 8000 });

        // 4. The source comes back as a NEW stream on the same slot: the box re-appears on the new stream.
        await pg.evaluate(() => { window.__pipsList = [window.__pip({ stream_id: 901 })]; window.__push('stream-live', { managed_id: 222, stream_id: 901 }); });
        await pg.waitForFunction(() => !!document.querySelector('.ov-pip:not(.is-leaving)'), null, { timeout: 8000 });
        assert.match((await pg.evaluate(() => window.__flvUrls.join(' '))).split(' ').pop(), /901\.flv/, 'reconnected to the new stream id');

        // 5. A rename on Go Live reaches the box that stays, without a reconnect.
        const flvBefore = await pg.evaluate(() => window.__flvUrls.length);
        await pg.evaluate(() => { window.__pipsList = [window.__pip({ stream_id: 901, title: 'Cam Two' })]; window.__push('pips-changed', { managed_id: 111 }); });
        await pg.waitForFunction(() => (document.querySelector('.ov-pip-title')?.textContent || '').includes('Cam Two'), null, { timeout: 8000 });
        assert.strictEqual(await pg.evaluate(() => window.__flvUrls.length), flvBefore, 'a rename does not reconnect the box');

        // 6. The setting removed on Go Live: pips-changed draws it away.
        await pg.evaluate(() => { window.__pipsList = []; window.__push('pips-changed', { managed_id: 111 }); });
        await pg.waitForFunction(() => !document.querySelector('.ov-pip:not(.is-leaving)'), null, { timeout: 8000 });

        // 7. Added back, then the MAIN stream restarts (new main id): the PiP survives the re-attach.
        await pg.evaluate(async () => {
            window.__pipsList = [window.__pip({ stream_id: 901, title: 'Cam Two' })];
            window.__push('pips-changed', { managed_id: 111 });
        });
        await pg.waitForFunction(() => !!document.querySelector('.ov-pip:not(.is-leaving)'), null, { timeout: 8000 });
        await pg.evaluate(async () => {
            await window.streamPip.attach({ id: 556, managed_stream_id: 111, pip_overlays: window.__pipsList });
        });
        assert.ok(await box(), 'the PiP is still there after the main stream restarted');
        assert.deepStrictEqual(errors, [], 'no page errors: ' + errors.join('; '));
        console.log('stream-pip-live-chrome: added appears, ended goes, new-stream source returns, rename lands without reconnect, removal goes, main restart keeps it: passed');
    } finally {
        await browser.close();
        server.close();
    }
})().catch((e) => { console.error(e); process.exit(1); });
