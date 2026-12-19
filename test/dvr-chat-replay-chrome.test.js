'use strict';
/**
 * DVR chat replay in real Chrome (plan-dvr §5): the real channel fragment, CSS and public/js/dvr-chat-replay.js.
 * While the player is rewound the chat sidebar shows the stream's public chat and timeline events up to the video's
 * stream moment, advances as the recording plays, rewinds on seek, and returns to live chat on Go live.
 *
 *   node test/dvr-chat-replay-chrome.test.js
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const h = require('openvibe-shared/browser-harness');
const sharedFiles = require('openvibe-shared/files');

if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) {
    console.log('dvr-chat-replay-chrome: skipped (no Chrome)');
    process.exit(0);
}

const root = path.join(__dirname, '..');
const fragment = fs.readFileSync(path.join(root, 'public/fragments/channel.html'), 'utf8');
const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<link rel="stylesheet" href="/shared/chat-ai-mark.css"><link rel="stylesheet" href="/style.css"><link rel="stylesheet" href="/chat-shared.css"><link rel="stylesheet" href="/channel.css"></head>
<body style="margin:0;background:#0b1220"><section id="page-channel" class="page active ch-is-live">
${fragment}
</section>
<script>
window.getLiveStreamElapsedSeconds = () => 1000;
document.getElementById('ch-live-area').style.display = 'block';
document.querySelector('.video-placeholder').style.display = 'none';
var START = Date.UTC(2026, 11, 18, 10, 0, 0);
var dvrState = {
    active: true, isLive: false, streamId: 500, streamStartTime: START, activeAt: 709, playingPart: null,
    earlier: [], seekable: true, duration: 900, vodId: 6026, vodFile: '/api/vods/6026/file', hlsUrl: null,
};
window.__videoTime = 60;
const __video = document.getElementById('video-element');
Object.defineProperty(__video, 'currentTime', {
    configurable: true,
    get() { return window.__videoTime; },
    set(v) { window.__videoTime = Number(v) || 0; },
});
const at = (sec) => new Date(START + sec * 1000).toISOString().replace('T', ' ').slice(0, 19);
window.__fetches = [];
window.fetch = async (url) => {
    window.__fetches.push(String(url));
    if (String(url).includes('/api/chat/500/replay')) {
        return { ok: true, status: 200, json: async () => ({ messages: [
            { id: 1, timestamp: at(700), username: 'carol', display_name: 'Carol', message: 'hello at 700', message_type: 'chat' },
            { id: 2, timestamp: at(760), username: 'alice', display_name: 'Alice', message: 'hello at 760', message_type: 'chat' },
            { id: 3, timestamp: at(768), username: 'eve', display_name: 'Eve', message: '<img src=x onerror=alert(1)>', message_type: 'chat' },
            { id: 4, timestamp: at(770), username: 'bob', display_name: 'Bob', message: 'future 770', message_type: 'chat' },
        ], events: [{ id: 7, kind: 'reconnect', gap_s: 12, timestamp: new Date(START + 765000).toISOString() }] }) };
    }
    return { ok: false, status: 404, json: async () => ({}) };
};
</script>
<script src="/shared/chat-ai-mark-client.js"></script><script src="/dvr-chat-replay.js"></script>
</body></html>`;

const files = {
    '/shared/chat-ai-mark.css': 'public/shared/chat-ai-mark.css',
    '/shared/chat-ai-mark-client.js': 'public/shared/chat-ai-mark-client.js',
    '/style.css': 'public/css/style.css',
    '/chat-shared.css': 'public/css/chat-shared.css',
    '/channel.css': 'public/css/features/channel.css',
    '/dvr-chat-replay.js': 'public/js/dvr-chat-replay.js',
};
const server = http.createServer((req, res) => {
    const p = req.url.split('?')[0];
    if (p === '/') { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); return res.end(html); }
    if (p === '/favicon.ico') { res.writeHead(204); return res.end(); }
    if (p === '/shared/chat-ai-mark.css' || p === '/shared/chat-ai-mark-client.js') {
        res.writeHead(200, { 'content-type': p.endsWith('.css') ? 'text/css' : 'application/javascript' });
        return res.end(fs.readFileSync(sharedFiles.path(path.basename(p))));
    }
    if (files[p]) {
        res.writeHead(200, { 'content-type': p.endsWith('.css') ? 'text/css' : 'application/javascript', 'cache-control': 'no-store' });
        return res.end(fs.readFileSync(path.join(root, files[p])));
    }
    res.writeHead(404); res.end();
});

async function waitFor(page, expr, ms = 4000) {
    const end = Date.now() + ms;
    while (Date.now() < end) {
        if (await page.evaluate(expr)) return;
        await new Promise((r) => setTimeout(r, 40));
    }
    throw new Error('timed out waiting for ' + expr);
}

(async () => {
    await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
    const browser = await h.launch({ tmpDir: fs.mkdtempSync(path.join(os.tmpdir(), 'ovdvrchat-')) });
    try {
        for (const width of [1280, 390]) {
            const p = await h.openPage(browser, await browser.newContext(), { width, height: 900 });
            await p.goto(`http://127.0.0.1:${server.address().port}/`, { maxMs: 8000 });
            const errors = () => p.state.errors.filter((e) => !/favicon/.test(e.url || '')).map((e) => e.source + ': ' + e.text);
            assert.deepStrictEqual(errors(), [], `no page errors at ${width}px`);
            await waitFor(p, `document.querySelectorAll('.dvr-chat-replay-row').length === 4`);
            const initial = await p.evaluate(`(() => {
                const sidebar = document.getElementById('chat-sidebar');
                const panel = document.getElementById('dvr-chat-replay');
                const list = panel.querySelector('.dvr-chat-replay-list');
                return {
                    fetches: window.__fetches.slice(),
                    replaying: sidebar.classList.contains('dvr-chat-replaying'),
                    panelHidden: panel.hidden,
                    liveDisplay: getComputedStyle(document.getElementById('chat-messages')).display,
                    inputDisplay: getComputedStyle(sidebar.querySelector('.chat-input-area')).display,
                    time: panel.querySelector('.dvr-chat-replay-time').textContent,
                    rows: [...list.querySelectorAll('.dvr-chat-replay-row')].map((r) => r.className.includes('is-event') ? r.textContent : [...r.children].map((c) => c.textContent).join(' | ')),
                    injected: document.querySelectorAll('#dvr-chat-replay img').length,
                    side: sidebar.getBoundingClientRect().toJSON(),
                    panel: panel.getBoundingClientRect().toJSON(),
                    list: list.getBoundingClientRect().toJSON(),
                };
            })()`);
            assert.deepStrictEqual(initial.fetches, ['/api/chat/500/replay']);
            assert.strictEqual(initial.replaying, true, 'the sidebar swaps live chat for replay while rewound');
            assert.strictEqual(initial.panelHidden, false);
            assert.strictEqual(initial.liveDisplay, 'none', 'live chat messages are hidden while replaying');
            assert.strictEqual(initial.inputDisplay, 'none', 'live chat input is hidden while replaying');
            assert.strictEqual(initial.time, 'Up to 12:49');
            assert.deepStrictEqual(initial.rows, [
                'Carol | hello at 700',
                'Alice | hello at 760',
                'Stream reconnected after 0:12',
                'Eve | <img src=x onerror=alert(1)>',
            ]);
            assert.strictEqual(initial.injected, 0, 'message HTML is rendered as text, never elements');
            assert.ok(initial.panel.left >= initial.side.left - 1 && initial.panel.right <= initial.side.right + 1, `replay panel stays inside the chat sidebar at ${width}px`);
            assert.ok(initial.panel.width > 100 && initial.list.height > 40, `replay panel and list have usable size at ${width}px: ${JSON.stringify({ side: initial.side, panel: initial.panel, list: initial.list })}`);
            if (width === 1280) {
                await p.evaluate('window.__videoTime = 70');
                await waitFor(p, `document.querySelectorAll('.dvr-chat-replay-row').length === 5`);
                const advanced = await p.evaluate(`({
                    time: document.querySelector('.dvr-chat-replay-time').textContent,
                    last: [...document.querySelectorAll('.dvr-chat-replay-row')].at(-1).children.length
                        ? [...[...document.querySelectorAll('.dvr-chat-replay-row')].at(-1).children].map((c) => c.textContent).join(' | ')
                        : [...document.querySelectorAll('.dvr-chat-replay-row')].at(-1).textContent,
                    fetches: window.__fetches.slice(),
                })`);
                assert.strictEqual(advanced.last, 'Bob | future 770');
                assert.strictEqual(advanced.time, 'Up to 12:59');
                assert.deepStrictEqual(advanced.fetches, ['/api/chat/500/replay'], 'playing forward keeps the cached replay');
                await p.evaluate('window.__videoTime = 10');
                await waitFor(p, `document.querySelectorAll('.dvr-chat-replay-row').length === 1`);
                assert.strictEqual(await p.evaluate(`[...document.querySelector('.dvr-chat-replay-row').children].map((c) => c.textContent).join(' | ')`), 'Carol | hello at 700');
                assert.strictEqual(await p.evaluate(`document.querySelector('.dvr-chat-replay-time').textContent`), 'Up to 11:59');
                await p.evaluate(`dvrState.playingPart = { at: 28 }; window.__videoTime = 100`);
                await waitFor(p, `!!document.querySelector('.dvr-chat-replay-note')`);
                assert.strictEqual(await p.evaluate(`document.querySelector('.dvr-chat-replay-note').textContent`), 'No chat at this moment.');
                await p.evaluate(`dvrState.playingPart = null; dvrState.isLive = true; window.__videoTime = 70`);
                await waitFor(p, `!document.getElementById('chat-sidebar').classList.contains('dvr-chat-replaying')`);
                assert.strictEqual(await p.evaluate(`document.getElementById('dvr-chat-replay').hidden`), true);
                assert.notStrictEqual(await p.evaluate(`getComputedStyle(document.getElementById('chat-messages')).display`), 'none');
                assert.deepStrictEqual(errors(), [], 'no page errors through rewind, advance, seek, earlier part and Go live');
            }
        }
        console.log('dvr-chat-replay-chrome: real fragment/CSS sync, seek/advance/parts, live restore, text-only rows and 1280/390 layout ok');
    } finally {
        await browser.close().catch(() => {});
        server.close();
    }
})().catch((e) => { console.error(e); process.exit(1); });
