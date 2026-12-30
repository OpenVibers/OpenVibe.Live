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
 * With LIVE_SHARED_PLAYER on (test/helpers/shared-bar.js) the same index on the real channel page, the shared bar's
 * preview read by its own classes (.ovtl-preview, .ovtl-thumb): the sheet tile from its route, the time with no picture
 * where none is near, no picture for one that failed to load, and the same by finger at 390 px. Held to the same as
 * Live's: where there is no picture the time shows alone with no box (emptyPicture 'time'), a picture that loads after
 * the preview opened comes in without the pointer moving (repaintPreview), and no painted frame ever shows an empty
 * box (window.__emptyBoxes).
 *
 *   node test/live-dvr-frames-chrome.test.js      (OV_SHARED_PLAYER_MODES=off|on: one of the two)
 */
const assert = require('assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const h = require('openvibe-shared/browser-harness');
const SB = require('./helpers/shared-bar');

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

// With the switch on: the whole channel page with the real player and the shared row, the same index.
const onHtml = '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Frames</title>'
    + '<link rel="stylesheet" href="/shared/theme-loader.css"><link rel="stylesheet" href="/css/style.css"><link rel="stylesheet" href="/css/features/channel.css"></head><body>'
    + '<section id="page-channel" class="page active">' + fs.readFileSync(path.join(root, 'public/fragments/channel.html'), 'utf8') + '</section>'
    + '<script src="/shared/ov-timeline.js"></script><script src="/js/dvr-time.js"></script><script src="/js/stream-player.js"></script></body></html>';
const ON_FILES = { '/css/style.css': 'public/css/style.css', '/css/features/channel.css': 'public/css/features/channel.css', '/js/stream-player.js': 'public/js/stream-player.js' };
const START = Date.parse('2026-12-29T10:00:00Z');
async function setupOn(start) {
    document.getElementById('ch-live-area').style.display = 'block';
    document.querySelector('.video-placeholder').style.display = 'none';
    document.getElementById('video-container').classList.add('always-show-controls');
    playerType = 'webrtc';
    const c = document.createElement('canvas');
    c.width = 320; c.height = 180;
    c.getContext('2d').fillRect(0, 0, 320, 180);
    document.getElementById('video-element').srcObject = c.captureStream(5);
    window.__seeks = [];
    switchToDVR = (t) => { window.__seeks.push(t); };
    jumpToLive = () => { window.__seeks.push('live'); };
    Object.assign(dvrState, { active: true, isLive: true, seekable: true, duration: 900, hlsUrl: null, vodFile: '/v/100.mp4', vodId: 100, earlier: [], activeAt: 0,
        playingPart: null, frames: null, ranges: null, gaps: [], framesPreloaded: new Set(), framesImages: new Map(), framesRetry: null, framesReadAt: 0,
        epoch: 'chrome', streamId: 41, serverNow: 900, serverNowAt: Infinity, streamStartTime: start, _edgeTracker: null });
    dvrState.framesUrl = _dvrFramesUrl(location.origin + '/api/streams/41/dvr-frames/100', 100);
    await _loadDvrFrames();
    if (!(dvrState.frames && dvrState.frames.status === 'ready')) return false;
    return window.__sharedUp();
}
function stateOn() {
    const prev = document.querySelector('#video-overlay .ovtl-preview'), th = prev.querySelector('.ovtl-thumb');
    return { shown: prev.classList.contains('is-show'), empty: th.classList.contains('is-empty'), background: th.style.backgroundImage,
        time: prev.querySelector('.ovtl-preview-t b').textContent, text: prev.classList.contains('is-text'), box: getComputedStyle(th).display !== 'none' };
}
const onPage = SB.inPage + '\n' + [setupOn, stateOn].map((f) => `window.__${f.name} = ${f.toString()};`).join('\n');

const requested = [];
const answered = [];   // { path, status } of every picture request
const server = http.createServer((req, res) => {
    requested.push(req.url);
    const u = new URL(req.url, 'http://127.0.0.1');
    if (u.pathname === '/') { res.writeHead(200, { 'content-type': 'text/html' }); return res.end(page); }
    if (u.pathname === '/t.js') { res.writeHead(200, { 'content-type': 'application/javascript' }); return res.end(snippet); }
    if (u.pathname === '/on') { res.writeHead(200, { 'content-type': 'text/html' }); return res.end(onHtml); }
    if (ON_FILES[u.pathname]) { res.writeHead(200, { 'content-type': u.pathname.endsWith('.css') ? 'text/css' : 'application/javascript' }); return res.end(fs.readFileSync(path.join(root, ON_FILES[u.pathname]))); }
    const shared = u.pathname !== '/shared/ov-timeline.js' && SB.sharedFile(u.pathname);
    if (shared) { res.writeHead(200, { 'content-type': u.pathname.endsWith('.css') ? 'text/css' : 'application/javascript' }); return res.end(fs.readFileSync(shared)); }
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
    const recentTile = frames.indexFor(41, 100).frames.recent[0].url;
    const recentFile = frames.framePath(41, 100, path.basename(recentTile));
    const recentBytes = fs.readFileSync(recentFile);
    try {
      if (SB.modes().includes('off')) {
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
        fs.unlinkSync(recentFile);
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
        console.log('live-dvr-frames-chrome: switch off: mouse hover and finger drag paint the stills from their route, a missing one shows the time alone ok');
      }

        // ── The switch on: the shared bar's preview over the same index ──
        if (SB.modes().includes('on')) {
            if (!fs.existsSync(recentFile)) fs.writeFileSync(recentFile, recentBytes);
            answered.length = 0;
            const W = 'switch on';
            const until = async (pg, ok, what) => {
                let st;
                const end = Date.now() + 5000;
                while (Date.now() < end) { st = await pg.evaluate('window.__stateOn()'); if (ok(st)) return st; await new Promise((r) => setTimeout(r, 30)); }
                assert.fail(`${W}: ${what} (${JSON.stringify(st)}; pictures: ${JSON.stringify(answered)})`);
            };
            const open = async (width, height) => {
                const pg = await h.openPage(browser, await browser.newContext(), { width, height });
                await pg.goto(`${base}/on`, { maxMs: 8000 });
                await pg.evaluate(onPage);
                assert.ok(await pg.evaluate(`window.__setupOn(${START})`), `${W}, ${width}px: the index loaded and the shared bar is up`);
                return pg;
            };
            // mouse at 1280 px
            const p = await open(1280, 800);
            let b = await SB.settled(p);
            const at = (sec) => Math.round(SB.xAt(b, START + sec * 1000));
            const move = (x) => p.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y: Math.round(b.y) });
            // The sheet is first asked for by this hover: it comes in when it has loaded, with the pointer still.
            await move(at(100));
            let s = await until(p, (st) => st.shown && st.background.includes(SHEET), 'a hover near a tile paints the sheet from its picture route, once it loaded, without the pointer moving');
            assert.strictEqual(s.empty, false, `${W}: a picture, not the placeholder`);
            assert.ok(answered.some((a) => a.path === SHEET && a.status === 200), `${W}: the browser fetched ${SHEET} and it answered 200 (${JSON.stringify(answered)})`);
            await move(at(855));
            s = await until(p, (st) => st.shown && st.text && !st.box && !st.background, 'with no picture near, the time alone with no box');
            assert.ok(s.time, `${W}: the lonely time names the moment`);
            // The recent tile the index names was pressed into a sheet since (gone on disk): it fails to load, and from
            // then on that moment shows no picture (Live's own record of what loaded, through thumbAt).
            fs.unlinkSync(recentFile);
            await move(at(365));
            await p.evaluate(`new Promise((ok) => { const end = Date.now() + 5000; (function check() {
                if (dvrState.framesImages.get(location.origin + '${recentTile}') === 'failed' || Date.now() > end) return ok();
                setTimeout(check, 20); })(); })`);
            assert.ok(answered.some((a) => a.path === recentTile && a.status === 404), `${W}: the gone tile was asked for and missed (${JSON.stringify(answered)})`);
            // The pointer has not moved since: the preview drawn again says the time alone, with no box.
            s = await until(p, (st) => st.shown && st.text && !st.box && !st.background, 'a picture that failed to load is the time alone with no box, the pointer still');
            await move(at(100));
            await until(p, (st) => st.shown && st.background.includes(SHEET), 'and the sheet still shows where it is near');
            await p.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 5, y: 5 });
            await until(p, (st) => !st.shown, 'leaving the bar hides the preview');
            assert.strictEqual(await p.evaluate('window.__emptyBoxes()'), 0, `${W}, 1280px: no painted frame showed an empty picture box`);
            await p.close();

            // finger at 390 px
            const m = await open(390, 844);
            await m.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
            b = await SB.settled(m);
            const tx = Math.round(SB.xAt(b, START + 100 * 1000)), ty = Math.round(b.y);
            await m.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: tx, y: ty, id: 1 }] });
            await m.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: tx + 1, y: ty, id: 1 }] });
            await until(m, (st) => st.shown && st.background.includes(SHEET), 'a finger drag paints the sheet tile from its picture route');
            await m.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
            await until(m, (st) => !st.shown, 'lifting the finger hides the preview');
            assert.strictEqual(await m.evaluate('window.__emptyBoxes()'), 0, `${W}, 390px: no painted frame showed an empty picture box`);
            const errors = m.state.errors.filter((e) => !/favicon|404/.test(`${e.url || ''} ${e.text || ''}`)).map((e) => e.source + ': ' + e.text);
            assert.deepStrictEqual(errors, [], `${W}: no page errors`);
            await m.close();
            console.log('live-dvr-frames-chrome: switch on: the shared preview paints the stills from their route by mouse and finger, once loaded, and the time alone with no box where none is near or one failed ok');
        }
    } finally { await browser.close(); server.close(); fs.rmSync(tmp, { recursive: true, force: true }); }
})().catch((e) => { console.error(e); process.exit(1); });
