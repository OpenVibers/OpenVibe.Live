'use strict';
// The chat overlay for OBS opens with the last lines of the chat (the owner, live on 2026-12-28: "does this not work anymore
// or"): stored rows carry message_type and no type, the overlay went by type, dropped every one of them and stood there empty
// until somebody wrote. Real Chromium, the real page, a stand-in for the API and the chat socket.
const assert = require('assert');
const fs = require('fs');
const http = require('http');
const path = require('path');
const { WebSocketServer } = require('ws');
const h = require('openvibe-shared/browser-harness');

if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) {
    console.log('obs-chat-last-lines-chrome: skipped (no Chrome)');
    process.exit(0);
}

const PUBLIC = path.join(__dirname, '..', 'public');
const SHARED = path.dirname(require.resolve('openvibe-shared/package.json'));
const row = (id, username, message, more = {}) => ({ id, stream_id: 9, username, message, message_type: 'chat', timestamp: '2026-12-28T22:18:33Z', is_deleted: 0, is_filtered: 0, stream_channel: 'alex', ...more });
const ROWS = [
    row(1, '[RS] Testicles', 'filters or sploofs are standard'),
    row(2, 'Gupta_Khan', 'What did you get for Christmas'),
    row(3, 'OpenVibe.Live', 'Alex is live. Share the stream', { message_type: 'system' }),
    row(4, 'Somebody', 'taken away by a moderator', { is_deleted: 1 }),
    row(5, 'Alex', 'true'),
];
let history = ROWS;
const json = (res, body) => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(body)); };
const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    if (url.pathname.startsWith('/overlay/chat/')) { res.setHeader('content-type', 'text/html'); return res.end(fs.readFileSync(path.join(PUBLIC, 'obs', 'chat.html'))); }
    // /overlay/chat/<name> shows every slot of that person, /overlay/chat/<name>/<slot> one of them: each has its own history.
    if (url.pathname === '/api/chat/global/history' && url.searchParams.get('username') === 'alex') return json(res, { messages: history });
    if (url.pathname === '/api/chat/9/history') return json(res, { messages: history });
    if (/^\/api\/streams\/channel\//.test(url.pathname)) return json(res, { channel: { user_id: 1 }, stream: { id: 9, managed_stream_slug: 'irl' }, streams: [] });
    if (url.pathname.startsWith('/api/')) return json(res, {});
    const from = url.pathname.startsWith('/shared/') ? SHARED : PUBLIC;
    const file = path.join(from, path.normalize(url.pathname.replace(/^\/shared\//, '/')));
    if (file.startsWith(from + path.sep) && fs.existsSync(file) && fs.statSync(file).isFile()) {
        res.setHeader('content-type', file.endsWith('.js') ? 'text/javascript' : file.endsWith('.css') ? 'text/css' : 'application/octet-stream');
        return res.end(fs.readFileSync(file));
    }
    res.statusCode = 404; res.end();
});
const sockets = new Set();
const wss = new WebSocketServer({ server, path: '/ws/chat' });
wss.on('connection', (ws) => { sockets.add(ws); ws.on('close', () => sockets.delete(ws)); });

(async () => {
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    const browser = await h.launch();
    try {
        const lines = (p) => p.evaluate(`[...document.querySelectorAll('.msg')].filter((e) => !e.classList.contains('system')).map((e) => e.innerText.replace(/\\s+/g, ' ').trim())`);
        const says = async (p, want, why) => h.eventually(async () => {
            const got = await lines(p);
            assert.strictEqual(got.length, want.length, `${why}: ${JSON.stringify(got)}`);
            want.forEach((w, i) => assert.ok(got[i].includes(w), `${why}, line ${i + 1}: ${got[i]}`));
        }, { timeout: 8000 });
        const OLD = ['filters or sploofs are standard', 'What did you get for Christmas', 'true'];
        for (const [name, list, address] of [['every slot', [...ROWS].reverse(), 'alex'], ['one slot', ROWS, 'alex/irl']]) {
            history = list;
            const p = await h.openPage(browser, await browser.newContext(), { width: 1280, height: 600 });
            await p.goto(`${base}/overlay/chat/${address}?fade=0`, { maxMs: 8000 });
            await says(p, OLD, `the last lines are there at once, in order (${name}); no system line, nothing a moderator took away`);
            await h.eventually(async () => assert.ok(sockets.size > 0, 'it joined the chat'), { timeout: 8000 });
            for (const ws of sockets) ws.send(JSON.stringify({ type: 'chat', id: 6, stream_id: 9, username: 'Patrick', message: 'a new one', message_type: 'chat', stream_channel: 'alex' }));
            await says(p, [...OLD, 'a new one'], `a new line comes below them (${name})`);
            await p.close();
        }
        console.log('obs-chat-last-lines-chrome: the overlay opens with the last lines, oldest first, and new ones follow');
    } finally { await browser.close(); wss.close(); server.close(); }
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
