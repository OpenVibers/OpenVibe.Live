'use strict';
// The studio's preview keeps moving (12-15, the owner, live on a phone: "it was frozen on this frame even though I was
// still live … shortly after I go live … Flip Camera fixes it or if I switch apps"). His phone's report: the camera track
// live, unmuted and counting frames while the preview stood still. In real Chrome with a fake camera:
//   - a preview that draws no new frame for 3 s while the camera still delivers them is attached again to the stream's
//     camera (what a flip does), and then moves; it is reported as preview-stalled;
//   - a preview that moves is left alone; at most three repairs a minute.
//   node test/studio-preview-watch-chrome.test.js
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const h = require('openvibe-shared/browser-harness');
const { gotoReady, localChromeArgs } = require('./helpers/chrome-ready');

if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) { console.log('studio-preview-watch-chrome: skipped (no Chrome)'); process.exit(0); }
const root = path.join(__dirname, '..');
const page = `<!doctype html><html><head><meta charset="utf-8"></head><body><video id="bc-video-preview" autoplay playsinline muted style="width:320px"></video>
<script>window.diags = []; function _bcCamDiag(ss, ev, d) { window.diags.push(ev); }</script><script src="/broadcast-state.js"></script></body></html>`;
const server = http.createServer((req, res) => {
    if (req.url === '/broadcast-state.js') { res.writeHead(200, { 'content-type': 'application/javascript' }); return res.end(fs.readFileSync(path.join(root, 'public/js/broadcast-state.js'))); }
    res.writeHead(200, { 'content-type': 'text/html' }); res.end(page);
});
(async () => {
    await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-pv-watch-'));
    const browser = await h.launch({ tmpDir: tmp, args: [...localChromeArgs, '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--autoplay-policy=no-user-gesture-required'] });
    try {
        const context = await browser.newContext();
        const p = await h.openPage(browser, context, { width: 390, height: 844 });
        await gotoReady(p, `http://127.0.0.1:${server.address().port}/`, { timeout: 5000 });
        const got = JSON.parse(await p.evaluate(`(async () => {
            // Paint real camera frames before each sample; only the watchdog's
            // existing injectable clock advances by synthetic whole seconds.
            const frame = v => new Promise((resolve, reject) => {
                const id = v.requestVideoFrameCallback(() => { clearTimeout(deadline); resolve(); });
                const deadline = setTimeout(() => {
                    v.cancelVideoFrameCallback(id);
                    reject(new Error('fake camera did not paint a frame'));
                }, 2500);
            });
            const stream = await navigator.mediaDevices.getUserMedia({ video: true });
            const ss = { localStream: stream, streamData: { id: 1 } };
            const v = document.getElementById('bc-video-preview');
            // Frozen: the preview shows a copy of the camera that stopped; the stream's own camera goes on.
            const copy = stream.getVideoTracks()[0].clone();
            const source = document.createElement('video');
            source.muted = true; source.width = 40; source.height = 30; source.srcObject = stream;
            document.body.append(source);
            v.srcObject = new MediaStream([copy]); await Promise.all([source.play(), v.play()]);
            await frame(v); copy.stop();
            const w = {}; const seen = [];
            let now = Date.now();
            for (let i = 0; i < 7; i++) {
                await frame(source); // native camera still delivers frames while its clone is frozen
                seen.push(_bcPreviewWatch(v, ss, w, now));
                now += 1000;
                if (seen[seen.length - 1] === 'fixed') break;
            }
            const a = v.getVideoPlaybackQuality().totalVideoFrames;
            await frame(v);
            const b = v.getVideoPlaybackQuality().totalVideoFrames;
            const after = [];
            for (let i = 0; i < 4; i++) {
                after.push(_bcPreviewWatch(v, ss, w, now));
                now += 1000;
                await frame(v);
            }
            const diags = window.diags.slice();
            // The cap: a preview that never moves is attached again at most three times a minute.
            const cam = { readyState: 'live', enabled: true, muted: false }; const stuck = { localStream: { getVideoTracks: () => [cam] }, streamData: { id: 1 } }; const w2 = {}; let fixes = 0; let t = Date.now();
            const fake = { paused: false, srcObject: stream, style: {}, getVideoPlaybackQuality: () => ({ totalVideoFrames: 5 }), play: () => Promise.resolve() };
            for (let i = 0; i < 60; i++) { if (_bcPreviewWatch(fake, stuck, w2, t) === 'fixed') fixes++; t += 1000; }
            return JSON.stringify({ seen, moved: b > a, same: v.srcObject === stream, after, diags, fixes });
        })()`));
        assert.ok(got.seen.includes('fixed'), `a frozen preview is attached again: ${got.seen.join(',')}`);
        assert.ok(got.seen.indexOf('fixed') >= 3, `after 3 s of no new frames, not at once: ${got.seen.join(',')}`);
        assert.ok(got.same, "to the stream's own camera");
        assert.ok(got.moved, 'and it moves again');
        assert.ok(!got.after.includes('fixed'), `a moving preview is left alone: ${got.after.join(',')}`);
        assert.deepStrictEqual(got.diags, ['preview-stalled'], 'reported once');
        assert.strictEqual(got.fixes, 3, 'at most three repairs a minute');
        console.log('studio-preview-watch-chrome: a frozen preview is attached again after 3 s and moves; a moving one is left alone');
    } finally { await browser.close(); server.close(); fs.rmSync(tmp, { recursive: true, force: true }); }
})().catch((e) => { console.error(e); process.exit(1); });
