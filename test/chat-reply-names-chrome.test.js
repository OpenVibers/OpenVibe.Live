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
const coreFiles = ['/js/chat-spoilers.js', '/js/chat-shared.js', '/js/chat-core.js', '/js/chat.js'];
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
const spoiler = '||' + 'hidden words '.repeat(12) + '|| end';
const history = [
    { id: 41, username: 'alexdn', display_name: 'Alex D', user_id: 7, message: 'set name ' + spoiler },
    { id: 42, username: 'plainbob', user_id: 8, message: 'no name set' },
    { id: 43, username: '[Twitch] OtherPerson', display_name: 'Not theirs', role: 'external', source_platform: 'twitch', message: 'relayed ' + spoiler },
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
    await p.evaluate(`new Promise((resolve) => {
        const check = () => { if (${expr}) { observer.disconnect(); resolve(true); } };
        const observer = new MutationObserver(check);
        observer.observe(document.body, { childList: true, subtree: true, characterData: true });
        check();
    })`, 5000);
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
        // 12-21 review: Global's copy of other people's lines (crossfeed rows) — a named person and a relayed one
        await p.evaluate(`(() => { const box = getChatEl().messages;
            box.appendChild(_buildCrossfeedEl({ id: 51, username: 'crossdn', display_name: 'Cross D', user_id: 12, message: 'from another stream ' + ${JSON.stringify(spoiler)}, stream_channel: 'elsewhere', message_type: 'chat', timestamp: '2026-12-20T10:01:00Z' }));
            box.appendChild(_buildCrossfeedEl({ id: 52, username: '[Kick] Relayer', display_name: 'Not theirs', role: 'external', source_platform: 'kick', message: 'relayed across ' + ${JSON.stringify(spoiler)}, message_type: 'chat', timestamp: '2026-12-20T10:02:00Z' })); })()`);
        // someone else's crossfeed row can be answered but never claims to be editable
        const own = await p.evaluate(`[51, 52].map((id) => { const r = document.querySelector('.chat-msg[data-msg-id="' + id + '"]');
            return [Boolean(r._ovMsg), Boolean(r.querySelector('.chat-edit-btn, .chat-delete-btn'))]; })`);
        assert.deepStrictEqual(own, [[false, false], [false, false]], 'crossfeed rows of others grant no edit');
        const cases = [[41, 'Alex D', 'alexdn', 'set name [spoiler] end'], [42, 'plainbob', null, 'no name set'], [43, '[Twitch] OtherPerson', 'Not theirs', 'relayed [spoiler] end'],
            [51, 'Cross D', 'crossdn', 'from another stream [spoiler] end', true], [52, '[Kick] Relayer', 'Not theirs', 'relayed across [spoiler] end', true]];
        async function checkReply([id, name, not, quote, menuOnly]) {
            if (!menuOnly) {
                // quick Reply on the row
                await p.evaluate(`(() => { const row = document.querySelector('.chat-msg[data-msg-id="${id}"]'); row.querySelector('.chat-reply-btn').click(); })()`);
                await waitFor(p, `${said}.includes(${JSON.stringify(name)})`);
                const quick = await p.evaluate(said);
                assert.ok(!quick.includes('hidden words'), `quick reply to ${id} masks the full spoiler before shortening`);
                if (not) assert.ok(!quick.includes(not) || name.includes(not), `quick reply to ${id} does not say "${not}": ${quick}`);
                assert.ok(quick.includes(quote), `quick reply to ${id} quotes "${quote}": ${quick}`);
            }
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
            assert.ok(menu.includes(quote), `menu reply to ${id} quotes "${quote}": ${menu}`);
            const sent = await p.evaluate('({ ..._chatReplyTo })');
            assert.strictEqual(sent.id, id, `menu reply answers message ${id}`);
            assert.strictEqual(sent.message, quote, `menu reply carries the quote of ${id}`);
        }
        for (const item of cases) await checkReply(item);
        for (const [id, name, not, , menuOnly] of cases) {
            const edited = 'edited ' + spoiler + 'x'.repeat(110);
            await p.evaluate(`_applyChatEdited({ id: ${id}, message: { message: ${JSON.stringify(edited)}, edited_at: '2026-12-20T10:10:00Z' } })`);
            await checkReply([id, name, not, ('edited [spoiler] end' + 'x'.repeat(110)).slice(0, 100), menuOnly]);
        }
        // A row with only rendered markup has already lost its delimiters.
        await p.evaluate(`(() => {
            const row = document.querySelector('.chat-msg[data-msg-id="51"]');
            delete row._ovReply;
            row.querySelector('.chat-text').innerHTML = 'before <span class="chat-spoiler">hidden words</span> after';
        })()`);
        await checkReply([51, 'crossdn', null, 'before [spoiler] after', true]);
        assert.deepStrictEqual(p.state.errors || [], [], 'no page errors');
        console.log('chat-reply-names-chrome: passed (quick and menu Reply, set name, no name, relayed, crossfeed; quotes kept)');
    } finally {
        await browser.close();
        server.close();
    }
})().catch((e) => { console.error(e); process.exit(1); });
