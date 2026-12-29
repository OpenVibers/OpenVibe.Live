'use strict';
// The popout chat through a modem restart (the owner, 2026-12-28: the stream came back under a new number while the
// network was down, and the chat ended at 2:23 PM although lines of 4:26 had been on screen a minute before). The real
// popout page in Chrome, a fake Chat (history + socket) that goes away and comes back: the lines on screen stay through
// the switch, one line at the end says how far they go, and once Chat answers again the newer lines come, each once.
//   OV_SHOTS=<folder> also writes the pictures.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { WebSocketServer } = require('ws');
const h = require('openvibe-shared/browser-harness');

if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) {
    console.log('popout-chat-switch-offline-chrome: skipped (no Chrome)');
    process.exit(0);
}
const root = path.join(__dirname, '..', 'public');
const shared = path.dirname(require.resolve('openvibe-shared/package.json'));
const TYPES = { '.js': 'text/javascript', '.css': 'text/css', '.html': 'text/html', '.json': 'application/json', '.svg': 'image/svg+xml' };

const at = (min) => new Date(Date.UTC(2026, 11, 28, 14, min)).toISOString().replace('T', ' ').slice(0, 19);
const line = (id, min, stream) => ({ type: 'chat', id, user_id: 50 + (id % 2), username: id % 2 ? 'alex' : 'quinn', display_name: id % 2 ? 'Alex' : 'Quinn', message: `line ${id}`, timestamp: at(min), stream_id: stream, channel_user_id: 7 });
const state = { down: false, live: 100, lines: [1, 2, 3, 4, 5].map((id) => line(id, 19 + id, 100)) };
const asked = [];

const json = (res, body) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    const p = decodeURIComponent(url.pathname);
    if (p.startsWith('/api/streams/channel/')) return json(res, { channel: { user_id: 7, username: 'alex' }, streams: [{ id: state.live, title: 'Eye Tokey', user_id: 7 }] });
    const history = /^\/api\/chat\/(\d+)\/history$/.exec(p);
    if (history) {
        asked.push(`${history[1]}?${url.searchParams}`);
        if (state.down) return req.socket.destroy();
        const after = url.searchParams.get('after_id');
        const messages = after != null ? state.lines.filter((m) => m.id > Number(after)) : state.lines.slice(-500);
        return json(res, { messages, complete: true, events: [], liveSlots: [], channel: 'alex', activeStreamId: Number(history[1]) });
    }
    const file = p.startsWith('/popout/') ? path.join(root, 'popout-chat.html') : p.startsWith('/shared/') ? path.join(shared, p.slice(8)) : path.join(root, p);
    if (p.startsWith('/api/') || !/^(\/popout\/|\/shared\/|\/js\/|\/css\/|\/data\/)/.test(p) || file.includes('..') || !fs.existsSync(file) || !fs.statSync(file).isFile()) { res.writeHead(404); return res.end('{}'); }
    res.writeHead(200, { 'content-type': TYPES[path.extname(file)] || 'application/octet-stream' });
    res.end(fs.readFileSync(file));
});
const wss = new WebSocketServer({ noServer: true });
server.on('upgrade', (req, socket, head) => {
    if (state.down || !req.url.startsWith('/ws/chat')) return socket.destroy();
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws));
});
const say = (m) => { state.lines.push(m); for (const ws of wss.clients) ws.send(JSON.stringify(m)); };

const FACTS = `(() => {
    const box = document.getElementById('pc-msgs');
    const ids = [...box.querySelectorAll('.chat-msg[data-msg-id]')].map((n) => Number(n.dataset.msgId));
    const notes = [...box.querySelectorAll('.chat-stale-note')];
    const rows = [...box.children].filter((n) => !n.matches('.ovs-rail, .ovs-end'));
    const tail = rows.slice(-4).map((n) => n.className + ": " + n.textContent.trim().slice(0, 60));
    return JSON.stringify({ tail, ids, notes: notes.map((n) => n.textContent), noteLast: !!notes[0] && rows.filter((n) => !n.matches('.chat-conn-status')).at(-1) === notes[0],
        status: box.querySelectorAll('.chat-conn-status').length, wide: document.documentElement.scrollWidth > innerWidth, path: location.pathname });
})()`;

(async () => {
    await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-popout-switch-'));
    const browser = await h.launch({ tmpDir: tmp });
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
        for (const width of [1080, 390]) {
            state.down = false; state.live = 100; state.lines = state.lines.slice(0, 5); asked.length = 0;
            const context = await browser.newContext();
            const p = await h.openPage(browser, context, { width, height: 760 });
            const facts = async () => JSON.parse(await p.evaluate(FACTS));
            const shot = async (name) => { if (!process.env.OV_SHOTS) return; const r = await p.send('Page.captureScreenshot', { format: 'png' }); fs.writeFileSync(path.join(process.env.OV_SHOTS, `${name}-${width}.png`), Buffer.from(r.data, 'base64')); };
            await p.goto(`${base}/popout/alex/100`, { maxMs: 15000 });
            await h.eventually(async () => assert.deepStrictEqual((await facts()).ids, [1, 2, 3, 4, 5]), { timeout: 15000, every: 100 });
            await h.eventually(async () => assert.ok(wss.clients.size > 0, 'the socket is in'), { timeout: 10000, every: 100 });
            // Lines a minute old come over the socket; this browser also keeps an old copy of the next stream's room.
            say(line(6, 25, 100)); say(line(7, 26, 100));
            await h.eventually(async () => assert.deepStrictEqual((await facts()).ids, [1, 2, 3, 4, 5, 6, 7]), { timeout: 5000, every: 50 });
            await p.evaluate(`localStorage.setItem('ovchat:v1:anon:s101', ${JSON.stringify(JSON.stringify({ at: Date.now(), who: 'ovchat:v1:anon:', kind: 'stream', scope: 'c7', data: { messages: state.lines.slice(0, 3) } }))})`);

            // The network goes: Chat's socket and history do not answer. The stream comes back as 101.
            state.down = true;
            for (const ws of wss.clients) ws.terminate();
            state.live = 101;
            await p.evaluate('watchLiveState()');
            await h.eventually(async () => assert.strictEqual((await facts()).path, '/popout/alex/101'), { timeout: 5000, every: 50 });
            const stamp = await p.evaluate(`new Date(${JSON.stringify(at(26).replace(' ', 'T') + 'Z')}).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })`);
            await h.eventually(async () => {
                const f = await facts();
                assert.deepStrictEqual(f.ids, [1, 2, 3, 4, 5, 6, 7], 'the lines on screen stay; the old copy is not painted over them');
                assert.deepStrictEqual(f.notes, [`Lines up to ${stamp}. Newer ones come when you are back online.`], 'one line says how far they go');
            }, { timeout: 8000, every: 100 });
            say(line(8, 27, 101));   // said in the new stream while this reader was away
            await new Promise((r) => setTimeout(r, 2500));   // the switch notice (1.6 s) and a retry (2 s) come and go
            let f = await facts();
            assert.deepStrictEqual(f.ids, [1, 2, 3, 4, 5, 6, 7], 'still the same lines while Chat is away');
            assert.strictEqual(f.notes.length, 1, 'never a second dated line');
            assert.ok(f.noteLast, 'the dated line is the last line: ' + JSON.stringify(f.tail));
            assert.strictEqual(f.wide, false, 'no sideways scroll');
            assert.ok(asked.filter((a) => a.startsWith('101?')).length >= 2, 'the read is tried again by itself');
            await shot('popout-offline');

            // Back: the newer line comes, by id from the newest on screen, each line once; the dated line goes.
            state.down = false;
            await h.eventually(async () => {
                const g = await facts();
                assert.deepStrictEqual(g.ids, [1, 2, 3, 4, 5, 6, 7, 8], 'no old end, no lost line, no doubled line');
                assert.deepStrictEqual(g.notes, [], 'the dated line goes once the lines are there');
            }, { timeout: 15000, every: 100 });
            assert.ok(asked.some((a) => a === '101?after_id=7&limit=500'), `read after the newest id on screen (${asked.join(', ')})`);
            await h.eventually(async () => assert.strictEqual((await facts()).status, 0, 'no connection line once all is well'), { timeout: 8000, every: 200 });
            await shot('popout-back');
            await context.dispose();
        }
        console.log('popout-chat-switch-offline-chrome: a switch while offline keeps the lines, dates them, and catches up once back');
    } finally {
        await browser.close();
        wss.close();
        server.close();
        fs.rmSync(tmp, { recursive: true, force: true });
    }
})().catch((e) => { console.error(e); process.exit(1); });
