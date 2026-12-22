'use strict';
// Real Chromium fixture: two open Live chats redraw an existing message's shared-item name
// effect, hat and badge in place when Chat broadcasts `decor-updated` (Live's chat client path).
const assert = require('assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { WebSocketServer } = require('ws');
const h = require('openvibe-shared/browser-harness');
const sharedFiles = require('openvibe-shared/files');

if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) {
    console.log('decor-updated-chat-chrome: skipped (no Chrome)');
    process.exit(0);
}
const root = path.join(__dirname, '../public');
const read = (file) => fs.readFileSync(path.join(root, file), 'utf8');
const feature = JSON.parse(read('features.json')).features;
const asset = (src) => src.endsWith('.css') ? '<link rel="stylesheet" href="' + src + '">' : '<script src="' + src + '"></script>';
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
const SUBJ = 'usr_01JQ8Z6K6M0V8Y2Q3R4S5T6V7W';
const html = (head, body, boot) => '<!doctype html><html lang="en" data-theme-mode="dark"><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<link rel="stylesheet" href="/css/style.css">' +
    '<script src="/fixture-app.js"></script>' + head + '</head><body>' + body + '<script>' + boot + '</script></body></html>';
const app = [
    "var currentUser = null, currentStreamData = null, dvrState = null;",
    "var ovDateText = (d, _x, opts) => d.toLocaleTimeString('en-US', opts);",
    "var esc = (s) => String(s ?? '').replace(/[&<>\"']/g, (c) => ({'&':'&amp;','<':'&lt;','>':'&gt;','\"':'&quot;',\"'\":'&#39;'})[c]);",
    "var api = async (p, opts) => { const r = await fetch('/api' + p, opts); if (!r.ok) throw new Error(p); return r.json(); };",
    "window.OpenVibeItemsConfig = { media: location.origin };",
    "localStorage.setItem('openvibe_chat_settings', JSON.stringify({ showBadges:false, friendlyGlobal:true, showAllStreamsInStream:true }));",
].join('\n');
const history = (offset) => [
    { id: offset + 1, user_id: 7, username: 'ann', core_username: 'ann', display_name: 'Ann', subject: SUBJ,
      message: 'existing decor line', message_type: 'chat', role: 'user', timestamp: '2026-12-18T10:00:00Z', is_global: true },
];
const fixture = {
    '/chat': html([
        asset('/shared/items.css'), asset('/shared/items.js'),
        ...feature.chatAiMark.css.map(asset), ...feature.chatAiMark.js.map(asset),
        asset('/css/chat-shared.css'), asset('/css/cosmetics.css'), asset('/css/features/channel.css'),
        asset('/js/chat-core.js'), asset('/js/chat-shared.js'),
        ...feature.chatUI.css.map(asset), ...feature.chatUI.js.map(asset),
        asset('/js/app-chatpage.js'), asset('/js/chat-spoilers.js'),
    ].join(''), `<section id="page-chat" class="page active">${read('fragments/chat.html')}</section><div id="fcw-messages"></div>`,
    'chatSettings.showBadges = false; chatSettings.friendlyGlobal = true; chatSettings.showAllStreamsInStream = true; loadChatPage();'),
};
const paths = new Set([
    '/css/style.css', '/css/chat-shared.css', '/css/cosmetics.css', '/css/features/channel.css',
    '/js/chat-shared.js', '/js/chat-core.js', '/js/chat.js', '/js/app-chatpage.js', '/js/chat-spoilers.js',
    '/js/composer.js', '/shared/ov-composer.js',
]);
const json = (res, body) => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(body)); };
const server = http.createServer((req, res) => {
    const p = new URL(req.url, 'http://test').pathname;
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; connect-src 'self' ws://127.0.0.1:*; img-src 'self' data:; frame-src 'none'");
    if (Object.hasOwn(fixture, p)) { res.setHeader('content-type', 'text/html; charset=utf-8'); return res.end(fixture[p]); }
    if (p.startsWith('/shared/')) {
        try { res.setHeader('content-type', p.endsWith('.css') ? 'text/css' : 'text/javascript'); return res.end(fs.readFileSync(sharedFiles.path(path.basename(p)))); }
        catch { return json(res, {}); }
    }
    if (p.startsWith('/o/med_')) { res.setHeader('content-type', 'image/png'); return res.end(png); }
    if (p === '/fixture-app.js') { res.setHeader('content-type', 'text/javascript'); return res.end(app); }
    if (paths.has(p)) { res.setHeader('content-type', p.endsWith('.css') ? 'text/css' : 'text/javascript'); return res.end(read(p.slice(1))); }
    if (p === '/api/chat/global/history') return json(res, { messages: history(10), latest_id: 11 });
    if (p === '/api/chat/filters/friendly') return json(res, { categories: [] });
    if (p === '/api/chat/ai/global') return json(res, { insight: null });
    if (p === '/__decor') {
        const step = new URL(req.url, 'http://test').searchParams.get('step');
        const decor = step === '1' ? { nameFX: { itemId: 'fx_rainbow', cssClass: 'name-fx-rainbow' }, hatFX: { itemId: 'hat_crown', hatChar: '👑', cssClass: '👑', animated: 'pulse' }, badgeFX: { mediaId: 'med_01JZ00000000000000000000B1' } }
            : step === '2' ? { hatFX: { itemId: 'hat_wizard', hatChar: '🧙', cssClass: '🧙', animated: 'float' } } : {};
        const frame = JSON.stringify({ type: 'decor-updated', user_id: 7, decor });
        for (const ws of socket.clients) if (ws.readyState === 1) ws.send(frame);
        return json(res, { sent: socket.clients.size, step });
    }
    if (p.startsWith('/api/')) return json(res, {});
    return json(res, {});
});
const socket = new WebSocketServer({ server, path: '/ws/chat' });
socket.on('connection', (ws) => ws.on('message', (raw) => {
    let m; try { m = JSON.parse(String(raw)); } catch { return; }
    if (m.type === 'join') ws.send(JSON.stringify({ type: 'auth', authenticated: false, username: 'anon1', role: 'anon', channel_language: 'en', newcomer: false }));
}));
async function waitFor(p, expr, what) {
    for (let i = 0; i < 120; i++) {
        if (await p.evaluate(expr)) return;
        await new Promise((r) => setTimeout(r, 40));
    }
    throw new Error(`Timed out: ${what}; page errors: ${JSON.stringify(p.state.errors)}`);
}
const trigger = (step) => fetch(`http://127.0.0.1:${server.address().port}/__decor?step=${step}`);
let browser;
(async () => {
    await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
    const base = `http://127.0.0.1:${server.address().port}`;
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-live-decor-chat-'));
    try {
        browser = await h.launch({ tmpDir, args: ['--disable-dev-shm-usage', '--disable-background-networking'] });
        const pages = [];
        for (const width of [1280, 390]) {
            const context = await browser.newContext();
            const p = await h.openPage(browser, context, { width, height: 820 });
            await p.goto(base + '/chat?classic=1', { maxMs: 5000 });
            await waitFor(p, `!!document.querySelector('#global-chat-messages .chat-msg[data-msg-id="11"] .chat-user[data-user-id="7"]')`, `history row at ${width}`);
            pages.push(p);
        }
        await trigger(1);
        for (const p of pages) {
            await waitFor(p, `(() => { const row = document.querySelector('#global-chat-messages .chat-msg[data-msg-id="11"]'); const u = row && row.querySelector('.chat-user[data-user-id="7"]'); return !!(u && u.classList.contains('name-fx-rainbow') && row.querySelector('.ov-hat') && row.querySelector('.ov-badge')); })()`, 'crown/rainbow/badge redraw');
            assert.strictEqual(await p.evaluate(`document.querySelector('#global-chat-messages .chat-msg[data-msg-id="11"] .ov-hat').textContent`), '👑');
        }
        await trigger(2);
        for (const p of pages) {
            await waitFor(p, `(() => { const row = document.querySelector('#global-chat-messages .chat-msg[data-msg-id="11"]'); const u = row && row.querySelector('.chat-user[data-user-id="7"]'); const hat = row && row.querySelector('.ov-hat'); return !!(hat && hat.textContent === '🧙' && !row.querySelector('.ov-badge') && !u.classList.contains('name-fx-rainbow')); })()`, 'swap redraw');
        }
        await trigger(3);
        for (const p of pages) {
            await waitFor(p, `(() => { const row = document.querySelector('#global-chat-messages .chat-msg[data-msg-id="11"]'); const u = row && row.querySelector('.chat-user[data-user-id="7"]'); return !!(row && !row.querySelector('.ov-hat') && !row.querySelector('.ov-badge') && u && ![...u.classList].some((c) => c.startsWith('name-fx-'))); })()`, 'unequip redraw');
            assert.deepStrictEqual(p.state.errors.filter((e) => !/openvibe\.network|favicon/.test(String((e && e.text) || ''))), [], 'no page errors');
        }
        console.log('decor-updated-chat-chrome: two open Live chats redraw an existing message name effect/hat/badge without reload; swap and unequip work');
    } finally {
        try { await browser?.close(); } finally { fs.rmSync(tmpDir, { recursive: true, force: true }); }
    }
})().catch((error) => { console.error(error); process.exitCode = 1; }).finally(() => {
    for (const ws of socket.clients) ws.terminate();
    socket.close();
    server.close();
});
