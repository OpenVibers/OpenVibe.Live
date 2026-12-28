'use strict';
// The popout chat's list of people (2026-12-21, Maticus: "can you make pop out guestlist re-sizable"; the owner: resizable,
// movable, responsive, minimal). The real popout page in Chrome, the people handed over as chat.js does it, and a real
// mouse: the edge resizes it, the header moves it to a side or lets it float, a thin one shows pictures only, a name
// opens its menu and the popout stays on its chat, a reload keeps the place, and a narrow window keeps the chat readable.
//   OV_SHOTS=<folder> also writes the pictures.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const h = require('openvibe-shared/browser-harness');

if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) {
    console.log('popout-guests-chrome: skipped (no Chrome)');
    process.exit(0);
}
const root = path.join(__dirname, '..', 'public');
const shared = path.dirname(require.resolve('openvibe-shared/package.json'));
const TYPES = { '.js': 'text/javascript', '.css': 'text/css', '.html': 'text/html', '.json': 'application/json', '.svg': 'image/svg+xml' };
const server = http.createServer((req, res) => {
    const p = decodeURIComponent(new URL(req.url, 'http://x').pathname);
    const file = p.startsWith('/popout/') ? path.join(root, 'popout-chat.html') : p.startsWith('/shared/') ? path.join(shared, p.slice(8)) : path.join(root, p);
    if (p.startsWith('/api/streams/channel/')) { res.writeHead(200, { 'content-type': 'application/json' }); return res.end('{"channel":{"user_id":7,"username":"Maticus"},"streams":[]}'); }
    if (p.startsWith('/api/') || !/^(\/popout\/|\/shared\/|\/js\/|\/css\/|\/data\/)/.test(p) || file.includes('..') || !fs.existsSync(file) || !fs.statSync(file).isFile()) { res.writeHead(404); return res.end('{}'); }
    res.writeHead(200, { 'content-type': TYPES[path.extname(file)] || 'application/octet-stream' });
    res.end(fs.readFileSync(file));
});
const NAMES = ['Alex', 'Maticus', 'Little_Buddy', 'Quinn', 'somebody_with_a_very_long_name_indeed', 'Zed'];
const people = NAMES.map((n, i) => ({ username: n.toLowerCase(), display_name: n, avatar_url: null, role: ['admin', 'admin', 'streamer', 'user', 'user', 'user'][i], presence: i < 3 ? { state: 'online' } : null }));
const deliver = (list) => `window.dispatchEvent(new CustomEvent('openvibe-chat-users', { detail: ${JSON.stringify({ logged: list, anonCount: 3, hiddenCount: 1 })} }))`;
const FACTS = `(() => {
    const box = (s) => { const n = document.querySelector(s); if (!n || !n.offsetWidth) return null; const r = n.getBoundingClientRect(); return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) }; };
    const tops = [...document.querySelectorAll('.pg-list li')].map((n) => Math.round(n.getBoundingClientRect().top));
    return JSON.stringify({ dock: document.querySelector('.pc-body').dataset.guests, panel: box('#pc-guests'), chat: box('.pc-chat-col'), body: box('.pc-body'), input: box('#pc-input'), rows: tops.length,
        columns: tops.filter((t) => t === tops[0]).length, name: box('.pg-name'), wide: document.documentElement.scrollWidth, badge: document.querySelector('.pg-badge')?.textContent, rest: document.querySelector('.pg-rest').textContent,
        menu: !!document.querySelector('.chat-context-menu'), path: location.pathname });
})()`;

(async () => {
    await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-popout-guests-'));
    const browser = await h.launch({ tmpDir: tmp });
    const base = `http://127.0.0.1:${server.address().port}`;
    const open = async (context, width, height) => {
        const p = await h.openPage(browser, context, { width, height });
        const load = async () => {
            await p.goto(`${base}/popout/Maticus`, { maxMs: 15000 });
            await h.eventually(async () => assert.ok(await p.evaluate(`!!document.getElementById('pc-guests') && typeof renderChatUsersList === 'function'`)), { timeout: 15000, every: 50 });
            await p.evaluate(`renderChatUsersList(${JSON.stringify({ logged: people, anonCount: 3, hiddenCount: 1 })})`);
        };
        await load();
        const facts = async () => JSON.parse(await p.evaluate(FACTS));
        const mouse = (type, x, y, extra = {}) => p.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', buttons: type === 'mouseReleased' ? 0 : 1, clickCount: 1, ...extra });
        const settle = () => p.evaluate(`Promise.all(document.getElementById('pc-guests').getAnimations().map((a) => a.finished.catch(() => {}))).then(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))))`);
        const centre = async (s) => JSON.parse(await p.evaluate(`(() => { const r = document.querySelector(${JSON.stringify(s)}).getBoundingClientRect(); return JSON.stringify([r.x + r.width / 2, r.y + r.height / 2]); })()`));
        const click = async (s) => { const [x, y] = await centre(s); await mouse('mousePressed', x, y); await mouse('mouseReleased', x, y); await settle(); };
        const drag = async (s, tx, ty, { at = null, drop = true } = {}) => {
            await settle();   // a handle that still moves is missed by the press (a slow machine, right after a double-click)
            const [x, y] = at || await centre(s);
            await mouse('mousePressed', x, y);
            for (let i = 1; i <= 6; i++) await mouse('mouseMoved', x + (tx - x) * i / 6, y + (ty - y) * i / 6);
            if (drop) { await mouse('mouseReleased', tx, ty); await settle(); }
        };
        const shot = async (name) => { if (!process.env.OV_SHOTS) return; const r = await p.send('Page.captureScreenshot', { format: 'png' }); fs.writeFileSync(path.join(process.env.OV_SHOTS, `${name}.png`), Buffer.from(r.data, 'base64')); };
        return { p, load, facts, click, drag, shot, mouse, settle, centre };
    };
    try {
        // A wide window.
        const context = await browser.newContext();
        const w = await open(context, 1100, 720);
        let f = await w.facts();
        assert.strictEqual(f.panel, null, 'shut until somebody opens it');
        assert.strictEqual(f.badge, '10', 'the button already says how many are here');
        await w.click('#pc-btn-users');
        f = await w.facts();
        assert.strictEqual(f.dock, 'right');
        assert.deepStrictEqual([f.rows, f.columns, f.panel.w], [6, 1, 212], 'one column at its first size');
        assert.strictEqual(f.rest, '3 anons · 1 private');
        await w.p.evaluate(`renderChatUsersList(${JSON.stringify({ logged: people, anonCount: 1 })})`);
        assert.strictEqual((await w.facts()).rest, '1 anon');
        await w.p.evaluate(`renderChatUsersList(${JSON.stringify({ logged: people, anonCount: 3, hiddenCount: 1 })})`);
        await w.shot('wide-right');

        await w.drag('.pg-edge', f.panel.x - 220, 300, { at: [f.panel.x, 300] });
        f = await w.facts();
        assert.ok(Math.abs(f.panel.w - 432) <= 3, `the edge follows the mouse: ${f.panel.w}`);
        assert.strictEqual(f.chat.w + f.panel.w, 1100, 'the chat takes the rest');
        assert.ok(f.columns >= 2, 'a wide list uses its width');

        await w.drag('.pg-edge', 1200, 300, { at: [f.panel.x, 300] });
        f = await w.facts();
        assert.strictEqual(f.panel.w, 60, 'as thin as a row of pictures');
        assert.ok(f.name.w <= 1, 'only pictures on a thin rail');
        await w.shot('wide-rail');

        await w.p.evaluate(`document.querySelector('.pg-edge').dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))`);
        assert.strictEqual((await w.facts()).panel.w, 212, 'a double-click gives the first size back');

        await w.drag('.pg-count', 550, 700);
        f = await w.facts();
        assert.strictEqual(f.dock, 'bottom', 'let go near the bottom: it lies there');
        assert.strictEqual(f.panel.w, 1100); assert.ok(f.columns >= 6, 'across the whole width');
        assert.ok(f.input.y < f.panel.y, 'the message box stays with the chat');
        await w.shot('wide-bottom');

        await w.drag('.pg-count', 480, 330, { drop: false });
        assert.strictEqual(await w.p.evaluate(`document.querySelector('.pg-drop').hidden`), true, 'nothing lights up in the middle');
        await w.mouse('mouseReleased', 480, 330); await w.settle();
        f = await w.facts();
        assert.strictEqual(f.dock, 'float', 'let go in the middle: it floats');
        assert.strictEqual(f.chat.w, 1100, 'and the chat has the whole window');
        const was = f.panel;
        await w.drag('.pg-corner', was.x + was.w + 60, was.y + was.h + 50, { at: [was.x + was.w - 8, was.y + was.h - 8] });
        f = await w.facts();
        assert.ok(f.panel.w > was.w + 50 && f.panel.h > was.h + 40, 'the corner resizes both ways');
        await w.shot('wide-float');

        // However far it is dragged or stretched, the message box stays free and a column of messages stays readable.
        const clear = async (why) => {
            const g = await w.facts();
            assert.ok(g.panel.y + g.panel.h <= g.input.y, `${why}: the list ends at ${g.panel.y + g.panel.h}, the message box starts at ${g.input.y}`);
            assert.ok(1100 - g.panel.w >= 230, `${why}: ${1100 - g.panel.w}px of messages beside it`);
            assert.ok(await w.p.evaluate(`(() => { const r = document.getElementById('pc-input').getBoundingClientRect(); return [.1, .5, .9].every((k) => !document.elementFromPoint(r.left + r.width * k, r.top + r.height / 2).closest('.pg')); })()`), `${why}: the message box takes the press`);
        };
        const kept = f.panel;
        await w.drag('.pg-corner', 1095, 715, { at: [kept.x + kept.w - 8, kept.y + kept.h - 8] });
        await clear('stretched to the corner of the window');
        await w.drag('.pg-count', 760, 560);
        assert.strictEqual((await w.facts()).dock, 'float');
        await clear('dragged down');
        await w.load();
        await clear('after a reload');
        await w.p.evaluate(`document.getElementById('pc-input').style.height = '160px'`); await w.settle();
        await clear('while a long message is written');
        await w.p.evaluate(`document.getElementById('pc-input').style.height = ''`); await w.settle();
        f = await w.facts();

        // A reload keeps it.
        await w.load();
        const again = await w.facts();
        assert.deepStrictEqual([again.dock, again.panel], ['float', f.panel], 'the same place and size after a reload');

        // A name opens its menu; the popout stays where it is.
        await w.click('.pg-row[data-username="quinn"]');
        f = await w.facts();
        assert.ok(f.menu, 'the menu of that person');
        assert.strictEqual(f.path, '/popout/Maticus', 'the popout did not leave its chat');
        await w.p.evaluate(`dismissContextMenu()`);

        // One tap on the dots: the next side, no dragging needed. Escape gives a drag up.
        await w.click('.pg-move');
        assert.strictEqual((await w.facts()).dock, 'right');
        await w.drag('.pg-count', 60, 300, { drop: false });
        await w.p.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape' });
        await w.mouse('mouseReleased', 60, 300); await w.settle();
        assert.strictEqual((await w.facts()).dock, 'right', 'Escape puts it back');

        // People come and go without the list being drawn again.
        await w.p.evaluate(`window.__quinn = document.querySelector('[data-username="quinn"]'); ${deliver(people.filter((u) => u.username !== 'zed'))}`);
        f = await w.facts();
        assert.strictEqual(f.rows, 5);
        assert.ok(await w.p.evaluate(`window.__quinn === document.querySelector('[data-username="quinn"]')`), 'a row that did not change is the same row');

        // A narrow window: on top, the message box at the bottom, nothing sideways, and the chat keeps its room.
        const phone = await open(await browser.newContext(), 390, 700);
        await phone.click('#pc-btn-users');
        f = await phone.facts();
        assert.strictEqual(f.dock, 'top');
        assert.strictEqual(f.wide, 390, 'no sideways scroll');
        assert.ok(f.panel.y < f.chat.y && f.chat.h >= 200 && f.input.y > f.chat.y, 'list, chat, message box');
        await phone.shot('narrow-top');
        // A crowd, opened for the first time: a screenful of names, not one row of them above an empty chat (12-23 recheck:
        // a fixed 124 px showed 2 of 24 names). A list saved with that old first height opens the same way.
        const crowd = Array.from({ length: 24 }, (_, i) => ({ username: `p${i}`, display_name: `Person ${i}`, avatar_url: null, role: 'user', presence: null }));
        const seen = async () => Number(await phone.p.evaluate(`(() => { const b = document.querySelector('.pg-body').getBoundingClientRect(); return [...document.querySelectorAll('.pg-row')].filter((r) => { const q = r.getBoundingClientRect(); return q.top >= b.top - 1 && q.bottom <= b.bottom + 1; }).length; })()`));
        await phone.p.evaluate(deliver(crowd));
        assert.ok(await seen() >= 8, `a screenful of names on a phone: ${await seen()}`);
        assert.ok((await phone.facts()).chat.h >= 200, 'and the chat keeps its room');
        await phone.p.evaluate(`localStorage.setItem('openvibe_popout_guests', JSON.stringify({ open: true, dock: '', w: 212, h: 124, fw: 232, fh: 300 }))`);
        await phone.load(); await phone.p.evaluate(deliver(crowd));
        assert.ok(await seen() >= 8, `the same with the old first height saved: ${await seen()}`);
        f = await phone.facts();
        await phone.drag('.pg-edge', 195, 690, { at: [195, f.panel.y + f.panel.h] });
        f = await phone.facts();
        assert.ok(f.chat.h >= 200, `the chat keeps ${f.chat.h}px however far the edge is dragged`);
        await phone.drag('.pg-count', 385, 300);
        f = await phone.facts();
        assert.strictEqual(f.dock, 'right', 'a side works in a narrow window too');
        assert.ok(f.chat.w >= 230 && f.wide === 390);
        await phone.shot('narrow-right');
        console.log('popout-guests-chrome: resizes, moves, floats, thins to pictures, stays put after a reload, and leaves the chat its room');
    } finally { await browser.close(); server.close(); fs.rmSync(tmp, { recursive: true, force: true }); }
})().catch((e) => { console.error(e); process.exit(1); });
