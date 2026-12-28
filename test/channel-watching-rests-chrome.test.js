'use strict';
/**
 * Watching a stream is light (12-28, the owner: "improve performance and optimization for hero pages across all sites";
 * openvibe.design/rules: a page at rest does nothing). Measured on a live channel at 1280 px the same day: the "live for"
 * clock replaced its text node every second (which woke every page observer and restyled what depends on :has()), the
 * DVR bar rewrote the inline style of its "not recorded yet" stretch although nobody saw the bar, and the LIVE dot
 * breathed without end under a bar nobody saw.
 *
 * The channel page as it plays: the real fragment, the real style.css and channel.css, the real app.js, stream-player.js
 * and app-channel.js, a recorded clip playing in the player, the DVR on (a stream an hour old whose recording trails it,
 * so its "not recorded yet" stretch shows), the uptime clock running. In real Chrome, at 1280 and at 390 px, untouched:
 *   - 3 s after opening, nothing on the page animates (the LIVE dot rests in its first pose; the loader is gone);
 *   - over 5 s, the page restyles at most 2 times and lays out at most 2 times, and its DOM changes at most twice;
 *   - the clock still says the right time when the bar shows: a pointer over the player wakes it at once (the clock
 *     reads the current H:MM:SS, the dot breathes, the bar's stretch is where the recording ends), and the clock's
 *     text node is the same node, written in place;
 *   - the body's channel classes stay as they were.
 *   - someone leaves the player again: it comes back to rest.
 *   - the bar left showing, the tab goes to the back and comes to the front: the clock is right at once (12-28 review).
 * Before the change, at 1280 px: the LIVE dot's ring running, 8 restyles, 5 layouts and 50 DOM changes in 5 s.
 *
 *   node test/channel-watching-rests-chrome.test.js           (OV_SKIP_BROWSER=1, no Chrome or no ffmpeg: skipped)
 *   node test/channel-watching-rests-chrome.test.js --serve 8790   (the page on 127.0.0.1:8790/popout-watching, for the idle bench)
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { spawnSync } = require('child_process');
const h = require('openvibe-shared/browser-harness');

const serve = process.argv.indexOf('--serve');
const skip = (why) => { console.log('channel-watching-rests-chrome: skipped (' + why + ')'); process.exit(0); };
if (serve < 0 && (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome())) skip('no Chrome');
if (spawnSync('ffmpeg', ['-version'], { encoding: 'utf8' }).status !== 0) skip('no ffmpeg');

const root = path.join(__dirname, '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-watching-rests-'));
// A recorded clip: 12 s of a moving test picture, played in a loop.
const cut = spawnSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=duration=12:size=640x360:rate=30',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', 'clip.mp4'], { cwd: tmp, encoding: 'utf8' });
if (cut.status !== 0) { console.error('ffmpeg: ' + cut.stderr); process.exit(1); }

const files = {
    '/shared/theme-loader.css': 'node_modules/openvibe-shared/theme-loader.css',
    '/css/style.css': 'public/css/style.css',
    '/css/features/channel.css': 'public/css/features/channel.css',
    '/shared/player-prefs.js': 'node_modules/openvibe-shared/player-prefs.js',
    '/js/app.js': 'public/js/app.js',
    '/js/dvr-time.js': 'public/js/dvr-time.js',
    '/js/stream-player.js': 'public/js/stream-player.js',
    '/js/app-channel.js': 'public/js/app-channel.js',
};
// The stream: an hour and two minutes old; its recording holds 45 of its last 60 minutes (the rest is drawn apart).
const BOOT = `<script>(() => {
    document.getElementById('ch-live-area').style.display = '';   // as loadChannel shows a live channel
    const v = document.getElementById('video-element');
    v.muted = true; v.loop = true;
    v.addEventListener('playing', () => _hidePlayerPlaceholder('video'), { once: true });
    v.src = '/clip.mp4';
    v.play().catch(() => {});
    const now = Date.now() / 1000;
    Object.assign(dvrState, { active: true, isLive: true, epoch: 1, streamId: 1, earlier: [], activeAt: null, playingPart: null,
        serverNow: 3600, serverNowAt: Date.now(), recorded: 2700, duration: 2700, seekable: true, hlsUrl: null, dvrHls: null, dvrSrc: null });
    showDVRControls();
    window.__startedAt = Date.now() - 3723000;
    startUptime(new Date(window.__startedAt).toISOString());
})();</script>`;
const html = '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Watching</title><link rel="icon" href="data:,">'
    + '<style>:root{color-scheme:dark;--bg-primary:#0d1017;--bg-secondary:#121621;--bg-tertiary:#1b2030;--bg-card:#151923;--border:#343947;--text-primary:#f0f2f6;--text-secondary:#c3c8d4;--text-muted:#8b93a6;--accent:#2dd4bf}body{margin:0;background:var(--bg-primary);color:var(--text-primary);font:15px "DejaVu Sans",system-ui}</style>'
    + '<link rel="stylesheet" href="/shared/theme-loader.css"><link rel="stylesheet" href="/css/style.css"><link rel="stylesheet" href="/css/features/channel.css"></head>'
    + '<body class="on-channel"><main id="app"><section id="page-channel" class="page active ch-is-live">'
    + fs.readFileSync(path.join(root, 'public/fragments/channel.html'), 'utf8')
    + '</section></main><script>window.api = () => new Promise(() => {});</script>'
    + '<script src="/js/app.js"></script><script src="/js/dvr-time.js"></script><script src="/js/stream-player.js"></script><script src="/js/app-channel.js"></script>'
    + BOOT + '</body></html>';
const server = http.createServer((req, res) => {
    const u = req.url.split('?')[0];
    // A path app.js does not route (as the popout window's): the page stays the channel the boot made.
    if (u === '/popout-watching') { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); return res.end(html); }
    if (u === '/clip.mp4') {
        const at = path.join(tmp, 'clip.mp4'), size = fs.statSync(at).size;
        const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range || '');
        if (range) {
            const start = Number(range[1]), end = range[2] ? Math.min(Number(range[2]), size - 1) : size - 1;
            res.writeHead(206, { 'content-type': 'video/mp4', 'accept-ranges': 'bytes', 'content-range': `bytes ${start}-${end}/${size}`, 'content-length': end - start + 1 });
            return fs.createReadStream(at, { start, end }).pipe(res);
        }
        res.writeHead(200, { 'content-type': 'video/mp4', 'accept-ranges': 'bytes', 'content-length': size });
        return fs.createReadStream(at).pipe(res);
    }
    if (files[u]) {
        res.writeHead(200, { 'content-type': u.endsWith('.css') ? 'text/css' : 'application/javascript', 'cache-control': 'no-store' });
        return fs.createReadStream(path.join(root, files[u])).pipe(res);
    }
    // Anything the page asks the server (/api/…) never answers here: the page stays as it is.
    res.writeHead(404, { 'content-type': 'application/json' }); res.end('{}');
});

// What runs, what the DOM did since the last look, and what the player shows.
const WATCH = `(() => { window.__muts = 0; new MutationObserver((m) => { window.__muts += m.length; }).observe(document, { subtree: true, childList: true, attributes: true, characterData: true }); return 1; })()`;
const LOOK = `(() => {
    const running = document.getAnimations().filter((a) => a.playState === 'running');
    const clock = document.getElementById('vc-uptime'), pending = document.getElementById('dvr-progress-pending');
    const v = document.getElementById('video-element'), muts = window.__muts; window.__muts = 0;
    const s = Math.floor((Date.now() - window.__startedAt) / 1000);
    const words = (t) => Math.floor(t / 3600) + ':' + String(Math.floor(t % 3600 / 60)).padStart(2, '0') + ':' + String(t % 60).padStart(2, '0');
    return { expect: [words(s), words(s - 1)], running: running.map((a) => (a.effect && a.effect.target ? (a.effect.target.id || a.effect.target.className) + (a.effect.pseudoElement || '') : '') + ':' + (a.animationName || 'script')),
        muts, clock: clock.textContent, clockNode: clock.firstChild === window.__clockNode, playing: !v.paused && v.currentTime > 0,
        placeholder: getComputedStyle(document.querySelector('.video-placeholder')).display,
        pending: { hidden: pending.hidden, left: pending.style.left, width: pending.style.width },
        body: document.body.className, html: document.documentElement.className };
})()`;
const pause = (ms) => new Promise((ok) => setTimeout(ok, ms));

async function watch(browser, width) {
    const height = width < 700 ? 844 : 860;
    const p = await h.openPage(browser, await browser.newContext(), { width, height });
    await p.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] });
    await p.goto(base + '/popout-watching', { maxMs: 10000 });
    await h.eventually(async () => assert.ok((await p.evaluate(LOOK)).playing, `${width}: the clip plays (${JSON.stringify(p.state.errors.slice(0, 3))})`), { timeout: 8000 });
    await p.evaluate(WATCH);
    await pause(3000);
    await p.evaluate(`window.__clockNode = document.getElementById('vc-uptime').firstChild, 1`);
    const at = await p.evaluate(LOOK);
    const m0 = await p.metrics();
    await pause(5000);
    const m1 = await p.metrics();
    const rest = await p.evaluate(LOOK);
    const styles = m1.RecalcStyleCount - m0.RecalcStyleCount, layouts = m1.LayoutCount - m0.LayoutCount;
    const numbers = { running: at.running.length, styles, layouts, muts: rest.muts };
    console.log(`  ${width} px at rest, 5 s: ${JSON.stringify(numbers)} ${rest.running.join(' ')}`);
    assert.ok(rest.playing, `${width}: the clip still plays`);
    assert.strictEqual(rest.placeholder, 'none', `${width}: the loader is gone once the picture shows`);
    assert.deepStrictEqual(rest.running, [], `${width}: nothing animates while nobody is there`);
    assert.ok(styles <= 2 && layouts <= 2, `${width}: 5 s while the clip plays: ${styles} style passes, ${layouts} layouts`);
    assert.ok(rest.muts <= 2, `${width}: 5 s while the clip plays: ${rest.muts} DOM changes`);
    assert.ok(/\bon-channel-live\b/.test(rest.body) && /\bon-channel-live\b/.test(rest.html), `${width}: the channel's live classes stay (${rest.body})`);

    // A pointer over the player wakes it at once: the clock says the time to the second, the dot breathes, and the
    // bar's stretch not recorded yet starts where the recording ends (2700 of 3600 s: 75 %).
    await p.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: Math.round(width / 3), y: 150 });
    const woken = await p.evaluate(LOOK);
    assert.ok(woken.expect.includes(woken.clock), `${width}: woken, the clock says the time to the second (${woken.clock}, the time ${woken.expect[0]})`);
    assert.ok(woken.clockNode, `${width}: the clock writes into its own text node`);
    assert.ok(!woken.pending.hidden && Math.abs(parseFloat(woken.pending.left) - 75) < 0.5, `${width}: the bar shows what is not recorded yet (${JSON.stringify(woken.pending)})`);
    if (width >= 700) {
        assert.ok(woken.running.some((r) => /vc-live-breathe/.test(r)), `${width}: with someone there, the LIVE dot breathes (${woken.running.join(' ')})`);
        await pause(1300);
        const later = await p.evaluate(LOOK);
        assert.notStrictEqual(later.clock, woken.clock, `${width}: with someone there, the clock counts seconds`);
        assert.ok(later.clockNode, `${width}: and keeps its text node`);
        // The pointer leaves: the bar fades, and the page comes to rest again (the dot back in its first pose).
        await p.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: width - 4, y: height - 4 });
        await pause(1500);
        await p.evaluate(LOOK);
        await pause(3000);
        const again = await p.evaluate(LOOK);
        assert.deepStrictEqual(again.running, [], `${width}: left alone again, nothing animates`);
        assert.ok(again.muts <= 1, `${width}: left alone again, 3 s: ${again.muts} DOM changes`);

        // 12-28 review on 3b5678cc: the bar left showing (the player's "always show controls"), the tab goes to the back
        // and comes to the front again with nothing touched: the clock says the time to the second at once, not up to a
        // minute later (in the back it runs at the minute).
        await p.evaluate(`document.getElementById('video-container').classList.add('always-show-controls'), 1`);
        await p.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: Math.round(width / 3), y: 150 });
        await p.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: width - 4, y: height - 4 });
        await pause(1300);
        const shown = await p.evaluate(LOOK);
        assert.ok(shown.expect.includes(shown.clock), `${width}: the bar left showing, the clock counts seconds (${shown.clock}, the time ${shown.expect[0]})`);
        const tab = (hidden) => `(Object.defineProperty(document, 'hidden', { configurable: true, get: () => ${hidden} }), document.dispatchEvent(new Event('visibilitychange')), 1)`;
        await p.evaluate(tab(true));
        await pause(3200);
        const behind = await p.evaluate(LOOK);
        assert.ok(!behind.expect.includes(behind.clock), `${width}: in the back the clock holds still (${behind.clock}, the time ${behind.expect[0]})`);
        await p.evaluate(tab(false));
        const front = await p.evaluate(LOOK);
        await p.evaluate(`(delete document.hidden, 1)`);
        assert.ok(front.expect.includes(front.clock), `${width}: in front again, the clock says the time to the second at once (${front.clock}, the time ${front.expect[0]})`);
        assert.ok(front.clockNode, `${width}: and keeps its text node`);
    }
    await p.close();
    return numbers;
}

let base = '';
(async () => {
    if (serve >= 0) {
        const port = Number(process.argv[serve + 1]) || 8790;
        await new Promise((ok) => server.listen(port, '127.0.0.1', ok));
        console.log(`channel-watching-rests: http://127.0.0.1:${port}/popout-watching`);
        return;
    }
    await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
    base = `http://127.0.0.1:${server.address().port}`;
    const browser = await h.launch({ tmpDir: fs.mkdtempSync(path.join(os.tmpdir(), 'ov-watching-rests-chrome-')) });
    try {
        await watch(browser, 1280);
        await watch(browser, 390);
        console.log('channel-watching-rests-chrome: ok (1280 and 390 px)');
    } finally {
        await browser.close();
        server.close();
        fs.rmSync(tmp, { recursive: true, force: true });
    }
})().catch((err) => { console.error(err); process.exit(1); });
