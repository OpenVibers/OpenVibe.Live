'use strict';
// The owner, 12-20 ("doesn't always use my set display name … throughout") and the review of #1661: a reply names the
// person the way their chat row does. Real Chromium, Live's own chat page and renderers with local history: for a person
// with a display name, one without and a relayed person, Reply from the row's quick button and Reply from the name's menu
// both say the row's name in the reply bar (or the shared box), never the bare handle.
//   node test/chat-reply-names-chrome.test.js
const assert = require('assert');
const fs = require('fs');
const http = require('http');
const path = require('path');
const { WebSocketServer } = require('ws');
const h = require('openvibe-shared/browser-harness');
const sharedFiles = require('openvibe-shared/files');

if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) {
    console.log('chat-reply-names-chrome: skipped (no Chrome)');
    process.exit(0);
}

const root = path.join(__dirname, '../public');
const read = (file) => fs.readFileSync(path.join(root, file), 'utf8');
const feature = JSON.parse(read('features.json')).features;
const asset = (src) => src.endsWith('.css') ? '<link rel="stylesheet" href="' + src + '">' : '<script src="' + src + '"></script>';
const deps = [...feature.chatAiMark.css, ...feature.chatAiMark.js].map(asset).join('');
const coreFiles = ['/js/chat-shared.js', '/js/chat-core.js', '/js/chat.js'];
const page = '<!doctype html><html lang="en" data-theme-mode="dark"><head><meta charset="utf-8">'
    + '<meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/css/style.css">' + deps
    + '<script src="/fixture-app.js"></script></head><body><section id="page-chat" class="page active">' + read('fragments/chat.html')
    + '</section><div id="fcw-messages"></div>' + ['/css/chat-shared.css', ...coreFiles, '/js/app-chatpage.js'].map(asset).join('')
    + '<script>chatSettings.showBadges = false; loadChatPage();</script></body></html>';
const app = [
    "var currentUser = { id: 99, username: 'viewer', display_name: 'Viewer' }, currentStreamData = null, dvrState = null;",
    "var ovDateText = (d, _x, opts) => d.toLocaleTimeString('en-US', opts);",
    "var esc = (s) => String(s ?? '').replace(/[&<>\"']/g, (c) => ({'&':'&amp;','<':'&lt;','>':'&gt;','\"':'&quot;',\"'\":'&#39;'})[c]);",
    "var api = async (p, opts) => { const r = await fetch('/api' + p, opts); if (!r.ok) throw new Error(p); return r.json(); };",
    "var toast = () => {};",
].join('\n');
const history = [
    { id: 41, username: 'alexdn', display_name: 'Alex D', user_id: 7, message: 'set name' },
    { id: 42, username: 'plainbob', user_id: 8, message: 'no name set' },
    { id: 43, username: '[Twitch] OtherPerson', display_name: 'Not theirs', role: 'external', source_platform: 'twitch', message: 'relayed' },
].map((m) => ({ ...m, stream_id: null, message_type: 'chat', timestamp: '2026-12-20T10:00:00Z' }));
const paths = new Set([...coreFiles, ...feature.chatAiMark.css, ...feature.chatAiMark.js, '/css/style.css', '/css/chat-shared.css', '/js/app-chatpage.js', '/js/chat-spoilers.js']);
const json = (res, body) => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(body)); };
const server = http.createServer((req, res) => {
    const p = new URL(req.url, 'http://test').pathname;
    res.setHeader('Cache-Control', 'no-store');
    if (p === '/chat') { res.setHeader('content-type', 'text/html; charset=utf-8'); return res.end(page); }
    if (p === '/shared/chat-ai-mark.css' || p === '/shared/chat-ai-mark-client.js') {
        res.setHeader('content-type', p.endsWith('.css') ? 'text/css' : 'text/javascript');
        return res.end(fs.readFileSync(sharedFiles.path(path.basename(p))));
    }
    if (p === '/fixture-app.js' || paths.has(p) || /\.(?:js|css)$/.test(p)) {
        res.setHeader('content-type', p.endsWith('.css') ? 'text/css' : 'text/javascript');
        return res.end(p === '/fixture-app.js' ? app : paths.has(p) ? read(p.slice(1)) : '');
    }
    if (p === '/api/chat/global/history') return json(res, { messages: history });
    return json(res, {});
});
const socket = new WebSocketServer({ server, path: '/ws/chat' });
socket.on('connection', () => {});

async function waitFor(p, expr) {
    for (let i = 0; i < 100; i++) {
        if (await p.evaluate(expr)) return;
        await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error('Timed out: ' + expr + '; page errors: ' + JSON.stringify(p.state.errors));
}

(async () => {
    await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
    const base = `http://127.0.0.1:${server.address().port}`;
    const browser = await h.launch({ tmpDir: fs.mkdtempSync(path.join(require('os').tmpdir(), 'ov-chat-reply-')) });
    try {
        const p = await h.openPage(browser, await browser.newContext(), { width: 1280, height: 900 });
        await p.goto(`${base}/chat`, { maxMs: 8000 });
        await waitFor(p, 'document.querySelectorAll(".chat-msg[data-msg-id]").length >= 3');
        // what the reply says, wherever it is drawn (the shared box's own bar, or the classic one)
        const said = `(() => { const b = document.querySelector('.ovc-reply, .chat-reply-bar:not(.chat-edit-bar)');
            return b ? b.textContent.replace(/\\s+/g, ' ').trim() : ''; })()`;
        const cases = [[41, 'Alex D', 'alexdn'], [42, 'plainbob', null], [43, '[Twitch] OtherPerson', 'Not theirs']];
        for (const [id, name, not] of cases) {
            // quick Reply on the row
            await p.evaluate(`(() => { const row = document.querySelector('.chat-msg[data-msg-id="${id}"]'); row.querySelector('.chat-reply-btn').click(); })()`);
            await waitFor(p, `${said}.includes(${JSON.stringify(name)})`);
            const quick = await p.evaluate(said);
            if (not) assert.ok(!quick.includes(not) || name.includes(not), `quick reply to ${id} does not say "${not}": ${quick}`);
            // Reply from the name's menu
            await p.evaluate(`(() => { if (typeof clearChatReply === 'function') clearChatReply();
                const n = document.querySelector('.chat-msg[data-msg-id="${id}"] [data-username]');
                showChatContextMenu({ currentTarget: n, target: n, clientX: 20, clientY: 20, preventDefault() {}, stopPropagation() {} }); })()`);
            const replyItem = `[...document.querySelectorAll('.chat-context-menu button, .ctx-btn')].find((b) => /Reply/.test(b.textContent))`;
            await waitFor(p, `Boolean(${replyItem})`);
            await p.evaluate(`${replyItem}.click()`);
            await waitFor(p, `${said}.includes(${JSON.stringify(name)})`);
            const menu = await p.evaluate(said);
            if (not) assert.ok(!menu.includes(not) || name.includes(not), `menu reply to ${id} does not say "${not}": ${menu}`);
        }
        assert.deepStrictEqual(p.state.errors || [], [], 'no page errors');
        console.log('chat-reply-names-chrome: passed (quick and menu Reply, set name, no name, relayed)');
    } finally {
        await browser.close();
        server.close();
    }
})().catch((e) => { console.error(e); process.exit(1); });
