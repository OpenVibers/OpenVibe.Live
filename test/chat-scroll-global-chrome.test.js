'use strict';
// Global chat on the REAL /chat route wears Shared ov-scroll (data-ov-scroll="overlay end", plan-chat-overhaul §4):
// the real server, fragment, Shared navbar (which loads ov-scroll.js) and chat.js, on a stub chat socket, at 1280 px.
//   - the list mounts the rail first and "Jump to the end" last; at the end the Jump is not there;
//   - scrolled up with the wheel it shows inside the list and takes the click;
//   - a message arriving while scrolled up: chat's "1 new message" shows and the Jump steps aside (one way back, not
//     two stacked), and a keyboard on the Jump moves to it rather than falling to the page;
//   - the click on it takes the list to its end and both go;
//   - rows that read the list's last row or count its rows skip the scroll parts: consecutive Friendly-chat folds
//     share one line, and a trim to N keeps N rows and the rail.
const assert = require('assert'), fs = require('fs'), os = require('os'), path = require('path');
const h = require('openvibe-shared/browser-harness');
const crawl = require('./security-crawl');
const { afterPaint } = require('./helpers/chrome-ready');
if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) { console.log('chat-scroll-global-chrome: skipped (no Chrome)'); process.exit(0); }

const state = `(() => {
    const list = document.getElementById('global-chat-messages');
    const e = list && list.querySelector(':scope > .ovs-end'), rail = list && list.querySelector(':scope > .ovs-rail');
    if (!e) return { mounted: false };
    const r = e.getBoundingClientRect(), l = list.getBoundingClientRect(), cs = getComputedStyle(e);
    const x = r.left + r.width / 2, y = r.top + r.height / 2, hit = document.elementFromPoint(x, y);
    const ind = document.querySelector('#page-chat .chat-new-msgs-indicator');
    const indShown = !!ind && getComputedStyle(ind).display !== 'none' && ind.getClientRects().length > 0;
    const ir = indShown ? ind.getBoundingClientRect() : null;
    return {
        mounted: true, away: list.classList.contains('ovs-away'),
        shown: cs.display !== 'none' && cs.visibility === 'visible' && Number(cs.opacity) > 0.9 && cs.pointerEvents !== 'none',
        inside: r.top >= l.top - 1 && r.bottom <= l.bottom + 1,
        hitsJump: !!hit && (hit === e || e.contains(hit)), x, y,
        firstIsRail: list.firstElementChild === rail, lastIsJump: list.lastElementChild === e,
        rows: [...list.children].filter((n) => n !== rail && n !== e).length,
        atEnd: list.scrollTop >= list.scrollHeight - list.clientHeight - 2,
        indicator: indShown ? ind.textContent.trim() : null, ix: ir && ir.left + ir.width / 2, iy: ir && ir.top + ir.height / 2,
        focus: document.activeElement === e ? 'jump' : document.activeElement === ind ? 'indicator' : document.activeElement === list ? 'list'
            : document.activeElement === document.body ? 'body' : String(document.activeElement && (document.activeElement.id || document.activeElement.className)),
    };
})()`;

(async () => {
    const tmp = crawl.tempEnv('ovscrollglobal'); const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ovscrollglobal-'));
    let browser = null, srv = null;
    try {
        await crawl.seed(tmp, `(async()=>{const db=require('./server/db/database');await db.initDb();return {};})()`);
        browser = await h.launch({ tmpDir: dir });
        srv = await crawl.boot(tmp);
        const page = await h.openPage(browser, await browser.newContext(), { width: 1280, height: 800 });
        // The chat socket is a stub the test speaks through; the app renders every row itself.
        const seed = `(() => { const Native = window.WebSocket; window.__ws = [];
            function W(url) { if (!/\\/ws\\/chat/.test(String(url))) return new Native(url); const self = this; window.__ws.push(self); self.url = url; self.readyState = 0;
                setTimeout(() => { self.readyState = 1; if (self.onopen) self.onopen({}); }, 20); }
            Object.assign(W, { CONNECTING: 0, OPEN: 1, CLOSING: 2, CLOSED: 3 });
            W.prototype.send = function () {}; W.prototype.close = function () { this.readyState = 3; if (this.onclose) this.onclose({}); };
            window.WebSocket = W;
            window.__say = (id, text) => { for (const s of window.__ws) if (s.readyState === 1 && s.onmessage) s.onmessage({ data: JSON.stringify({ type: 'chat', id, user_id: 2, username: 'alex', display_name: 'Alex', message: text }) }); };
        })();`;
        await page.send('Page.addScriptToEvaluateOnNewDocument', { source: seed });
        await page.goto(srv.base + '/chat?classic=1', { maxMs: 20000 });
        await h.eventually(async () => {
            assert.ok(await page.evaluate("!!document.querySelector('#page-chat .global-chat-main:not([hidden])') && (window.__ws || []).some((s) => s.readyState === 1 && s.onmessage)"), 'the classic /chat route and its socket are up');
            const s = await page.evaluate(state);
            assert.ok(s.mounted, 'the real page loaded ov-scroll for the Global chat list');
            assert.ok(await page.evaluate("!!document.getElementById('ov-scroll-css')?.sheet"), 'and its stylesheet');
        }, { timeout: 15000 });
        await page.evaluate("for (let i = 1; i <= 80; i++) __say(1000 + i, 'line ' + i)");
        await afterPaint(page, ['#global-chat-messages .ovs-end']);
        let s = await page.evaluate(state);
        assert.ok(s.firstIsRail && s.lastIsJump, `the rail first and the Jump last: ${JSON.stringify(s)}`);
        assert.ok(s.atEnd && !s.away && !s.shown, `following the newest, there is no Jump: ${JSON.stringify(s)}`);

        // Scrolled up with the wheel: the Jump shows, inside the list, and takes the click.
        const box = await page.evaluate("(() => { const r = document.getElementById('global-chat-messages').getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()");
        await page.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: box.x, y: box.y, deltaX: 0, deltaY: -1500 });
        await h.eventually(async () => assert.ok((await page.evaluate(state)).away, 'the wheel took the list away from its end'));
        await afterPaint(page, ['#global-chat-messages .ovs-end']);
        s = await page.evaluate(state);
        assert.ok(s.shown && s.inside && s.hitsJump, `scrolled up, the Jump shows inside the list and takes the click: ${JSON.stringify(s)}`);
        assert.strictEqual(s.indicator, null, 'nothing new yet: no count');

        // A new message while scrolled up, with the keyboard on the Jump: one way back, and the keyboard goes with it.
        await page.evaluate("document.querySelector('#global-chat-messages > .ovs-end').focus()");
        assert.strictEqual((await page.evaluate(state)).focus, 'jump');
        await page.evaluate("__say(2001, 'new while away')");
        await afterPaint(page, ['#global-chat-messages .ovs-end', '#page-chat .chat-new-msgs-indicator']);
        s = await page.evaluate(state);
        assert.match(String(s.indicator), /1 new message/, `chat says what is below: ${JSON.stringify(s)}`);
        assert.ok(!s.shown, `and the Jump steps aside: one button back to the newest, not two stacked: ${JSON.stringify(s)}`);
        assert.strictEqual(s.focus, 'indicator', 'the keyboard on the Jump moved to the count, not to the page');

        // Its click: the end, and both go.
        await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: s.ix, y: s.iy });
        await page.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: s.ix, y: s.iy, button: 'left', clickCount: 1 });
        await page.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: s.ix, y: s.iy, button: 'left', clickCount: 1 });
        await h.eventually(async () => {
            const after = await page.evaluate(state);
            assert.ok(after.atEnd && after.indicator === null && !after.shown, `the count took the list to its end and both went: ${JSON.stringify(after)}`);
        });
        assert.ok(!await page.evaluate("document.getElementById('global-chat-messages').classList.contains('chat-new-below')"), 'the Jump may come back next time');

        // Away again, with nothing new: the Jump is back and does its job.
        await page.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: box.x, y: box.y, deltaX: 0, deltaY: -1500 });
        await h.eventually(async () => assert.ok((await page.evaluate(state)).away));
        await afterPaint(page, ['#global-chat-messages .ovs-end']);
        s = await page.evaluate(state);
        assert.ok(s.shown && s.hitsJump, `the Jump is back once the count has gone: ${JSON.stringify(s)}`);
        await page.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: s.x, y: s.y, button: 'left', clickCount: 1 });
        await page.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: s.x, y: s.y, button: 'left', clickCount: 1 });
        await h.eventually(async () => {
            const after = await page.evaluate(state);
            assert.ok(after.atEnd && !after.shown, `the Jump took the list to its end and went: ${JSON.stringify(after)}`);
            assert.strictEqual(after.focus, 'list', 'the keyboard is on the list, not lost to the page');
        });

        // Rows that read the last row: two Friendly-chat folds, the Jump moved back last between them, share one line.
        const fold = (n) => `(() => { const el = document.createElement('div'); el.className = 'chat-msg'; el.textContent = 'folded ${n}'; _friendlyAppend(document.getElementById('global-chat-messages'), el); })()`;
        await page.evaluate(fold(1));
        await afterPaint(page, ['#global-chat-messages .ovs-end']);
        assert.ok((await page.evaluate(state)).lastIsJump, 'ov-scroll put its Jump back last');
        await page.evaluate(fold(2));
        assert.deepStrictEqual(await page.evaluate("[...document.querySelectorAll('#global-chat-messages .chat-friendly-group')].map((g) => g.querySelectorAll(':scope > .chat-msg').length)"), [2],
            'consecutive folded rows share one "N hidden" line');

        // Rows that count: a trim to 10 keeps 10 rows, the rail and the Jump.
        await afterPaint(page, ['#global-chat-messages .ovs-end']);
        await page.evaluate("_chatTrim(document.getElementById('global-chat-messages'), 10)");
        s = await page.evaluate(state);
        assert.strictEqual(s.rows, 10, `a trim to 10 keeps 10 rows: ${JSON.stringify(s)}`);
        assert.ok(s.firstIsRail && s.lastIsJump, 'and never takes the rail');
        console.log('chat-scroll-global-chrome: the real /chat list mounts ov-scroll; its Jump shows only away from the end, takes the click, steps aside for "N new messages", and chat\'s grouping and trims skip it');
    } finally { if (browser) await browser.close(); if (srv && srv.close) srv.close(); tmp.cleanup(); fs.rmSync(dir, { recursive: true, force: true }); }
})().then(() => process.exit(0)).catch((e) => { process.stderr.write(String(e.stack || e) + '\n'); process.exit(1); });
