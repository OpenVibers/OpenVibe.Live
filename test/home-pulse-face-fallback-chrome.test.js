'use strict';
// The owner, 12-20 (phone screenshot of Happening Now, "broken default avatar"): a streamer whose picture fails to load
// showed a dark initial on the dark picture background, because the face kept its has-pic class after the image
// failed. A failed picture and no picture at all both show the initial on the person's own colour, in white.
//   node test/home-pulse-face-fallback-chrome.test.js
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const h = require('openvibe-shared/browser-harness');

if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) {
    console.log('home-pulse-face-fallback-chrome: skipped (no Chrome)');
    process.exit(0);
}
const root = path.join(__dirname, '..');
const source = fs.readFileSync(path.join(root, 'public/js/app-home.js'), 'utf8');
const start = source.indexOf('function _renderHomePulse(');
const end = source.indexOf('/* ── "While you were away"', start);
assert.ok(start >= 0 && end > start, '_renderHomePulse is in app-home.js');
const slice = source.slice(start, end);
const page = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<link rel="stylesheet" href="/style.css"><link rel="stylesheet" href="/home.css">
<style>
:root{--bg-primary:#0a0f1c;--bg-secondary:#131c2e;--bg-card:#131c2e;--bg-tertiary:#243352;--text-primary:#e6edf7;--text-secondary:#96a7c2;--border:#26344d;--accent:#2dd4bf}
body{margin:0;background:var(--bg-primary);color:var(--text-primary);font-family:Inter,system-ui,sans-serif;padding:16px}
</style></head><body><section id="home-pulse-section"><div id="pulse-grid" class="pulse-grid"></div></section>
<script>${slice}\nwindow._renderHomePulse=_renderHomePulse;</script>
<script>
_renderHomePulse({
  liveNow:{username:'thatguymarcus21',display_name:'thatguymarcus21',avatar_url:'/missing-avatar.png',viewer_count:10,total_viewer_count:10},
  watchingNow:{count:7,busiest:{username:'savita',display_name:'savita'}},
});
</script></body></html>`;
const server = http.createServer((req, res) => {
    const p = req.url.split('?')[0];
    if (p === '/style.css') { res.writeHead(200, { 'content-type': 'text/css' }); return res.end(fs.readFileSync(path.join(root, 'public/css/style.css'))); }
    if (p === '/home.css') { res.writeHead(200, { 'content-type': 'text/css' }); return res.end(fs.readFileSync(path.join(root, 'public/css/features/home.css'))); }
    if (p === '/missing-avatar.png') { res.writeHead(404); return res.end(); }
    res.writeHead(200, { 'content-type': 'text/html' }); res.end(page);
});

(async () => {
    await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
    const base = `http://127.0.0.1:${server.address().port}`;
    const browser = await h.launch({ tmpDir: fs.mkdtempSync(path.join(os.tmpdir(), 'ov-pulse-face-')) });
    try {
        const p = await h.openPage(browser, await browser.newContext(), { width: 390, height: 844 });
        await p.goto(base, { maxMs: 5000 });
        await h.eventually(async () => assert.ok(await p.evaluate("!document.querySelector('.pulse-fact-face img')")), { timeout: 4000 });
        const faces = await p.evaluate(`[...document.querySelectorAll('.pulse-fact-card')].map((c) => {
            const f = c.querySelector('.pulse-fact-face'); if (!f) return null;
            const cs = getComputedStyle(f);
            return { kicker: c.querySelector('.pulse-kicker').textContent, text: f.textContent.trim(), hasPic: f.classList.contains('has-pic'),
                bgImage: cs.backgroundImage, color: cs.color };
        }).filter(Boolean)`);
        const live = faces.find((f) => f.kicker === 'LIVE NOW');
        assert.ok(live, 'the LIVE NOW card has a face: ' + JSON.stringify(faces));
        assert.strictEqual(live.text, 'T', 'the failed picture falls back to the initial');
        assert.strictEqual(live.hasPic, false, 'a failed picture no longer counts as a picture (the dark-on-dark initial)');
        for (const f of faces) {
            assert.match(f.bgImage, /gradient/, `${f.kicker}: the initial sits on the person's colour, not a flat background`);
            assert.strictEqual(f.color, 'rgb(255, 255, 255)', `${f.kicker}: the initial is white on its colour`);
        }
        console.log('home-pulse-face-fallback-chrome: passed (' + faces.length + ' faces)');
    } finally {
        await browser.close();
        server.close();
    }
})().catch((e) => { console.error(e); process.exit(1); });
