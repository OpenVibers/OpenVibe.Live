'use strict';
/**
 * M7-PIP item 4 (owner, 12-20): a PiP tucked into the right edge folds into its handle there, and the
 * collapsed chat's « Chat button sits at the same edge, mid-screen — they overlapped. In real Chrome
 * with the REAL shared float engine (openvibe-shared/ov-float.js) tucked by its own handle API, the
 * real pip.css and the real channel.css reopen rule: while a right-tucked tab is on the rail, the
 * reopen button steps below it (disjoint rects); docked and left-tucked keep it where it was; at 390
 * the reopen is gone (the sheet's own button takes over) and the tab stays usable on screen.
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const h = require('openvibe-shared/browser-harness');
const { gotoReady, localChromeArgs } = require('./helpers/chrome-ready');

if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) { console.log('pip-tuck-chat-rail: skipped (no Chrome)'); process.exit(0); }

const root = path.join(__dirname, '..');
const floatCss = fs.readFileSync(path.join(root, 'node_modules/openvibe-shared/ov-float.css'), 'utf8');
const pipCss = fs.readFileSync(path.join(root, 'public/css/features/pip.css'), 'utf8');
const channelCss = fs.readFileSync(path.join(root, 'public/css/features/channel.css'), 'utf8');
const floatJs = fs.readFileSync(path.join(root, 'node_modules/openvibe-shared/ov-float.js'), 'utf8');

const page = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>PiP tuck vs chat rail</title>
<style>${floatCss}</style><style>${pipCss}</style><style>${channelCss}</style>
<style>html,body{margin:0;background:#0a0f1c}#video-container{position:relative;width:100%;height:100vh;background:#111}
.ov-pip{container-type:inline-size}</style>
<section id="page-channel">
<div id="video-container">
<div class="ov-pip" id="pipbox"><video class="ov-pip-video" muted playsinline></video>
<button type="button" class="ov-pip-tab" data-ov-float-tab aria-label="Bring back"><span class="ov-pip-tab-l"><i></i></span><span class="ov-pip-tab-r"><i></i></span></button></div>
</div>
<button type="button" class="ch-chat-reopen" id="reopen">« Chat</button>
</section>
<script>${floatJs}</script>
<script>
window.__float = window.OVFloat.attach(document.getElementById('pipbox'), {
    frame: document.getElementById('video-container'), aspect: 16 / 9, minPx: 150, tabPx: 30,
    defaults: { x: .7, y: .39, w: .25, mode: 'dock', tuck: null, muted: true, at: 0 },   // tucked, the tab lands mid-edge — the owner's screenshot
});
window.__rects = () => {
    const r = (el) => { if (!el) return null; const b = el.getBoundingClientRect(); const cs = getComputedStyle(el);
        return { left: b.left, right: b.right, top: b.top, bottom: b.bottom, width: b.width, height: b.height, display: cs.display, visibility: cs.visibility }; };
    return { tab: r(document.querySelector('[data-ov-float-tab]')), reopen: r(document.getElementById('reopen')),
        box: r(document.getElementById('pipbox')), vw: innerWidth, vh: innerHeight,
        tucked: document.getElementById('pipbox').className };
};
window.__overlap = (a, b) => !!a && !!b && a.display !== 'none' && b.display !== 'none'
    && a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
</script>`;

const server = http.createServer((req, res) => { res.writeHead(200, { 'Content-Type': 'text/html' }); res.end(page); });
const ev = (p, expr) => p.evaluate(expr);
const overlaps = (a, b) => a && b && a.display !== 'none' && b.display !== 'none' && a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;

async function flow(p, width) {
    const L = `${width}px`;
    const rects = async () => ev(p, `window.__rects()`);
    const settle = async () => ev(p, `new Promise((r) => setTimeout(r, 700))`);

    // Docked: no tab on the rail, reopen centred — the untouched everyday state.
    await settle();
    let s = await rects();
    assert.strictEqual(s.tab.display, 'none', `${L}: docked, the tab is hidden`);
    if (width > 1180) {
        assert.ok(Math.abs((s.reopen.top + s.reopen.bottom) / 2 - s.vh / 2) <= 2, `${L}: docked, reopen stays mid-edge`);
        assert.ok(!overlaps(s.tab, s.reopen), `${L}: docked, nothing overlaps`);
    }

    // Tucked right (the reported conflict): tab on the right rail at mid-height, reopen steps below it.
    await ev(p, `window.__float.tuck()`);
    await settle();
    s = await rects();
    assert.match(s.tucked, /is-tucked-right/, `${L}: tucked right (${s.tucked})`);
    assert.ok(s.tab.width > 0 && s.tab.right <= s.vw + 1 && s.tab.left >= s.vw - 40, `${L}: the tab is on the right rail (${JSON.stringify(s.tab)})`);
    if (width > 1180) {
        assert.ok(!overlaps(s.tab, s.reopen), `${L}: right-tucked tab and reopen are apart (tab ${JSON.stringify(s.tab)} reopen ${JSON.stringify(s.reopen)})`);
        assert.ok(s.reopen.top >= s.tab.bottom - 1, `${L}: reopen sits below the tab`);
    } else {
        assert.strictEqual(s.reopen.display, 'none', `${L}: at phone width the reopen is display:none (the sheet has its own button)`);
    }

    // Untuck, then tuck LEFT: the reopen keeps its mid-edge place, the left tab never meets it.
    await ev(p, `window.__float.untuck(); window.__float.set({ x: .08 })`);
    await settle();
    await ev(p, `window.__float.tuck()`);
    await settle();
    s = await rects();
    assert.match(s.tucked, /is-tucked-left/, `${L}: tucked left (${s.tucked})`);
    assert.ok(!overlaps(s.tab, s.reopen), `${L}: left tab and reopen are apart`);
    if (width > 1180) assert.ok(Math.abs((s.reopen.top + s.reopen.bottom) / 2 - s.vh / 2) <= 2, `${L}: left-tucked, reopen stays mid-edge`);

    // Chat open: the reopen carries [hidden] and is gone whatever the PiP does.
    await ev(p, `document.getElementById('reopen').hidden = true`);
    s = await rects();
    assert.strictEqual(s.reopen.display, 'none', `${L}: chat open hides the reopen`);
}

(async () => {
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const url = `http://127.0.0.1:${server.address().port}/`;
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-pip-tuck-'));
    let browser = null;
    try {
        browser = await h.launch({ tmpDir: tmp, args: localChromeArgs });
        for (const width of [1280, 390]) {
            const context = await browser.newContext();
            const p = await h.openPage(browser, context, { width, height: 800 });
            await gotoReady(p, url, { timeout: 20000 });
            await flow(p, width);
            assert.deepStrictEqual((p.state.errors || []).filter((e) => e.source === 'exception'), [], `${width}: no uncaught page exceptions`);
            await p.close();
            await context.dispose();
            console.log(`ok ${width}px`);
        }
        console.log('pip-tuck-chat-rail: docked centred, right-tuck steps the reopen below the tab, left-tuck untouched, phone hides the reopen, chat-open hides it too: passed at 1280 and 390');
    } finally {
        if (browser) await browser.close().catch(() => {});
        server.close();
        try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* */ }
    }
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
