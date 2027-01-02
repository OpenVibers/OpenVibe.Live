'use strict';
// The one shared card preview with Live's cards, in headless Chrome at 1280 px (mouse) and 390 px (a finger):
// openvibe-shared ov-card-preview.js plays what public/js/card-preview-live.js writes (ask 57). One at a time, in the
// card's picture under its badges; the picture back at the end; a live card's playlist fetched with Live's hls.js;
// nothing plays with Motion off or Data Saver; a real looping preview counts its played seconds as a preview view.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const h = require('openvibe-shared/browser-harness');

if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) {
    console.log('card-preview-live-chrome: skipped (no Chrome)');
    process.exit(0);
}
const root = path.join(__dirname, '..');
const shared = require('openvibe-shared/files').dir;
const LOOP_WEBM = Buffer.from('GkXfo59ChoEBQveBAULygQRC84EIQoKEd2VibUKHgQJChYECGFOAZwEAAAAAAANQEU2bdLpNu4tTq4QVSalmU6yBoU27i1OrhBZUrmtTrIHYTbuMU6uEElTDZ1OsggEeTbuMU6uEHFO7a1OsggM67AEAAAAAAABZAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAVSalmsirXsYMPQkBNgI1MYXZmNjAuMTYuMTAwV0GNTGF2ZjYwLjE2LjEwMESJiECXcAAAAAAAFlSua8GuAQAAAAAAADjXgQFzxYjUJ/f8W7TQxZyBACK1nIN1bmSIgQCGhVZfVlA4g4EBI+ODhAX14QDgibCBQLqBJJqBAhJUw2f8c3OgY8CAZ8iaRaOHRU5DT0RFUkSHjUxhdmY2MC4xNi4xMDBzc9ZjwItjxYjUJ/f8W7TQxWfIoUWjh0VOQ09ERVJEh5RMYXZjNjAuMzEuMTAyIGxpYnZweGfIoUWjiERVUkFUSU9ORIeTMDA6MDA6MDEuNTAwMDAwMDAwAB9DtnVBleeBAKPBgQAAgFADAJ0BKkAAJAAARwiFhYiFhIgCAgJ1qgP4AgcI1WeZjzfSAP7/TRL//FhX8WFfxYV/8WFf/PzO7cX85gCjloEAZADRAQABEBAAGAAYWC/0AAiMAACjloEAyADRAQABEBAAGAAYWC/0AAiMAACjloEBLADRAQABEBAAGAAYWC/0AAiMAACjloEBkADRAQABEBAAGAAYWC/0AAiMAACjloEB9ADRAQABEBAAGAAYWC/0AAiMAACjloECWADRAQABEBAAGAAYWC/0AAiMAACjlYECvACxAQABEBAUYABhYL/QACIwAKOWgQMgANEBAAEQEAAYABhYL/QACIwAAKOWgQOEANEBAAEQEAAYABhYL/QACIwAAKOWgQPoANEBAAEQEAAYABhYL/QACIwAAKOWgQRMANEBAAEQEAAYABhYL/QACIwAAKOWgQSwANEBAAEQEAAYABhYL/QACIwAAKOWgQUUANEBAAEQEAAYABhYL/QACIwAAKOWgQV4ANEBAAEQEAAYABhYL/QACIwAABxTu2uRu4+zgQC3iveBAfGCAZ/wgQM=', 'base64');
const html = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<style>body{margin:0;font:14px sans-serif}.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(300px,1fr));gap:12px;padding:16px}
.stream-card{display:block;color:inherit;text-decoration:none}.stream-card-thumb{position:relative;aspect-ratio:16/9;overflow:hidden;display:flex}
.stream-card-thumb img{position:absolute;inset:0;width:100%;height:100%;object-fit:cover}.stream-card-duration{position:absolute;right:6px;bottom:6px;z-index:2}</style></head>
<body><div class="grid" id="grid"></div>
<script src="/js/card-preview-live.js"></script>
<script>
window.__calls = []; window.__ticks = []; window.__stops = 0;
window.OpenVibeViews = { preview(ref, of) { __calls.push([ref, of]); return { tick(s) { __ticks.push(s); }, stop() { __stops++; } }; } };
const card = (id, row) => '<a class="stream-card" id="' + id + '" href="#open-' + id + '" data-ov-view="media:vod:' + id + '" data-ov-view-site="live"' + previewAttrs(row)
    + '><div class="stream-card-thumb" data-ov-preview-box><img alt="" src="/pic.svg"><span class="stream-card-duration">0:06</span></div><div class="stream-card-info">Card ' + id + '</div></a>';
document.getElementById('grid').innerHTML = card('l', { preview_url: '/live/dvr.m3u8' }) + card('a', { preview_url: '/a.webm', preview_webm_url: '/a.webm' }) + card('b', { preview_url: '/b.webm' });
</script>
<script src="/shared/ov-card-preview.js"></script>
</body></html>`;

const asked = [];
const server = http.createServer((req, res) => {
    const p = req.url.split('?')[0];
    asked.push(p);
    const send = (type, body) => { res.writeHead(200, { 'content-type': type, 'content-length': body.length }); res.end(body); };
    if (p === '/js/card-preview-live.js') return send('application/javascript', fs.readFileSync(path.join(root, 'public/js/card-preview-live.js')));
    if (p === '/js/vendor/hls-1.7.4.min.js') return send('application/javascript', fs.readFileSync(path.join(root, 'public/js/vendor/hls-1.7.4.min.js')));
    if (p === '/shared/ov-card-preview.js' || p === '/shared/ov-card-preview.css') return send(p.endsWith('.js') ? 'application/javascript' : 'text/css', fs.readFileSync(path.join(shared, path.basename(p))));
    if (p === '/a.webm' || p === '/b.webm') return send('video/webm', LOOP_WEBM);
    if (p === '/pic.svg') return send('image/svg+xml', Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="16" height="9"><rect width="16" height="9" fill="#468"/></svg>'));
    if (p === '/') return send('text/html', Buffer.from(html));
    res.writeHead(404); res.end();   // the live playlist is not there: the live card keeps its picture
});
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 8000) => { const end = Date.now() + ms; let v; while (Date.now() < end) { v = await fn(); if (v) return v; await wait(40); } return v; };
const STATE = `(() => {
    const vids = [...document.querySelectorAll('video')];
    const of = (id) => { const c = document.getElementById(id), v = c.querySelector('video'); return v ? { t: v.currentTime, d: v.duration, paused: v.paused, loop: v.loop, on: v.classList.contains('is-on'),
        afterImg: !!(v.previousElementSibling && v.previousElementSibling.tagName === 'IMG'), badgeAfter: !!(v.nextElementSibling && v.nextElementSibling.classList.contains('stream-card-duration')),
        inThumb: v.parentElement.classList.contains('stream-card-thumb') } : null; };
    return { videos: vids.length, playing: vids.filter((v) => !v.paused).length, l: of('l'), a: of('a'), b: of('b'), calls: __calls.length, stops: __stops,
        sum: __ticks.reduce((x, y) => x + y, 0), hash: location.hash, img: !!document.querySelector('#a img'), hls: window.OVCardPreview.hlsSrc };
})()`;

(async () => {
    await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
    const url = `http://127.0.0.1:${server.address().port}/`;
    const browser = await h.launch({ tmpDir: fs.mkdtempSync(path.join(os.tmpdir(), 'ovcplive-')) });
    try {
        // ── 1280 px, a mouse ──
        {
            const p = await h.openPage(browser, await browser.newContext(), { width: 1280, height: 800 });
            // A browser without HLS of its own (Chrome before 141, Firefox): the shared preview needs Live's hls.js.
            await p.send('Page.addScriptToEvaluateOnNewDocument', { source: "const o = HTMLMediaElement.prototype.canPlayType; HTMLMediaElement.prototype.canPlayType = function (t) { return /mpegurl/i.test(String(t)) ? '' : o.call(this, t); };" });
            await p.goto(url, { maxMs: 8000 });
            const st = () => p.evaluate(STATE);
            const centre = async (id) => p.evaluate(`(() => { const r = document.querySelector('#${id} .stream-card-thumb').getBoundingClientRect(); return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) }; })()`);
            const move = async (pt) => p.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: pt.x, y: pt.y });
            // A live card on screen plays nothing by itself (the owner, 2027-01-01: the thumbnail, and the live picture for
            // somebody who points at it): no playlist and no hls.js until then.
            await new Promise((r) => setTimeout(r, 1500));
            assert.ok(!asked.includes('/live/dvr.m3u8') && !asked.includes('/js/vendor/hls-1.7.4.min.js'), `the live card waits for a hand (${asked.join(' ')})`);
            // Pointed at, it asks for its playlist with Live's hls.js; the playlist does not come, so it keeps its picture.
            await move(await centre('l'));
            assert.ok(await until(() => asked.includes('/live/dvr.m3u8')), `the live card asked for its DVR playlist (${asked.join(' ')})`);
            assert.ok(asked.includes('/js/vendor/hls-1.7.4.min.js'), 'with Live\'s hls.js');
            let s = await until(async () => { const x = await st(); return !x.l ? x : null; });
            assert.ok(s && !s.l && s.hls === '/js/vendor/hls-1.7.4.min.js', `a live preview that did not come leaves the picture: ${JSON.stringify(s)}`);
            // A mouse resting on a recording plays it in its picture, right after the image, under the badges.
            await move(await centre('a'));
            s = await until(async () => { const x = await st(); return x.a && x.a.on && x.a.t > 0 && x.a.d > 0 ? x : null; });
            assert.ok(s, 'the preview plays on the card');
            assert.ok(s.a.inThumb && s.a.afterImg && s.a.badgeAfter && s.a.loop, `in the picture, after the image, under the badge, looping: ${JSON.stringify(s.a)}`);
            assert.strictEqual(s.videos, 1, 'one at a time');
            // Real loops count their played seconds (the loop's own seek leaves out at most one timeupdate's tail each).
            const dur = s.a.d;
            await p.evaluate("window.__loops = 0; document.querySelector('#a video').addEventListener('seeked', () => window.__loops++)");
            const start = s.sum;
            assert.ok(await until(async () => (await p.evaluate('window.__loops')) >= 2, 8000), 'Chrome looped twice');
            const loops = await p.evaluate('window.__loops');
            s = await st();
            const played = s.sum - start;
            assert.strictEqual(s.calls, 1, 'one preview view');
            assert.ok(played > loops * dur - 0.4 * loops - 0.5 && s.sum <= (loops + 1) * dur + 0.2, `played seconds counted: ${s.sum.toFixed(2)} s over ${loops} loops of ${dur} s (${played.toFixed(2)} s since the loops were counted)`);
            // Moving to the next card: the first one has its picture back, the next one plays.
            await move(await centre('b'));
            s = await until(async () => { const x = await st(); return !x.a && x.b && x.b.on ? x : null; });
            assert.ok(s && s.img && s.videos === 1 && s.stops === 1 && s.calls === 2, `one at a time, the picture back: ${JSON.stringify(s)}`);
            await move({ x: 4, y: 4 });
            s = await until(async () => { const x = await st(); return x.videos === 0 ? x : null; });
            assert.ok(s && s.stops === 2, 'leaving ends it and its view');
            // Motion Off, then Data Saver: a hover shows a still at most; nothing plays and no view is counted.
            for (const [name, value] of [['data-ov-motion', 'off'], ['data-ov-data', 'saver']]) {
                await p.evaluate(`document.documentElement.setAttribute('${name}', '${value}')`);
                await move(await centre('a'));
                await wait(900);
                s = await st();
                assert.ok(s.playing === 0 && s.calls === 2, `${name}=${value}: nothing plays: ${JSON.stringify(s)}`);
                await move({ x: 4, y: 4 });
                await until(async () => (await st()).videos === 0);
                await p.evaluate(`document.documentElement.removeAttribute('${name}')`);
            }
            await p.close();
        }
        // ── 390 px, a finger ──
        {
            const p = await h.openPage(browser, await browser.newContext(), { width: 390, height: 844 });
            await p.goto(url, { maxMs: 8000 });
            const st = () => p.evaluate(STATE);
            const pt = await p.evaluate("(() => { const t = document.querySelector('#a .stream-card-thumb'); t.scrollIntoView({ block: 'center' }); const r = t.getBoundingClientRect(); return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) }; })()");
            const scroll = await p.evaluate('document.documentElement.scrollWidth <= innerWidth');
            assert.ok(scroll, 'no sideways scroll at 390 px');
            await wait(300);
            await p.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: pt.x, y: pt.y }] });
            let s = await until(async () => { const x = await st(); return x.a && x.a.on ? x : null; }, 6000);
            assert.ok(s && s.a.inThumb && s.videos === 1, `holding the picture plays it: ${JSON.stringify(s)}`);
            await p.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
            s = await until(async () => { const x = await st(); return x.videos === 0 ? x : null; });
            assert.ok(s && s.img && s.hash === '', `letting go ends it, the picture back, nothing opened: ${JSON.stringify(s)}`);
            await p.close();
        }
        console.log('card-preview-live-chrome: 1280 px mouse (a live card through Live hls.js, one at a time, picture back, loops counted, Off and Data Saver still) and 390 px hold');
    } finally {
        await browser.close().catch(() => {});
        server.close();
    }
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
