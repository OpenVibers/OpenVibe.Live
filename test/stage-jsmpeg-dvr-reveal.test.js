'use strict';
/**
 * A JSMPEG stream, rewound and back to live: the stage hears the rect live is drawn in (plan card 84 GAMES-01, the
 * review of #1831, 12-23).
 *
 * A JSMPEG stream reveals its canvas, never the <video> (stream-player.js _revealPlayerSurface), and the unrevealed
 * <video> is opacity 0, blurred and scaled 1.03 (channel.css .video-container #video-element without .is-revealed).
 * switchToDVR plays the recording in that <video>: the viewer saw no picture, and the stage measured a box 3% larger
 * than live's (1280x720 player, 640x480 stream: 146,0 989x720 against live's 160,0 960x720).
 *
 * 1. (no browser) The real switchToDVR / jumpToLive: on a JSMPEG stream the recording's <video> is revealed, and Go live
 *    takes the reveal back off; a WebRTC stream's revealed <video> is left as it was.
 * 2. (Chrome) The real channel.css, the real bot-embed.js listen() and switchToDVR / jumpToLive, a real recording: the
 *    canvas revealed and sized as JSMpeg sizes it, then rewound, then back to live. With no 2 s interval to correct it,
 *    each settles on the same rect as live (a surface measured while it eases in from scale(1.03) is measured again when
 *    its transition ends), and the recording is visible.
 *
 *   node test/stage-jsmpeg-dvr-reveal.test.js      (OV_SKIP_BROWSER=1, no Chrome or no ffmpeg: part 2 skipped)
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const vm = require('vm');
const { spawnSync } = require('child_process');

const root = path.join(__dirname, '..');
const src = fs.readFileSync(path.join(root, 'public', 'js', 'stream-player.js'), 'utf8');
function extract(name) {
    const m = new RegExp('(?:async )?function ' + name + '\\(').exec(src);
    assert.ok(m, name + '() must exist');
    let i = m.index + m[0].length;
    for (let parens = 1; parens; i++) { if (src[i] === '(') parens++; else if (src[i] === ')') parens--; }
    i = src.indexOf('{', i);
    for (let depth = 0; i < src.length; i++) {
        if (src[i] === '{') depth++;
        else if (src[i] === '}' && --depth === 0) return src.slice(m.index, i + 1);
    }
    throw new Error('unbalanced ' + name);
}
const DVR_FNS = ['switchToDVR', 'jumpToLive', '_playDvrFile', '_destroyDvrHls', '_dvrGave'].map(extract).join('\n');

// ── 1. The real switchToDVR / jumpToLive, in a fake page ──
function fakePage(type) {
    const classes = () => { const s = new Set(); return { set: s, add: (c) => s.add(c), remove: (c) => s.delete(c), contains: (c) => s.has(c) }; };
    const video = { style: { display: 'none' }, classList: classes(), srcObject: null, pause() {}, play: () => Promise.resolve(), removeAttribute() {}, addEventListener() {}, removeEventListener() {} };
    const canvas = { style: { display: 'block' }, classList: classes() };
    const els = { 'video-element': video, 'video-canvas': canvas, 'dvr-live-btn': null };
    const ctx = {
        console: { log() {}, warn() {} }, Date,
        document: { getElementById: (id) => els[id] || null },
        playerType: type, player: { pause() {}, play() {} }, streamRef: null,
        dvrState: { isLive: true, vodFile: '/rec.webm', hlsUrl: null },
        _dvrRecordingReady: () => true, _dvrArmLanding() {}, _dvrCancelLanding() {}, _dvrPartEnded() {}, updateDVRUI() {},
    };
    vm.createContext(ctx);
    vm.runInContext(DVR_FNS, ctx);
    return { ctx, video, canvas };
}
{
    const { ctx, video, canvas } = fakePage('jsmpeg');
    canvas.classList.add('is-revealed');   // _hidePlayerPlaceholder('canvas')
    vm.runInContext('switchToDVR(30)', ctx);
    assert.strictEqual(video.style.display, 'block');
    assert.strictEqual(canvas.style.display, 'none');
    assert.ok(video.classList.contains('is-revealed'), 'a JSMPEG stream rewound: the recording\'s <video> is revealed');
    vm.runInContext('jumpToLive()', ctx);
    assert.strictEqual(canvas.style.display, 'block');
    assert.ok(!video.classList.contains('is-revealed'), 'back to live: the <video> is not revealed, the canvas is the picture');
    assert.ok(canvas.classList.contains('is-revealed'), 'the canvas stays revealed');
    vm.runInContext('switchToDVR(10)', ctx);
    assert.ok(video.classList.contains('is-revealed'), 'a second rewind reveals it again');
}
{
    const { ctx, video } = fakePage('webrtc');
    video.classList.add('is-revealed');
    video.srcObject = { id: 'live' };
    vm.runInContext('switchToDVR(30); jumpToLive()', ctx);
    assert.ok(video.classList.contains('is-revealed'), 'a WebRTC stream\'s <video> stays revealed across a rewind and Go live');
}
console.log('  ✓ the real switchToDVR / jumpToLive reveal the recording on a JSMPEG stream, and take it back on Go live');

// ── 2. The same in Chrome, as the stage measures it ──
const h = require('openvibe-shared/browser-harness');
const skip = (why) => { console.log('stage-jsmpeg-dvr-reveal: part 2 skipped (' + why + ')'); process.exit(0); };
if (process.env.OV_SKIP_BROWSER === '1') skip('OV_SKIP_BROWSER=1');
if (!h.findChrome()) skip('no Chrome');
if (spawnSync('ffmpeg', ['-version'], { encoding: 'utf8' }).status !== 0) skip('no ffmpeg');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-stage-dvr-'));
const rec = path.join(tmp, 'rec.webm');
const made = spawnSync('ffmpeg', ['-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=size=640x480:rate=25', '-t', '3', '-c:v', 'libvpx', '-b:v', '300k', rec], { encoding: 'utf8' });
if (made.status !== 0) { fs.rmSync(tmp, { recursive: true, force: true }); skip('ffmpeg could not write VP8: ' + String(made.stderr).slice(0, 200)); }

const PAGE = `<!doctype html><html><head><meta charset="utf-8"><link rel="stylesheet" href="/channel.css">
<style>body{margin:0}#page-channel .video-container{width:1280px;height:720px;position:relative;aspect-ratio:auto;max-height:none}
#video-canvas,#video-element{position:absolute;inset:0}</style></head>
<body><section id="page-channel" class="page active ch-is-live"><div class="stream-layout"><div class="stream-main">
<div class="video-container" id="video-container"><canvas id="video-canvas"></canvas><video id="video-element" autoplay playsinline muted></video></div>
</div></div></section>
<script>var module;</script><script src="/bot-embed.js"></script>
<script>
var playerType = 'jsmpeg', player = { pause() {}, play() {} }, streamRef = null;
var dvrState = { isLive: true, vodFile: '/rec.webm', hlsUrl: null };
function _dvrRecordingReady() { return true; } function _dvrArmLanding() {} function _dvrCancelLanding() {} function _dvrPartEnded() {} function updateDVRUI() {}
${DVR_FNS.replace(/<\/script/gi, '<\\/script')}
window.__heard = [];
const box = document.getElementById('video-container');
const frame = { contentWindow: { postMessage: (m) => window.__heard.push(JSON.parse(JSON.stringify(m))) },
    getBoundingClientRect: () => box.getBoundingClientRect(), addEventListener() {}, removeEventListener() {} };
// The page's window, without the 2 s interval: only the listener's own events may correct a measurement.
const win = { document, navigator, MutationObserver, getComputedStyle: (el) => getComputedStyle(el),
    addEventListener: (...a) => window.addEventListener(...a), removeEventListener: (...a) => window.removeEventListener(...a),
    requestAnimationFrame: (f) => requestAnimationFrame(f), cancelAnimationFrame: (n) => cancelAnimationFrame(n),
    setInterval: () => 0, clearInterval() {} };
window.__stop = BotEmbed.listen({ frame, win, botEmbed: { enabled: true, robot_id: 'rob_sim123', url: 'https://openvibe.bot/panel/rob_sim123/embed' },
    requestTicket: async () => ({}), video: () => document.querySelector('#video-container video'), canvas: () => document.getElementById('video-canvas') });
window.__last = () => { const s = window.__heard.filter((m) => m.type === 'ov-bot-video').pop(); return s ? JSON.stringify({ w: s.width, h: s.height, rect: s.rect || null }) : null; };
</script></body></html>`;
const files = {
    '/channel.css': [path.join(root, 'public', 'css', 'features', 'channel.css'), 'text/css'],
    '/bot-embed.js': [path.join(root, 'public', 'js', 'bot-embed.js'), 'text/javascript'],
};
const server = http.createServer((req, res) => {
    const p = req.url.split('?')[0];
    if (p === '/') { res.setHeader('content-type', 'text/html'); return res.end(PAGE); }
    if (p === '/rec.webm') { res.setHeader('content-type', 'video/webm'); return res.end(fs.readFileSync(rec)); }
    const f = files[p];
    if (!f) { res.statusCode = 404; return res.end(); }
    res.setHeader('content-type', f[1]);
    res.end(fs.readFileSync(f[0]));
});

(async () => {
    await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
    let browser;
    try {
        browser = await h.launch({ tmpDir: tmp, args: ['--autoplay-policy=no-user-gesture-required'] });
        const context = await browser.newContext();
        const pg = await h.openPage(browser, context, { width: 1400, height: 900 });
        await pg.goto('http://127.0.0.1:' + server.address().port + '/', { maxMs: 8000 });
        const LIVE = JSON.stringify({ w: 640, h: 480, rect: { x: 160, y: 0, w: 960, h: 720 } });   // 4:3 in 16:9, contain
        const heardLive = (what) => h.eventually(async () => assert.strictEqual(await pg.evaluate('window.__last()'), LIVE, what), { timeout: 6000 });

        const frameDone = () => pg.evaluate('new Promise((ok) => requestAnimationFrame(() => requestAnimationFrame(ok)))');
        const settled = (id) => h.eventually(async () => assert.strictEqual(await pg.evaluate(`getComputedStyle(document.getElementById('${id}')).transform`), 'none', id + ' has eased in'), { timeout: 6000 });

        // startJSMPEG shows the canvas; when its source opens it is revealed, and the decoder sizes it (JSMpeg's resize).
        await pg.evaluate(`document.getElementById('video-canvas').style.display = 'block'`);
        await frameDone();
        const easing = await pg.evaluate(`(() => { const c = document.getElementById('video-canvas'); c.classList.add('is-revealed');
            c.width = 640; c.height = 480; return getComputedStyle(c).transform; })()`);
        assert.notStrictEqual(easing, 'none', 'the canvas eases in from scale(1.03) (channel.css), so it is first measured scaled');
        await settled('video-canvas');
        await heardLive('live on the canvas: the rect it is drawn in, once it has settled');

        await pg.evaluate('switchToDVR(1)');
        await h.eventually(async () => assert.deepStrictEqual(await pg.evaluate(`(() => { const v = document.getElementById('video-element');
            return { op: getComputedStyle(v).opacity, w: v.videoWidth }; })()`), { op: '1', w: 640 }, 'the recording is seen, not drawn at opacity 0'), { timeout: 6000 });
        await settled('video-element');
        await heardLive('rewound: the recording gives the stage the same rect as live');

        await pg.evaluate('jumpToLive()');
        await heardLive('Go live: the canvas again, the same rect');
        assert.strictEqual(await pg.evaluate(`document.getElementById('video-element').classList.contains('is-revealed')`), false);
        assert.deepStrictEqual(pg.state.errors.filter((e) => !/favicon/.test(e.url || '')).map((e) => e.text), [], 'no page errors');
        await context.dispose();
    } finally {
        if (browser) await browser.close();
        server.closeAllConnections(); server.close();
        fs.rmSync(tmp, { recursive: true, force: true });
    }
    console.log('  ✓ in Chrome: live on the canvas, rewound and back give the stage one rect (160,0 960x720), and the recording is seen');
})().catch((e) => { console.error(e); process.exit(1); });
