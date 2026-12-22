'use strict';
// Exercise Live's real route renderer, full documents, CSS, and client handlers. Only the
// account/channel/recording transport is synthetic; no camera, player server or provider is needed.
const assert = require('node:assert/strict');
const path = require('node:path');
const express = require('express');
const h = require('openvibe-shared/browser-harness');
const shared = require('openvibe-shared/files');
const { BUILTIN_THEMES } = require('openvibe-shared/builtin-themes');
const { afterPaint, gotoReady, localChromeArgs } = require('./helpers/chrome-ready');

if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) {
    console.log('live-polish-targets-chrome: skipped (no Chrome)');
    process.exit(0);
}

const assets = require('../server/web/assets');
const { shellHtml } = require('../server/seo/pages');
const publicDir = assets.PUBLIC_DIR;
assets.setSharedDir(path.dirname(shared.path('theme-loader.js')));
const app = express();
const viewer = { id: 91, username: 'polish_viewer', display_name: 'Local Viewer', role: 'user' };
const channel = (username) => ({ id: 71, user_id: 71, username, display_name: username === 'polish_live' ? 'Polish Live' : 'Polish Offline' });
const stream = { id: 404, user_id: 71, username: 'polish_live', title: 'Test broadcast', is_live: 1, protocol: 'rtmp',
    viewer_count: 17, ai_viewer_count: 3, started_at: new Date(Date.now() - 900000).toISOString() };
const slot = { id: 72, slug: 'studio-fixture', title: 'Studio fixture', streaming_method: 'browser', protocol: 'webrtc' };
const robot = (port) => ({ robot_id: 'polish-fixture', controls_mode: 'overlay', url: 'http://localhost:' + port + '/fixture/bot/embed' });
// The real player clips a Bot iframe to its reported control rectangles. A blocked remote
// frame can never report those bounds and would cover the entire picture in the fixture.
app.get('/fixture/bot/embed', (req, res) => {
    const parent = JSON.stringify('http://127.0.0.1:' + req.socket.localPort);
    res.type('html').send('<!doctype html><meta charset="utf-8"><button type="button">Inert control</button><script>' +
        'addEventListener("load", () => window.parent.postMessage({ type:"ov-bot-size", robot_id:"polish-fixture",' +
        ' mode:"overlay", hit:[{x:4,y:4,w:46,h:36}] }, ' + parent + '));</script>');
});
// Small, silent synthetic WebM (a plain gray picture, 64x36); the DVR plays it from this loopback origin.
const recording = Buffer.from('GkXfo59ChoEBQveBAULygQRC84EIQoKEd2VibUKHgQJChYECGFOAZwEAAAAAAAJiEU2bdLpNu4tTq4QVSalmU6yBoU27i1OrhBZUrmtTrIHWTbuMU6uEElTDZ1OsggEjTbuMU6uEHFO7a1OsggJM7AEAAAAAAABZAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAVSalmsCrXsYMPQkBNgIxMYXZmNjEuNy4xMDNXQYxMYXZmNjEuNy4xMDNEiYhAp3AAAAAAABZUrmvIrgEAAAAAAAA/14EBc8WIZFnrHzfkp8ycgQAitZyDdW5kiIEAhoVWX1ZQOIOBASPjg4QdzWUA4JCwgUC6gSSagQJVsIRVuYEBElTDZ/tzc59jwIBnyJlFo4dFTkNPREVSRIeMTGF2ZjYxLjcuMTAzc3PWY8CLY8WIZFnrHzfkp8xnyKFFo4dFTkNPREVSRIeUTGF2YzYxLjE5LjEwMSBsaWJ2cHhnyKFFo4hEVVJBVElPTkSHkzAwOjAwOjAzLjAwMDAwMDAwMAAfQ7Z1QKPngQCjpoEAAICwAgCdASpAACQAAEcIhYWIhYSIAgIABo5iE2eZjy8A/mgAo5aBAfQA0QEABRCsABgAGFgv9AAIjAAAo5aBA+gA0QEABRCsABgAGFgv9AAIjAAAo5aBBdwA0QEABRCsABgAGFgv9AAIjAAAo5aBB9AA0QEABRCsABgAGFgv9AAIjAAAo5aBCcQA0QEABRCsABgAGFgv9AAIjAAAHFO7a5G7j7OBALeK94EB8YIBo/CBAw==', 'base64');
app.get('/fixture/recording.webm', (_req, res) => res.type('video/webm').send(recording));
app.use('/api', (req, res) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') return res.status(405).json({ error: 'fixture is read-only' });
    if (req.path === '/auth/me') return res.json({ user: viewer });
    // Use a returning signed-in streamer, so the unrelated first-run wizard doesn't cover classic chat.
    if (req.path === '/streams/managed') return res.json({ managed_streams: [slot] });
    if (req.path === '/streams/managed/' + slot.id + '/profile') return res.json({ managed_stream: slot, broadcast_settings: {} });
    if (req.path === '/streams/managed/' + slot.id + '/history') return res.json({ sessions: [] });
    const m = /^\/streams\/channel\/(polish_live|polish_offline)(\/live)?$/.exec(req.path);
    if (m) {
        const live = m[1] === 'polish_live';
        return res.json({ channel: channel(m[1]), streams: live ? [stream] : [],
            managed_streams: [], ...(live && !m[2] ? { bot_embed: robot(req.socket.localPort) } : {}) });
    }
    if (req.path === '/streams/404') return res.json({ stream, username: stream.username, user_id: stream.user_id });
    if (req.path.startsWith('/search')) return res.json({ results: [] });
    return res.status(404).json({ error: 'no fixture for this request' });
});
app.use('/shared', (req, res, next) => {
    const file = path.basename(req.path);
    if (file !== req.path.slice(1) || !shared.isBrowserFile(file)) return next();
    return res.sendFile(shared.path(file));
});
for (const url of Object.keys(require('../server/web/critical-css').SUBSETS)) app.get(url, assets.serveCoreCss);
for (const prefix of ['/js', '/css', '/fragments']) {
    app.use(prefix, assets.versionedStatic(prefix), express.static(path.join(publicDir, prefix.slice(1))));
}
app.get(['/popout/:user', '/popout/:user/:id'], (_req, res) => res.type('html').send(assets.document('popout-chat.html').html));
app.get(['/@polish_live', '/@polish_offline', '/broadcast', '/search'], (req, res, next) => {
    shellHtml(req.path, 200).then((html) => res.type('html').send(html), next);
});
app.use(express.static(publicDir, { index: false }));
const wait = (fn, opts = {}) => h.eventually(fn, { timeout: 8000, every: 60, ...opts });
const evalPage = (p, fn, ...args) => p.evaluate('(' + fn.toString() + ')(...'+ JSON.stringify(args) + ')');
const visible = (p, selector) => evalPage(p, (sel) => {
    const e = document.querySelector(sel);
    return !!(e && e.getClientRects().length && getComputedStyle(e).visibility === 'visible');
}, selector);
function shape(selector) {
    const e = document.querySelector(selector);
    if (!e) return { missing: true };
    const r = e.getBoundingClientRect();
    const p = [[0.5,0.5], [0.2,0.5], [0.8,0.5], [0.5,0.2], [0.5,0.8]];
    const hit = p.map(([fx,fy]) => {
        const x = r.left + r.width*fx, y = r.top + r.height*fy, reached = document.elementFromPoint(x,y);
        return reached === e || e.contains(reached) ? null : (reached && (reached.id || String(reached.className) || reached.tagName)) || 'outside';
    });
    return { w:r.width, h:r.height, left:r.left, right:r.right, top:r.top, bottom:r.bottom,
        viewport:innerWidth, height:innerHeight, x:r.left+r.width/2, y:r.top+r.height/2,
        hidden: getComputedStyle(e).visibility !== 'visible' || !e.getClientRects().length,
        verdict: hit.every(x=>x===null), hit };
}
async function target(p, selector, label, { min = 44, scroll = true } = {}) {
    let measured;
    await wait(async () => {
        if (scroll) await evalPage(p, (sel) => document.querySelector(sel)?.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' }), selector);
        await p.evaluate('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
        measured = await evalPage(p, shape, selector);
        const m = measured;
        assert.ok(!m.missing && !m.hidden && m.w >= min - .25 && m.h >= min - .25, label + ' target: ' + JSON.stringify(m));
        assert.ok(m.left >= -.5 && m.right <= m.viewport + .5 && m.top >= -.5 && m.bottom <= m.height + .5 && m.verdict,
            label + ' must be reachable in the viewport: ' + JSON.stringify(m));
    }, { timeout: 2300 });
    return measured;
}
async function press(p, m, width) {
    if (width < 700) {
        await p.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: m.x, y: m.y }] });
        await p.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    } else {
        await p.send('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', x: m.x, y: m.y, clickCount: 1 });
        await p.send('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', x: m.x, y: m.y, clickCount: 1 });
    }
}
function currentTheme(id) { return BUILTIN_THEMES.find(t => t.id === id).variables['--bg-primary']; }
async function theme(p, id, label) {
    await wait(async () => assert.equal(await p.evaluate("getComputedStyle(document.documentElement).getPropertyValue('--bg-primary').trim()"), currentTheme(id), label + ' computed theme'));
}
async function tools(p, row, minButtons, label, reserve = false) {
    await wait(async () => assert.ok(await visible(p, row), label + ' active tools row'));
    const buttons = await evalPage(p, (sel) => [...document.querySelector(sel).children].map((e,i) => ({
        i, hit: e.tagName === 'BUTTON' && e.getClientRects().length > 0 && getComputedStyle(e).visibility === 'visible',
    })).filter(e => e.hit).map(e => e.i+1), row);
    assert.ok(buttons.length >= minButtons, label + ' actual tools: ' + buttons.length);
    for (const i of buttons) await target(p, row + ' > :nth-child(' + i + ')', label + ' tool ' + i);
    if (reserve) {
        const a = await evalPage(p, (sel) => {
            const e = document.querySelector(sel), children = [...e.children];
            const withTools = e.getBoundingClientRect().height;
            e.replaceChildren();
            const empty = e.getBoundingClientRect().height;
            e.replaceChildren(...children);
            return { withTools, empty };
        }, row);
        assert.ok(a.empty >= 48 && Math.abs(a.empty - a.withTools) <= .5, label + ' reserved tools height: ' + JSON.stringify(a));
    }
}
const go = (p, base, route) => gotoReady(p, base + route);

async function live(p, base, width, id) {
    const at = '/@polish_live ' + width + ' ' + id;
    await go(p, base, '/@polish_live');
    await theme(p, id, at);
    await wait(async () => {
        assert.ok(await visible(p,'#ch-live-area .video-controls'), at + ' live player mounted');
        assert.ok(await visible(p,'#ch-bot-mode-btn'), at + ' live payload mounted the real robot switch');
        assert.equal(await p.evaluate("typeof switchToDVR"), 'function');
    });
    for (const [count,ai] of [[1,0],[17,3]]) {
        await evalPage(p, (n, a) => {
            // Model the local recorder response, then enter rewind through the production controller.
            Object.assign(dvrState, { active:true, seekable:true, duration:200, vodId:12, vodFile:'/fixture/recording.webm',
                isLive:true, streamStartTime:Date.now()-900000 });
            showDVRControls();
            switchToDVR(1);
            updateDVRUI();
            _setWatchedViewerPlaces({ id: 404, viewer_count: n - a, ai_viewer_count: a });
        }, count, ai);
        await wait(async () => assert.ok(await p.evaluate("document.getElementById('video-element').readyState >= 2"), at + ' local DVR frame available'));
        // A fixture has no network decoder callback; advance the real player from its startup screen on the real frame.
        await p.evaluate("_hidePlayerPlaceholder('video')");
        await p.evaluate("document.querySelector('#video-container').scrollIntoView({block:'center', inline:'nearest', behavior:'instant'})");
        await afterPaint(p);
        // A phone has no hovering mouse. Tap the picture (not a seek or another control)
        // through CDP, so Chromium runs the same touch and compatibility events as on device.
        // On desktop, a native pointer hover paints the toolbar instead.
        const picture = await wait(async () => {
            const point = await evalPage(p, () => {
                const container = document.querySelector('#video-container'), r = container.getBoundingClientRect();
                const bar = container.querySelector('.video-overlay').getBoundingClientRect();
                let best = null, distance = 0;
                // The browser may adjust a finger near a click target. Use a point away from
                // the toolbar, not just a pixel on the picture side of DOM hit-testing.
                for (const fy of [.04, .1, .2, .32, .5, .75, .94]) for (const fx of [.5, .25, .75]) {
                    const x = Math.round(r.left + r.width*fx), y = Math.round(r.top + r.height*fy);
                    if (x < 1 || x >= innerWidth || y < 1 || y >= innerHeight) continue;
                    const gap = Math.max(bar.top - y, y - bar.bottom);
                    if (gap <= distance) continue;
                    const hit = document.elementFromPoint(x,y);
                    if (container.contains(hit) && hit.matches('#video-container, #video-element, #video-canvas')) {
                        best = { x, y }; distance = gap;
                    }
                }
                return best;
            });
            assert.ok(point, at + ' viewport shows the actual picture, clear of toolbar and overlays');
            return point;
        });
        const seekSeq = await p.evaluate('dvrState.seekSeq');
        if (width < 700) {
            await p.evaluate("window.polishTouchTarget = null; document.addEventListener('pointerdown', e => { if (e.isTrusted && e.pointerType === 'touch') window.polishTouchTarget = e.target.id; }, { capture:true, once:true });");
            await press(p, picture, width);
            assert.match(await p.evaluate('window.polishTouchTarget'), /^(video-container|video-element|video-canvas)$/, at + ' trusted tap reached the picture, not a control');
        } else await p.send('Input.dispatchMouseEvent', { type:'mouseMoved', ...picture });
        await wait(async () => {
            const painted = await evalPage(p, ({x,y}) => {
                const container = document.querySelector('#video-container');
                return { opacity:Number(getComputedStyle(container.querySelector('.video-overlay')).opacity), hovered:container.matches(':hover'),
                    state:container.className, hit:document.elementFromPoint(x,y)?.id };
            }, picture);
            assert.ok(painted.opacity > .5, at + ' player controls painted for ' + count + ' viewers: ' + JSON.stringify(painted));
        });
        assert.equal(await p.evaluate('dvrState.seekSeq'), seekSeq, at + ' revealing controls did not seek');
        assert.equal(await p.evaluate("document.querySelector('#vc-viewers').textContent"), String(count), at + ' viewer count shown while rewound');
        assert.equal(await p.evaluate("document.querySelector('#vc-ai').hidden"), ai === 0, at + ' AI count visibility while rewound');
        if (ai) assert.equal(await p.evaluate("document.querySelector('#vc-ai').textContent"), '· ' + ai + ' AI', at + ' AI count value while rewound');
        assert.equal(await p.evaluate('dvrState.isLive'), false, at + ' is rewound');
        await target(p, '#dvr-live-btn', at + ' Jump to live');
        await target(p, '#viewer-count-badge', at + ' viewer count ' + count);
        await target(p, '#ch-bot-mode-btn', at + ' robot switch', { min: 40 });
        const fs = await target(p, '#btn-fullscreen', at + ' fullscreen beside DVR and robot', { min: width < 700 ? 44 : 40 });
        const enclosing = await p.evaluate("(() => { const x=document.querySelector('#btn-fullscreen').getBoundingClientRect(), y=document.querySelector('.video-controls').getBoundingClientRect(); return x.left>=y.left-.5 && x.right<=y.right+.5 && x.top>=y.top-.5 && x.bottom<=y.bottom+.5; })()");
        assert.ok(enclosing, at + ' fullscreen must remain within the player’s own toolbar');
        if (count === 1 && width >= 700) await keyboardWake(p, at);
        if (count === 17) {
            await press(p, fs, width);
            await wait(async () => assert.ok(await p.evaluate("!!document.fullscreenElement || !!document.querySelector('.video-container.is-viewport-fullscreen')"), at + ' fullscreen control can be pressed'));
            await p.evaluate("document.fullscreenElement ? document.exitFullscreen() : document.getElementById('btn-fullscreen').click()");
        }
    }
    // Rewound chat is read-only; return to the live composer through the mounted control.
    await press(p, await target(p, '#dvr-live-btn', at + ' return to live chat'), width);
    await wait(async () => assert.equal(await p.evaluate('dvrState.isLive'), true, at + ' back at live'));
    if (width < 700 && await visible(p, '#mobile-chat-toggle')) {
        const opener = await target(p, '#mobile-chat-toggle', at + ' chat opener', { min: 36 });
        await press(p, opener, width);
    }
    await tools(p, '#chat-sidebar .chat-tools-row', 4, at + ' live chat', true);
}
// Review follow-up: the bar fades when the pointer leaves the player, and a keyboard user who Tabs to
// Fullscreen must see the control they reached. Real Tab key events through CDP, no hover anywhere.
async function keyboardWake(p, at) {
    const opacity = "+getComputedStyle(document.querySelector('#video-container .video-overlay')).opacity";
    const away = await evalPage(p, () => {
        const r = document.querySelector('#video-container').getBoundingClientRect();
        return { x: Math.round(r.left + r.width / 2), y: r.top >= 4 ? Math.floor(r.top) - 3 : Math.min(innerHeight - 2, Math.ceil(r.bottom) + 3) };
    });
    await p.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...away });
    await wait(async () => assert.ok(await p.evaluate(opacity) < .1, at + ' bar hidden with the pointer away from the player'));
    // Focus the tabbable control just before Fullscreen, then press a real Tab.
    const prior = await evalPage(p, () => {
        const all = [...document.querySelectorAll('button, a[href], input, select, textarea, [tabindex]')].filter((e) =>
            e.tabIndex >= 0 && !e.disabled && e.getClientRects().length && getComputedStyle(e).visibility === 'visible');
        const i = all.indexOf(document.getElementById('btn-fullscreen'));
        if (i < 1) return null;
        all[i - 1].focus({ preventScroll: true });
        return document.activeElement === all[i - 1];
    });
    assert.ok(prior, at + ' a tabbable control precedes Fullscreen');
    await p.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 });
    await p.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 });
    assert.equal(await p.evaluate("document.activeElement?.id + ' ' + document.activeElement?.matches(':focus-visible')"), 'btn-fullscreen true', at + ' Tab reached Fullscreen');
    await wait(async () => assert.ok(await p.evaluate(opacity) > .5, at + ' keyboard focus on Fullscreen shows the bar'));
    await p.evaluate("document.activeElement.blur()");
}
async function offline(p, base, width, id) {
    const at = '/@polish_offline ' + width + ' ' + id;
    await go(p, base, '/@polish_offline');
    await theme(p, id, at);
    await wait(async () => assert.ok(await visible(p, '#ch-offline-area'), at + ' offline state'));
    if (width < 700 && await visible(p, '#mobile-chat-toggle')) {
        const opener = await target(p, '#mobile-chat-toggle', at + ' chat opener', { min: 36 });
        await press(p, opener, width);
    }
    await tools(p, '#offline-global-chat .chat-tools-row', 4, at + ' offline chat', true);
}
async function broadcast(p, base, width, id) {
    const at = '/broadcast ' + width + ' ' + id;
    const studioPath = '/@' + encodeURIComponent(viewer.username) + '/studio';
    await gotoReady(p, base + '/broadcast', {
        canonicalPath: studioPath,
        mounted: '#page-broadcast #bc-stream-manager .glw-open-btn',
    });
    await theme(p, id, at);
    await wait(async () => {
        assert.equal(await p.evaluate("typeof showBrowserBroadcast"), 'function', at + ' classic studio loaded');
        assert.equal(await p.evaluate('currentUser?.username'), viewer.username, at + ' signed-in studio');
        assert.equal(await p.evaluate('location.pathname'), studioPath, at + ' canonical address for this account');
    });
    // Restore the classic live browser panel through its own UI controller without acquiring media.
    await p.evaluate('showBrowserBroadcast()');
    if (width < 700) {
        await p.evaluate('toggleBroadcastMobileChat()');
        await afterPaint(p, ['#bc-chat-sidebar']);
    }
    await tools(p, '#bc-chat-sidebar .chat-tools-row', 3, at + ' classic chat', true);
}
async function search(p, base, width, id) {
    const at = '/search ' + width + ' ' + id;
    await go(p, base, '/search');
    await theme(p, id, at);
    await wait(async () => assert.ok(await visible(p, '#page-search .ls-type'), at + ' mounted search filters'));
    const selector = '#page-search .ls-type[data-ls-type]';
    for (const type of ['', 'channel', 'vod', 'clip']) {
        const m = await target(p, selector + '[data-ls-type="' + type + '"]', at + ' ' + (type || 'All'));
        await press(p, m, width);
        await wait(async () => assert.equal(await p.evaluate("document.querySelector("+JSON.stringify(selector + '[aria-pressed="true"]')+")?.dataset.lsType"), type, at + ' selected pill'));
    }
}
async function popout(p, browser, base, width, id) {
    const at = '/popout/polish_live ' + width + ' ' + id;
    // A real same-origin opener supplies the site's theme through the production standalone page's own inheritTheme().
    const { targetInfo: owner } = await p.send('Target.getTargetInfo');
    if (width >= 700) {
        const opener = '#chat-sidebar button[title="Pop Out Chat"]';
        const m = await target(p, opener, at + ' opener', { min: 32 });
        // CI's Chrome measured 30.39x27.52 where this machine passed: the box came from the system font's
        // line box. Render the label under each generic family; the opener keeps one size under all of them.
        const sizes = await evalPage(p, (sel) => {
            const e = document.querySelector(sel), was = e.style.fontFamily;
            const out = ['serif', 'sans-serif', 'monospace', 'cursive', 'system-ui'].map((f) => {
                e.style.fontFamily = f;
                const r = e.getBoundingClientRect();
                return f + ' ' + r.width.toFixed(2) + 'x' + r.height.toFixed(2);
            });
            e.style.fontFamily = was;
            return out;
        }, opener);
        assert.equal(new Set(sizes.map(x => x.split(' ')[1])).size, 1, at + ' opener size must not depend on the font: ' + sizes.join(', '));
        await press(p, m, width);
    } else {
        // Live deliberately hides the popout opener on narrow channel layouts. Exercise the
        // same standalone URL directly at that width, retaining its real themed opener.
        await p.evaluate("window.open("+JSON.stringify(base + '/popout/polish_live/404')+", 'polish-chat', 'popup=yes'); true");
    }
    let opened;
    await wait(async () => {
        const { targetInfos } = await browser.send('Target.getTargets');
        opened = targetInfos.find(t => t.openerId === owner.targetId && t.url.includes('/popout/polish_live'));
        assert.ok(opened, at + ' real chat popout');
    });
    const { sessionId } = await browser.send('Target.attachToTarget', { targetId: opened.targetId, flatten: true });
    const send = (m, params = {}) => browser.send(m, params, sessionId);
    const pp = {
        send, evaluate: async (expression) => {
            const e = await send('Runtime.evaluate', { expression, returnByValue:true, awaitPromise:true });
            if (e.exceptionDetails) throw Error(e.exceptionDetails.exception?.description || e.exceptionDetails.text);
            return e.result?.value;
        },
    };
    try {
        await send('Emulation.setDeviceMetricsOverride', { width, height:844, deviceScaleFactor:1, mobile:width<700 });
        if (width < 700) await send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
        await theme(pp, id, at);
        await tools(pp, '.pc-chat-col .chat-tools-row', 4, at + ' real standalone chat', true);
    } finally { await browser.send('Target.closeTarget', { targetId: opened.targetId }); }
}
(async () => {
    const server = app.listen(0, '127.0.0.1');
    await new Promise((resolve, reject) => { server.once('listening', resolve); server.once('error', reject); });
    const base = 'http://127.0.0.1:' + server.address().port;
    const browser = await h.launch({ args: [...localChromeArgs.map(arg => arg.startsWith('--host-resolver-rules=') ? arg + ', EXCLUDE localhost' : arg), '--disable-popup-blocking'] });
    try {
        for (const width of [390,1280]) for (const id of ['paper','vibe']) {
            const ctx = await browser.newContext(), p = await h.openPage(browser, ctx, { width, height:844 });
            try {
                // Keep deterministic, genuine Shared Paper & Vibe; no credentials or location/network grants.
                await p.send('Network.setCookie', { url:base, name:'ov_theme_id', value:id });
                await p.send('Page.addScriptToEvaluateOnNewDocument', { source: [
                    "localStorage.setItem('ov_display', JSON.stringify({seasonal:'off',scheme:'manual',motion:'off'}));",
                    "localStorage.setItem('token','local-polish-fixture');",
                ].join('') });
                await live(p, base, width, id);
                await popout(p, browser, base, width, id);
                await offline(p, base, width, id);
                await broadcast(p, base, width, id);
                await search(p, base, width, id);
                console.log('live-polish-targets-chrome ' + width + ' ' + id + ': live/DVR, popout, offline, Broadcast and Search passed');
            } finally { await p.close(); await ctx.dispose(); }
        }
    } finally { await browser.close().catch(() => {}); server.close(); }
})().catch((e) => { console.error(e); process.exit(1); });
