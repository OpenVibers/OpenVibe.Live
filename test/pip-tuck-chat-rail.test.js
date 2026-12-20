'use strict';
/**
 * M7-PIP item 4 (owner, 12-20) + review rounds 2-3, in real Chrome with the REAL shared float engine
 * (openvibe-shared/ov-float.js) tucked by its own handle API, the real style.css / pip.css /
 * channel.css cascade and the real live-channel markup (the actual reopen button and phone fabs,
 * live classes on) — the fixture substitutes no controls.
 *
 * The right edge is one rail: while a PiP tab is tucked right on it, the chat buttons step one
 * tab-width left and stay clear — at any tab height (the tab slides the whole rail), docked or
 * floating, one tab or two, tall or 180px-short viewports — measured by rects AND by hit test
 * (elementFromPoint at the button's centre must land on the button, not the tab). On a live phone
 * the opener is the reopen button itself as channel.css's bottom-right pill (≤768px portrait);
 * with live classes off it is #mobile-chat-toggle. Left tucks, docked PiPs and an open chat keep
 * every button exactly where it was.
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
const styleCss = fs.readFileSync(path.join(root, 'public/css/style.css'), 'utf8');
const floatJs = fs.readFileSync(path.join(root, 'node_modules/openvibe-shared/ov-float.js'), 'utf8');

// The real controls: fragments/channel.html's reopen (shown, not hidden: on a live page the
// channel shows it itself) and the phone fabs with their real ids/classes.
const page = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>PiP tuck vs chat rail (live channel)</title>
<link rel="stylesheet" href="/css/style.css">
<style>${floatCss}</style><style>${pipCss}</style><style>${channelCss}</style>
<style>html,body{margin:0;background:#0a0f1c}#video-container{position:relative;width:100%;height:100vh;background:#111}
.ov-pip{container-type:inline-size}</style>
<body class="on-channel-live">
<section id="page-channel" class="page active ch-is-live">
<div id="video-container">
<div class="ov-pip" id="pipbox"><video class="ov-pip-video" muted playsinline></video>
<button type="button" class="ov-pip-tab" data-ov-float-tab aria-label="Bring back"><span class="ov-pip-tab-l"><i></i></span><span class="ov-pip-tab-r"><i></i></span></button></div>
<div class="ov-pip" id="pipbox2"><video class="ov-pip-video" muted playsinline></video>
<button type="button" class="ov-pip-tab" data-ov-float-tab aria-label="Bring back 2"><span class="ov-pip-tab-l"><i></i></span><span class="ov-pip-tab-r"><i></i></span></button></div>
</div>
<button type="button" class="ch-chat-reopen" id="ch-chat-reopen" title="Show chat"><i class="fa-solid fa-angles-left"></i><i class="fa-solid fa-comments"></i><span>Chat</span></button>
<button type="button" id="mobile-chat-toggle" class="mobile-chat-toggle ch-fab" aria-label="Open chat, people and rewards">C</button>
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
    const hit = (sel) => { const el = document.querySelector(sel); if (!el) return null; const b = el.getBoundingClientRect();
        if (!b.width) return null; const at = document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2);
        return at ? (at === el || el.contains(at) || at.contains(el)) : false; };
    return { tab: r(box.querySelector('[data-ov-float-tab]')), tab2: r(document.getElementById('pipbox2').querySelector('[data-ov-float-tab]')),
        reopen: r(document.getElementById('ch-chat-reopen')), fab: r(document.getElementById('mobile-chat-toggle')), ffab: null,
        hitReopen: hit('#ch-chat-reopen'), hitFab: hit('#mobile-chat-toggle'),
        vw: innerWidth, vh: innerHeight, tucked: box.className, inPage: !!box.closest('#page-channel') };
};
</script>`;

const server = http.createServer((req, res) => {
    if (req.url.startsWith('/css/style.css')) { res.writeHead(200, { 'Content-Type': 'text/css' }); res.end(styleCss); return; }
    res.writeHead(200, { 'Content-Type': 'text/html' }); res.end(page);
});
const ev = (p, expr) => p.evaluate(expr);
const settle = (p, ms = 700) => ev(p, `new Promise((r) => setTimeout(r, ${ms}))`);
const clearX = (btn, tab) => btn && tab && tab.display !== 'none' && btn.display !== 'none' && btn.right <= tab.left - 2;

async function flow(p, width, height) {
    const L = `${width}x${height}`;
    const rects = () => ev(p, `window.__rects()`);
    const desktop = width > 1180;

    // Docked: no tab on the rail, every chat button at its own edge inset.
    await settle(p);
    let s = await rects();
    assert.strictEqual(s.tab.display, 'none', `${L}: docked, the tab is hidden`);
    if (desktop) {
        assert.notStrictEqual(s.reopen.display, 'none', `${L}: docked, reopen shown`);
        assert.ok(s.reopen.right >= s.vw - 8, `${L}: docked, reopen at the edge (${s.reopen.right} vs ${s.vw})`);
    }

    // Tucked right, slid the whole rail: chat buttons stay clear (rects + hit test) at every height.
    await ev(p, `window.__float.tuck()`);
    for (const y of [.39, .06, .88]) {
        await ev(p, `window.__float.set({ y: ${y} })`);
        await settle(p, height <= 200 ? 1200 : 700);
        s = await rects();
        if (s.tab.display === 'none') { assert.ok(height <= 200, `${L}: tab hidden only tolerated on the short viewport`); continue; }
        assert.match(s.tucked, /is-tucked-right/, `${L}: tucked right at y=${y} (${s.tucked})`);
        assert.ok(clearX(s.reopen, s.tab), `${L}: y=${y} reopen clear of the tab (reopen right ${s.reopen.right}, tab left ${s.tab.left})`);
        assert.strictEqual(s.hitReopen, true, `${L}: y=${y} a tap at the reopen's centre lands on the reopen`);
        assert.ok(s.reopen.top >= -1 && s.reopen.bottom <= s.vh + 1, `${L}: y=${y} reopen fully in the viewport`);
        if (s.fab.display !== 'none') assert.ok(clearX(s.fab, s.tab), `${L}: y=${y} phone fab clear of the tab`);
    }

    // Floating (the box leaves the page element), then a second right tab: still clear, still tappable.
    await ev(p, `window.__float.untuck(); window.__float.toggleMode()`);
    await settle(p);
    await ev(p, `window.__float.tuck()`);
    await settle(p);
    s = await rects();
    if (s.tab.display !== 'none') {
        assert.match(s.tucked, /is-tucked-right/, `${L}: floating tucked right (${s.tucked}, inPage=${s.inPage})`);
        assert.ok(clearX(s.reopen, s.tab), `${L}: floating tab clears the reopen`);
        assert.strictEqual(s.hitReopen, true, `${L}: floating: tap lands on the reopen`);
    }
    await ev(p, `window.__float.untuck(); window.__float.toggleMode(); window.__float2.tuck()`);
    await settle(p);
    await ev(p, `window.__float.tuck()`);
    await settle(p);
    s = await rects();
    if (s.tab.display !== 'none' && s.tab2.display !== 'none') {
        assert.ok(clearX(s.reopen, s.tab) && clearX(s.reopen, s.tab2), `${L}: two right tabs, reopen clear of both (tab ${s.tab.left}, tab2 ${s.tab2.left}, reopen right ${s.reopen.right})`);
        assert.strictEqual(s.hitReopen, true, `${L}: two tabs: tap lands on the reopen`);
    }

    // Left tuck: no right-edge tab, buttons keep their edge insets.
    await ev(p, `window.__float.untuck(); window.__float2.untuck(); window.__float.set({ x: .08 }); window.__float.tuck()`);
    await settle(p);
    s = await rects();
    assert.match(s.tucked, /is-tucked-left/, `${L}: tucked left (${s.tucked})`);
    if (desktop) assert.ok(s.reopen.right >= s.vw - 8, `${L}: left-tucked, reopen back at the edge`);

    if (!desktop) {
        // Phone, live classes OFF: the fabs are the openers (style.css shows them, channel.css hides
        // them only while live). Back to a low right tab: both fabs clear and tappable.
        await ev(p, `document.body.classList.remove('on-channel-live');
            document.getElementById('page-channel').classList.remove('ch-is-live');
            window.__float.untuck(); window.__float.set({ x: .7, y: .88 }); window.__float.tuck()`);
        await settle(p);
        s = await rects();
        assert.notStrictEqual(s.fab.display, 'none', `${L}: non-live phone fab shown`);
        assert.ok(clearX(s.fab, s.tab), `${L}: fab clear of the low tab (fab right ${s.fab.right}, tab left ${s.tab.left})`);
        assert.strictEqual(s.hitFab, true, `${L}: tap lands on the phone fab, not the tab`);
    }

    // Chat open: the reopen carries [hidden] and is gone whatever the PiP does.
    await ev(p, `document.getElementById('ch-chat-reopen').hidden = true`);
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
        for (const [width, height] of [[1280, 800], [1280, 180], [390, 844]]) {
            const context = await browser.newContext();
            const p = await h.openPage(browser, context, { width, height });
            await gotoReady(p, url, { timeout: 20000 });
            await flow(p, width, height);
            assert.deepStrictEqual((p.state.errors || []).filter((e) => e.source === 'exception'), [], `${width}x${height}: no uncaught page exceptions`);
            await p.close();
            await context.dispose();
            console.log(`ok ${width}x${height}`);
        }
        console.log('pip-tuck-chat-rail: real live controls — right rail stacks sideways; reopen/fabs clear and tappable at every tab height, floating, two tabs, short viewport; left/docked/open untouched: passed at 1280x800, 1280x180, 390x844');
    } finally {
        if (browser) await browser.close().catch(() => {});
        server.close();
        try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* */ }
    }
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
