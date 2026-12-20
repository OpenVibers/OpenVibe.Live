'use strict';
/**
 * M7-PIP part 3 (owner, 12-20), in real Chrome: where the browser has no picture-in-picture API (Firefox),
 * the PiP's pop-out button opens the stream's small player window (/embed/<username>, 480x270) from the
 * click, the in-page box steps aside with its session torn down (never received twice), a second ask brings
 * the window forward, and closing the window brings the box and its session back. Where the API exists the
 * button keeps its native wording and path.
 * Skips (exit 0) without Playwright/Chrome unless OV_REQUIRE_BROWSER=1.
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
        process.stderr.write(`stream-pip-popout-chrome: FAIL (not skipped): ${why}\n`);
        process.exit(1);
    }
    console.log(`stream-pip-popout-chrome: skipped (${why}; set PLAYWRIGHT_PATH / CHROME_BIN)`);
    process.exit(0);
}

const pipJs = fs.readFileSync(path.join(root, 'public/js/stream-pip.js'), 'utf8');
const pipCss = fs.readFileSync(path.join(root, 'public/css/features/pip.css'), 'utf8');
const page = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>PiP pop-out</title>
<style>body{margin:0;background:#0a0f1c;font:14px system-ui}#video-container{position:relative;width:960px;height:540px;background:#111}</style>
<div id="video-container"><video id="main" muted playsinline></video></div>
<script>
window.OVFloat = { attach(el, opts) {
    const geom = { x: .6, y: .65, w: .25, mode: 'dock', tuck: null, muted: true, at: 0 };
    el.style.position = 'absolute'; el.style.left = '60%'; el.style.top = '62%'; el.style.width = '300px'; el.style.height = '170px';
    opts.frame && opts.frame.appendChild(el);
    return { geom: () => ({ ...geom }), set(p) { Object.assign(geom, p); },
        settle() {}, save() {}, destroy() {}, tuck() {}, untuck() {}, reset() {}, toggleMode() {}, setAspect() {}, metrics: () => ({ rw: 960 }) };
} };
window.__flv = { created: [], destroyed: 0 };
window.flvjs = { isSupported: () => true, Events: { ERROR: 'error' },
    createPlayer(cfg) { window.__flv.created.push(cfg.url); const self = this; return { on() {}, attachMediaElement() {}, load() {},
        destroy() { window.__flv.destroyed++; } }; } };
window.__opens = []; window.__blockOpen = false;
window.open = (url, name, features) => {
    if (window.__blockOpen) return null;
    const win = { closed: false, focused: 0, close() { this.closed = true; }, focus() { this.focused++; } };
    window.__opens.push({ url, name, features, win });
    return win;
};
window.__pipPayload = [{ source_msid: 222, title: 'Cam2', username: 'alex', slug: null, stream_id: 900, live: true, protocol: 'rtmp', defaults: { x: .7, y: .7, w: .25 }, muted: true }];
window.fetch = async () => ({ ok: true, json: async () => ({ pips: JSON.parse(JSON.stringify(window.__pipPayload)) }) });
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
        const attach = () => pg.evaluate(async () => {
            await window.streamPip.attach({ id: 555, managed_stream_id: 111, pip_overlays: window.__pipPayload });
        });
        const btnTitle = () => pg.evaluate(() => document.querySelector('[data-act="popout"]')?.title || null);

        // Native API present (Chrome): the button keeps its native wording.
        await attach();
        await pg.waitForFunction(() => !!document.querySelector('.ov-pip'), null, { timeout: 8000 });
        assert.match(await btnTitle(), /^Out of the browser/, 'native wording where the API exists');
        await pg.evaluate(() => window.streamPip.detach());

        // No native API (Firefox): the button is there with window wording, and popping out works.
        await pg.evaluate(() => { Object.defineProperty(document, 'pictureInPictureEnabled', { value: false, configurable: true }); });
        await attach();
        await pg.waitForFunction(() => !!document.querySelector('.ov-pip'), null, { timeout: 8000 });
        assert.match(await btnTitle(), /^Open Cam2 in its own small window/, 'fallback wording without the API');
        const createdBefore = await pg.evaluate(() => window.__flv.created.length);
        assert.ok(createdBefore >= 1, 'the in-page session connected');

        // Listen first (FIX #1630): it must survive the pop-out round trip — sound here, main muted.
        await pg.click('.ov-pip [data-act="listen"]');
        assert.strictEqual(await pg.evaluate(() => document.querySelector('.ov-pip-video').muted), false, 'listening: this PiP has sound');
        assert.strictEqual(await pg.evaluate(() => document.querySelector('#main').muted), true, 'listening: the main stream is muted');
        assert.strictEqual(await pg.evaluate(() => document.querySelector('[data-act="listen"]').getAttribute('aria-pressed')), 'true', 'listen pressed');

        // Pop out with the box focused (the P path, as a keyboard viewer does) so focus restore is testable.
        await pg.evaluate(() => {
            const el = document.querySelector('.ov-pip');
            el.focus();
            el.dispatchEvent(new KeyboardEvent('keydown', { key: 'p', bubbles: true }));
        });
        await pg.waitForFunction(() => document.querySelector('.ov-pip')?.classList.contains('is-popped'), null, { timeout: 8000 });
        const opens = await pg.evaluate(() => window.__opens.map((o) => ({ url: o.url, name: o.name, features: o.features })));
        assert.strictEqual(opens.length, 1, 'exactly one window opened');
        assert.strictEqual(opens[0].url, '/embed/alex?stream=900', 'the embed is asked for THIS stream (its chosen camera), not the first live slot');
        assert.match(opens[0].features, /width=480/, 'about 480 wide');
        assert.match(opens[0].features, /height=270/, 'about 270 high');
        assert.ok(await pg.evaluate(() => window.__flv.destroyed) >= 1, 'the in-page session stepped aside (torn down, not doubled)');
        await pg.waitForFunction(() => getComputedStyle(document.querySelector('.ov-pip')).opacity === '0', null, { timeout: 8000 });

        // Second ask (the P key, box still focused-capable): focuses the open window, opens no new one.
        await pg.evaluate(() => {
            const el = document.querySelector('.ov-pip');
            el.focus();
            el.dispatchEvent(new KeyboardEvent('keydown', { key: 'p', bubbles: true }));
        });
        await pg.waitForFunction(() => window.__opens[0].win.focused >= 1, null, { timeout: 8000 });
        assert.strictEqual(await pg.evaluate(() => window.__opens.length), 1, 'still one window');

        // While popped, nothing reconnects behind the window's back (watchdog silence) — then closing it
        // brings back exactly one session, with Listen and keyboard focus restored (FIX #1630).
        const createdWhilePopped = await pg.evaluate(() => window.__flv.created.length);
        await pg.waitForTimeout(2200);
        assert.strictEqual(await pg.evaluate(() => window.__flv.created.length), createdWhilePopped, 'no reconnect while popped out');

        await pg.evaluate(() => { window.__opens[0].win.closed = true; });
        await pg.waitForFunction(() => !document.querySelector('.ov-pip')?.classList.contains('is-popped'), null, { timeout: 8000 });
        assert.strictEqual(await pg.evaluate(() => window.__flv.created.length), createdWhilePopped + 1, 'exactly one session resumed on return');
        assert.strictEqual(await pg.evaluate(() => document.querySelector('.ov-pip-video').muted), false, 'Listen preserved: this PiP has its sound back');
        assert.strictEqual(await pg.evaluate(() => document.querySelector('#main').muted), true, 'Listen preserved: the main stream is muted again');
        assert.strictEqual(await pg.evaluate(() => document.querySelector('[data-act="listen"]').getAttribute('aria-pressed')), 'true', 'Listen still pressed after return');
        assert.strictEqual(await pg.evaluate(() => document.activeElement === document.querySelector('.ov-pip')), true, 'keyboard focus restored to the box (P works at once)');

        // Blocked popup: visible feedback on the state pill, box stays put (FIX #1630).
        await pg.evaluate(() => { window.__blockOpen = true; });
        await pg.click('.ov-pip [data-act="popout"]');
        await pg.waitForFunction(() => (document.querySelector('.ov-pip-state-t')?.textContent || '').includes('Pop-up blocked'), null, { timeout: 8000 });
        assert.strictEqual(await pg.evaluate(() => document.querySelector('.ov-pip').classList.contains('is-popped')), false, 'a blocked pop-out steps nothing aside');
        await pg.evaluate(() => { window.__blockOpen = false; });

        // Legacy card (no username) without the native API: no pop-out button to offer (FIX #1630).
        await pg.evaluate(async () => {
            window.streamPip.detach();
            await window.streamPip.attach({ id: 555, managed_stream_id: 111, pip_overlays: [{ source_msid: 222, stream_id: 900, live: true, protocol: 'rtmp', title: 'OldCam', muted: true }] });
        });
        await pg.waitForFunction(() => !!document.querySelector('.ov-pip'), null, { timeout: 8000 });
        assert.strictEqual(await pg.evaluate(() => !!document.querySelector('[data-act="popout"]')), false, 'no pop-out button where the fallback window cannot target a person');
        assert.ok(await pg.evaluate(() => !!document.querySelector('[data-act="mute"]')), 'the other actions remain');
        assert.deepStrictEqual(errors, [], 'no page errors: ' + errors.join('; '));
        console.log('stream-pip-popout-chrome: native wording kept; without the API the embed window opens 480x270, box steps aside, second ask focuses, close returns it: passed');
    } finally {
        await browser.close();
        server.close();
    }
})().catch((e) => { console.error(e); process.exit(1); });
