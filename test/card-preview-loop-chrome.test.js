'use strict';
// A real looping preview in headless Chromium: looping fires seeking/seeked while resetting currentTime to 0,
// and must still count the remaining tail of each loop (not just the timeupdates after the seek).
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const h = require('openvibe-shared/browser-harness');

if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) {
    console.log('card-preview-loop-chrome: skipped (no Chrome)');
    process.exit(0);
}
const root = path.join(__dirname, '..');
const LOOP_WEBM = Buffer.from('GkXfo59ChoEBQveBAULygQRC84EIQoKEd2VibUKHgQJChYECGFOAZwEAAAAAAANQEU2bdLpNu4tTq4QVSalmU6yBoU27i1OrhBZUrmtTrIHYTbuMU6uEElTDZ1OsggEeTbuMU6uEHFO7a1OsggM67AEAAAAAAABZAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAVSalmsirXsYMPQkBNgI1MYXZmNjAuMTYuMTAwV0GNTGF2ZjYwLjE2LjEwMESJiECXcAAAAAAAFlSua8GuAQAAAAAAADjXgQFzxYjUJ/f8W7TQxZyBACK1nIN1bmSIgQCGhVZfVlA4g4EBI+ODhAX14QDgibCBQLqBJJqBAhJUw2f8c3OgY8CAZ8iaRaOHRU5DT0RFUkSHjUxhdmY2MC4xNi4xMDBzc9ZjwItjxYjUJ/f8W7TQxWfIoUWjh0VOQ09ERVJEh5RMYXZjNjAuMzEuMTAyIGxpYnZweGfIoUWjiERVUkFUSU9ORIeTMDA6MDA6MDEuNTAwMDAwMDAwAB9DtnVBleeBAKPBgQAAgFADAJ0BKkAAJAAARwiFhYiFhIgCAgJ1qgP4AgcI1WeZjzfSAP7/TRL//FhX8WFfxYV/8WFf/PzO7cX85gCjloEAZADRAQABEBAAGAAYWC/0AAiMAACjloEAyADRAQABEBAAGAAYWC/0AAiMAACjloEBLADRAQABEBAAGAAYWC/0AAiMAACjloEBkADRAQABEBAAGAAYWC/0AAiMAACjloEB9ADRAQABEBAAGAAYWC/0AAiMAACjloECWADRAQABEBAAGAAYWC/0AAiMAACjlYECvACxAQABEBAUYABhYL/QACIwAKOWgQMgANEBAAEQEAAYABhYL/QACIwAAKOWgQOEANEBAAEQEAAYABhYL/QACIwAAKOWgQPoANEBAAEQEAAYABhYL/QACIwAAKOWgQRMANEBAAEQEAAYABhYL/QACIwAAKOWgQSwANEBAAEQEAAYABhYL/QACIwAAKOWgQUUANEBAAEQEAAYABhYL/QACIwAAKOWgQV4ANEBAAEQEAAYABhYL/QACIwAABxTu2uRu4+zgQC3iveBAfGCAZ/wgQM=', 'base64');
const html = `<!doctype html><html><head><meta charset="utf-8"><style>.stream-card-thumb{display:block;width:320px;height:180px;position:relative}.stream-card-thumb video{width:100%;height:100%}</style></head>
<body><a class="stream-card" id="card" href="#" data-preview="/loop.webm" data-preview-webm="/loop.webm" data-ov-view="media:vod:7" data-ov-view-site="live"><span class="stream-card-thumb"><img alt=""></span></a>
<script>
window.__ticks = []; window.__calls = [];
window.OpenVibeViews = { preview(ref, of) { window.__calls.push([ref, of]); return { tick(s) { window.__ticks.push(s); }, stop() {} }; } };
</script>
<script src="/card-preview.js"></script>
<script>window.cardPreview.start(document.getElementById('card'));</script>
</body></html>`;

const server = http.createServer((req, res) => {
    const p = req.url.split('?')[0];
    if (p === '/card-preview.js') { res.writeHead(200, { 'content-type': 'application/javascript' }); return res.end(fs.readFileSync(path.join(root, 'public/js/card-preview.js'))); }
    if (p === '/loop.webm') { res.writeHead(200, { 'content-type': 'video/webm', 'content-length': LOOP_WEBM.length }); return res.end(LOOP_WEBM); }
    res.writeHead(200, { 'content-type': 'text/html' }); res.end(html);
});

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
    await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
    const browser = await h.launch({ tmpDir: fs.mkdtempSync(path.join(os.tmpdir(), 'ovcploop-')) });
    try {
        const p = await h.openPage(browser, await browser.newContext(), { width: 1280, height: 800 });
        await p.goto(`http://127.0.0.1:${server.address().port}/`, { maxMs: 8000 });
        const state = () => p.evaluate(`(() => { const v = document.querySelector('.card-preview'); if (!v) return null; return { t: v.currentTime, d: v.duration, paused: v.paused, loop: v.loop }; })()`);
        const until = async (fn, ms = 10000) => { const end = Date.now() + ms; let v; while (Date.now() < end) { v = await fn(); if (v) return v; await wait(40); } return v; };
        const started = await until(async () => { const s = await state(); return s && s.d && Number.isFinite(s.d) && s.t > 0 ? s : null; });
        assert.ok(started, 'the preview video starts playing');
        assert.ok(started.loop === true, 'the preview video loops');
        const duration = started.d;
        assert.ok(duration > 1.2 && duration < 1.8, `the fixture is about 1.5 s (${duration})`);
        // Count real loop wraps by listening for the element's seeked events fired by Chromium's loop.
        await p.evaluate(`(() => { const v = document.querySelector('.card-preview'); window.__loops = 0; v.addEventListener('seeked', () => { window.__loops++; }); })()`);
        const done = await until(async () => { const n = await p.evaluate('window.__loops || 0'); return n >= 2 ? n : null; }, 10000);
        assert.ok(done >= 2, 'real Chromium looped at least twice');
        const after = await p.evaluate(`(() => { const a = window.__ticks.reduce((x, y) => x + y, 0); document.getElementById('card').dispatchEvent(new Event('x')); return { sum: a, loops: window.__loops, calls: window.__calls.length }; })()`);
        const s = await state();
        const expected = after.loops * duration + (s ? s.t : 0);
        assert.strictEqual(after.calls, 1, 'one preview view opened');
        // The ambiguous tail before each loop's seek reset is omitted, so each loop may lose up to one timeupdate gap.
        assert.ok(after.sum >= expected - 0.35 * after.loops - 0.12, `real loops keep counting playback: ${after.sum.toFixed(3)} s vs expected ~${expected.toFixed(3)} s`);
        assert.ok(after.sum <= expected + 0.12, `no extra time is counted: ${after.sum.toFixed(3)} s vs expected ~${expected.toFixed(3)} s`);
        // An explicit seek to zero while still playing is not a loop and must credit no unplayed tail.
        const pressedSeek = await p.evaluate(`(async () => {
            const v = document.querySelector('.card-preview');
            await new Promise((r) => { const chk = () => { if (v.currentTime > v.duration - 0.6 && v.currentTime < v.duration - 0.4) r(); else requestAnimationFrame(chk); }; chk(); });
            await new Promise((r) => setTimeout(r, 160));
            const before = window.__ticks.reduce((a, b) => a + b, 0);
            v.currentTime = 0;
            await new Promise((r) => setTimeout(r, 60));
            return { before, sum: window.__ticks.reduce((a, b) => a + b, 0) };
        })()`);
        assert.ok(pressedSeek.sum - pressedSeek.before < 0.18, `an explicit seek to zero while playing credits no unplayed tail (${(pressedSeek.sum - pressedSeek.before).toFixed(3)} s)`);
        // An explicit seek from near the end to exactly zero after pausing is not a loop either.
        const seekBefore = await until(async () => {
            const cur = await state();
            return cur && cur.t > cur.d - 0.25 && cur.t < cur.d - 0.02 ? cur : null;
        }, 6000);
        assert.ok(seekBefore, 'the preview is near the end before the seek');
        const seeked = await p.evaluate(`(async () => {
            const v = document.querySelector('.card-preview');
            v.pause();
            const before = window.__ticks.reduce((a, b) => a + b, 0);
            v.currentTime = 0;
            await new Promise((r) => setTimeout(r, 250));
            return { before, sum: window.__ticks.reduce((a, b) => a + b, 0), t: v.currentTime };
        })()`);
        assert.ok(seeked.sum <= seeked.before + 0.03, `an explicit near-end seek to exactly zero credits no unplayed tail (${seeked.sum.toFixed(3)} vs ${seeked.before.toFixed(3)})`);
        await p.evaluate('window.cardPreview.stop()');
        console.log(`card-preview-loop-chrome: ${after.loops} real loops in Chromium counted ${after.sum.toFixed(3)} s (expected ~${expected.toFixed(3)} s), exact-zero seek credits no tail`);
    } finally {
        await browser.close().catch(() => {});
        server.close();
    }
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
