'use strict';
// The owner, 12-20 (a Pixel 6 Pro held sideways, about 892x412: "things are too small … smashed … so small, the preview
// … needs an overhaul"): on a touch screen in landscape no taller than 540 px the studio is two columns: the preview large
// on the left and fully above the Go Live bar, the setup on the right; the "Go Live" heading row is gone (its Streamer
// setup button stays); Go Live and Preview sit in a bar fixed at the bottom at every landscape width. A short desktop
// window (no touch) keeps its layout.
//
// 12-21 review: the page is the real one where it matters: the real /broadcast fragment under a navbar the height of
// --navbar-h, the shared app bar (openvibe-shared appbar.css, its height counts the bottom inset) under 760 px, a 24 px
// bottom safe-area inset, the slot row and the preview drawn by broadcast-workspace.js's own functions, real pointer
// presses, and the camera or microphone turned on by broadcast-devices.js's requestMediaPermissions:
//   (1) 667x375 with the app bar and the inset: the camera and screen previews end above the Go Live bar;
//   (2) Streamer setup and New slot are both pressable with no slots, one slot, and three long titles scrolled to the end;
//   (3) Audio (before and after the microphone is allowed) and an OBS slot keep their one column.
// 12-21 second review: the navbar is Live's own (the shared bar in #navbar-mount, fixed at the top by style.css .navbar,
// the page padded for it), the footer follows the page as on the site, and a Stream health card is drawn by
// stream-health-events.js's own renderSummary:
//   (4) a health card, one slot or a slot row that wraps or overflows, at 640x360 to 1180x540: the preview stays between
//       the navbar and the Go Live bar, at the top, with the window scrolled a little (at 1180 px that slid the studio's
//       own scroll box, and the preview in it, under the navbar) and scrolled to the setup's end;
//   (5) a lens or microphone list (a select) that keeps focus after its list closes leaves Go Live and Preview on screen;
//   (6) "one column" means the card's own grid is one column too (the older sideways rules made the card two columns
//       with the title beside an empty left one).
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
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
const workspace = read('public/js/broadcast-workspace.js');
const features = JSON.parse(read('public/features.json'));
features.broadcast = (features.features || features).broadcast;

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
    if (m[0].includes('function')) {
        const params = match(m.index + m[0].length - 1, '(', ')');
        end = match(workspace.indexOf('{', params), '{', '}');
    } else {
        const at = workspace.slice(m.index).search(/[[{]/) + m.index;
        end = match(at, workspace[at], workspace[at] === '[' ? ']' : '}');
        if (workspace[end] === ';') end++;
    }
    return workspace.slice(m.index, end);
}
const lifted = ['_GL_SOURCES', '_WS_BROWSER_MODES', '_glSourceOf', '_glSourceHTML', '_glAppPickHTML', '_glMethodIcon', '_wsMethodLabel',
    '_wsRenderSidebar', '_glPreviewHTML', '_glPreviewSync', '_glPreviewFit', '_glPreviewFitWatch'].map(lift).join('\n');

// The studio's card around those parts, as _wsRenderPanel draws it (the device rows, the Go Live bar, the folds).
const studio = `
window.esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
window._wsState = { managedStreams: [], selectedId: null, selectedMs: null, profile: { browserMode: 'camera' } };
window.broadcastState = { settings: {}, streams: new Map() };
window._wsIsManagedStreamLive = () => false;
window._wsCanShareScreen = () => true;
window._glPv = {};
window._glSyncGoLive = () => {};
window._glPreviewWant = () => '';
window._glPreviewNetwork = () => {};
window._glPreviewStop = () => {};
window.toast = () => {};
window.saveBroadcastSettings = () => {};
window.getActiveStreamState = () => null;
window.pressed = [];
window.showCreateManagedStreamModal = () => pressed.push('new-slot');
window.openSetupHub = () => pressed.push('setup');
window.wsSelectStream = (id) => pressed.push('slot-' + id);
window.wsFirstBrowserStream = () => pressed.push('first-browser');
window.wsFirstAppStream = () => pressed.push('first-app');
// A browser that answers at once: the microphone alone for Audio, the camera and the microphone otherwise.
window.OVCapture = {
    open: async ({ mode }) => {
        const track = (kind) => ({ kind, stop() {} });
        const tracks = [...(mode === 'mic_only' ? [] : [track('video')]), ...(mode === 'camera_only' ? [] : [track('audio')])];
        return { getTracks: () => tracks, getVideoTracks: () => tracks.filter((t) => t.kind === 'video'), getAudioTracks: () => tracks.filter((t) => t.kind === 'audio') };
    },
    devices: async () => [{ kind: 'videoinput', deviceId: 'cam1', label: 'Front camera' }, { kind: 'audioinput', deviceId: 'mic1', label: 'Microphone' }],
    explain: () => null,
    settings: { save: (s) => s },
};
${lifted}
// the window and the studio's own scroll box (above 899 px .broadcast-main scrolls) back at the top
window.toTop = () => { scrollTo({ top: 0, behavior: 'instant' }); document.querySelector('.broadcast-main').scrollTo({ top: 0, behavior: 'instant' }); };
window.slots = (titles) => {
    _wsState.managedStreams = titles.map((title, i) => ({ id: i + 1, title, streaming_method: 'browser', browser_mode: 'camera' }));
    _wsState.selectedId = titles.length ? 1 : null;
    _wsRenderSidebar();
    document.getElementById('bc-ws-empty').style.display = titles.length ? 'none' : '';
    document.getElementById('bc-ws-panel').style.display = titles.length ? '' : 'none';
};
window.card = (method, mode) => {
    const isBrowser = method === 'browser';
    const ms = { id: 1, title: 'Walking around town', streaming_method: method, browser_mode: mode };
    _wsState.selectedMs = ms; _wsState.profile.browserMode = mode;
    document.getElementById('bc-ws-panel').innerHTML = \`<div class="gl">
    <section class="gl-card\${isBrowser ? ' is-browser' : ''}">
        \${_glSourceHTML(method, mode)}
        <div class="gl-title-row"><label class="gl-title-field" for="bc-title"><span class="gl-title-k">Title</span><input type="text" id="bc-title" class="gl-title" value="\${ms.title}"></label></div>
        <div class="gl-chips">
            \${isBrowser ? '' : '<button type="button" class="gl-chip gl-chip--link"><span class="gl-chip-k">Address</span><span class="gl-chip-v" id="gl-link">openvibe.live/alex</span></button>'}
            <label class="gl-chip gl-chip--mature"><input type="checkbox" id="bc-nsfw"><span class="gl-chip-k">18+</span><b class="gl-chip-v">off</b></label>
            <button type="button" class="gl-chip"><span class="gl-chip-k">Chat</span><b class="gl-chip-v">Open</b></button>
        </div>
        \${isBrowser ? \`<div class="bc-ws-golive-section is-browser" id="bc-ws-golive-section">
            \${_glPreviewHTML(mode)}
            <div id="bc-ws-device-wrap">
                <div id="bc-perm-request" class="bc-perm-request gl-allow"><strong>Turn on your camera to go live</strong>
                    <div class="gl-fix" id="gl-fix" role="alert" hidden></div>
                    <button id="bc-perm-btn" class="btn btn-primary" type="button" onclick="requestMediaPermissions()"><span id="bc-perm-btn-text">Turn on camera</span></button>
                    <p id="bc-perm-debug" hidden></p></div>
                <div id="bc-device-selects" style="display:none"><div class="bc-setup-card">
                    <select id="bc-create-camera"><option value="default">Automatic</option></select>
                    <select id="bc-create-audio"><option value="default">Automatic</option></select></div></div>
            </div>
            <div class="gl-go-bar" id="gl-go-bar">
                <button class="btn btn-primary btn-lg bc-ws-golive-btn" id="bc-ws-golive-btn"><span class="gl-go-main">Go Live</span><small class="gl-go-sub" id="gl-go-sub" hidden>Turns on your camera first</small></button>
                \${mode === 'screen' ? '' : '<button type="button" class="gl-test-btn" id="gl-test-btn"><span id="gl-test-label">Preview</span><small>How viewers see you, only you</small></button>'}
            </div>
            <div class="gl-live-at"><span class="gl-live-at-k">Live at</span><a class="gl-live-at-a" id="gl-link" href="#">openvibe.live/alex</a></div>
        </div>\` : \`\${_glAppPickHTML(method)}<div class="gl-wait" id="bc-ws-golive-section"><span class="gl-wait-dot"></span><div><b>Waiting for your streaming app…</b></div></div>\`}
    </section>
    <div class="gl-folds"><details class="gl-fold"><summary>Details</summary><input id="details-field" value="About tonight"></details><details class="gl-fold"><summary>Restreams</summary></details>
        <details class="gl-fold" open><summary>How you go live</summary><div class="gl-fold-body bc-ws-col--method"><div class="bc-method-picker-sm">
          <button class="bc-method-card-sm"><strong>Camera</strong><span class="bc-card-sm-hint">Your phone or webcam, straight from the browser</span></button>
          <button class="bc-method-card-sm"><strong>Screen share</strong><span class="bc-card-sm-hint">A window, a tab or the whole screen</span></button>
          <button class="bc-method-card-sm"><strong>OBS / encoder</strong><span class="bc-card-sm-hint">RTMP, SRT or WHIP from your own app</span></button>
          <button class="bc-method-card-sm"><strong>Audio only</strong><span class="bc-card-sm-hint">A microphone, no picture</span></button></div></div></details></div>
    </div>\`;
    window._glPreviewSync();
};`;

const page = (appbar) => `<!doctype html><html${appbar ? ' class="ov-has-appbar"' : ''}><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<link rel="stylesheet" href="/style.css"><link rel="stylesheet" href="/shared/appbar.css">
<!-- the /broadcast route's own stylesheets, in its order (public/features.json) -->
${features.broadcast.css.map((href) => `<link rel="stylesheet" href="${href}">`).join('')}
<style>body{margin:0;background:#0a0f1c;color:#e6edf7;font-family:system-ui,sans-serif}
.openvibe-navbar{background:#111} #ov-footer{display:block;height:320px}</style></head><body>
<div id="navbar-mount"><nav class="openvibe-navbar navbar"></nav></div>
<main id="app"><section id="page-broadcast" class="page active" data-fragment="broadcast">${read('public/fragments/broadcast.html')}</section></main>
<footer id="ov-footer" class="ovf"></footer>
${appbar ? '<nav class="ovnav-appbar"><a class="ovnav-ab">Home</a><a class="ovnav-ab">Live</a><a class="ovnav-ab">You</a></nav>' : ''}
<script>${studio}</script><script src="/broadcast-devices.js"></script><script src="/stream-health-events.js"></script></body></html>`;

const files = { '/style.css': 'public/css/style.css', '/broadcast-devices.js': 'public/js/broadcast-devices.js', '/stream-health-events.js': 'public/js/stream-health-events.js' };
for (const href of features.broadcast.css) if (href.startsWith('/css/')) files[href] = `public${href}`;
const sharedDir = path.dirname(require.resolve('openvibe-shared/browser-harness'));
const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    if (files[u.pathname]) { res.writeHead(200, { 'content-type': u.pathname.endsWith('.js') ? 'text/javascript' : 'text/css' }); return res.end(read(files[u.pathname])); }
    if (/^\/shared\/[\w-]+\.css$/.test(u.pathname)) { res.writeHead(200, { 'content-type': 'text/css' }); return res.end(fs.readFileSync(path.join(sharedDir, u.pathname.slice(8)))); }
    res.writeHead(200, { 'content-type': 'text/html' }); res.end(page(u.searchParams.get('appbar') === '1'));
});

const measure = `(() => {
    document.getAnimations().forEach((a) => { try { a.finish(); } catch { /* an endless one */ } });   // the end state, not a frame of a transition
    const r = (s) => { const e = typeof s === 'string' ? document.querySelector(s) : s; if (!e) return null; const b = e.getBoundingClientRect(); return { l: b.left, t: b.top, w: b.width, h: b.height, b: b.bottom, r: b.right }; };
    const bar = document.getElementById('gl-go-bar');
    const h1 = document.querySelector('#bc-stream-manager > h1');
    return { preview: r('#gl-preview'), title: r('.gl-title-row'), bar: r(bar), barPos: bar && getComputedStyle(bar).position, appbar: r('.ovnav-appbar'),
        h1h: h1.getBoundingClientRect().height, h1pos: getComputedStyle(h1).position, sub: getComputedStyle(document.getElementById('bc-page-subtitle')).display,
        setup: r('.glw-open-btn'), vh: innerHeight, pvHidden: !!document.getElementById('gl-preview') && getComputedStyle(document.getElementById('gl-preview')).visibility === 'hidden', nav: r('#navbar-mount .navbar'), barShown: bar && getComputedStyle(bar).display !== 'none',
        cardCols: getComputedStyle(document.querySelector('.gl-card')).gridTemplateColumns, card: r('.gl-card'), grid: getComputedStyle(document.querySelector('.gl')).display, cardDisplay: getComputedStyle(document.querySelector('.gl-card')).display,
        chips: [...document.querySelectorAll('.gl-chips .gl-chip')].map((c) => c.getBoundingClientRect().height),
        cardsRight: Math.max(...[...document.querySelectorAll('.bc-method-card-sm')].map((c) => c.getBoundingClientRect().right)), docW: document.documentElement.scrollWidth, vw: innerWidth };
})()`;
const twoColumns = (m) => m.grid === 'grid' && m.cardDisplay === 'contents';
// one column: neither the studio's two columns nor the card's own grid of two (the title as wide as the card)
const oneColumn = (m) => !twoColumns(m) && (m.cardDisplay !== 'grid' || m.cardCols.trim().split(/\s+/).length === 1) && m.title.w >= m.card.w * 0.8;
// a frame later: what a ResizeObserver saw has run (no timers)
const frames = (p) => p.evaluate('new Promise((ok) => requestAnimationFrame(() => requestAnimationFrame(ok)))');
// the preview between the navbar and the Go Live bar, as the screen shows it now (under a health card taller than the room
// left, a preview with no room yet is hidden, not a sliver under the bar)
const between = (m, t) => assert.ok(m.pvHidden ? m.preview.h < 48 : m.preview.t >= m.nav.b - 0.5 && m.preview.b <= m.bar.t + 1,
    `${t}: the preview is between the navbar and the Go Live bar (${Math.round(m.preview.t)}-${Math.round(m.preview.b)}, navbar ${Math.round(m.nav.b)}, bar ${Math.round(m.bar.t)})`);

(async () => {
    await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
    const base = `http://127.0.0.1:${server.address().port}`;
    const browser = await h.launch({ tmpDir: fs.mkdtempSync(path.join(os.tmpdir(), 'ov-studio-landscape-')) });
    // A real press: the pointer goes down and up at the middle of what is named, and the page says what it reached.
    const press = async (p, selector) => {
        const at = await p.evaluate(`(() => { const e = document.querySelector(${JSON.stringify(selector)}); const b = e.getBoundingClientRect(); return { x: b.left + b.width / 2, y: b.top + b.height / 2 }; })()`);
        await p.evaluate('pressed.length = 0');
        for (const type of ['mousePressed', 'mouseReleased']) await p.send('Input.dispatchMouseEvent', { type, x: at.x, y: at.y, button: 'left', clickCount: 1 });
        return p.evaluate('pressed.slice()');
    };
    try {
        for (const [w, ht, touch, appbar] of [[892, 412, true, false], [667, 375, true, true], [640, 360, true, true], [1180, 540, true, false], [892, 412, false, false]]) {
            const tag = `${w}x${ht} ${touch ? 'touch' : 'mouse'}${appbar ? ' + app bar' : ''}`;
            const open = async () => {
                const p = await h.openPage(browser, await browser.newContext(), { width: w, height: ht });
                await p.send('Emulation.setDeviceMetricsOverride', { width: w, height: ht, deviceScaleFactor: 1, mobile: touch });
                await p.send('Emulation.setTouchEmulationEnabled', { enabled: touch, maxTouchPoints: touch ? 5 : 1 });
                // a phone's bottom inset (gesture bar): the shared app bar's height already holds it
                if (touch) await p.send('Emulation.setSafeAreaInsetsOverride', { insets: { bottom: 24 } });
                await p.goto(`${base}/?appbar=${appbar ? 1 : 0}`, { maxMs: 8000 });
                assert.strictEqual(await p.evaluate("typeof requestMediaPermissions + typeof _wsRenderSidebar + typeof _glPreviewHTML"), 'functionfunctionfunction', `${tag}: the studio's own code is on the page`);
                return p;
            };
            const p = await open();
            if (!touch) {
                await p.evaluate("slots(['Walking around town']); card('browser', 'camera'); window._glCameraAllowed = true; _glPreviewSync()");
                const m = await p.evaluate(measure);
                assert.ok(m.h1pos !== 'absolute' && m.h1h >= 20, `${tag}: a short desktop window keeps its heading`);
                await p.close();
                continue;
            }
            if (appbar) {
                const ab = await p.evaluate("document.querySelector('.ovnav-appbar').getBoundingClientRect().height");
                assert.strictEqual(Math.round(ab), 58 + 24, `${tag}: the shared app bar is 58 px plus the inset`);
            }

            // (1) the camera, then the screen: the whole preview above the Go Live bar, the bar right on the app bar
            for (const mode of ['camera', 'screen']) {
                await p.evaluate(`window._glCameraAllowed = false; slots(['Walking around town']); card('browser', '${mode}'); toTop()`);
                if (mode === 'camera') {
                    const b = await p.evaluate(measure);
                    assert.ok(oneColumn(b), `${tag}: before the camera is on, nothing to show: one column (${b.cardDisplay} ${b.cardCols})`);
                    await p.evaluate('requestMediaPermissions()');
                    assert.strictEqual(await p.evaluate("document.getElementById('gl-preview').classList.contains('is-allowed')"), true, `${tag}: the camera is on`);
                }
                const m = await p.evaluate(measure);
                const t = `${tag} ${mode}`;
                assert.ok(twoColumns(m), `${t}: two columns with a preview (${m.grid}/${m.cardDisplay})`);
                assert.strictEqual(m.docW, m.vw, `${t}: no sideways scroll`);
                assert.ok(m.preview.w >= m.vw * 0.44, `${t}: the preview is large, nearly half the screen (${Math.round(m.preview.w)} px wide)`);
                assert.ok(m.title.l >= m.preview.r, `${t}: the setup sits beside the preview, not under it`);
                assert.strictEqual(m.barPos, 'fixed', `${t}: Go Live is in the bar fixed at the bottom`);
                const under = appbar ? m.appbar.h : 0;
                assert.ok(Math.abs(m.bar.b - (m.vh - under)) <= 1, `${t}: the bar sits right on the app bar (${Math.round(m.bar.b)} vs ${m.vh - under})`);
                assert.ok(m.bar.h <= 60 + (appbar ? 0 : 24), `${t}: the inset is counted once (the bar is ${Math.round(m.bar.h)} px tall)`);
                assert.ok(m.preview.t >= m.nav.b && m.preview.h >= 80, `${t}: the preview starts under the navbar and is at least 80 px tall (${Math.round(m.preview.t)}, ${Math.round(m.preview.h)})`);
                assert.ok(m.preview.b <= m.bar.t + 1, `${t}: the whole preview is above the Go Live bar (${Math.round(m.preview.b)} vs ${Math.round(m.bar.t)})`);
                // a phone (under 900 px, where the page itself scrolls): scrolled to the end of the setup, the preview stays in
                // view above the bar
                if (w < 900) {
                    await p.evaluate("document.querySelector('.gl-folds > :last-child').scrollIntoView({ block: 'end', behavior: 'instant' })");
                    const s = await p.evaluate(measure);
                    between(s, `${t}, scrolled`);
                    await p.evaluate("toTop()");
                }
                if (mode === 'camera') {
                    assert.ok(m.h1pos === 'absolute' && m.sub === 'none', `${t}: the heading takes no row (only its Streamer setup button, laid over the slot row) and the subtitle is gone`);
                    assert.ok(m.setup && m.setup.w > 0 && m.setup.h >= 44, `${t}: Streamer setup stays, 44 px tall`);
                    assert.ok(m.chips.every((x) => x >= 44), `${t}: the 18+ and Chat chips are 44 px (${m.chips})`);
                    assert.ok(m.cardsRight <= m.vw, `${t}: the method cards stay inside the screen (${Math.round(m.cardsRight)})`);
                    // typing in a field: the bar steps aside so it never covers the field
                    await p.evaluate("document.getElementById('details-field').closest('details').open = true; document.getElementById('details-field').focus()");
                    assert.strictEqual(await p.evaluate("getComputedStyle(document.getElementById('gl-go-bar')).display"), 'none', `${t}: the Go Live bar steps aside while typing`);
                    await p.evaluate('document.activeElement.blur()');
                    // (5) the lens and microphone lists: pressed, chosen from, closed; the select keeps focus, no keyboard
                    for (const id of ['bc-create-camera', 'bc-create-audio']) {
                        await p.evaluate(`(() => { const s = document.getElementById('${id}'); s.focus(); s.dispatchEvent(new Event('change', { bubbles: true })); })()`);
                        assert.strictEqual(await p.evaluate("document.activeElement.id"), id, `${t}: the ${id} list keeps focus once closed`);
                        const f = await p.evaluate(measure);
                        assert.ok(f.barShown && f.bar.h >= 44 && f.bar.b <= f.vh + 1, `${t}: with the ${id} list closed and focused, Go Live and Preview stay on screen`);
                        await p.evaluate('document.activeElement.blur()');
                    }
                }
            }

            // (4) what sits above the preview, from the real bars: a Stream health card, one slot, slot rows that wrap or
            // overflow; at the top and scrolled to the end (the window and, from 900 px, the studio's own box)
            const many = ['Walking around town all evening with the whole crew', 'Late night cooking: three courses and a dessert', 'Saturday chess, blitz and bullet against chat',
                'Morning run by the river', 'Painting the kitchen, live', 'Answering your questions about the new studio'];
            for (const health of [false, true]) {
                for (const [label, titles] of [['one slot', ['Walking around town']], ['three long slots', many.slice(0, 3)], ['six slots', many]]) {
                    const t = `${tag}${health ? ' + health card' : ''} ${label}`;
                    await p.evaluate(`slots(${JSON.stringify(titles)}); window._glCameraAllowed = true; card('browser', 'camera');
                        OVStreamHealthEvents.renderSummary(document.getElementById('bc-stream-health'), ${health ? "{ has_data: true, lines: ['Sent 1080p at 30 fps the whole time', 'Two short drops on mobile data, back in 3 s'], tip: 'Wi-Fi holds a steadier picture.' }" : 'null'});
                        toTop()`);
                    await frames(p);
                    const m = await p.evaluate(measure);
                    assert.ok(twoColumns(m), `${t}: two columns`);
                    between(m, t);
                    if (!health && titles.length === 1) assert.ok(m.preview.h >= 80, `${t}: the preview is large at the top (${Math.round(m.preview.h)} px)`);
                    // a little (the footer's worth: from 900 px the window scrolled a box under the navbar), then to the setup's end
                    await p.evaluate("scrollBy({ top: 120, behavior: 'instant' })");
                    await frames(p);
                    between(await p.evaluate(measure), `${t}, the window scrolled 120 px`);
                    await p.evaluate("document.querySelector('.gl-folds > :last-child').scrollIntoView({ block: 'end', behavior: 'instant' })");
                    await frames(p);
                    const e = await p.evaluate(measure);
                    between(e, `${t}, scrolled to the setup's end`);
                    assert.ok(e.preview.h >= 80 && e.preview.h >= m.preview.h, `${t}, scrolled to the setup's end: the preview has its full height (${Math.round(e.preview.h)} px)`);
                    await p.evaluate("toTop()");
                    await frames(p);
                    between(await p.evaluate(measure), `${t}, back at the top`);
                }
            }
            await p.evaluate("OVStreamHealthEvents.renderSummary(document.getElementById('bc-stream-health'), null)");

            // (3) Audio before and after the microphone is allowed, and an OBS slot: one column, the bar stays
            await p.evaluate("window._glCameraAllowed = false; card('browser', 'mic_only'); toTop()");
            let a = await p.evaluate(measure);
            assert.ok(oneColumn(a), `${tag} audio: one column before the microphone is on (${a.cardDisplay} ${a.cardCols}, title ${Math.round(a.title.w)} of ${Math.round(a.card.w)})`);
            await p.evaluate('requestMediaPermissions()');
            assert.strictEqual(await p.evaluate("document.getElementById('gl-preview').classList.contains('is-allowed')"), true, `${tag} audio: the microphone is on`);
            a = await p.evaluate(measure);
            assert.ok(oneColumn(a), `${tag} audio: still one column once the microphone is on (${a.cardDisplay} ${a.cardCols}, title ${Math.round(a.title.w)} of ${Math.round(a.card.w)})`);
            assert.ok(a.barPos === 'fixed' && a.docW === a.vw, `${tag} audio: Go Live stays at the bottom, no sideways scroll`);
            await p.evaluate("card('rtmp', 'camera')");
            const o = await p.evaluate(measure);
            assert.ok(oneColumn(o) && o.docW === o.vw, `${tag} OBS: the encoder setup keeps its one column, also after a camera was allowed (${o.cardDisplay} ${o.cardCols})`);

            // (2) Streamer setup and New slot: both pressable with no slots, one slot, three long titles at either end
            const long = ['Walking around town all evening with the whole crew', 'Late night cooking: three courses and a dessert', 'Saturday chess, blitz and bullet against chat'];
            for (const [label, titles] of [['no slots', []], ['one slot', ['Walking around town']], ['three long slots', long]]) {
                await p.evaluate(`slots(${JSON.stringify(titles)}); window._glCameraAllowed = true; card('browser', 'camera'); toTop()`);
                const t = `${tag} ${label}`;
                assert.deepStrictEqual(await press(p, '#bc-stream-manager > h1 .glw-open-btn'), ['setup'], `${t}: Streamer setup takes its press`);
                if (!titles.length) {
                    await p.evaluate("document.getElementById('bc-first-go').scrollIntoView({ block: 'center', behavior: 'instant' })");
                    assert.deepStrictEqual(await press(p, '#bc-first-go'), ['first-browser'], `${t}: the first-run button takes its press`);
                    await p.evaluate("toTop()");
                    assert.deepStrictEqual(await press(p, '#bc-stream-manager > h1 .glw-open-btn'), ['setup'], `${t}: Streamer setup takes its press at the top again`);
                    continue;
                }
                for (const end of ['start', 'end']) {
                    await p.evaluate(`(() => { const l = document.getElementById('bc-ws-list'); l.scrollTo({ left: ${end === 'end' ? 'l.scrollWidth' : 0}, behavior: 'instant' }); })()`);
                    assert.deepStrictEqual(await press(p, '.gl-slot--add'), ['new-slot'], `${t}, scrolled to the ${end}: New slot takes its press`);
                    assert.deepStrictEqual(await press(p, '#bc-stream-manager > h1 .glw-open-btn'), ['setup'], `${t}, scrolled to the ${end}: Streamer setup takes its press`);
                }
                // every slot can be reached: scrolled into the row's view, it takes its own press
                for (let i = 1; i <= titles.length; i++) {
                    await p.evaluate(`document.querySelectorAll('.gl-slot:not(.gl-slot--add)')[${i - 1}].scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' })`);
                    assert.deepStrictEqual(await press(p, `.gl-slot:not(.gl-slot--add):nth-child(${i})`), [`slot-${i}`], `${t}: slot ${i} takes its press`);
                }
            }
            await p.close();
        }
        console.log('studio-landscape-chrome: passed');
    } finally {
        await browser.close();
        server.close();
    }
})().catch((e) => { console.error(e); process.exit(1); });
