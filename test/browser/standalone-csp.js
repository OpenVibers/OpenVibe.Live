#!/usr/bin/env node
'use strict';
// Local only: CHROME_BIN=/path/to/chrome node test/browser/standalone-csp.js
// Uses Chrome's fake camera/microphone and a generated HLS clip. No credentials or external services.
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
process.env.LIVE_CSP_ENFORCE_STANDALONE = 'embed,popout,media,capture';

const express = require('express');
const helmet = require('helmet');
const { launch, sleep } = require('../../scripts/perf/cdp');
const assets = require('../../server/web/assets');
const { sendDocument } = require('../../server/web/document-response');
const { page, popout } = require('../../server/streaming/channel-embed');
const db = require.resolve('../../server/db/database');
const egress = require.resolve('../../server/net/egress');
const channel = { id: 1, username: 'fixture', display_name: 'Phone fixture', avatar_url: '/fixture/avatar.svg' };
const moduleStub = (id, exports) => { require.cache[id] = { id, filename: id, loaded: true, exports }; };
moduleStub(db, { getChannelByUsername: async () => channel, getUserByUsername: async () => channel,
    get: async () => ({ id: 42, slug: 'cam', title: 'Phone camera' }) });
moduleStub(egress, { fetchText: async () => ({ status: 200, text: '{"sites":["https://openvibe.live"]}' }) });

async function main() {
    const fixtureDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-live-csp-'));
    let browser;
    let server;
    try {
        execFileSync(process.env.FFMPEG_BIN || 'ffmpeg', ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i',
            'testsrc2=duration=7:size=320x180:rate=12', '-c:v', 'libx264', '-g', '12', '-threads', '1',
            '-hls_time', '1', '-hls_list_size', '0', path.join(fixtureDir, 'demo.m3u8')]);
        const app = express();
        app.use(helmet({ contentSecurityPolicy: { directives: { scriptSrc: ["'self'", "'unsafe-inline'"],
            styleSrc: ["'self'", "'unsafe-inline'"], workerSrc: ["'self'", 'blob:'], mediaSrc: ["'self'", 'blob:'] } } }));
        app.get('/embed/:username', page);
        app.get('/@:username/:slot/popout', popout);
        app.get('/media/:username', (req, res) => sendDocument(res, 'media-player.html'));
        app.get('/whip-publisher.html', (req, res) => sendDocument(res, 'whip-publisher.html'));
        app.post('/api/csp-report', (req, res) => res.sendStatus(204));
        app.get('/api/streams/:id/health', (req, res) => res.json({}));
        const source = { id: 3, title: 'Fixture HLS', is_live: true, protocol: 'rtmp', managed_stream_id: 42,
            endpoint: { hls_url: '/fixture/demo.m3u8' } };
        app.get('/api/streams/channel/:id', (req, res) => res.json({ channel, streams: [source] }));
        const queue = [{ id: 7, title: 'Fixture track', username: 'listener', provider: 'direct', cost: 5 }];
        app.get('/api/media/channel/:id', (req, res) => res.json({ channel, is_owner: true,
            state: { queue, settings: { currency: 'opencoins' } } }));
        let queueAction;
        app.post('/api/media/queue/7/move', express.json(), (req, res) => { queueAction = req.body.direction; res.json({}); });
        let whipOffer = false;
        let finishCapture;
        app.post('/whip/fixture', express.text({ type: 'application/sdp' }), (req, res) => {
            whipOffer = /(^|\n)m=video /m.test(req.body);
            finishCapture = () => res.status(422).json({ error: 'End of local capture fixture' });
        });
        app.use('/fixture', express.static(fixtureDir));
        const sharedDir = path.dirname(require.resolve('openvibe-shared/package.json'));
        assets.setSharedDir(sharedDir);
        app.use('/shared', express.static(sharedDir));
        app.use(express.static(assets.PUBLIC_DIR));
        server = app.listen(0, '127.0.0.1');
        await new Promise((resolve, reject) => { server.once('listening', resolve); server.once('error', reject); });
        const origin = 'http://127.0.0.1:' + server.address().port;
        browser = await launch({ width: 390, height: 844, args: ['--use-fake-device-for-media-stream',
            '--use-fake-ui-for-media-stream', '--autoplay-policy=no-user-gesture-required', '--disable-background-networking',
            '--no-proxy-server', '--disable-dev-shm-usage', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1'] });
        const errors = [];
        browser.on('Runtime.exceptionThrown', ({ exceptionDetails }) => errors.push(exceptionDetails.exception?.description || exceptionDetails.text));
        await browser.send('Page.enable');
        await browser.send('Runtime.enable');
        await browser.send('Network.enable');
        const v = (await browser.send('Browser.getVersion')).result;
        const userAgent = v.userAgent.replace('HeadlessChrome', 'Chrome');
        await browser.send('Network.setUserAgentOverride', { userAgent });
        await browser.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
        await browser.send('Page.addScriptToEvaluateOnNewDocument', { source: `
            window.cspFailures = [];
            window.addEventListener('securitypolicyviolation', (event) => {
                if (event.disposition === 'enforce') window.cspFailures.push({directive: event.effectiveDirective, url: event.blockedURI, policy: event.originalPolicy});
            });
        ` });

        async function until(expression, ms = 10000) {
            const end = Date.now() + ms;
            while (Date.now() < end) {
                if (await browser.evaluate(expression).catch(() => false)) return;
                await sleep(75);
            }
            assert.fail('Timed out: ' + expression + '; browser errors: ' + JSON.stringify(errors) + '; CSP: ' + JSON.stringify(await browser.evaluate('({url: location.href, ready: document.readyState, csp: window.cspFailures})')));
        }
        async function open(url) {
            const response = await fetch(origin + url);
            assert.equal(response.status, 200);
            assert.match(response.headers.get('Content-Security-Policy'), /script-src-attr 'none'/);
            const nav = await browser.send('Page.navigate', { url: origin + url });
            assert.ok(!nav.result?.errorText && !nav.error, JSON.stringify(nav));
            await until('document.readyState === "complete" && location.href === ' + JSON.stringify(origin + url));
            assert.equal(await browser.evaluate('innerWidth'), 390);
            assert.equal(await browser.evaluate('navigator.userAgent'), userAgent);
        }
        async function clean(player = false) {
            const violations = await browser.evaluate('window.cspFailures');
            // The channel player's existing main policy refuses HLS blob workers; hls.js then
            // decodes on the main thread. That predates this script-only rollout.
            assert.deepEqual(violations.filter((v) => !player || v.directive !== 'worker-src' || v.url !== 'blob'
                || v.policy.includes("script-src-attr 'none'")), []);
            assert.ok(await browser.evaluate('document.documentElement.scrollWidth <= 391'), 'no horizontal overflow at 390px');
            assert.deepEqual(errors, []);
        }

        await open('/embed/fixture');
        await until('document.querySelector("video").videoWidth === 320 && document.querySelector("video").currentTime > 0 && !document.querySelector("#live").hidden');
        assert.equal(await browser.evaluate('document.querySelector("video").muted'), true);
        await clean(true);
        console.log(v.product + ' 390px verified: muted embedded HLS frames');

        await open('/@fixture/cam/popout');
        await until('document.querySelector("video").videoWidth === 320 && document.querySelector("video").currentTime > 0');
        await browser.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'ArrowUp', code: 'ArrowUp', windowsVirtualKeyCode: 38 });
        await browser.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'ArrowUp', code: 'ArrowUp', windowsVirtualKeyCode: 38 });
        await until('document.body.classList.contains("pv-awake")');
        await browser.evaluate(`(() => {
            const volume = document.querySelector('#pv-vol');
            volume.value = 40;
            volume.dispatchEvent(new Event('input', {bubbles:true}));
        })()`);
        assert.equal(await browser.evaluate('document.querySelector("video").volume'), 0.4);
        await clean(true);
        console.log('390px verified: slot popout HLS frames and keyboard volume');

        await open('/media/fixture');
        await until('document.querySelector("#mp-title").textContent === "Phone fixture — Media Queue"');
        await browser.evaluate(`(() => {
            const select = document.querySelector('select[name=currency]');
            select.value = 'free'; select.dispatchEvent(new Event('change', {bubbles:true}));
        })()`);
        assert.match(await browser.evaluate('document.querySelector("#mp-pricing-note").textContent'), /for free/);
        await browser.evaluate('document.querySelector("button[data-queue-action=up]").click()');
        await until('document.querySelector("#mp-title").textContent.includes("Media Queue")');
        for (let i = 0; !queueAction && i < 30; i++) await sleep(50);
        assert.equal(queueAction, 'up');
        await clean();
        console.log('390px verified: media queue owner pricing and delegated action');

        await open('/whip-publisher.html?url=' + encodeURIComponent(origin + '/whip/fixture'));
        await browser.evaluate('document.querySelector("#whip-start").click()');
        await until('document.querySelector("#whip-preview").videoWidth > 0 && document.querySelector("#whip-preview").currentTime > 0');
        for (let i = 0; !finishCapture && i < 60; i++) await sleep(50);
        assert.equal(typeof finishCapture, 'function');
        assert.equal(whipOffer, true);
        finishCapture();
        await until('window.OpenVibeWhip.state.phase === "error" && !document.querySelector("#whip-preview").srcObject');
        await clean();
        console.log('390px verified: WHIP fake camera frames, local SDP request and track cleanup');
    } finally {
        browser?.close();
        server?.closeAllConnections();
        server?.close();
        fs.rmSync(fixtureDir, { recursive: true, force: true });
    }
}
main().catch((error) => { console.error(error); process.exitCode = 1; });
