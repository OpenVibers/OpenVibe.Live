'use strict';
// Real Chromium, real Live renderers/markup/CSS and local HTTP history + WebSocket chat frames.
// The classic Global route here is Live's own renderer, not OpenVibe.Chat's cross-origin iframe.
const assert = require('assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { WebSocketServer } = require('ws');
const h = require('openvibe-shared/browser-harness');
const sharedFiles = require('openvibe-shared/files');
const { publicChatPreviewMessage } = require('../server/web/serializers');

if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) {
    console.log('chat-ai-mark-chrome: skipped (no Chrome)');
    process.exit(0);
}

const root = path.join(__dirname, '../public');
const read = (file) => fs.readFileSync(path.join(root, file), 'utf8');
const feature = JSON.parse(read('features.json')).features;
const asset = (src) => src.endsWith('.css') ? '<link rel="stylesheet" href="' + src + '">' : '<script src="' + src + '"></script>';
const dependency = (kind) => {
    assert.ok(feature[kind].deps.includes('chatAiMark'), kind + ' loads the shared AI mark');
    return [...feature.chatAiMark.css, ...feature.chatAiMark.js].map(asset).join('');
};
const coreFiles = ['/js/chat-shared.js', '/js/chat-core.js', '/js/chat.js'];
const html = (head, body, boot) => '<!doctype html><html lang="en" data-theme-mode="dark"><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<link rel="stylesheet" href="/css/style.css"><style>' +
    ':root { --bg-primary:#111827;--bg-secondary:#1e293b;--text-primary:#f2f5fb }' +
    ':root[data-theme-mode=light] { --bg-primary:#fff;--bg-secondary:#edf4ff;--text-primary:#182332 }' +
    '</style>' + head + '<script src="/fixture-app.js"></script></head><body>' + body + '<script>' + boot + '</script></body></html>';
const section = (name, cls = '') => '<section id="page-' + name + '" class="page active ' + cls + '">' +
    read('fragments/' + name + '.html') + '</section>';

const app = [
    "var currentUser = null, currentStreamData = null, dvrState = null;",
    "var ovDateText = (d, _x, opts) => d.toLocaleTimeString('en-US', opts);",
    "var esc = (s) => String(s ?? '').replace(/[&<>\"']/g, (c) => ({'&':'&amp;','<':'&lt;','>':'&gt;','\"':'&quot;',\"'\":'&#39;'})[c]);",
    "var api = async (p, opts) => { const r = await fetch('/api' + p, opts); if (!r.ok) throw new Error(p); return r.json(); };",
    "localStorage.setItem('openvibe_chat_settings', JSON.stringify({ showBadges:false, showAllStreamsInStream:true, friendlyGlobal:true }));",
].join('\n');
const rows = (offset, streamId = null) => [
    { id: offset + 1, username: 'sameviewer', message: 'History, labelled by the source', source_platform: 'ai' },
    { id: offset + 2, username: 'sameviewer', message: 'Second line', is_ai: true },
    { id: offset + 3, username: '[AI] Human', message: 'Name and false flag do not count', is_ai: 'false' },
].map((m) => ({ ...m, stream_id: streamId, message_type: 'chat', timestamp: '2026-12-18T10:00:00Z' }));

const global = rows(10);
global.push({ ...global[0], id: 14, message: 'foldword should remain hidden until shown' });
const channel = rows(20, 9);
const preview = rows(30, 9).map(m => publicChatPreviewMessage(m));
const fixture = {
    '/chat': html(dependency('chatUI'), section('chat') + '<div id="fcw-messages"></div>' +
        ['/css/chat-shared.css', ...coreFiles, '/js/app-chatpage.js'].map(asset).join(''),
        "chatSettings.showBadges = false; chatSettings.friendlyGlobal = true; loadChatPage();"),
    '/@fixtures': html(dependency('chatUI') + asset('/css/features/channel.css'),
        section('channel', 'ch-is-live') + ['/css/chat-shared.css', ...coreFiles, '/js/dvr-chat-replay.js'].map(asset).join(''),
        "chatSettings.showBadges = false; chatSettings.showAllStreamsInStream = true;" +
        " document.getElementById('ch-live-area').style.display = 'block';" +
        " document.getElementById('ch-offline-area').style.display = 'none'; initChat(9, 7);"),
    '/popout/fixtures/9': read('popout-chat.html'),
    '/kiosk': read('kiosk.html'),
    '/obs/chat/fixtures': read('obs/chat.html'),
    '/': html(dependency('featured') + asset('/css/features/featured.css'),
        '<section id="home-featured" hidden></section>' + asset('/js/home-featured.js'), 'homeFeatured.boot(true);'),
};
const paths = new Set([
    ...coreFiles, ...feature.chatAiMark.css, ...feature.chatAiMark.js, '/css/style.css', '/css/chat-shared.css',
    '/css/features/channel.css', '/css/features/featured.css', '/css/i18n-star.css', '/css/cosmetics.css',
    '/js/home-featured.js', '/js/app-chatpage.js', '/js/dvr-chat-replay.js', '/js/chat-spoilers.js',
]);
const json = (res, body) => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(body)); };
const server = http.createServer((req, res) => {
    const p = new URL(req.url, 'http://test').pathname;
    res.setHeader('Cache-Control', 'no-store');
    // Keep this browser completely local even though the real kiosk/popout HTML references CDN assets.
    res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; connect-src 'self' ws://127.0.0.1:*; img-src 'self' data:; frame-src 'none'");
    if (Object.hasOwn(fixture, p)) { res.setHeader('content-type', 'text/html; charset=utf-8'); return res.end(fixture[p]); }
    if (p === '/shared/chat-ai-mark.css' || p === '/shared/chat-ai-mark-client.js') {
        res.setHeader('content-type', p.endsWith('.css') ? 'text/css' : 'text/javascript');
        return res.end(fs.readFileSync(sharedFiles.path(path.basename(p))));
    }
    if (p === '/fixture-app.js' || p === '/js/app.js' || paths.has(p) || /\.(?:js|css)$/.test(p)) {
        res.setHeader('content-type', p.endsWith('.css') ? 'text/css' : 'text/javascript');
        // The popout's unrelated global shell is stubbed; its actual document boot and all chat code still run.
        return res.end(p === '/fixture-app.js' || p === '/js/app.js' ? app : paths.has(p) ? read(p.slice(1)) : '');
    }
    if (p === '/api/chat/global/history') return json(res, { messages: global });
    if (p === '/api/chat/9/history') return json(res, { messages: channel, channel: 'fixtures' });
    if (p === '/api/chat/9/replay') return json(res, { messages: channel, events: [] });
    if (p === '/api/chat/filters/friendly') return json(res, { categories: [{ key: 'test', patterns: ['foldword'] }] });
    if (p === '/api/home/featured/chat') return json(res, { stream_id: 9, live: true, available: true, messages: preview });
    if (p === '/api/home/featured') return json(res, { stream: { id: 9, username: 'fixtures', title: 'Loopback', protocol: 'webrtc' } });
    if (p === '/api/streams/channel/fixtures/live' || p === '/api/streams/channel/fixtures') {
        return json(res, { channel: { user_id: 7, username: 'fixtures' }, streams: [{ id: 9, title: 'Loopback' }] });
    }
    return json(res, {});
});
const socket = new WebSocketServer({ server, path: '/ws/chat' });
socket.on('connection', (ws) => ws.on('message', (raw) => {
    const message = JSON.parse(String(raw));
    if (message.type !== 'join') return;
    const local = Boolean(Number(message.streamId));
    const event = { type: 'chat', id: local ? 25 : 15, stream_channel: local ? 'fixtures' : 'elsewhere',
        username: 'sameviewer', message: 'Live socket line', message_type: 'chat', is_ai: true,
        timestamp: '2026-12-18T10:00:01Z' };
    ws.send(JSON.stringify(event));
    if (local) ws.send(JSON.stringify({ ...event, id: 26, username: '[AI] Human', message: 'Second live line', is_ai: false }));
}));

async function waitFor(p, expr) {
    for (let i = 0; i < 80; i++) {
        if (await p.evaluate(expr)) return;
        await new Promise(r => setTimeout(r, 40));
    }
    throw new Error('Timed out: ' + expr + '; page errors: ' + JSON.stringify(p.state.errors));
}
function onPage(selector, operation) {
    return '(' + operation.toString() + ')(' + JSON.stringify(selector) + ')';
}
async function expectMark(p, selector) {
    await waitFor(p, 'Boolean(document.querySelector(' + JSON.stringify(selector) + '))');
    const readMarks = onPage(selector, (sel) => {
        const row = document.querySelector(sel);
        row.scrollIntoView({block:'nearest'});
        return [...row.querySelectorAll('.chat-ai-badge')].map(mark => {
            const style = getComputedStyle(mark), r = mark.getBoundingClientRect();
            const visible = mark.checkVisibility({checkOpacity:true, checkVisibilityCSS:true}) && parseFloat(style.fontSize) >= 10 && r.width > 6 && r.height > 7 &&
                r.left >= 0 && r.right <= innerWidth + 1 && r.top >= 0 && r.bottom <= innerHeight + 1;
            return [mark.textContent, mark.getAttribute('aria-label'), /^(inline-)?flex$/.test(style.display), visible];
        });
    });
    const expected = [['AI', 'AI viewer message', true, true]];
    let marks;
    for (let i = 0; i < 20; i++) {
        marks = await p.evaluate(readMarks);
        if (JSON.stringify(marks) === JSON.stringify(expected)) break;
        await new Promise(r => setTimeout(r, 20));
    }
    assert.deepStrictEqual(marks, expected, selector + ' visibly discloses AI exactly once');
}
async function unmarked(p, selector) {
    await waitFor(p, 'Boolean(document.querySelector(' + JSON.stringify(selector) + '))');
    assert.strictEqual(await p.evaluate(onPage(selector, (sel) => document.querySelector(sel).querySelectorAll('.chat-ai-badge').length)), 0, selector + ' is human');
}
const row = (target, id) => target + ' [data-msg-id="' + id + '"]';
let browser;
(async () => {
    await new Promise(ok => server.listen(0, '127.0.0.1', ok));
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-live-ai-mark-'));
    try {
        browser = await h.launch({ tmpDir, args: ['--disable-dev-shm-usage', '--disable-background-networking'] });
        const open = async (url) => {
            const context = await browser.newContext();
            const p = await h.openPage(browser, context, { width: 390, height: 880 });
            await p.goto('http://127.0.0.1:' + server.address().port + url, { maxMs: 5000 });
            return p;
        };
        const g = await open('/chat?classic=1');
        for (const id of [11, 12, 15]) await expectMark(g, row('#global-chat-messages', id));
        await unmarked(g, row('#global-chat-messages', 13));
        const folded = row('#global-chat-messages', 14);
        assert.equal(await g.evaluate(onPage(folded, sel => document.querySelector(sel).checkVisibility())), false, 'Friendly chat still hides the full row');
        await g.evaluate("document.querySelector('#global-chat-messages .chat-friendly-toggle').click()");
        await expectMark(g, folded);
        await expectMark(g, row('#fcw-messages', 11));
        await g.evaluate("document.documentElement.dataset.themeMode = 'light'");
        await expectMark(g, row('#global-chat-messages', 15));
        await g.close();

        const c = await open('/@fixtures');
        for (const id of [21, 22, 25]) await expectMark(c, row('#chat-messages', id));
        await unmarked(c, row('#chat-messages', 23));
        await expectMark(c, '#chat-messages .chat-msg-crossfeed[data-msg-id="15"]');
        await c.evaluate("dvrState = {active:true,isLive:false,streamId:9,streamStartTime:Date.UTC(2026,11,18,10),activeAt:0}; _dvrChatReplayTick()");
        await expectMark(c, '.dvr-chat-replay-row:nth-child(1)');
        await expectMark(c, '.dvr-chat-replay-row:nth-child(2)');
        await unmarked(c, '.dvr-chat-replay-row:nth-child(3)');
        await c.close();

        const p = await open('/popout/fixtures/9');
        for (const id of [21, 22, 25]) await expectMark(p, row('#pc-msgs', id));
        await unmarked(p, row('#pc-msgs', 23));
        await p.close();

        const home = await open('/');
        for (const id of [31, 32]) await expectMark(home, row('#home-featured', id));
        await unmarked(home, row('#home-featured', 33));
        await home.close();

        const kiosk = await open('/kiosk');
        await expectMark(kiosk, '#messages .msg:nth-child(1)');
        await expectMark(kiosk, '#messages .msg:nth-child(2)');
        await unmarked(kiosk, '#messages .msg:nth-child(3)');
        await kiosk.close();

        const obs = await open('/obs/chat/fixtures');
        await expectMark(obs, '#chat-container .msg:not(.system):nth-last-child(2)');
        await unmarked(obs, '#chat-container .msg:not(.system):last-child');
        await obs.close();
        console.log('chat-ai-mark-chrome: 390px classic Global history/socket, Friendly reveal, floating, channel history/socket/crossfeed/DVR, popout, home, kiosk and OBS');
    } finally {
        try { await browser?.close(); } finally { fs.rmSync(tmpDir, { recursive: true, force: true }); }
    }
})().catch((error) => { console.error(error); process.exitCode = 1; }).finally(() => {
    for (const ws of socket.clients) ws.terminate();
    socket.close();
    server.close();
});
