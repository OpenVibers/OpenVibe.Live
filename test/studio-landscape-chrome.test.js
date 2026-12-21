'use strict';
// The owner, 12-20 (a Pixel 6 Pro held sideways, about 892x412: "things are too small … smashed … so small, the preview
// … needs an overhaul"): on a touch screen in landscape no taller than 540 px the studio is two columns: the preview large
// on the left and fully above the Go Live bar, the setup on the right; the "Go Live" heading row is gone (its Streamer
// setup button stays); Go Live and Preview sit in a bar fixed at the bottom at every landscape width. A short desktop
// window (no touch) keeps its layout.
//   node test/studio-landscape-chrome.test.js
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const h = require('openvibe-shared/browser-harness');

if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) {
    console.log('studio-landscape-chrome: skipped (no Chrome)');
    process.exit(0);
}
const root = path.join(__dirname, '..');
// the studio's own skeleton (broadcast.html / broadcast-workspace.js) with the real stylesheet
const page = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<link rel="stylesheet" href="/style.css"><link rel="stylesheet" href="/broadcast.css">
<style>body{margin:0;background:#0a0f1c;color:#e6edf7;font-family:system-ui,sans-serif}#gl-preview{background:#000}
/* the studio shows its active tab and panel at run time */
.broadcast-tab-content.active,.bc-top-tab-panel.active{display:block}</style></head><body>
<section id="page-broadcast"><div class="broadcast-layout"><div class="broadcast-main">
<div id="bc-stream-manager" class="broadcast-tab-content active">
  <h1><i class="fa-solid fa-tower-broadcast" aria-hidden="true"></i> Go Live <button class="glw-open-btn">Streamer setup</button></h1>
  <p class="bc-page-subtitle" id="bc-page-subtitle">Check the card and press Go live. Everything else is in the rows under it.</p>
  <div class="bc-top-tab-panel active"><div id="bc-workspace" class="bc-workspace">
    <nav class="bc-ws-sidebar gl-slots"><button>Walking around town</button><button>New slot</button></nav>
    <div class="bc-ws-main"><div id="bc-ws-panel" class="bc-ws-panel"><div class="gl">
      <section class="gl-card is-browser">
        <div class="gl-source"><span class="gl-source-k">Go live with</span><div class="gl-seg"><button>Camera</button></div></div>
        <div class="gl-title-row"><label class="gl-title-field"><span>Title</span><input value="Walking around town"></label></div>
        <div class="gl-chips"><label class="gl-chip gl-chip--mature"><span class="gl-chip-k">18+</span><span class="gl-chip-v">off</span></label><button class="gl-chip"><span class="gl-chip-k">Chat</span><span class="gl-chip-v">Open</span></button></div>
        <div id="bc-ws-golive-section" class="bc-ws-golive-section is-browser">
          <div id="gl-preview" class="gl-preview is-allowed"><video></video></div>
          <div id="bc-ws-device-wrap">Camera · Microphone</div>
          <div id="gl-go-bar" class="gl-go-bar"><button class="btn">Preview</button><button class="btn bc-ws-golive-btn">Go Live</button></div>
        </div>
      </section>
      <div class="gl-folds"><details class="gl-fold"><summary>Details</summary><input id="details-field" value="About tonight"></details><details class="gl-fold"><summary>Restreams</summary></details>
        <details class="gl-fold" open><summary>How you go live</summary><div class="gl-fold-body bc-ws-col--method"><div class="bc-method-picker-sm">
          <button class="bc-method-card-sm"><strong>Camera</strong><span class="bc-card-sm-hint">Your phone or webcam, straight from the browser</span></button>
          <button class="bc-method-card-sm"><strong>Screen share</strong><span class="bc-card-sm-hint">A window, a tab or the whole screen</span></button>
          <button class="bc-method-card-sm"><strong>OBS / encoder</strong><span class="bc-card-sm-hint">RTMP, SRT or WHIP from your own app</span></button>
          <button class="bc-method-card-sm"><strong>Audio only</strong><span class="bc-card-sm-hint">A microphone, no picture</span></button></div></div></details></div>
    </div></div></div>
  </div></div>
</div></div></div></section></body></html>`;
const server = http.createServer((req, res) => {
    const p = req.url.split('?')[0];
    if (p === '/style.css') { res.writeHead(200, { 'content-type': 'text/css' }); return res.end(fs.readFileSync(path.join(root, 'public/css/style.css'))); }
    if (p === '/broadcast.css') { res.writeHead(200, { 'content-type': 'text/css' }); return res.end(fs.readFileSync(path.join(root, 'public/css/features/broadcast.css'))); }
    res.writeHead(200, { 'content-type': 'text/html' }); res.end(page);
});
const measure = `(() => {
    const r = (s) => { const e = document.querySelector(s); if (!e) return null; const b = e.getBoundingClientRect(); return { l: b.left, t: b.top, w: b.width, h: b.height, b: b.bottom, r: b.right }; };
    const bar = document.getElementById('gl-go-bar');
    return { preview: r('#gl-preview'), title: r('.gl-title-row'), bar: r('#gl-go-bar'), barPos: getComputedStyle(bar).position,
        h1h: document.querySelector('#bc-stream-manager > h1').getBoundingClientRect().height, h1pos: getComputedStyle(document.querySelector('#bc-stream-manager > h1')).position, sub: getComputedStyle(document.getElementById('bc-page-subtitle')).display,
        setup: r('.glw-open-btn'), vh: innerHeight,
        chips: [...document.querySelectorAll('.gl-chips .gl-chip')].map((c) => c.getBoundingClientRect().height),
        cardsRight: Math.max(...[...document.querySelectorAll('.bc-method-card-sm')].map((c) => c.getBoundingClientRect().right)), docW: document.documentElement.scrollWidth, vw: innerWidth };
})()`;

(async () => {
    await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
    const base = `http://127.0.0.1:${server.address().port}`;
    const browser = await h.launch({ tmpDir: fs.mkdtempSync(path.join(os.tmpdir(), 'ov-studio-landscape-')) });
    try {
        for (const [w, ht, touch, appbar] of [[892, 412, true], [667, 375, true, 56], [892, 412, true, 56], [1180, 540, true], [892, 412, false]]) {
            const p = await h.openPage(browser, await browser.newContext(), { width: w, height: ht });
            await p.send('Emulation.setDeviceMetricsOverride', { width: w, height: ht, deviceScaleFactor: 1, mobile: touch });
            if (touch) await p.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
            await p.goto(base, { maxMs: 5000 });
            // the phone's bottom app bar (the Go Live bar sits on it): the preview must still end above the bar
            if (appbar) await p.evaluate(`document.documentElement.style.setProperty('--ovnav-appbar-h', '${appbar}px')`);
            const m = await p.evaluate(measure);
            const tag = `${w}x${ht} ${touch ? 'touch' : 'mouse'}${appbar ? ' + app bar' : ''}`;
            if (touch) {
                assert.strictEqual(m.docW, m.vw, `${tag}: no sideways scroll`);
                assert.ok(m.preview.w >= m.vw * 0.44, `${tag}: the preview is large, nearly half the screen (${Math.round(m.preview.w)} px wide)`);
                assert.ok(m.title.l >= m.preview.r, `${tag}: the setup sits beside the preview, not under it`);
                assert.strictEqual(m.barPos, 'fixed', `${tag}: Go Live is in the bar fixed at the bottom`);
                const ab = appbar || 0;   // the bar sits on the phone's app bar
                assert.ok(Math.abs(m.bar.b - (m.vh - ab)) <= 2 && m.bar.t > m.vh - ab - 90, `${tag}: the bar is at the bottom of the screen, on the app bar (${Math.round(m.bar.t)}-${Math.round(m.bar.b)})`);
                assert.ok(m.preview.b <= m.bar.t + 1, `${tag}: the whole preview is above the Go Live bar (${Math.round(m.preview.b)} vs ${Math.round(m.bar.t)})`);
                assert.ok(m.h1pos === 'absolute' && m.sub === 'none', `${tag}: the heading takes no row (only its Streamer setup button, laid over the slot row) and the subtitle is gone`);
                assert.ok(m.setup && m.setup.w > 0 && m.setup.h >= 44, `${tag}: Streamer setup stays, 44 px tall`);
                assert.ok(m.chips.every((h) => h >= 44), `${tag}: the 18+ and Chat chips are 44 px (${m.chips})`);
                assert.ok(m.cardsRight <= m.vw, `${tag}: the method cards stay inside the screen (${Math.round(m.cardsRight)})`);
                // typing in a field: the bar steps aside so it never covers the field
                await p.evaluate("document.getElementById('details-field').closest('details').open = true; document.getElementById('details-field').focus()");
                assert.strictEqual(await p.evaluate("getComputedStyle(document.getElementById('gl-go-bar')).display"), 'none', `${tag}: the Go Live bar steps aside while typing`);
                await p.evaluate("document.activeElement.blur()");
                // no preview (App / OBS, Audio): one column, the setup and its encoder cards as they were; the bar stays
                await p.evaluate("document.getElementById('gl-preview').classList.remove('is-allowed')");
                const one = await p.evaluate("({ grid: getComputedStyle(document.querySelector('.gl')).display, card: getComputedStyle(document.querySelector('.gl-card')).display, dev: document.getElementById('bc-ws-device-wrap').getBoundingClientRect().width, bar: getComputedStyle(document.getElementById('gl-go-bar')).position, docW: document.documentElement.scrollWidth })");
                assert.ok(one.card !== 'contents', `${tag}: without a preview the setup keeps its own layout (${JSON.stringify(one)})`);
                assert.ok(one.dev > 0 && one.bar === 'fixed' && one.docW === m.vw, `${tag}: the encoder setup shows, Go Live stays at the bottom, no sideways scroll`);
            } else {
                assert.ok(m.h1pos !== 'absolute' && m.h1h >= 20, `${tag}: a short desktop window keeps its heading`);
            }
            await p.close();
        }
        console.log('studio-landscape-chrome: passed');
    } finally {
        await browser.close();
        server.close();
    }
})().catch((e) => { console.error(e); process.exit(1); });
