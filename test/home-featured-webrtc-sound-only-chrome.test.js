'use strict';
/**
 * #2367 review: a browser stream whose room sends sound alone (a connected microphone, no camera) is no picture for the
 * home card. Before, GET /api/home/featured named its room (endpoint.webrtc), the card offered Preview, and pressing it
 * left the button pressed over a muted video of width 0, retried four times. In real Chrome, the real featured route
 * (server/home/routes.js with its SFU's producers simulated) answers the real card (home-featured.js); the room's viewer
 * (ov-webrtc-viewer.js) is simulated to hand back the tracks a room would: a microphone's, a camera's (a moving canvas).
 *   - sound alone, at 390 and 1280: the still, no Preview button, and resting on the card opens no viewer;
 *   - the camera gone between the poll and the press (the route named the room, the viewer gives sound alone): the
 *     picture goes off at once, the button is neither pressed nor offered, the viewer was asked once and is closed;
 *   - sound and a camera: Preview is offered, pressing it shows the picture (pressed, a video of nonzero width).
 *
 *   node test/home-featured-webrtc-sound-only-chrome.test.js      (skipped without Chrome)
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');
const harness = require('openvibe-shared/browser-harness');

if (process.env.OV_SKIP_BROWSER === '1' || !harness.findChrome()) { console.log('home-featured-webrtc-sound-only-chrome: skipped (no Chrome)'); process.exit(0); }

process.env.NODE_ENV = 'test';
const db = require('../server/db/database');
const mediaClient = require('../server/media-client');
const media = require('../server/streaming/media-seen');
const cadence = require('../server/streaming/live-thumb-cadence');
const totals = require('../server/streaming/viewer-totals');
const recorder = require('../server/streaming/recorder');
const sfu = require('../server/streaming/webrtc-sfu');
const featured = require('../server/home/routes');

const REPO = path.resolve(__dirname, '..');
const file = (p) => fs.readFileSync(path.join(REPO, 'public', p));

// The card as the home mounts it. api() goes to the real route; the chat preview is answered empty. The room's viewer is
// simulated: it hands back the kinds the test names (?gives=audio,video), counts its sessions and whether they closed.
const homePage = `<!doctype html><html data-theme-mode="dark"><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<link rel="icon" href="data:,"><link rel="stylesheet" href="/css/features/featured.css">
<style>body{margin:0;padding:140px 0 200px;background:#0a0f1c;color:#fff;font:14px system-ui}</style>
<section id="home-featured" hidden></section>
<script>
window.api = async (url) => (url.includes('/chat') ? { available: true, messages: [] } : (await fetch('/api' + url)).json());
const GIVES = (new URLSearchParams(location.search).get('gives') || '').split(',').filter(Boolean);
const sessions = window.__sessions = [];
function tracks() {
    const out = new MediaStream();
    if (GIVES.includes('audio')) {
        const ctx = new AudioContext();
        const osc = ctx.createOscillator(), dest = ctx.createMediaStreamDestination();
        osc.connect(dest); osc.start();
        out.addTrack(dest.stream.getAudioTracks()[0]);
    }
    if (GIVES.includes('video')) {
        const c = document.createElement('canvas'); c.width = 320; c.height = 180;
        const g = c.getContext('2d'); let i = 0;
        setInterval(() => { g.fillStyle = 'hsl(' + (i++ * 11 % 360) + ',80%,50%)'; g.fillRect(0, 0, 320, 180); }, 33);
        out.addTrack(c.captureStream(30).getVideoTracks()[0]);
    }
    return out;
}
window.ovWebrtcViewer = { open(opts) {
    const v = { streamId: opts.streamId, closed: false, close() { v.closed = true; } };
    sessions.push(v);
    v.ready = Promise.resolve().then(() => (v.closed ? null : tracks()));
    return v;
} };
window.__card = () => {
    const v = document.querySelector('.hf-media video'), b = document.querySelector('.hf-peek');
    return { drawn: !!document.querySelector('.hf-media') && !document.getElementById('home-featured').hidden,
        video: !!v, pending: !!(v && v.classList.contains('hf-pending')), width: v ? v.videoWidth : 0,
        offered: !!(b && !b.hidden && b.getClientRects().length), pressed: b ? b.getAttribute('aria-pressed') : null,
        opened: sessions.length, open: sessions.filter((s) => !s.closed).length };
};
// Resolves with __card() once test(card) holds, checked every frame; rejects with the last card after ms.
window.__when = (src, ms) => new Promise((resolve, reject) => {
    const test = new Function('c', 'return (' + src + ')');
    const end = performance.now() + ms;
    (function look() {
        const c = window.__card();
        if (test(c)) return resolve(c);
        if (performance.now() > end) return reject(new Error('not ' + src + ': ' + JSON.stringify(c)));
        requestAnimationFrame(look);
    })();
});
window.__rect = (sel) => { const r = document.querySelector(sel).getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; };
</script>
<script src="/js/home-featured.js"></script>
<script>homeFeatured.boot(true);</script></html>`;

(async () => {
    // The featured read's other sources, as test/home-featured-browser-stream.test.js has them.
    db.getLiveStreams = async () => [{ id: 10, user_id: 10, username: 'bhavv', title: 'Browser', protocol: 'webrtc', is_live: 1 }];
    db.getLatestStreamMemory = async () => null;
    db.get = async () => null;
    media.withMedia = (rows) => rows;
    cadence.markListed = () => {};
    totals.attach = async () => {};
    mediaClient.viewCounts = async () => ({});
    recorder.activeRecordings.set(10, { vodId: 50, container: 'webm', visibility: 'public' });   // no playlist to fall back on
    const sending = (id, kind) => ({ id, kind, paused: false, dtlsState: 'connected', iceState: 'completed' });
    let producers = [];
    sfu.ready = true;
    sfu.getProducers = (room) => (room === 'stream-10' ? producers : []);

    const app = express();
    app.use('/api/home', featured);
    app.get('/', (req, res) => res.type('html').send(homePage));
    app.get('/js/home-featured.js', (req, res) => res.type('js').send(file('js/home-featured.js')));
    app.get('/css/features/featured.css', (req, res) => res.type('css').send(file('css/features/featured.css')));
    const server = app.listen(0, '127.0.0.1');
    await new Promise((r) => server.once('listening', r));
    const origin = `http://127.0.0.1:${server.address().port}`;

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-hf-sound-only-'));
    const browser = await harness.launch({ tmpDir: tmp, args: ['--autoplay-policy=no-user-gesture-required'] });
    const open = async (width, gives) => {
        const page = await harness.openPage(browser, await browser.newContext(), { width, height: width < 600 ? 844 : 800 });
        await page.goto(`${origin}/?gives=${gives}`, { maxMs: 8000 });
        await page.evaluate('__when("c.drawn", 8000)', 10000);
        return page;
    };
    const pages = [];
    try {
        // ── sound alone in the room: the still, nothing to press ──
        producers = [sending('a1', 'audio')];
        for (const width of [390, 1280]) {
            const page = await open(width, 'audio');
            pages.push(page);
            let card = await page.evaluate('__card()');
            assert.ok(!card.offered && !card.video && card.opened === 0, `${width}: sound alone, the still and no Preview: ${JSON.stringify(card)}`);
            if (width === 1280) {
                const at = await page.evaluate('__rect(".hf-media")');
                await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: at.x, y: at.y, pointerType: 'mouse' });
                // The card's rest is 300 ms; a viewer asked for would be there well within the wait.
                await assert.rejects(page.evaluate('__when("c.opened > 0 || c.video", 1500)', 4000), /not c\.opened/, 'resting on it opens no viewer');
                card = await page.evaluate('__card()');
                assert.ok(!card.offered && card.pressed !== 'true', `${width}: after the rest, still no Preview: ${JSON.stringify(card)}`);
            }
        }

        // ── the room named, but the viewer gives sound alone (the camera went after the poll) ──
        producers = [sending('a1', 'audio'), sending('v1', 'video')];
        const race = await open(1280, 'audio');
        pages.push(race);
        assert.ok((await race.evaluate('__card()')).offered, 'a camera sends: Preview is offered');
        await race.evaluate('document.querySelector(".hf-peek").click(), true');
        const gone = await race.evaluate('__when("c.opened === 1 && c.open === 0 && !c.offered && c.pressed !== \'true\' && !c.video", 3000)', 5000);
        assert.equal(gone.opened, 1, `the viewer was asked once and is closed, the button gone: ${JSON.stringify(gone)}`);

        // ── sound and a camera: the picture ──
        for (const width of [390, 1280]) {
            const page = await open(width, 'audio,video');
            pages.push(page);
            assert.ok((await page.evaluate('__card()')).offered, `${width}: Preview is offered`);
            await page.evaluate('document.querySelector(".hf-peek").click(), true');
            const card = await page.evaluate('__when("c.video && !c.pending && c.width > 0", 5000)', 7000);
            assert.ok(card.pressed === 'true' && card.width > 0 && card.open === 1, `${width}: pressed, a picture of nonzero width: ${JSON.stringify(card)}`);
        }
        console.log('home-featured-webrtc-sound-only-chrome: sound alone offers no Preview; a camera gone at the press turns it off; a camera plays');
    } finally {
        for (const p of pages) await p.close().catch(() => {});
        await browser.close().catch(() => {});
        server.close();
        recorder.activeRecordings.delete(10);
        fs.rmSync(tmp, { recursive: true, force: true });
    }
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
