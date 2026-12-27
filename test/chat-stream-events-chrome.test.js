'use strict';
// Task AA — broadcast timeline cards in stream chat, rendered in real Chrome at 1280 and 390 px:
// device switch with orientation, source switch grouped within a minute, reconnect after a drop,
// back on desktop, text not markup, and the persisted "Show stream events" hide rule.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const h = require('openvibe-shared/browser-harness');

if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) { console.log('chat-stream-events-chrome: skipped (no Chrome)'); process.exit(0); }
const { gotoReady, localChromeArgs } = require('./helpers/chrome-ready');
const root = path.join(__dirname, '..');
const chatJs = fs.readFileSync(path.join(root, 'public/js/chat.js'), 'utf8');
const coreJs = fs.readFileSync(path.join(root, 'public/js/chat-core.js'), 'utf8');
// With the helpers it calls for a list's last row (a list can also hold Shared ov-scroll's parts).
const slice = chatJs.slice(chatJs.indexOf('/* ── Chat rows beside the Shared scroll parts ── */'), chatJs.indexOf('/* ── end of chat rows beside the Shared scroll parts ── */'))
    + chatJs.slice(chatJs.indexOf('function _chatActions('),chatJs.indexOf('function _applyChatEdited('))
    + chatJs.slice(chatJs.indexOf('/* ── Broadcast timeline cards'), chatJs.indexOf('/* ── Deploy notices'));

// Settings exist, default on, and the panel offers the persisted setting.
assert.ok(/showStreamEvents: true/.test(coreJs), 'Show stream events defaults on');
assert.ok(/data-setting="showStreamEvents"/.test(chatJs) && /Show stream events/.test(chatJs), 'the chat settings panel has Show stream events');
assert.ok(/chat-hide-stream-events/.test(chatJs), 'the setting hides the cards');

const chatScripts = `<script>
window.alert = () => { window.__xss = (window.__xss || 0) + 1; };
window.__xss = 0;
window.esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
window._spoilFree = s => s;
window.chatSettings = { showTimestamps: false, timestampFormat: '12h', autoScroll: true, showStreamEvents: true };
window._loadingHistory = false;
window._chatUserScrolledUp = false;
window._parseMsgTime = (v) => new Date(v);
window.ovDateText = (d) => d.toISOString().slice(11, 16);
window.scrollChat = () => {};
window.scrollChatToBottom = () => {};
window._onNewChatMessageWhileScrolledUp = () => {};
window.__fsEntries = [];
window.queueFullscreenChatEntry = (e) => window.__fsEntries.push(e);
window._chatTrim = () => {};
window.MAIN_CHAT_MAX_MESSAGES = 500;
window.getChatEl = () => ({ messages: document.querySelector('[role=log]') });
</script>
<script src="/stream-events-slice.js"></script>`;

const html = `<!doctype html><html lang="en" data-theme="vibe"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<style>
:root{color-scheme:dark;--bg-primary:#0a0f1c;--text-primary:#e6edf7;--text-secondary:#96a7c2;--text-muted:#8192ac;--accent:#3b82f6;--ov-ease-out:cubic-bezier(.2,.8,.2,1)}
*{box-sizing:border-box}body{margin:0;padding:12px;background:var(--bg-primary);color:var(--text-primary);font:14px/1.4 Inter,system-ui,sans-serif}
#chat-messages{display:flex;flex-direction:column;max-width:360px}
</style></head><body><div id="chat-messages" role="log"></div>
${chatScripts}
</body></html>`;

const studioJs = fs.readFileSync(path.join(root, 'public/js/broadcast-studio.js'), 'utf8');
const age = studioJs.slice(studioJs.indexOf('    function columns()'), studioJs.indexOf('    function setClean('))
    + studioJs.slice(studioJs.indexOf('    const CHAT_AGE_MS'), studioJs.indexOf('    function onPictureTap'));
const studioHtml = `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<script src="/theme-loader.js"></script><link rel="stylesheet" href="/broadcast.css"></head>
<body class="bc-studio-on"><aside id="bc-chat-sidebar">
<div id="bc-chat-messages" class="chat-messages" role="log" data-room="s1">
<div class="chat-msg"><a href="#read">Read</a></div></div></aside>
${chatScripts}
<script>
const $ = id => document.getElementById(id);
document.body.classList.toggle('bcs-columns', innerWidth > 760);
document.documentElement.dataset.ovMotion = 'off';
let now = 100000;
Object.defineProperty(performance, 'now', { value: () => now });
${age}
const list = $('bc-chat-messages');
watchChatAge(list);
document.addEventListener('click', onChatPeek, true);
const linkRow = list.firstElementChild;
function statusEvent(id) {
    renderStreamEventCard({ id, kind: 'reconnect', gap_s: 3, timestamp: new Date(1700000000000 + id * 1000).toISOString() });
}
statusEvent(1);
</script></body></html>`;

async function checkStudio(page, base, width, theme) {
    const label = width + 'px ' + theme;
    await gotoReady(page, base + '/studio?ov-try=' + theme);
    assert.strictEqual(await page.evaluate("document.documentElement.getAttribute('data-ov-trying')"), theme, label);
    const aged = "list.lastElementChild.classList.contains('bcs-chat-aged')";
    await page.evaluate('now += 20000; ageChatRows()');
    assert.ok(await page.evaluate(aged), label + ' first event expired');
    await page.evaluate('statusEvent(2)');
    assert.strictEqual(await page.evaluate("list.querySelectorAll('.chat-stream-ev').length"), 1, label + ' groups the new event');
    assert.ok(!await page.evaluate(aged), label + ' grouped live arrival gets a fresh deadline');
    const visibility = await page.evaluate("Array.from(list.querySelectorAll('.chat-stream-ev-row'), el => getComputedStyle(el).visibility)");
    assert.deepStrictEqual(visibility, [width === 390 ? 'hidden' : 'visible', 'visible'], label + ' each event keeps its own visibility');
    assert.ok(await page.evaluate("list.lastElementChild.lastElementChild.querySelector('.chat-stream-ev-text').clientWidth > 0"),
        label + ' grouped status text has room to render');
    await page.evaluate('now += 19999; statusEvent(2); ageChatRows()');
    assert.ok(!await page.evaluate(aged), label + ' new event visible for its own interval');
    await page.evaluate('now++; ageChatRows()');
    assert.ok(await page.evaluate(aged), label + ' duplicate did not renew the card');
    await page.evaluate('_loadingHistory = true; statusEvent(3); _loadingHistory = false');
    assert.ok(await page.evaluate(aged), label + ' grouped historical event stays expired');

    const point = await page.evaluate(`(() => {
        const a = linkRow.firstChild, r = a.getBoundingClientRect();
        const x = r.left + r.width / 2, y = r.top + r.height / 2;
        return { x, y, hitsLink: document.elementFromPoint(x, y) === a };
    })()`);
    assert.strictEqual(point.hitsLink, width === 1280, label + ' link hit testing before tap');
    const { x, y } = point;
    if (width === 390) {
        await page.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
        await page.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
        await h.eventually(async () => assert.ok(await page.evaluate("!linkRow.classList.contains('bcs-chat-aged')")));
        assert.strictEqual(await page.evaluate('location.hash'), '', label + ' reveal tap does not follow hidden link');
    }
    await page.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
    await page.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
    assert.strictEqual(await page.evaluate('location.hash'), '#read', label + ' visible link works');
}

const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    if (u.pathname === '/theme-loader.js') {
        res.setHeader('content-type', 'application/javascript');
        return res.end(fs.readFileSync(require.resolve('openvibe-shared/theme-loader')));
    }
    if (u.pathname === '/broadcast.css') {
        res.setHeader('content-type', 'text/css');
        return res.end(fs.readFileSync(path.join(root, 'public/css/features/broadcast.css')));
    }
    if (u.pathname === '/theme-loader.css' || u.pathname === '/theme-try.js') {
        res.setHeader('content-type', u.pathname.endsWith('.css') ? 'text/css' : 'application/javascript');
        return res.end(fs.readFileSync(path.join(path.dirname(require.resolve('openvibe-shared/theme-loader')), u.pathname.slice(1))));
    }
    if (u.pathname === '/studio') { res.setHeader('content-type', 'text/html'); return res.end(studioHtml); }
    if (u.pathname === '/stream-events-slice.js') { res.writeHead(200, { 'content-type': 'application/javascript' }); return res.end(slice); }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); res.end(html);
});

(async () => {
    await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
    const base = `http://127.0.0.1:${server.address().port}`;
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-chat-stream-ev-'));
    const browser = await h.launch({ tmpDir: tmp, args: localChromeArgs });
    try {
        for (const width of [1280, 390]) {
            const context = await browser.newContext();
            const p = await h.openPage(browser, context, { width, height: 800 });
            await p.goto(base, { maxMs: 6000 });
            const out = await p.evaluate(`(() => {
                renderStreamEventCard({ id: 1, kind: 'device', name: 'Alex', device: 'phone', from_device: 'desktop', orientation: 'portrait', timestamp: '2026-12-17T10:00:00.000Z' });
                renderStreamEventCard({ id: 2, kind: 'source', from_source: 'camera', to_source: 'screen', timestamp: '2026-12-17T10:00:20.000Z' });
                renderStreamEventCard({ id: 3, kind: 'reconnect', gap_s: 25, timestamp: '2026-12-17T10:02:00.000Z' });
                renderStreamEventCard({ id: 4, kind: 'device', device: 'desktop', from_device: 'phone', timestamp: '2026-12-17T10:04:00.000Z' });
                renderStreamEventCard({ id: 5, kind: 'orientation', orientation: 'landscape', timestamp: '2026-12-17T10:05:05.000Z' });
                renderStreamEventCard({ id: 6, kind: 'device', name: '<img src=x onerror=alert(1)>', device: 'phone', from_device: 'desktop', orientation: 'portrait', timestamp: '2026-12-17T10:07:10.000Z' });
                // duplicate id ignored
                renderStreamEventCard({ id: 3, kind: 'reconnect', gap_s: 25, timestamp: '2026-12-17T10:02:00.000Z' });
                const cards = [...document.querySelectorAll('.chat-stream-ev')];
                const rows = [...document.querySelectorAll('.chat-stream-ev-row')];
                return {
                    cardCount: cards.length,
                    rows: rows.map((r) => r.querySelector('.chat-stream-ev-text').textContent),
                    groupedFirst: cards[0].querySelectorAll('.chat-stream-ev-row').length,
                    imgTags: document.querySelectorAll('.chat-stream-ev img').length,
                    xss: window.__xss || 0,
                    overflow: document.documentElement.scrollWidth - window.innerWidth,
                };
            })()`);
            assert.strictEqual(out.cardCount, 5, `${width}: device+source grouped in one card, then reconnect, desktop, orientation, xss device = 5 cards (got ${JSON.stringify(out.rows)})`);
            assert.strictEqual(out.groupedFirst, 2, `${width}: two events within a minute share one card`);
            assert.deepStrictEqual(out.rows, [
                'Alex switched to phone · portrait',
                'Camera → screen share',
                'Back after 25 s',
                'Back on desktop',
                'Now landscape',
                '<img src=x onerror=alert(1)> switched to phone · portrait',
            ]);
            assert.strictEqual(out.imgTags, 0, `${width}: user-ish name never becomes markup`);
            assert.strictEqual(out.xss, 0, `${width}: no script ran`);
            assert.ok(out.overflow <= 1, `${width}: no horizontal overflow (${out.overflow})`);
            // Hide setting hides existing cards; turning it back on shows them; fullscreen gets no stream-event entries while off.
            const hidden = await p.evaluate(`(() => {
                document.documentElement.classList.add('chat-hide-stream-events');
                const hiddenDisplay = getComputedStyle(document.querySelector('.chat-stream-ev')).display;
                document.documentElement.classList.remove('chat-hide-stream-events');
                const shown = getComputedStyle(document.querySelector('.chat-stream-ev')).display;
                const before = window.__fsEntries.length;
                window.chatSettings.showStreamEvents = false;
                renderStreamEventCard({ id: 7, kind: 'device', device: 'phone', timestamp: '2026-12-17T10:09:00.000Z' });
                const whileHidden = window.__fsEntries.length;
                window.chatSettings.showStreamEvents = true;
                renderStreamEventCard({ id: 8, kind: 'device', device: 'desktop', timestamp: '2026-12-17T10:10:00.000Z' });
                return { hiddenDisplay, shown, before, whileHidden, after: window.__fsEntries.length };
            })()`);
            assert.strictEqual(hidden.hiddenDisplay, 'none', `${width}: Show stream events off hides the cards`);
            assert.notStrictEqual(hidden.shown, 'none', `${width}: on shows them`);
            assert.strictEqual(hidden.whileHidden, hidden.before, `${width}: Show stream events off also keeps stream events out of fullscreen chat`);
            assert.strictEqual(hidden.after, hidden.before + 1, `${width}: turning it on lets fullscreen receive stream events again`);
            for (const theme of ['paper', 'vibe']) await checkStudio(p, base, width, theme);
            await p.close(); await context.dispose();
        }
        console.log('chat-stream-events-chrome: device/orientation/source/reconnect cards, one-minute grouping, text-only names, Show stream events at 1280/390');
    } finally { await browser.close(); server.close(); fs.rmSync(tmp, { recursive: true, force: true }); }
})().catch((e) => { console.error(e); process.exit(1); });
