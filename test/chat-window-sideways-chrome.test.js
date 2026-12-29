'use strict';
/**
 * The floating Global Chat window on a phone held sideways, in a real Chrome (the owner, 12-28: "This interface is terrible on
 * mobile."): it was a 200 px high computer window with its top under the navbar. The window's own markup (index.html) and
 * styles, under a bar as high in the stack as the network's navbar. Upright and on a computer it stays what it was.
 */
const assert = require('assert'), fs = require('fs'), http = require('http'), os = require('os'), path = require('path');
const h = require('openvibe-shared/browser-harness');
if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) { console.log('chat-window-sideways-chrome: skipped (no Chrome)'); process.exit(0); }
const read = (f) => fs.readFileSync(path.join(__dirname, '..', 'public', f), 'utf8');

const index = read('index.html'), from = index.indexOf('<div id="floating-chat-widget"'), last = 'onmousedown="fcwStartResize(event)"></div>';
const markup = index.slice(from, index.indexOf('</div>', index.indexOf(last, from) + last.length) + 6)
    .replace('style="display:none"', '').replace('class="floating-chat-widget"', 'class="floating-chat-widget is-chat-app is-chat-ready"')
    .replace('<div class="fcw-body">', '<div class="fcw-body"><div class="fcw-app"></div>');
assert.ok(from > 0 && markup.includes('fcwClose()') && markup.includes('fcw-app') && markup.includes(last), 'the window is in index.html');
const PAGE = `<!doctype html><html data-theme="dark"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>${read('css/style.css')}</style><style>${read('css/features/chat-window.css')}</style></head>
<body><div id="bar" style="position:fixed;inset:0 0 auto 0;height:56px;z-index:10021;background:#123"></div>${markup}</body></html>`;

const READ = `(() => { const w = document.getElementById('floating-chat-widget'), r = (e) => { const b = e.getBoundingClientRect(); return { l: Math.round(b.left), t: Math.round(b.top), r: Math.round(b.right), b: Math.round(b.bottom), w: Math.round(b.width), h: Math.round(b.height) }; };
    const close = w.querySelector('[title="Close"]'), c = r(close), top = document.elementFromPoint((c.l + c.r) / 2, (c.t + c.b) / 2), app = r(w.querySelector('.fcw-app')), head = document.elementFromPoint((app.l + app.r) / 2, app.t + 10);
    return { win: r(w), app, close: c, closeOnTop: !!top && close.contains(top), appOnTop: !!head && w.contains(head), grip: getComputedStyle(w.querySelector('.fcw-resize-handle')).display,
        shown: [...w.querySelectorAll('.fcw-header-btns button')].filter((b) => b.getClientRects().length).length, vw: document.documentElement.clientWidth, vh: innerHeight, wide: document.documentElement.scrollWidth - document.documentElement.clientWidth }; })()`;

(async () => {
    const server = http.createServer((q, s) => { s.writeHead(q.url === '/' ? 200 : 404, { 'content-type': 'text/html; charset=utf-8' }); s.end(q.url === '/' ? PAGE : ''); });
    await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-chatwin-'));
    const browser = await h.launch({ tmpDir });
    const at = async (width, height, before = '') => {
        const page = await h.openPage(browser, await browser.newContext(), { width, height });
        await page.goto(`http://127.0.0.1:${server.address().port}/`, { maxMs: 8000 });
        await page.evaluate(`(async () => { ${before}; await Promise.allSettled(document.getAnimations().map((a) => a.finished)); })()`);
        const v = await page.evaluate(READ);
        await page.close();
        return v;
    };
    try {
        for (const [w, hgt] of [[878, 321], [740, 300], [667, 375]]) {
            const v = await at(w, hgt), key = `${w}x${hgt} ${JSON.stringify(v)}`;
            assert.deepStrictEqual([v.win.t, v.win.b, v.win.r], [0, v.vh, v.vw], `the whole height, at the right edge: ${key}`);
            assert.ok(v.app.h >= v.vh - 2, `all of it is the chat's: ${key}`);
            assert.ok(v.win.w >= 340 && v.win.l >= v.vw * 0.4, `wide enough to read, the page still beside it: ${key}`);
            assert.ok(v.appOnTop, `over the navbar, not under it: ${key}`);
            assert.ok(v.closeOnTop && v.close.w >= 44 && v.close.h >= 44 && v.close.t >= 0 && v.close.r <= v.win.l + 1, `one thumb-sized way to close it, on its edge: ${key}`);
            assert.deepStrictEqual([v.shown, v.grip, v.wide], [1, 'none', 0], `one button, nothing to drag: ${key}`);
        }
        // Dragged on a computer-sized page before: the place written on the element gives way.
        const moved = await at(878, 321, `Object.assign(document.getElementById('floating-chat-widget').style, { left: '40px', top: '60px', right: 'auto', bottom: 'auto', width: '300px', height: '260px' })`);
        assert.deepStrictEqual([moved.win.t, moved.win.b, moved.win.r], [0, moved.vh, moved.vw], 'a place it was dragged to does not count here');
        // A keyboard on the screen: chat-window.js writes the height it leaves.
        const keys = await at(878, 321, `document.getElementById('floating-chat-widget').style.setProperty('--fcw-vh', '150px')`);
        assert.deepStrictEqual([keys.win.t, keys.win.b], [0, 150], 'it ends where the keyboard starts');

        const phone = await at(412, 760);
        assert.deepStrictEqual([phone.win.l, phone.win.r, phone.win.b], [0, phone.vw, phone.vh], 'upright: the sheet from the bottom, as before');
        const desk = await at(1280, 800);
        assert.deepStrictEqual([desk.win.w, desk.win.h, desk.shown, desk.grip === 'none'], [400, 620, 2, false], 'on a computer: the window, as before');
    } finally {
        await browser.close(); server.close(); fs.rmSync(tmpDir, { recursive: true, force: true });
    }
    console.log('chat window sideways: all checks passed');
})().catch((e) => { console.error(e); process.exit(1); });
