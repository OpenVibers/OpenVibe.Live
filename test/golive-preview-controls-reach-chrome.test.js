'use strict';
/**
 * Go Live on a phone held upright: the preview's own controls (Flip, Lens, Mic, More) are never under the Go Live bar
 * (plan 70, "Keep live Studio controls usable around the picture", 12-23). The bar is fixed at the bottom of a phone's
 * screen, and on the first screen it covered the preview's lower edge with the four controls on it: at 390x844 Flip sat
 * at 726-765 under the bar's 693-762, so a thumb on it pressed Go Live or Preview. The controls were 40 px too.
 *
 * Real Chrome on a touch screen, the real /broadcast fragment and the route's own stylesheets under Live's navbar and the
 * shared app bar, the preview drawn by broadcast-workspace.js's own _glPreviewHTML and placed by its own
 * _glPreviewFit/_glPreviewLift and the listeners _glPreviewFitWatch puts on; in Paper and Vibe:
 *   (1) 390x844, 360x740 and 320x640, with a 16:9 and a 9:16 camera, at the top of the page and at every step of a
 *       scroll through it: wherever the preview shows room for them above the bar, the four controls are whole above the bar and inside the preview, 44 px, and a
 *       real press on each reaches it; they never come within 60 px of the preview's top (its eye stays clear), and a
 *       device chip never lies on a control (on a narrow card the chips stand over the controls, and wait hidden while
 *       there is no room for both); at 390 and 360 that is on the first screen; a control is never half under the bar
 *       (at 320x640 the first screen has no room: they wait at the preview's foot, under it, as before);
 *   (2) scrolled until the preview is whole above the bar, the controls are back at its foot (no lift);
 *   (3) the Dock's bubble fixed over the preview's right foot: the controls rise above it too, and come back when it goes;
 *   (4) controls, unchanged: a phone held sideways (892x412, the preview already ends above the bar) and a desktop
 *       window (1280x800, mouse) keep the controls at the preview's foot; the desktop keeps its 40 px buttons.
 *
 *   node test/golive-preview-controls-reach-chrome.test.js
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const h = require('openvibe-shared/browser-harness');

if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) {
    console.log('golive-preview-controls-reach-chrome: skipped (no Chrome)');
    process.exit(0);
}
const root = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
const workspace = read('public/js/broadcast-workspace.js');
const features = JSON.parse(read('public/features.json'));
const route = (features.features || features).broadcast;

/** A top-level `function NAME` or `const NAME = …;` of broadcast-workspace.js, as written there. */
function lift(name) {
    const m = new RegExp(`^(?:async )?function ${name}\\(|^const ${name} =`, 'm').exec(workspace);
    assert.ok(m, `broadcast-workspace.js still has ${name}`);
    const match = (from, open, close) => {
        let depth = 0;
        for (let i = from; i < workspace.length; i++) {
            if (workspace[i] === open) depth++;
            else if (workspace[i] === close && --depth === 0) return i + 1;
        }
        throw new Error(`${name}: no end`);
    };
    let end;
    if (m[0].includes('function')) end = match(workspace.indexOf('{', match(m.index + m[0].length - 1, '(', ')')), '{', '}');
    else if (/^\s*'/.test(workspace.slice(m.index + m[0].length))) end = workspace.indexOf("';\n", m.index) + 2;
    else {
        const at = workspace.slice(m.index).search(/[[{]/) + m.index;
        end = match(at, workspace[at], workspace[at] === '[' ? ']' : '}');
        if (workspace[end] === ';') end++;
    }
    return workspace.slice(m.index, end);
}
const has = (name) => new RegExp(`^function ${name}\\(`, 'm').test(workspace);
// the slot row and the card's source row as the page draws them, the preview and what places it; _glPreviewFit's two
// halves where it has them (what they do is checked on the page, not their names)
const lifted = ['_GL_SOURCES', '_WS_BROWSER_MODES', '_glSourceOf', '_glSourceHTML', '_glMethodIcon', '_wsMethodLabel', '_wsRenderSidebar',
    '_glPreviewHTML', '_glPreviewFit', '_GL_TYPING_FIELD', '_glKeyboardSync', '_glPreviewFitWatch'].map(lift)
    .concat(['_glPreviewSize', '_glPreviewLift'].filter(has).map(lift)).join('\n');

const studio = `
window.esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
window._wsState = { managedStreams: [{ id: 1, title: 'Walking around town', streaming_method: 'browser', browser_mode: 'camera' }], selectedId: 1,
    selectedMs: { id: 1, title: 'Walking around town', streaming_method: 'browser', browser_mode: 'camera' }, profile: { browserMode: 'camera' } };
window.broadcastState = { settings: {}, streams: new Map() };
window._wsIsManagedStreamLive = () => false;
window._wsCanShareScreen = () => true;
window.pressed = [];
window._glPreviewControl = (kind) => pressed.push(kind);
window._glPreviewOpen = () => pressed.push('open');
window._glPreviewToggle = () => pressed.push('eye');
${lifted}
window.draw = (ratio) => {
    _wsRenderSidebar();
    document.getElementById('bc-ws-empty').style.display = 'none';
    const panel = document.getElementById('bc-ws-panel');
    panel.style.display = '';
    panel.innerHTML = \`<div class="gl"><section class="gl-card is-browser">
        \${_glSourceHTML('browser', 'camera')}
        <div class="gl-title-row"><label class="gl-title-field" for="bc-title"><span class="gl-title-k">Title</span><input type="text" id="bc-title" class="gl-title" value="Walking around town"></label></div>
        <div class="gl-chips"><label class="gl-chip gl-chip--mature"><input type="checkbox"><span class="gl-chip-k">18+</span><b class="gl-chip-v">off</b></label>
            <button type="button" class="gl-chip"><span class="gl-chip-k">Chat</span><b class="gl-chip-v">Open</b></button></div>
        <div class="bc-ws-golive-section is-browser" id="bc-ws-golive-section">
            \${_glPreviewHTML('camera')}
            <div class="gl-go-bar" id="gl-go-bar">
                <button class="btn btn-primary btn-lg bc-ws-golive-btn" id="bc-ws-golive-btn" onclick="pressed.push('go-live')"><span class="gl-go-main">Go Live</span></button>
                <button type="button" class="gl-test-btn" id="gl-test-btn" onclick="pressed.push('test')"><span id="gl-test-label">Preview</span><small>How viewers see you, only you</small></button>
            </div>
            <div class="gl-live-at"><span class="gl-live-at-k">Live at</span><a class="gl-live-at-a" href="#">openvibe.live/alex</a></div>
        </div></section>
        <div class="gl-folds"><details class="gl-fold"><summary>Details</summary></details><details class="gl-fold"><summary>Restreams</summary></details></div></div>\`;
    // the camera on, as broadcast-devices.js leaves it: the preview shown, a picture in it
    const pv = document.getElementById('gl-preview');
    pv.classList.add('is-allowed');
    pv.dataset.state = 'on';
    if (ratio) pv.style.setProperty('--gl-pv-ratio', ratio);
    _glPreviewFitWatch();
    _glPreviewFit();
};
// the Dock's bubble (openvibe-shared dock.js), at the bottom right where the Go live page keeps it above the bar
window.bubble = (on) => {
    document.body.classList.toggle('bc-golive-dock-on', on);
    const have = document.querySelector('.ovdk-pill');
    if (!on && have) have.remove();
    if (on && !have) document.body.insertAdjacentHTML('beforeend', '<button class="ovdk-pill" style="position:fixed;right:12px;width:150px;height:44px;z-index:2147483000">An agent is waiting</button>');
    dispatchEvent(new Event('resize'));
};`;

const page = (appbar) => `<!doctype html><html${appbar ? ' class="ov-has-appbar"' : ''}><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<script src="/theme-loader.js"></script>
<link rel="stylesheet" href="/style.css"><link rel="stylesheet" href="/shared/appbar.css">
${route.css.map((href) => `<link rel="stylesheet" href="${href}">`).join('')}
<style>body{margin:0;background:#0a0f1c;color:#e6edf7;font-family:system-ui,sans-serif}.openvibe-navbar{background:#111}
#ov-footer{display:block;height:320px}#ov-try-bar{display:none}i.fa-solid{display:inline-block;width:1em}</style></head><body>
<div id="navbar-mount"><nav class="openvibe-navbar navbar"></nav></div>
<main id="app"><section id="page-broadcast" class="page active" data-fragment="broadcast">${read('public/fragments/broadcast.html')}</section></main>
<footer id="ov-footer" class="ovf"></footer>
${appbar ? '<nav class="ovnav-appbar"><a class="ovnav-ab">Home</a><a class="ovnav-ab">Live</a><a class="ovnav-ab">You</a></nav>' : ''}
<script>${studio}</script></body></html>`;

const themeDir = path.dirname(require.resolve('openvibe-shared/theme-loader'));
const sharedDir = path.dirname(require.resolve('openvibe-shared/browser-harness'));
const files = { '/style.css': 'public/css/style.css' };
for (const href of route.css) if (href.startsWith('/css/')) files[href] = `public${href}`;
const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    if (['/theme-loader.js', '/theme-loader.css', '/theme-try.js'].includes(u.pathname)) {
        res.writeHead(200, { 'content-type': u.pathname.endsWith('.js') ? 'text/javascript' : 'text/css' });
        return res.end(fs.readFileSync(path.join(themeDir, u.pathname.slice(1))));
    }
    if (files[u.pathname]) { res.writeHead(200, { 'content-type': 'text/css' }); return res.end(read(files[u.pathname])); }
    if (/^\/shared\/[\w-]+\.css$/.test(u.pathname)) { res.writeHead(200, { 'content-type': 'text/css' }); return res.end(fs.readFileSync(path.join(sharedDir, u.pathname.slice(8)))); }
    res.writeHead(200, { 'content-type': 'text/html' }); res.end(page(u.searchParams.get('appbar') === '1'));
});

const MEASURE = `(() => {
    document.getAnimations().forEach((a) => { try { a.finish(); } catch { /* an endless one */ } });
    const r = (e) => { if (!e || !e.getClientRects().length || getComputedStyle(e).visibility === 'hidden') return null; const b = e.getBoundingClientRect(); return { l: b.left, t: b.top, r: b.right, b: b.bottom, w: b.width, h: b.height }; };
    const pv = document.getElementById('gl-preview');
    const fixedTops = [document.getElementById('gl-go-bar'), document.querySelector('.ovnav-appbar'), document.querySelector('.ovdk-pill')]
        .map((e) => r(e)).filter(Boolean);
    return { vh: innerHeight, vw: innerWidth, sw: document.documentElement.scrollWidth, y: scrollY, maxY: document.documentElement.scrollHeight - innerHeight,
        pv: r(pv), bar: r(document.getElementById('gl-go-bar')), pill: r(document.querySelector('.ovdk-pill')),
        controls: [...pv.querySelectorAll('.gl-pv-controls button')].map((b) => ({ name: b.getAttribute('aria-label'), ...r(b) })),
        row: r(pv.querySelector('.gl-pv-controls')), chips: [...pv.querySelectorAll('.gl-pv-chip')].map(r).filter(Boolean),
        lift: pv.querySelector('.gl-pv-controls').style.getPropertyValue('--gl-pv-lift') };
})()`;
const over = (a, b) => a.r > b.l + 0.5 && a.l < b.r - 0.5 && a.b > b.t + 0.5 && a.t < b.b - 0.5;
const px = (n) => Math.round(n);

(async () => {
    await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
    const base = `http://127.0.0.1:${server.address().port}`;
    const browser = await h.launch({ tmpDir: fs.mkdtempSync(path.join(os.tmpdir(), 'ov-golive-pv-reach-')) });
    const open = async (w, ht, touch, appbar, theme, ratio) => {
        const p = await h.openPage(browser, await browser.newContext(), { width: w, height: ht });
        await p.send('Emulation.setDeviceMetricsOverride', { width: w, height: ht, deviceScaleFactor: 1, mobile: touch });
        await p.send('Emulation.setTouchEmulationEnabled', { enabled: touch, maxTouchPoints: touch ? 5 : 1 });
        if (touch) await p.send('Emulation.setSafeAreaInsetsOverride', { insets: { bottom: 24 } });
        await p.goto(`${base}/?appbar=${appbar ? 1 : 0}&ov-try=${theme}`, { maxMs: 8000 });
        assert.strictEqual(await p.evaluate("document.documentElement.getAttribute('data-ov-trying')"), theme, `${w}x${ht}: the page is in ${theme}`);
        await p.evaluate(`draw(${JSON.stringify(ratio || '')})`);
        return p;
    };
    // the page scrolled as a finger scrolls it (a scroll event, nothing called by hand), and a frame for it to land
    const scrollTo = async (p, y) => {
        await p.evaluate(`scrollTo({ top: ${y}, behavior: 'instant' })`);
        await p.evaluate('new Promise((ok) => requestAnimationFrame(() => requestAnimationFrame(ok)))');
        return p.evaluate(MEASURE);
    };
    // a real press at the middle of the named control: what did it reach?
    const press = async (p, c) => {
        await p.evaluate('pressed.length = 0');
        for (const type of ['mousePressed', 'mouseReleased']) await p.send('Input.dispatchMouseEvent', { type, x: (c.l + c.r) / 2, y: (c.t + c.b) / 2, button: 'left', clickCount: 1 });
        return p.evaluate('pressed.slice()');
    };
    const KINDS = { 'Flip camera': 'flip', 'Choose lens': 'lens', 'Choose microphone': 'mic', 'More camera settings': 'more' };
    try {
        for (const theme of ['paper', 'vibe']) {
            // (1)-(3) a phone held upright
            for (const [w, ht] of [[390, 844], [360, 740], [320, 640]]) for (const ratio of ['16 / 9', '9 / 16']) {
                const tag = `${w}x${ht} ${theme}, a ${ratio} camera`;
                const p = await open(w, ht, true, true, theme, ratio);
                let m = await scrollTo(p, 0);
                assert.strictEqual(m.bar && getBarFixed(m), true, `${tag}: the Go Live bar is at the bottom of the screen`);
                assert.ok(m.sw <= m.vw, `${tag}: no sideways scroll (${m.sw} in ${m.vw})`);
                assert.ok(m.pv.t < m.bar.t && m.pv.b > m.bar.t, `${tag}: on the first screen the bar is over the preview's foot (the case: ${px(m.pv.t)}-${px(m.pv.b)}, bar at ${px(m.bar.t)})`);
                let checked = 0, pressedAt = null, clear = false;
                for (let y = 0; y <= m.maxY; y += 24) {
                    m = await scrollTo(p, y);
                    const at = `${tag}, scrolled ${px(m.y)}`;
                    for (const c of m.controls) {
                        assert.ok(c.w >= 44 && c.h >= 44, `${at}: ${c.name} is a 44 px target (${c.w}x${c.h})`);
                        assert.ok(c.t >= m.pv.t + 60 - 0.5 && c.b <= m.pv.b + 0.5, `${at}: ${c.name} is inside the preview, clear of its top (${px(c.t)}-${px(c.b)} in ${px(m.pv.t)}-${px(m.pv.b)})`);
                        for (const chip of m.chips) assert.ok(!over(chip, c), `${at}: no device chip lies on ${c.name}`);
                    }
                    // never half over the bar: a press on the half that shows would land on Go Live or Preview
                    if (m.pv.b > m.bar.t) for (const c of m.controls) assert.ok(c.b <= m.bar.t + 0.5 || c.t >= m.bar.t - 0.5, `${at}: ${c.name} is not half under the Go Live bar (${px(c.t)}-${px(c.b)}, bar at ${px(m.bar.t)})`);
                    // room for the row (64 px clear at the top, the row's own height and its 8 px) above the bar: it is there
                    const room = m.bar.t - m.pv.t;
                    if (room >= 64 + m.row.h + 8 && m.pv.b > m.bar.t) {
                        checked++;
                        for (const c of m.controls) assert.ok(c.b <= m.bar.t + 0.5, `${at}: ${c.name} is whole above the Go Live bar (${px(c.t)}-${px(c.b)}, bar at ${px(m.bar.t)})`);
                        if (pressedAt === null) {
                            for (const c of m.controls) assert.deepStrictEqual(await press(p, c), [KINDS[c.name]], `${at}: a press on ${c.name} reaches it`);
                            pressedAt = m.y;
                        }
                    }
                    if (m.pv.b <= m.bar.t - 8 && m.pv.t >= 0) {
                        // (2) the whole preview above the bar: the controls at its foot again
                        clear = true;
                        assert.strictEqual(m.lift, '', `${at}: nothing over the preview, no lift`);
                        assert.ok(Math.abs(m.row.b - (m.pv.b - 9)) <= 1.5, `${at}: the controls sit at the preview's foot (${px(m.row.b)} vs ${px(m.pv.b)})`);
                    }
                }
                // 320x640 shows 90 px of the preview over the bar at first: the controls come with the first scroll that has room
                assert.ok(w >= 360 ? pressedAt === 0 : pressedAt !== null, `${tag}: Flip, Lens, Mic and More take a press${w >= 360 ? ' on the first screen' : ''} (at ${pressedAt})`);
                assert.ok(checked >= 3 && clear, `${tag}: the scroll went through the covered and the clear preview (${checked} covered steps)`);

                // (3) the Dock's bubble over the preview's right foot, the preview whole above the bar
                m = await scrollTo(p, 0);
                for (let y = 0; y <= m.maxY && !(m.pv.b <= m.bar.t - 8 && m.pv.t >= 0); y += 24) m = await scrollTo(p, y);
                const y = m.y;
                await p.evaluate(`document.querySelector('.ovdk-pill') || bubble(true); document.querySelector('.ovdk-pill').style.bottom = '${px(m.vh - m.pv.b + 20)}px'; dispatchEvent(new Event('resize'))`);
                m = await scrollTo(p, y);
                assert.ok(m.pill && m.pill.t < m.pv.b && m.pill.b > m.pv.t, `${tag}: the bubble is over the preview`);
                for (const c of m.controls) {
                    if (c.r <= m.pill.l) continue;
                    assert.ok(c.b <= m.pill.t + 0.5, `${tag}: ${c.name} rises above the Dock's bubble (${px(c.b)}, bubble at ${px(m.pill.t)})`);
                }
                await p.evaluate('bubble(false)');
                m = await scrollTo(p, y);
                assert.strictEqual(m.lift, '', `${tag}: the bubble gone, the controls go back to the preview's foot`);
                await p.close();
            }

            // (4) controls: sideways on a phone, and a desktop window with a mouse
            for (const [w, ht, touch, appbar] of [[892, 412, true, false], [1280, 800, false, false]]) {
                const tag = `${w}x${ht} ${touch ? 'touch' : 'mouse'} ${theme}`;
                const p = await open(w, ht, touch, appbar, theme);
                const m = await scrollTo(p, 0);
                assert.ok(m.sw <= m.vw + 20, `${tag}: no sideways scroll`);
                assert.strictEqual(m.lift, '', `${tag}: the preview is not covered, no lift`);
                assert.ok(Math.abs(m.row.b - (m.pv.b - 9)) <= 1.5, `${tag}: the controls sit at the preview's foot (${px(m.row.b)} vs ${px(m.pv.b)})`);
                if (!touch) for (const c of m.controls) assert.ok(Math.abs(c.w - 40) <= 0.5, `${tag}: with a mouse ${c.name} keeps its 40 px (${c.w})`);
                await p.close();
            }
        }
        console.log('golive-preview-controls-reach-chrome: passed');
    } finally {
        await browser.close();
        server.close();
    }
})().catch((e) => { console.error(e); process.exit(1); });

function getBarFixed(m) { return m.bar.b <= m.vh + 0.5 && m.bar.t > m.vh / 2; }
