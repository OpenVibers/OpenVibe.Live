'use strict';
/**
 * The shared rewind bar (LIVE_SHARED_PLAYER on; docs/player-controls.md): openvibe-shared ov-timeline.js draws Live's
 * rewind in the shared row, and Live's DVR engine (dvr-time.js, its parts) feeds it and does every seek. In Chrome, at
 * 390 and 1280 px, on the channel fragment with the real CSS and the real stream-player.js and stream-player-shared.js:
 *
 *   parts      the bar has Live's earlier part and its recording; a press in the earlier part plays that part, at its
 *              own time (Live's model), and a press in the recording plays the recording
 *   highlight  Live's highlights are the bar's markers: Previous moment plays the highlight's part at its time
 *   pictures   the hover picture over the recording is from Live's frames answer, from the part's own zero; over the
 *              earlier part (no pictures) the time alone
 *   empty core a shared core that loads but brings no OVPlayer is a failed load: Live's row stays, a later on works
 *   link       "Copy link to this moment" copies Live's ?t=<ISO> link on the verified clock and says so ("Could not copy
 *              link" when the copy fails); without the clock it is off and copies nothing
 *   live       Go live is Live's jumpToLive, never a seek to the recording's end
 *   late       a press past what the recording is known to have waits for its playlist; Go live, Live's own LIVE, ← or a
 *              new session meanwhile is newer, and the press's late answer seeks nowhere
 *   reconnect  a new part while rewound: the bar takes it, and the viewer's place stays
 *   no rewind  without a recording the shared bar steps out; a JSMpeg canvas keeps Live's row and bar
 *
 *   node test/player-shared-bar-chrome.test.js      (OV_SKIP_BROWSER=1 or no Chrome: skipped)
 */
const assert = require('assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const h = require('openvibe-shared/browser-harness');
const { localChromeArgs } = require('./helpers/chrome-ready');

if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) {
    console.log('player-shared-bar-chrome: skipped (no Chrome)');
    process.exit(0);
}

const root = path.join(__dirname, '..');
const SHARED = path.join(root, 'node_modules', 'openvibe-shared');
const fragment = fs.readFileSync(path.join(root, 'public', 'fragments', 'channel.html'), 'utf8');
const files = {
    '/css/style.css': 'public/css/style.css',
    '/css/features/channel.css': 'public/css/features/channel.css',
    '/js/dvr-time.js': 'public/js/dvr-time.js',
    '/js/stream-player.js': 'public/js/stream-player.js',
    '/js/stream-player-shared.js': 'public/js/stream-player-shared.js',
};
const html = '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Shared bar</title>'
    + '<link rel="stylesheet" href="/shared/theme-loader.css"><link rel="stylesheet" href="/css/style.css"><link rel="stylesheet" href="/css/features/channel.css"></head><body>'
    + '<section id="page-channel" class="page active">' + fragment + '</section>'
    + '<script src="/shared/ov-timeline.js"></script><script src="/js/dvr-time.js"></script><script src="/js/stream-player.js"></script></body></html>';
const SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="1600" height="900"><rect width="1600" height="900" fill="#468"/></svg>';
let emptyCoreLoads = 0;
const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    const type = (p) => (p.endsWith('.css') ? 'text/css' : p.endsWith('.svg') ? 'image/svg+xml' : 'application/javascript');
    if (u.pathname === '/') { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); return res.end(html); }
    if (u.pathname === '/empty-core.js') { emptyCoreLoads++; res.writeHead(200, { 'content-type': type(u.pathname) }); return res.end('// a core with no OVPlayer'); }
    if (u.pathname === '/frames/rec.svg') { res.writeHead(200, { 'content-type': type(u.pathname) }); return res.end(SVG); }
    if (/^\/shared\/[a-z-]+\.(js|css)$/.test(u.pathname) && fs.existsSync(path.join(SHARED, u.pathname.slice(8)))) {
        res.writeHead(200, { 'content-type': type(u.pathname) });
        return res.end(fs.readFileSync(path.join(SHARED, u.pathname.slice(8))));
    }
    if (files[u.pathname]) { res.writeHead(200, { 'content-type': type(u.pathname) }); return res.end(fs.readFileSync(path.join(root, files[u.pathname]))); }
    res.writeHead(404); res.end();
});

// ── In the page ──
/** A live stream 30 min in: an earlier part (0–500 s, VOD 7) and the recording from 600 s (VOD 8), on a verified clock. */
function setup(start) {
    document.getElementById('ch-live-area').style.display = 'block';
    document.querySelector('.video-placeholder').style.display = 'none';
    document.getElementById('video-container').classList.add('always-show-controls');
    playerType = 'webrtc';
    const c = document.createElement('canvas');
    c.width = 320; c.height = 180;
    c.getContext('2d').fillRect(0, 0, 320, 180);
    const video = document.getElementById('video-element');
    video.srcObject = c.captureStream(5);
    window.__ct = 0;   // the rewound part's own time
    Object.defineProperty(video, 'currentTime', { configurable: true, get: () => window.__ct, set: (v) => { window.__ct = v; } });
    window.__calls = []; window.__copied = [];
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: (t) => { window.__copied.push(t); return Promise.resolve(); } } });
    window.OV_LIVE_SHARED_PLAYER = true;
    setupVideoControls();
    window.__session(start);
    window._dvrMarkerRows = () => [{ streamSec: 900, label: 'Big play', kind: 'highlight' }];
    window.__jumpToLive = jumpToLive;   // the real one, for the late answers
    switchToDVR = (t, part) => { window.__calls.push(['part', part ? part.vodId : 8, Math.round(t)]); dvrState.isLive = false; dvrState.playingPart = part; window.__ct = t; };
    jumpToLive = () => { window.__calls.push(['live']); dvrState.isLive = true; dvrState.playingPart = null; };
    showDVRControls();
}
/** The stream's rewind: a session of its own (setup's, and again after destroyDVR). */
function session(start) {
    Object.assign(dvrState, {
        active: true, isLive: true, seekable: true, duration: 1200, vodId: 8, vodFile: '/v/8.mp4', hlsUrl: null,
        earlier: [{ vodId: 7, at: 0, end: 500, src: '/v/7.mp4' }], activeAt: 600, playingPart: null,
        serverNow: 1800, serverNowAt: Infinity, streamStartTime: start, epoch: 'bar', streamId: 41, _edgeTracker: null,
        frames: { status: 'ready', max_distance_ms: 60000, recent: [], sheets: [{ url: '/frames/rec.svg', from_ms: 0, to_ms: 1200000, cols: 10, rows: 10, tile_w: 160, tile_h: 90,
            tiles: Array.from({ length: 100 }, (_, i) => ({ index: i, at_ms: i * 12000 })) }] },
    });
}
/** The bar as the shared timeline has it, and where its track is. */
function bar() {
    const tl = _spShared && _spShared.player && _spShared.player.part('timeline'), t = tl && tl.timeline;
    const track = document.querySelector('#video-overlay .ovtl-track');
    if (!t || !track) return null;
    const seg = t.segments(), r = track.getBoundingClientRect();
    return { start: seg.start, end: seg.end, ranges: seg.ranges.map((x) => [x.from, x.to]), now: +track.getAttribute('aria-valuenow'), left: r.left, width: r.width, y: r.top + r.height / 2,
        up: document.getElementById('video-container').classList.contains('ov-shared-bar') };
}
const inPage = [setup, session, bar].map((f) => `window.__${f.name} = ${f.toString()};`).join('\n');

(async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-shared-bar-'));
    await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
    const base = `http://127.0.0.1:${server.address().port}`;
    const browser = await h.launch({ tmpDir: tmp, args: localChromeArgs });
    const START = Date.parse('2026-12-29T10:00:00Z'), S = (sec) => START + sec * 1000;
    try {
        for (const [width, height] of [[390, 844], [1280, 900]]) {
            const W = `${width}px`;
            const p = await h.openPage(browser, await browser.newContext(), { width, height });
            const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));
            const mouse = (type, x, y) => p.send('Input.dispatchMouseEvent', { type, x: Math.round(x), y: Math.round(y), button: type === 'mouseMoved' ? 'none' : 'left', clickCount: 1 });
            const press = async (x, y) => { await mouse('mouseMoved', x, y); await mouse('mousePressed', x, y); await mouse('mouseReleased', x, y); };
            const calls = async () => p.evaluate('window.__calls.splice(0)');
            await p.goto(base + '/', { maxMs: 8000 });
            await p.evaluate(inPage);
            // empty core: a shared core that loads but brings no OVPlayer is a failed load. Live's row stays, and a later
            // on (here the next setup, with the real core) brings the shared row up.
            // The failed load forgets its tag as well as its promise, so the same URL can be fetched again.
            const emptyBefore = emptyCoreLoads;
            await p.evaluate(`window.ov = { url: (u) => (u === '/shared/ov-player-core.js' ? '/empty-core.js' : u) }; window.__setup(${START})`);
            await h.eventually(async () => assert.ok(emptyCoreLoads > emptyBefore && await p.evaluate('!document.querySelector(\'script[src="/empty-core.js"]\') && _spShared === null'), `${W}: a core with no OVPlayer is a failed load`), { timeout: 5000, every: 50 });
            assert.ok(await p.evaluate('!document.querySelector("#video-overlay .ov-player") && getComputedStyle(document.querySelector("#video-overlay > .video-controls")).display !== "none"'), `${W}: and Live's row stays`);
            await p.evaluate('delete window.ov; setupVideoControls()');
            let b;
            await h.eventually(async () => { b = await p.evaluate('window.__bar()'); assert.ok(b && b.up, `${W}: the shared bar is up`); }, { timeout: 5000, every: 50 });
            // The row lays itself out on the next frames: the track is pressed where it settled.
            const settle = () => h.eventually(async () => {
                const was = JSON.stringify(b);
                await sleep(250);
                b = await p.evaluate('window.__bar()');
                assert.strictEqual(JSON.stringify(b), was, `${W}: the bar settles`);
            }, { timeout: 5000, every: 50 });
            await settle();

            // parts: the earlier part and the recording, on the stream's wall clock.
            assert.deepStrictEqual(b.ranges, [[S(0), S(500)], [S(600), S(1800)]], `${W}: the bar has Live's earlier part and its recording`);
            assert.strictEqual(b.now, S(1800), `${W}: at live the bar is at the live edge`);
            const x = (sec) => b.left + b.width * (S(sec) - b.start) / (b.end - b.start);
            await press(x(250), b.y);
            let c = await calls();
            assert.strictEqual(c.length, 1, `${W}: one seek (${JSON.stringify(c)})`);
            assert.ok(c[0][0] === 'part' && c[0][1] === 7 && Math.abs(c[0][2] - 250) <= 3, `${W}: a press in the earlier part plays it at its own time (${JSON.stringify(c)})`);
            await press(x(1500), b.y);
            c = await calls();
            assert.ok(c.length === 1 && c[0][1] === 8 && Math.abs(c[0][2] - 900) <= 3, `${W}: a press in the recording plays it at its own time (${JSON.stringify(c)})`);

            // highlight: Previous moment plays the highlight (stream 900 s: the recording at 300 s).
            await h.eventually(async () => assert.ok(await p.evaluate('!document.querySelector("#video-overlay .ovtl-prev").disabled')), { timeout: 3000, every: 50 });
            await p.evaluate('document.querySelector("#video-overlay .ovtl-prev").click()');
            c = await calls();
            assert.deepStrictEqual(c, [['part', 8, 300]], `${W}: Previous moment plays Live's highlight`);
            assert.ok(await p.evaluate('[...document.querySelectorAll("#video-overlay .ovtl-track [title]")].some((n) => n.title === "Big play")'), `${W}: the highlight is a mark on the bar`);

            // pictures: the recording's own, from its zero (600 s); the earlier part has none. Rewound, the row is laid out
            // again (Go live wakes, the track moves down): it is hovered where it settled.
            await settle();
            await mouse('mouseMoved', x(1344), b.y);
            // The timeline paints the hover picture on the next frame, and until then the thumb still holds the picture
            // of the last press (x(1500): tile 75), so the tile is read once the frame has painted it.
            await h.eventually(async () => {
                assert.ok(/rec\.svg/.test(await p.evaluate('document.querySelector("#video-overlay .ovtl-thumb").style.backgroundImage')), `${W}: a hover picture over the recording`);
                const pic = await p.evaluate('(() => { const t = document.querySelector("#video-overlay .ovtl-thumb"); return [t.style.backgroundPositionX, t.style.backgroundPositionY]; })()');
                const scale = await p.evaluate('document.querySelector("#video-overlay .ovtl-thumb").clientWidth / 160');
                // 1344 s on the stream is 744 s into the recording: tile 62 of the sheet (column 2, row 6), give or take the
                // one tile a pixel of the pointer is worth.
                const [col, row] = pic.map((v) => Math.round(-parseFloat(v) / scale)), tile = (row / 90) * 10 + col / 160;
                assert.ok(Math.abs(tile - 62) <= 1, `${W}: the picture of that moment in the recording (tile ${tile}: ${pic})`);
            }, { timeout: 3000, every: 50 });
            await mouse('mouseMoved', x(200), b.y);
            await h.eventually(async () => assert.ok(await p.evaluate('document.querySelector("#video-overlay .ovtl-thumb").classList.contains("is-empty")'), `${W}: over the earlier part the time alone`), { timeout: 3000, every: 50 });
            await mouse('mouseMoved', 5, 5);

            // live: Go live is Live's, from wherever the viewer is.
            await h.eventually(async () => assert.ok(await p.evaluate('!document.querySelector("#video-overlay .is-golive").disabled')), { timeout: 3000, every: 50 });
            await p.evaluate('document.querySelector("#video-overlay .is-golive").click()');
            assert.deepStrictEqual(await calls(), [['live']], `${W}: Go live goes back to live, no seek`);

            // link: at live, the verified moment is the live edge (10:30:00Z).
            await h.eventually(async () => assert.ok(await p.evaluate('!document.querySelector("#video-overlay .ovtl-share").disabled')), { timeout: 3000, every: 50 });
            assert.strictEqual(await p.evaluate('document.querySelector("#video-overlay .ovtl-share").getAttribute("aria-label")'), 'Copy link to this moment', `${W}: the button says what it does`);
            await p.evaluate('document.querySelector("#video-overlay .ovtl-share").click()');
            await h.eventually(async () => assert.deepStrictEqual(await p.evaluate('window.__copied'), [`${base}/?t=2026-12-29T10:30:00Z`], `${W}: the moment link is copied`), { timeout: 3000, every: 50 });
            const said = 'document.querySelector("#video-overlay .ovtl-share .ovtl-btn-t").textContent';
            await h.eventually(async () => assert.strictEqual(await p.evaluate(said), 'Link copied', `${W}: and the button says so`), { timeout: 3000, every: 50 });
            await h.eventually(async () => assert.strictEqual(await p.evaluate(said), 'Share'), { timeout: 3000, every: 50 });
            // A copy that fails (no clipboard and no fallback) says so in the button's words, as Live's own button does.
            await p.evaluate(`window.__copy = [navigator.clipboard.writeText, _dvrLegacyCopy]; navigator.clipboard.writeText = () => Promise.reject(new Error('denied')); _dvrLegacyCopy = () => false;
                document.querySelector("#video-overlay .ovtl-share").click()`);
            await h.eventually(async () => assert.strictEqual(await p.evaluate(said), 'Could not copy link', `${W}: a copy that failed says so`), { timeout: 3000, every: 50 });
            await p.evaluate('[navigator.clipboard.writeText, _dvrLegacyCopy] = window.__copy; window.__copied.length = 0');
            await h.eventually(async () => assert.strictEqual(await p.evaluate(said), 'Share'), { timeout: 3000, every: 50 });
            await p.evaluate('dvrState.streamStartTime = 0; window.__copied.length = 0');
            await h.eventually(async () => assert.ok(await p.evaluate('document.querySelector("#video-overlay .ovtl-share").disabled'), `${W}: without the stream's start the link is off`), { timeout: 3000, every: 50 });
            await p.evaluate(`document.querySelector("#video-overlay .ovtl-share").disabled = false; document.querySelector("#video-overlay .ovtl-share").click(); dvrState.streamStartTime = ${START}`);
            await sleep(200);
            assert.deepStrictEqual(await p.evaluate('window.__copied'), [], `${W}: and copies no moment it cannot vouch for`);

            // late: the recording's playlist is slow (held here until let go), and the recording is 200 s short of live, so a
            // press at the bar's end asks it before deciding where that is. Whatever the viewer does meanwhile is newer.
            await p.evaluate(`window.__held = []; window.__probe = _probeDvrPlaylist; _probeDvrPlaylist = () => new Promise((ok) => window.__held.push(ok));
                window.__stub = jumpToLive; jumpToLive = () => { window.__calls.push(['live']); window.__jumpToLive(); };
                Object.assign(dvrState, { hlsUrl: '/v/8.m3u8', recorded: 1000, dvrHls: null, dvrSrc: null })`);
            const late = async (what, act, landed) => {
                await calls();
                await press(b.left + b.width - 1, b.y);
                await h.eventually(async () => assert.strictEqual(await p.evaluate('window.__held.length'), 1, `${W}: a press at the bar's end waits for the recording's playlist`), { timeout: 3000, every: 50 });
                assert.deepStrictEqual(await calls(), [], `${W}: and has not seeked yet`);
                await act();
                landed(await calls());
                // The playlist answers; the press's wait is over on the next turns.
                await p.evaluate('(async () => { window.__held.splice(0).forEach((ok) => ok()); for (let i = 0; i < 10; i++) await null; })()');
                assert.deepStrictEqual(await calls(), [], `${W}: ${what} while the press waited: its late answer seeks nowhere`);
            };
            const goLive = '!document.querySelector("#video-overlay .is-golive").disabled';
            await late('Go live', async () => {
                await h.eventually(async () => assert.ok(await p.evaluate(goLive), `${W}: the press left live on the bar`), { timeout: 3000, every: 50 });
                await p.evaluate('document.querySelector("#video-overlay .is-golive").click()');
            }, (c) => assert.deepStrictEqual(c, [['live']], `${W}: Go live goes live`));
            assert.strictEqual(await p.evaluate('dvrState.isLive'), true, `${W}: and stays live`);
            await late('Live\'s own LIVE', () => p.evaluate('document.getElementById("dvr-live-btn").click()'),
                (c) => assert.deepStrictEqual(c, [['live']], `${W}: Live's own LIVE goes live`));
            await late('←', async () => {
                await p.evaluate('document.querySelector("#video-overlay .ovtl-track").focus()');
                await p.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'ArrowLeft', code: 'ArrowLeft', windowsVirtualKeyCode: 37 });
                await p.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'ArrowLeft', code: 'ArrowLeft', windowsVirtualKeyCode: 37 });
            }, (c) => assert.ok(c.length === 1 && c[0][0] === 'part', `${W}: ← rewinds (${JSON.stringify(c)})`));
            // A new session (the stream ended, or another one): its first seek is not the old one's, even as the session's first.
            await p.evaluate('dvrState.isLive = true; dvrState.playingPart = null; dvrState.seekSeq = 0');
            await late('a new session', () => p.evaluate(`destroyDVR(); window.__session(${START}); showDVRControls(); _dvrSeekStream(() => 250)`),
                (c) => assert.deepStrictEqual(c, [['part', 7, 250]], `${W}: the new session's press lands`));
            await p.evaluate('_probeDvrPlaylist = window.__probe; jumpToLive = window.__stub; dvrState.isLive = true; dvrState.playingPart = null; window.__ct = 0');

            // reconnect: rewound in the earlier part, the broadcaster comes back as a new part; the place stays.
            await p.evaluate('dvrState.isLive = false; dvrState.playingPart = dvrState.earlier[0]; window.__ct = 100');
            await h.eventually(async () => assert.strictEqual((await p.evaluate('window.__bar()')).now, S(100)), { timeout: 3000, every: 50 });
            await p.evaluate('dvrState.earlier.push({ vodId: 8, at: 600, end: 1750, src: "/v/8.mp4" }); Object.assign(dvrState, { activeAt: 1760, duration: 40, vodId: 9 }); setupVideoControls()');
            await h.eventually(async () => {
                const n = await p.evaluate('window.__bar()');
                assert.deepStrictEqual(n.ranges, [[S(0), S(500)], [S(600), S(1750)], [S(1760), S(1800)]], `${W}: the bar takes the new part`);
                assert.strictEqual(n.now, S(100), `${W}: and the viewer's place stays`);
            }, { timeout: 3000, every: 50 });
            assert.strictEqual(await p.evaluate('document.querySelectorAll("#video-overlay .ovtl-track").length'), 1, `${W}: one bar`);

            // no rewind: the shared bar steps out; a JSMpeg canvas keeps Live's row and bar.
            await p.evaluate('dvrState.active = false');
            await h.eventually(async () => assert.ok(await p.evaluate('!document.getElementById("video-container").classList.contains("ov-shared-bar") && getComputedStyle(document.querySelector("#video-overlay .ovp-timeline")).display === "none"'), `${W}: no rewind, no shared bar`), { timeout: 3000, every: 50 });
            await p.evaluate('dvrState.active = true; playerType = "jsmpeg"; setupVideoControls()');
            assert.ok(await p.evaluate('!document.querySelector("#video-overlay .ov-player") && getComputedStyle(document.querySelector("#video-overlay > .video-controls")).display !== "none" && getComputedStyle(document.getElementById("dvr-progress-wrap")).display !== "none"'), `${W}: a JSMpeg canvas keeps Live's row and bar`);

            const errors = p.state.errors.filter((e) => !/favicon|404/.test(`${e.url || ''} ${e.text || ''}`)).map((e) => `${e.source}: ${e.text}`);
            assert.deepStrictEqual(errors, [], `${W}: no page errors`);
            await p.close();
            console.log(`player-shared-bar-chrome: ${W} ok`);
        }
        console.log('player-shared-bar-chrome: the shared bar plays Live\'s parts, highlights, pictures, moment link and live, keeps the place over a reconnect, and steps out without a rewind ok');
    } finally {
        await browser.close().catch(() => {});
        server.close();
        fs.rmSync(tmp, { recursive: true, force: true });
    }
})().catch((e) => { console.error(e); process.exit(1); });
