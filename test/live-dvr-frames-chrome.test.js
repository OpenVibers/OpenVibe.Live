'use strict';
/**
 * DVR hover pictures in a real browser (live-dvr-frames.js + stream-player.js):
 *
 *   mouse   at 1280 px a pointer over the bar paints the sheet tile near that
 *           moment, fetched from the picture route and answered 200; where no
 *           picture is near, the time shows alone, with no empty box
 *   missing a picture the index names but that fails to load (a recent tile
 *           already pressed into a sheet) shows the time alone, never an
 *           empty box
 *   finger  at 390 px a touch-drag over the bar paints the picture too
 *
 * The page runs the real resolver (openvibe-shared/ov-timeline.js), the real
 * index load (_loadDvrFrames, from the absolute frames URL live-info hands
 * the bar) and the real paint path from public/js/stream-player.js against a
 * real frames index the module pressed from real thumbnails. No Media, no DB.
 *
 *   node test/live-dvr-frames-chrome.test.js
 */
const assert = require('assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const h = require('openvibe-shared/browser-harness');

if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) {
    console.log('live-dvr-frames-chrome: skipped (no Chrome)');
    process.exit(0);
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-dvr-frames-chrome-'));
process.env.DATA_DIR = tmp;
process.env.NODE_ENV = 'test';

const frames = require('../server/streaming/live-dvr-frames');
const sharp = require('sharp');

const root = path.join(__dirname, '..');
const playerSrc = fs.readFileSync(path.join(root, 'public/js/stream-player.js'), 'utf8');
function extract(name) {
    const m = new RegExp(`(?:async )?function ${name}\\(`, 'g').exec(playerSrc);
    assert.ok(m, `${name}() must exist in stream-player.js`);
    let i = m.index + m[0].length;
    for (let parens = 1; parens; i++) { if (playerSrc[i] === '(') parens++; else if (playerSrc[i] === ')') parens--; }
    i = playerSrc.indexOf('{', i);
    for (let depth = 0, j = i; ; j++) {
        if (playerSrc[j] === '{') depth++;
        else if (playerSrc[j] === '}' && --depth === 0) return playerSrc.slice(m.index, j + 1);
    }
}
const gapWords = /const _DVR_GAP_WORDS = \{[^}]*\};/.exec(playerSrc)[0];
const backoff = /const _DVR_FRAMES_BACKOFF = [^;]*;/.exec(playerSrc)[0];
const wanted = ['_dvrLiveEdge', '_dvrRecorded', '_dvrModel', '_dvrSpan', '_dvrObjectElapsedMs', '_dvrFramesCell', '_dvrPreloadFrames',
    '_dvrFrameImage', '_dvrAbsolutizeFrames', '_dvrPreviewPaint', '_dvrPreviewHide', '_dvrGapAt', '_dvrFmtTime', '_dvrFramesUrl',
    '_ensureOvTimeline', '_scheduleDvrFramesRetry', '_loadDvrFrames'];
const snippet = ['var dvrState = { active: true, duration: 900, seekable: true, hlsUrl: null, vodFile: null,',
    'earlier: [], activeAt: 0, playingPart: null, frames: null, ranges: null, gaps: [],',
    'framesPreloaded: new Set(), framesImages: new Map(), framesRetry: null, framesReadAt: 0, seeking: false,',
    'epoch: "chrome", streamId: 41, serverNow: 900, serverNowAt: Date.now() };',
    gapWords, backoff, ...wanted.map(extract),
    // As pollDVR does with live-info's frames_url (media-proxy/vods.js: absolute, the part's own index) for the part it plays.
    `dvrState.framesUrl = _dvrFramesUrl(location.origin + '/api/streams/41/dvr-frames/100', 100);
     _loadDvrFrames().then(() => { window.__framesReady = !!(dvrState.frames && dvrState.frames.status === 'ready'); },
        () => { window.__framesReady = false; });`,
    `const wrap = document.getElementById('dvr-progress-wrap');
     wrap.addEventListener('pointermove', (e) => {
        if (e.pointerType !== 'mouse' || dvrState.seeking) return;
        _dvrPreviewPaint(e.clientX);
     });
     wrap.addEventListener('mouseleave', () => { if (!dvrState.seeking) _dvrPreviewHide(); });
     wrap.addEventListener('touchstart', (e) => { if (e.touches[0]) _dvrPreviewPaint(e.touches[0].clientX); }, { passive: true });
     wrap.addEventListener('touchmove', (e) => { if (e.touches[0]) _dvrPreviewPaint(e.touches[0].clientX); }, { passive: true });
     wrap.addEventListener('touchend', () => _dvrPreviewHide());`].join('\n');

const page = `<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1">
<style>
body{margin:0;background:#0a0f1c}
#dvr-progress-wrap{position:relative;width:800px;margin:200px auto 0}
#dvr-progress-bar{position:relative;height:24px;background:#26344d}
.dvr-preview{position:absolute;left:0;bottom:calc(100% + 8px);width:168px;margin-left:-84px;background:#131c2e;border:1px solid #26344d}
.dvr-preview[hidden]{display:none}
.dvr-preview-thumb{height:94px;background-repeat:no-repeat}
.dvr-preview-thumb.is-empty{display:grid;place-items:center;color:#7386a3}
.dvr-preview.no-pic .dvr-preview-thumb{display:none}
.dvr-preview-t{padding:6px 10px 8px;font-size:.78rem;color:#e6edf7}
.dvr-preview-t b{display:block}
</style></head><body>
<video id="video-element" muted></video>
<div class="dvr-progress-wrap" id="dvr-progress-wrap">
<div class="dvr-preview" id="dvr-preview" hidden><div class="dvr-preview-thumb is-empty"></div><div class="dvr-preview-t"><b></b><span></span></div></div>
<div class="dvr-progress-bar" id="dvr-progress-bar"></div>
</div>
<script src="/shared/ov-timeline.js"></script>
<script src="/js/dvr-time.js"></script>
<script src="/t.js"></script>
</body></html>`;

const requested = [];
const answered = [];   // { path, status } of every picture request
const server = http.createServer((req, res) => {
    requested.push(req.url);
    const u = new URL(req.url, 'http://127.0.0.1');
    if (u.pathname === '/') { res.writeHead(200, { 'content-type': 'text/html' }); return res.end(page); }
    if (u.pathname === '/t.js') { res.writeHead(200, { 'content-type': 'application/javascript' }); return res.end(snippet); }
    if (u.pathname === '/shared/ov-timeline.js') {
        res.writeHead(200, { 'content-type': 'application/javascript' });
        return res.end(fs.readFileSync(path.join(root, 'node_modules/openvibe-shared/ov-timeline.js'), 'utf8'));
    }
    if (u.pathname === '/js/dvr-time.js') {
        res.writeHead(200, { 'content-type': 'application/javascript' });
        return res.end(fs.readFileSync(path.join(root, 'public/js/dvr-time.js'), 'utf8'));
    }
    if (u.pathname === '/api/streams/41/dvr-frames/100') {
        res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'public, max-age=10' });
        return res.end(JSON.stringify(frames.indexFor(41, 100)));
    }
    const m = /^\/api\/streams\/41\/dvr-frames\/100\/((?:sheet-\d+|t-\d+)\.jpg)$/.exec(u.pathname);
    if (m) {
        const abs = frames.framePath(41, 100, m[1]);
        answered.push({ path: u.pathname, status: abs ? 200 : 404 });
        if (!abs) { res.writeHead(404); return res.end('nope'); }
        res.writeHead(200, { 'content-type': 'image/jpeg', 'content-length': fs.statSync(abs).size });
        return fs.createReadStream(abs).pipe(res);
    }
    if (/\.jpg$/.test(u.pathname)) answered.push({ path: u.pathname, status: 404 });
    res.writeHead(404); res.end('nope');
});

const stateOf = () => `(() => { const prev = document.getElementById('dvr-preview');
    const thumb = prev.querySelector('.dvr-preview-thumb');
    return { hidden: prev.hidden, noPic: prev.classList.contains('no-pic'),
        background: thumb.style.backgroundImage,
        thumbDisplay: getComputedStyle(thumb).display,
        time: prev.querySelector('.dvr-preview-t b').textContent }; })()`;

// Wait in the page until a condition holds (or 5 s pass), then hand back the state.
const settled = (cond) => `new Promise((ok) => { const end = Date.now() + 5000;
    (function check() { const s = ${stateOf()}; if ((${cond})(s) || Date.now() > end) return ok(s); setTimeout(check, 20); })(); })`;
const ready = `new Promise((ok, fail) => { const end = Date.now() + 8000; (function check() {
    if (window.__framesReady === true) return ok();
    if (window.__framesReady === false || Date.now() > end) return fail(new Error('index fetch failed'));
    setTimeout(check, 20); })(); })`;
const SHEET = '/api/streams/41/dvr-frames/100/sheet-0.jpg';
const sheetPainted = `(s) => !s.noPic && s.background.includes('${SHEET}')`;

(async () => {
    // Thirteen real stills, 30 s apart: one 12-tile sheet plus one recent tile.
    const T0 = Date.now() - 10 * 60 * 1000;
    for (let i = 0; i < 13; i++) {
        const src = path.join(tmp, `still-${i}.jpg`);
        await sharp({ create: { width: 640, height: 360, channels: 3, background: { r: 20 + i * 12, g: 60, b: 120 } } })
            .jpeg({ quality: 80 }).toFile(src);
        await frames.noteThumbnail(41, src, { vodId: 100, partStartMs: T0, now: T0 + i * 30000 });
    }
    const idx = frames.indexFor(41, 100);
    assert.strictEqual(idx.frames.status, 'ready', 'fixtures press a sheet');
    assert.strictEqual(idx.frames.sheets.length, 1, 'twelve tiles press one sheet');
    assert.strictEqual(idx.frames.recent.length, 1, 'the thirteenth tile stays recent');

    await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
    const base = `http://127.0.0.1:${server.address().port}`;
    const browser = await h.launch({ tmpDir: tmp });
    try {
        // ── mouse hover at 1280 px ──
        const context = await browser.newContext();
        const p = await h.openPage(browser, context, { width: 1280, height: 800 });
        await p.goto(`${base}/`, { maxMs: 8000 });
        await p.evaluate(ready);
        const rect = await p.evaluate(`(() => { const b = document.getElementById('dvr-progress-bar').getBoundingClientRect();
            return { left: b.left, top: b.top, width: b.width, height: b.height }; })()`);
        // Bar moment 100 s in: the sheet tile at 90 s is near.
        await p.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: Math.round(rect.left + rect.width * (100 / 900)), y: Math.round(rect.top + 6) });
        let s = await p.evaluate(settled(sheetPainted));
        assert.strictEqual(s.hidden, false, 'a hover near a tile shows the preview');
        assert.strictEqual(s.noPic, false, `a hover near a tile is not picture-less (${JSON.stringify(s)}; pictures: ${JSON.stringify(answered)})`);
        assert.ok(s.background.includes(SHEET), `the preview paints the sheet from its picture route (${s.background})`);
        assert.ok(answered.some((a) => a.path === SHEET && a.status === 200),
            `the browser fetched ${SHEET} and it answered 200 (${JSON.stringify(answered)})`);
        assert.ok(!answered.some((a) => a.status !== 200), `no picture request missed (${JSON.stringify(answered)})`);
        // Bar moment 855 s in: the latest tile is 8 min behind, nothing is near.
        await p.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: Math.round(rect.left + rect.width * 0.95), y: Math.round(rect.top + 6) });
        s = await p.evaluate(settled(`(s) => s.noPic`));
        assert.strictEqual(s.hidden, false, 'with no picture near, the time still shows');
        assert.ok(s.time && s.time !== '0:00', 'the lonely time names the moment');
        assert.strictEqual(s.noPic, true, 'with no picture near, the box is not empty');
        assert.strictEqual(s.thumbDisplay, 'none', 'no empty thumb box beside the time');
        // Bar moment 365 s in: the index names the recent tile at 360 s, but it was
        // pressed into a sheet since (gone on disk): it fails to load, so the time
        // shows alone rather than an empty dark box.
        const recentTile = frames.indexFor(41, 100).frames.recent[0].url;
        fs.unlinkSync(frames.framePath(41, 100, path.basename(recentTile)));
        await p.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: Math.round(rect.left + rect.width * (365 / 900)), y: Math.round(rect.top + 6) });
        await p.evaluate(`new Promise((ok) => { const end = Date.now() + 5000; (function check() {
            if (dvrState.framesImages.get(location.origin + '${recentTile}') === 'failed' || Date.now() > end) return ok();
            setTimeout(check, 20); })(); })`);
        s = await p.evaluate(stateOf());
        assert.ok(answered.some((a) => a.path === recentTile && a.status === 404), `the gone tile was asked for and missed (${JSON.stringify(answered)})`);
        assert.strictEqual(s.hidden, false, 'with the picture missing, the time still shows');
        assert.strictEqual(s.noPic, true, `a picture that fails to load is no picture (${JSON.stringify(s)})`);
        assert.strictEqual(s.thumbDisplay, 'none', 'no empty thumb box for a picture that failed');
        await p.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 20, y: 20 });
        s = await p.evaluate(settled(`(s) => s.hidden`));
        assert.strictEqual(s.hidden, true, 'leaving the bar hides the preview');
        await p.close();

        // ── finger drag at 390 px ──
        const mctx = await browser.newContext();
        const m = await h.openPage(browser, mctx, { width: 390, height: 844 });
        await m.goto(`${base}/`, { maxMs: 8000 });
        await m.evaluate(ready);
        const mr = await m.evaluate(`(() => { const b = document.getElementById('dvr-progress-bar').getBoundingClientRect();
            return { left: b.left, top: b.top, width: b.width, height: b.height }; })()`);
        const tx = Math.round(mr.left + mr.width * (100 / 900)), ty = Math.round(mr.top + 6);
        await m.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: tx, y: ty, id: 1 }] });
        await m.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: tx + 30, y: ty, id: 1 }] });
        s = await m.evaluate(settled(sheetPainted));
        assert.strictEqual(s.hidden, false, 'a finger drag shows the preview');
        assert.ok(s.background.includes(SHEET), `the drag paints the sheet tile from its picture route (${s.background})`);
        await m.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
        s = await m.evaluate(settled(`(s) => s.hidden`));
        assert.strictEqual(s.hidden, true, 'lifting the finger hides the preview');
        await m.close();
        console.log('live-dvr-frames-chrome: mouse hover and finger drag paint the stills from their route, a missing one shows the time alone ok');
    } finally { await browser.close(); server.close(); fs.rmSync(tmp, { recursive: true, force: true }); }
})().catch((e) => { console.error(e); process.exit(1); });
