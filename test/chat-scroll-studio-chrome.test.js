'use strict';
// The broadcast studio's chat wears Shared ov-scroll (data-ov-scroll="overlay end", plan-chat-overhaul §4), mounted
// in real Chrome on the studio's real stylesheets, the real list tag from fragments/broadcast.html, the studio's real
// age-out (broadcast-studio.js) and chat's real stream-event grouping (chat.js), at 390 px upright and 1280 px columns:
//   - at the end "Jump to the end" is not there and a tap there reaches the chat;
//   - scrolled away it is inside the list's visible box and is what a tap there hits (an absolute one scrolled away
//     with the rows, out of sight);
//   - 20 s later the rows age out over the picture, the Jump and the rail do not;
//   - a click takes the list to its end, the Jump goes and the keyboard lands on the list, not the page;
//   - Enter on it does the same; two status events a second apart still share one card with the Jump last in the list.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const h = require('openvibe-shared/browser-harness');

if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) { console.log('chat-scroll-studio-chrome: skipped (no Chrome)'); process.exit(0); }
const { gotoReady, afterPaint, localChromeArgs } = require('./helpers/chrome-ready');
const root = path.join(__dirname, '..');
const shared = path.dirname(require.resolve('openvibe-shared/browser-harness'));
const chatJs = fs.readFileSync(path.join(root, 'public/js/chat.js'), 'utf8');
const studioJs = fs.readFileSync(path.join(root, 'public/js/broadcast-studio.js'), 'utf8');
const cut = (src, from, to) => {
    const a = src.indexOf(from), b = src.indexOf(to, a);
    assert.ok(a >= 0 && b > a, `${from} … ${to} is in the source`);
    return src.slice(a, b);
};
const rows = cut(chatJs, '/* ── Chat rows beside the Shared scroll parts ── */', '/* ── end of chat rows beside the Shared scroll parts ── */');
const helpers = cut(chatJs, 'function _chatActions(', 'function _applyChatEdited(');
const cards = cut(chatJs, '/* ── Broadcast timeline cards', '/* ── Deploy notices');
const age = cut(studioJs, '    function columns()', '    function setClean(') + cut(studioJs, '    const CHAT_AGE_MS', '    function onPictureTap');
const tag = /<div class="chat-messages" id="bc-chat-messages"[^>]*>/.exec(fs.readFileSync(path.join(root, 'public/fragments/broadcast.html'), 'utf8'));
assert.ok(tag, 'the broadcast fragment has the studio chat list');

const page = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<link rel="stylesheet" href="/css/style.css"><link rel="stylesheet" href="/css/chat-shared.css"><link rel="stylesheet" href="/shared/kit.css">
<link rel="stylesheet" href="/css/features/broadcast.css"><link rel="stylesheet" href="/css/broadcast.css"></head>
<body class="bc-studio-on"><aside id="bc-chat-sidebar">${tag[0]}</div></aside>
<script>
window.esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
window.chatSettings = { showTimestamps: false, timestampFormat: '12h', autoScroll: false, showStreamEvents: true };
window._spoilFree = String;
window._loadingHistory = false;
window._chatUserScrolledUp = true;
window._parseMsgTime = (v) => new Date(v);
window.ovDateText = (d) => d.toISOString().slice(11, 16);
window.scrollChat = () => {};
window.scrollChatToBottom = () => {};
window._onNewChatMessageWhileScrolledUp = () => {};
window.queueFullscreenChatEntry = () => {};
window._chatTrim = () => {};
window.MAIN_CHAT_MAX_MESSAGES = 500;
window.getChatEl = () => ({ messages: document.getElementById('bc-chat-messages') });
</script>
<script src="/fixture/chat-slice.js"></script>
<script>
const $ = (id) => document.getElementById(id);
document.body.classList.toggle('bcs-columns', innerWidth > 760);
document.documentElement.dataset.ovMotion = 'off';
let now = 100000;
Object.defineProperty(performance, 'now', { value: () => now });
${age}
const list = $('bc-chat-messages');
for (let i = 0; i < 60; i++) {
    const row = document.createElement('div');
    row.className = 'chat-msg'; row.dataset.msgId = String(i); row.textContent = 'message ' + i;
    list.appendChild(row);
}
watchChatAge(list);
</script>
<script src="/shared/navbar-probe.js"></script>
</body></html>`;

const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    const send = (type, body) => { res.writeHead(200, { 'content-type': type }); res.end(body); };
    if (u.pathname.startsWith('/css/')) return send('text/css', fs.readFileSync(path.join(root, 'public', path.normalize(u.pathname).replace(/^[/\\]+/, ''))));
    if (u.pathname === '/shared/kit.css' || u.pathname === '/shared/ov-scroll.css') return send('text/css', fs.readFileSync(path.join(shared, path.basename(u.pathname))));
    if (u.pathname === '/shared/ov-scroll.js') return send('application/javascript', fs.readFileSync(path.join(shared, 'ov-scroll.js')));
    // What the Shared navbar does on a page with a [data-ov-scroll] element: it loads ov-scroll.js beside itself.
    if (u.pathname === '/shared/navbar-probe.js') {
        return send('application/javascript', "if (document.querySelector('[data-ov-scroll]')) { const s = document.createElement('script'); s.src = '/shared/ov-scroll.js'; document.body.appendChild(s); }");
    }
    if (u.pathname === '/fixture/chat-slice.js') return send('application/javascript', helpers + rows + cards);
    if (u.pathname === '/studio') return send('text/html; charset=utf-8', page);
    res.writeHead(404); res.end();
});

const state = `(() => {
    const e = list.querySelector(':scope > .ovs-end'), rail = list.querySelector(':scope > .ovs-rail');
    if (!e) return { mounted: false };
    const r = e.getBoundingClientRect(), l = list.getBoundingClientRect(), cs = getComputedStyle(e);
    const x = r.left + r.width / 2, y = r.top + r.height / 2, hit = document.elementFromPoint(x, y);
    return {
        mounted: true, away: list.classList.contains('ovs-away'),
        shown: cs.display !== 'none' && cs.visibility === 'visible' && Number(cs.opacity) > 0.9 && cs.pointerEvents !== 'none',
        inside: r.top >= l.top - 1 && r.bottom <= l.bottom + 1 && r.left >= l.left - 1 && r.right <= l.right + 1,
        hitsJump: !!hit && (hit === e || e.contains(hit)), hitsList: !!hit && list.contains(hit) && !e.contains(hit),
        size: [Math.round(r.width), Math.round(r.height)], x, y,
        jumpAged: e.classList.contains('bcs-chat-aged'), railAged: !!rail && rail.classList.contains('bcs-chat-aged'),
        firstIsRail: list.firstElementChild === rail, lastIsJump: list.lastElementChild === e,
        atEnd: list.scrollTop >= list.scrollHeight - list.clientHeight - 2,
        focus: document.activeElement === list ? 'list' : document.activeElement === e ? 'jump' : document.activeElement === document.body ? 'body' : String(document.activeElement && document.activeElement.className),
    };
})()`;

async function click(p, x, y) {
    await p.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
    await p.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
    await p.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
}
async function enter(p) {
    await p.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' });
    await p.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
}
const away = "list.scrollTop = Math.max(0, list.scrollHeight - list.clientHeight - 600)";

(async () => {
    await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
    const base = `http://127.0.0.1:${server.address().port}`;
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-chat-scroll-studio-'));
    const browser = await h.launch({ tmpDir: tmp, args: localChromeArgs });
    try {
        for (const [width, height] of [[390, 844], [1280, 800]]) {
            const label = `${width} px`;
            const context = await browser.newContext();
            const p = await h.openPage(browser, context, { width, height });
            await gotoReady(p, base + '/studio');
            await h.eventually(async () => {
                const s = await p.evaluate(state);
                assert.ok(s.mounted, `${label}: the studio chat list mounts Shared ov-scroll's Jump to the end`);
                assert.ok(await p.evaluate("!!document.getElementById('ov-scroll-css')?.sheet"), `${label}: its stylesheet is in`);
            });
            assert.strictEqual(await p.evaluate("document.body.classList.contains('bcs-columns')"), width > 760, `${label}: the studio's layout`);

            // At the end: no Jump, and a tap where it would be reaches the chat.
            await p.evaluate('list.scrollTop = list.scrollHeight');
            await afterPaint(p, ['#bc-chat-messages .ovs-end']);
            let s = await p.evaluate(state);
            assert.ok(s.atEnd && !s.away && !s.shown, `${label}: at the end there is no Jump: ${JSON.stringify(s)}`);
            assert.ok(!s.hitsJump, `${label}: at the end a tap there is not taken by the hidden Jump`);

            // Away from the end: shown, in the list's visible box, and the thing a tap there hits, 44 px for a finger.
            await p.evaluate(away);
            await afterPaint(p, ['#bc-chat-messages .ovs-end']);
            s = await p.evaluate(state);
            assert.ok(s.away && s.shown, `${label}: away from the end the Jump shows: ${JSON.stringify(s)}`);
            assert.ok(s.inside, `${label}: the Jump sits inside the list's visible box, not scrolled away with the rows: ${JSON.stringify(s)}`);
            assert.ok(s.hitsJump, `${label}: a tap on the Jump reaches it: ${JSON.stringify(s)}`);
            assert.ok(s.size[0] >= 44 && s.size[1] >= 44, `${label}: a 44 px target over the picture: ${s.size}`);

            // 20 s on: the rows age out of the upright overlay, the Jump and the rail stay.
            await p.evaluate('now += 20001; ageChatRows()');
            await afterPaint(p, ['#bc-chat-messages .ovs-end', '#bc-chat-messages .chat-msg']);
            s = await p.evaluate(state);
            assert.ok(await p.evaluate("list.querySelector('.chat-msg[data-msg-id=\"0\"]').classList.contains('bcs-chat-aged')"), `${label}: the rows age out`);
            assert.ok(!s.jumpAged && !s.railAged, `${label}: the Jump and the rail are controls, not rows, and never age: ${JSON.stringify(s)}`);
            assert.ok(s.shown && s.hitsJump, `${label}: 20 s later the Jump still shows and takes the tap: ${JSON.stringify(s)}`);

            // A click: the end, no Jump, the keyboard on the list.
            await click(p, s.x, s.y);
            await h.eventually(async () => {
                const after = await p.evaluate(state);
                assert.ok(after.atEnd && !after.away && !after.shown, `${label}: the click took the list to its end and the Jump went: ${JSON.stringify(after)}`);
                assert.strictEqual(after.focus, 'list', `${label}: focus is on the list after the Jump goes, not lost to the page`);
            });

            // The keyboard: focus on the Jump, Enter, the same.
            await p.evaluate(away);
            await afterPaint(p, ['#bc-chat-messages .ovs-end']);
            await p.evaluate("list.querySelector(':scope > .ovs-end').focus()");
            assert.strictEqual((await p.evaluate(state)).focus, 'jump', `${label}: the shown Jump takes the keyboard`);
            await enter(p);
            await h.eventually(async () => {
                const after = await p.evaluate(state);
                assert.ok(after.atEnd && !after.shown, `${label}: Enter on the Jump goes to the end: ${JSON.stringify(after)}`);
                assert.strictEqual(after.focus, 'list', `${label}: the keyboard is on the list when its Jump goes`);
            });

            // Chat's grouping reads the list's last row, not the Jump kept last in it.
            await p.evaluate("renderStreamEventCard({ id: 1, kind: 'reconnect', gap_s: 3, timestamp: new Date(1700000000000).toISOString() })");
            await afterPaint(p, ['#bc-chat-messages .ovs-end']);
            s = await p.evaluate(state);
            assert.ok(s.firstIsRail && s.lastIsJump, `${label}: ov-scroll keeps its rail first and its Jump last: ${JSON.stringify(s)}`);
            await p.evaluate("renderStreamEventCard({ id: 2, kind: 'reconnect', gap_s: 4, timestamp: new Date(1700000001000).toISOString() })");
            assert.deepStrictEqual(await p.evaluate("[...list.querySelectorAll('.chat-stream-ev')].map((c) => c.querySelectorAll('.chat-stream-ev-row').length)"), [2],
                `${label}: two status events a second apart share one card`);
            await p.close(); await context.dispose();
        }
        console.log('chat-scroll-studio-chrome: the studio chat\'s Jump to the end shows only away from the end, takes the tap, never ages out, and hands focus to the list (390 and 1280 px)');
    } finally {
        await browser.close();
        server.close();
        fs.rmSync(tmp, { recursive: true, force: true });
    }
})().catch((e) => { process.stderr.write(String(e.stack || e) + '\n'); process.exit(1); });
