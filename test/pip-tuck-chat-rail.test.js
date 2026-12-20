'use strict';
/**
 * M7-PIP item 4 (owner, 12-20) + review round 2, in real Chrome with the REAL shared float engine
 * (openvibe-shared/ov-float.js) tucked by its own handle API, the real pip.css and the real
 * channel.css. The right edge is one rail: a right-tucked PiP's tab and the chat buttons (desktop
 * reopen mid-edge; phone fabs bottom-right) must never collide — at any tab height (the tab slides
 * the whole rail), docked or floating, with one tab or two, on a tall or a 180px-short viewport.
 * The rail stacks sideways: while a right tab is on it, the chat buttons step one tab-width left.
 * Left tucks keep the buttons at the edge; at 390 the reopen is hidden and the fabs carry the rail.
 * The fabs' base rules below are style.css:4203/.mobile-chat-toggle and :7433/#floating-chat-fab
 * trimmed to positioning (their media variants only move the same right inset).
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
.ov-pip{container-type:inline-size}
.mobile-chat-toggle{position:fixed;bottom:20px;right:16px;width:52px;height:52px;border-radius:50%;z-index:901}
#floating-chat-fab{position:fixed;bottom:20px;right:20px;width:52px;height:52px;border-radius:50%;z-index:9998}</style>
<section id="page-channel">
<div id="video-container">
<div class="ov-pip" id="pipbox"><video class="ov-pip-video" muted playsinline></video>
<button type="button" class="ov-pip-tab" data-ov-float-tab aria-label="Bring back"><span class="ov-pip-tab-l"><i></i></span><span class="ov-pip-tab-r"><i></i></span></button></div>
<div class="ov-pip" id="pipbox2"><video class="ov-pip-video" muted playsinline></video>
<button type="button" class="ov-pip-tab" data-ov-float-tab aria-label="Bring back 2"><span class="ov-pip-tab-l"><i></i></span><span class="ov-pip-tab-r"><i></i></span></button></div>
</div>
<button type="button" class="ch-chat-reopen" id="reopen">« Chat</button>
<button type="button" class="mobile-chat-toggle" id="fabtoggle" aria-label="Chat">C</button>
<button type="button" id="floating-chat-fab" aria-label="Chat">C</button>
</section>
<script>${floatJs}</script>
<script>
const mk = (id, x, y) => window.OVFloat.attach(document.getElementById(id), {
    frame: document.getElementById('video-container'), aspect: 16 / 9, minPx: 150, tabPx: 30,
    defaults: { x, y, w: .25, mode: 'dock', tuck: null, muted: true, at: 0 },
});
window.__float = mk('pipbox', .7, .39);
window.__float2 = mk('pipbox2', .75, .55);
window.__rects = () => {
    const r = (el) => { if (!el) return null; const b = el.getBoundingClientRect(); const cs = getComputedStyle(el);
        return { left: b.left, right: b.right, top: b.top, bottom: b.bottom, width: b.width, height: b.height, display: cs.display }; };
    const box = document.getElementById('pipbox');
    return { tab: r(box.querySelector('[data-ov-float-tab]')), tab2: r(document.getElementById('pipbox2').querySelector('[data-ov-float-tab]')),
        reopen: r(document.getElementById('reopen')), fab: r(document.getElementById('fabtoggle')), ffab: r(document.getElementById('floating-chat-fab')),
        vw: innerWidth, vh: innerHeight, tucked: box.className, inPage: !!box.closest('#page-channel') };
};
</script>`;

const server = http.createServer((req, res) => { res.writeHead(200, { 'Content-Type': 'text/html' }); res.end(page); });
const ev = (p, expr) => p.evaluate(expr);
const settle = (p) => ev(p, `new Promise((r) => setTimeout(r, 700))`);
const clearX = (btn, tab) => btn.right <= tab.left - 2;   // the button ends left of the rail, with a gap

async function flow(p, width, height) {
    const L = `${width}x${height}`;
    const rects = () => ev(p, `window.__rects()`);
    const desktop = width > 1180;

    // Docked: no tab on the rail, every chat button at its own edge inset.
    await settle(p);
    let s = await rects();
    assert.strictEqual(s.tab.display, 'none', `${L}: docked, the tab is hidden`);
    if (desktop) assert.ok(Math.abs(s.reopen.right - s.vw) <= 1, `${L}: docked, reopen at the edge`);
    assert.ok(Math.abs(s.fab.right - (s.vw - 16)) <= 1, `${L}: docked, phone fab at its inset`);

    // Tucked right, then slid the whole rail: the chat buttons stay clear at every height (round 2).
    await ev(p, `window.__float.tuck()`);
    for (const y of [.39, .06, .88]) {
        await ev(p, `window.__float.set({ y: ${y} })`);
        await settle(p);
        s = await rects();
        assert.match(s.tucked, /is-tucked-right/, `${L}: tucked right at y=${y} (${s.tucked})`);
        assert.ok(clearX(s.reopen, s.tab), `${L}: y=${y} reopen clear of the tab (reopen right ${s.reopen.right}, tab left ${s.tab.left})`);
        assert.ok(clearX(s.fab, s.tab) && clearX(s.ffab, s.tab), `${L}: y=${y} both fabs clear of the tab`);
        if (desktop) assert.ok(s.reopen.bottom <= s.vh + 1 && s.reopen.top >= -1, `${L}: y=${y} reopen fully in the viewport`);
    }

    // Floating: the box leaves the page element; the rail rule must still hold (body:has).
    await ev(p, `window.__float.untuck(); window.__float.toggleMode()`);
    await settle(p);
    await ev(p, `window.__float.tuck()`);
    await settle(p);
    s = await rects();
    assert.match(s.tucked, /is-tucked-right/, `${L}: floating tucked right (${s.tucked}, inPage=${s.inPage})`);
    assert.ok(clearX(s.reopen, s.tab), `${L}: floating tab still clears the reopen`);
    await ev(p, `window.__float.untuck(); window.__float.toggleMode()`);

    // A second right tab joins the rail: the buttons stay clear of it too.
    await ev(p, `window.__float2.tuck()`);
    await settle(p);
    await ev(p, `window.__float.tuck()`);
    await settle(p);
    s = await rects();
    assert.ok(clearX(s.reopen, s.tab) && clearX(s.reopen, s.tab2), `${L}: two right tabs, reopen clear of both`);
    assert.ok(clearX(s.fab, s.tab2), `${L}: two right tabs, fab clear`);

    // Left tuck: no right-edge tab, so the buttons keep their edge insets.
    await ev(p, `window.__float.untuck(); window.__float2.untuck(); window.__float.set({ x: .08 }); window.__float.tuck()`);
    await settle(p);
    s = await rects();
    assert.match(s.tucked, /is-tucked-left/, `${L}: tucked left (${s.tucked})`);
    if (desktop) assert.ok(Math.abs(s.reopen.right - s.vw) <= 1, `${L}: left-tucked, reopen back at the edge`);
    assert.ok(Math.abs(s.fab.right - (s.vw - 16)) <= 1, `${L}: left-tucked, fab back at its inset`);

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
        for (const [width, height] of [[1280, 800], [1280, 180], [390, 800]]) {
            const context = await browser.newContext();
            const p = await h.openPage(browser, context, { width, height });
            await gotoReady(p, url, { timeout: 20000 });
            await flow(p, width, height);
            assert.deepStrictEqual((p.state.errors || []).filter((e) => e.source === 'exception'), [], `${width}x${height}: no uncaught page exceptions`);
            await p.close();
            await context.dispose();
            console.log(`ok ${width}x${height}`);
        }
        console.log('pip-tuck-chat-rail: right rail stacks sideways — chat buttons clear at every tab height, floating, two tabs, short viewport and phone fabs; left/docked/open untouched: passed at 1280x800, 1280x180, 390x800');
    } finally {
        if (browser) await browser.close().catch(() => {});
        server.close();
        try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* */ }
    }
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
