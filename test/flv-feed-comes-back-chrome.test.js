'use strict';
/**
 * A viewer of an OBS stream through an update of Live (2027-01-01, the trial of OpenRestream's RTMP door): the server
 * closes the FLV feed properly, flv.js says LOADING_COMPLETE and never an error, and the browser calls the video ended and
 * pauses it. The player listened for errors only and its watchdog skips a paused video, so the picture stood still under
 * "Live now" until somebody reloaded. Here the real player code runs with the real flv.js in Chrome against a server that
 * closes the feed, is away for a second and comes back:
 *   1. the picture moves again by itself, soon, with the watchdog taken out (so it is not what saved it);
 *   2. the last picture stays over the video meanwhile, never black, and goes with the first new one;
 *   3. a viewer who paused stays paused, and another stream opened meanwhile is left alone.
 * The picture-in-picture and the home page's big card have their own player: both must hear the same end.
 */
const assert = require('assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const h = require('openvibe-shared/browser-harness');
const { localChromeArgs } = require('./helpers/chrome-ready');

const root = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');

// Each player hears the proper end.
assert.match(read('public/js/stream-pip.js'), /flvjs\.Events\.LOADING_COMPLETE, \(\) => \{ if \(alive\(o, session\)\) dropped\(o\); \}/, 'the picture-in-picture connects again');
assert.match(read('public/js/home-featured.js'), /player\.on\('loading_complete', \(\) => fail\(/, 'the home page\'s card tries again');

const skip = (why) => { console.log(`flv-feed-comes-back-chrome: skipped (${why})`); process.exit(0); };
if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) skip('no Chrome');
if (spawnSync('ffmpeg', ['-version'], { encoding: 'utf8' }).status !== 0) skip('no ffmpeg');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-flv-back-'));
const file = path.join(tmp, 'feed.flv');
const made = spawnSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=15', '-f', 'lavfi', '-i', 'sine=frequency=330:sample_rate=44100', '-t', '12',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-tune', 'zerolatency', '-pix_fmt', 'yuv420p', '-g', '15', '-c:a', 'aac', '-ar', '44100', '-f', 'flv', file], { encoding: 'utf8' });
if (made.status !== 0) skip('this ffmpeg has no libx264');
const feed = fs.readFileSync(file);

// The player's own code for the FLV feed, as it is served.
const src = read('public/js/stream-player.js');
const from = src.indexOf('/**\n * The last picture stays over the video');
const to = src.indexOf('/**\n * The browser\'s own HLS player');
assert.ok(from > 0 && to > from, 'the FLV feed\'s code is where this test reads it');
const sound = src.slice(src.indexOf('function playThenSound('), src.indexOf('/** Muted because the person muted it'));
const page = `<!doctype html><meta charset="utf-8"><style>body{margin:0;background:#000}#box{position:relative;width:640px;height:360px}#v{width:100%;height:100%;object-fit:contain;display:block}</style>
<div id="box"><video id="v" muted playsinline></video></div><script src="/flv.js"></script><script>
var player = null, _playerGen = 1, PAUSED = false, watch = null;
function _setPlayerStatus() {} function _pushPlayerDiagnostic() {} function showStreamError(t) { window.ERR = t; } function loadExternalScriptOnce() { return Promise.resolve(); }
function viewerWantsPaused() { return PAUSED; } function getSavedMuted() { return true; } function showMutedHint() {} function getSavedVolume() { return 0; } function showUnmuteOverlay() {}
function _attachMediaElementLife() {}   // no watchdog: the player itself must come back
${sound}
${src.slice(from, to)}
var v = document.getElementById('v'), F = [];
v.requestVideoFrameCallback(function f() { F.push(Date.now()); v.requestVideoFrameCallback(f); });
window.HELD = 0; new MutationObserver(function () { if (document.querySelector('.ov-held-picture')) window.HELD++; }).observe(document.getElementById('box'), { childList: true });
tryFlvPlayer('/feed.flv', v);
</script>`;

let asked = [], open = new Set(), away = false;
const server = http.createServer((req, res) => {
    if (req.url === '/') { res.setHeader('content-type', 'text/html'); return res.end(page); }
    if (req.url === '/flv.js') { res.setHeader('content-type', 'text/javascript'); return res.end(read('public/js/vendor/flv-1.6.2.min.js')); }
    if (req.url !== '/feed.flv') { res.statusCode = 404; return res.end(); }
    asked.push({ at: Date.now(), away });
    if (away) { res.statusCode = 502; return res.end(); }
    res.writeHead(200, { 'content-type': 'video/x-flv', 'cache-control': 'no-store' });
    // At live speed (the clip is 12 s), so nothing but a new connection can carry the picture on once the feed is closed.
    const step = Math.ceil(feed.length / 120);
    let sent = 0;
    const next = () => { if (sent < feed.length && !res.writableEnded) { res.write(feed.subarray(sent, sent + step)); sent += step; } };
    next(); next(); next();
    const beat = setInterval(next, 100);
    open.add(res); res.on('close', () => { clearInterval(beat); open.delete(res); });
    return undefined;
});
/** What an update of Live looks like from outside: every feed ends properly, nothing answers for a while, then it does. */
const update = async (ms) => { away = true; for (const r of open) r.end(); open = new Set(); await new Promise((ok) => setTimeout(ok, ms)); away = false; };

(async () => {
    await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
    const browser = await h.launch({ tmpDir: tmp, args: [...localChromeArgs, '--autoplay-policy=no-user-gesture-required'] });
    try {
        const p = await h.openPage(browser, await browser.newContext(), { width: 800, height: 600 });
        await p.goto(`http://127.0.0.1:${server.address().port}/`, { maxMs: 8000 });
        const until = (expr, what, ms = 8000) => h.eventually(async () => assert.ok(await p.evaluate(expr), what), { timeout: ms });
        await until('F.length > 5 && !v.paused', 'the feed plays');

        // 1 + 2. An update: gone for 1.2 s. The picture moves again, held meanwhile.
        const before = asked.length, t0 = Date.now();
        await update(1200);
        await h.eventually(async () => assert.ok(asked.slice(before).some((a) => !a.away), 'it connects again by itself after the server closed the feed'), { timeout: 8000 });
        const again = asked.slice(before).find((a) => !a.away).at;
        await until(`F.some((t) => t > ${again}) && !v.paused && !v.ended`, 'the picture moves again');
        const back = await p.evaluate(`F.find((t) => t > ${again}) - ${t0}`);
        assert.ok(back < 6000, `and soon (${back} ms after the feed closed)`);
        assert.ok(asked.slice(before).some((a) => a.away), 'it asked while the server was away, and again after');
        assert.ok(await p.evaluate('HELD > 0'), 'the last picture stood over the video meanwhile');
        await until('!document.querySelector(".ov-held-picture")', 'and went with the first new one');
        assert.strictEqual(await p.evaluate('window.ERR || null'), null, 'no error was shown');

        // 3. The viewer paused: the feed comes back, the video stays paused.
        await p.evaluate('PAUSED = true; v.pause(); 1');
        const n = asked.length;
        await update(300);
        await h.eventually(async () => assert.ok(asked.slice(n).some((a) => !a.away), 'the feed is connected again'), { timeout: 8000 });
        await until('v.readyState >= 2', 'with a picture to go on from');
        assert.strictEqual(await p.evaluate('v.paused'), true, 'a viewer who paused stays paused');

        // Another stream was opened meanwhile (a new player generation): the old feed asks for nothing more.
        await p.evaluate('PAUSED = false; _playerGen++; 1');
        const m = asked.length;
        await update(100);
        await new Promise((ok) => setTimeout(ok, 1500));
        assert.strictEqual(asked.length, m, 'the old stream\'s feed is left alone');
        console.log(`flv-feed-comes-back-chrome: the picture is back ${back} ms after Live closed the feed, held meanwhile; a pause stays a pause`);
    } finally {
        await browser.close();
        for (const r of open) r.destroy();
        server.close();
        fs.rmSync(tmp, { recursive: true, force: true });
    }
})().then(() => process.exit(0), (e) => { console.error(e); process.exit(1); });
