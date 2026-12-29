'use strict';
// "thumbnail on this is broken" (the owner, 2026-12-28, a saved broadcast in the popout chat): the picture was 25 x 14 px in
// an 82 px place. `max-width: 30%` counted from the picture's own grid column, not from the card. Measured in Chrome on the
// real popout page with the real styles, for a saved broadcast and a Rundown episode, in a narrow, a normal and a wide chat.
const assert = require('assert');
const fs = require('fs');
const http = require('http');
const path = require('path');
const { WebSocketServer } = require('ws');
const h = require('openvibe-shared/browser-harness');

if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) {
    console.log('chat-event-picture-size-chrome: skipped (no Chrome)');
    process.exit(0);
}
const PUBLIC = path.join(__dirname, '..', 'public');
const SHARED = path.dirname(require.resolve('openvibe-shared/package.json'));
const TYPES = { '.js': 'text/javascript', '.css': 'text/css', '.html': 'text/html', '.json': 'application/json', '.svg': 'image/svg+xml' };
const PIC = '<svg xmlns="http://www.w3.org/2000/svg" width="320" height="180"><rect width="320" height="180" fill="#2563eb"/></svg>';
const at = new Date(Date.now() - 60000).toISOString();
const ROWS = [
    { id: 30, stream_id: null, is_global: 1, username: 'OpenVibe.Live', message_type: 'system', timestamp: at,
        message: '\u{1F4FC} iZoR_One saved a broadcast: “iZoR_One\'s Stream” (4h 23m) at https://openvibe.live/vod/7370',
        metadata: JSON.stringify({ kind: 'vod_link', url: 'https://openvibe.live/vod/7370', name: 'iZoR_One', title: 'iZoR_One\'s Stream', vod_id: 7370, duration: 15783, thumbnail_url: 'https://openvibe.media/t/vod-7370.jpg' }) },
];
const json = (res, body) => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(body)); };
const server = http.createServer((req, res) => {
    const p = decodeURIComponent(new URL(req.url, 'http://x').pathname);
    if (p.startsWith('/api/streams/channel/')) return json(res, { channel: { user_id: 7, username: 'alex' }, streams: [{ id: 9, title: 'Eye Tokey', user_id: 7 }] });
    if (p === '/api/chat/global/history') return json(res, { messages: ROWS });
    if (p === '/api/chat/9/history') return json(res, { messages: [], complete: true, events: [], liveSlots: [], channel: 'alex' });
    if (p.startsWith('/api/')) return json(res, {});
    const file = p.startsWith('/popout/') ? path.join(PUBLIC, 'popout-chat.html') : p.startsWith('/shared/') ? path.join(SHARED, p.slice(8)) : path.join(PUBLIC, p);
    if (p.includes('..') || !fs.existsSync(file) || !fs.statSync(file).isFile()) { res.statusCode = 404; return res.end(); }
    res.setHeader('content-type', TYPES[path.extname(file)] || 'application/octet-stream');
    res.end(fs.readFileSync(file));
});
new WebSocketServer({ server, path: '/ws/chat' });

(async () => {
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    const browser = await h.launch();
    try {
        for (const width of [300, 463, 1280]) {
            const p = await h.openPage(browser, await browser.newContext(), { width, height: 700 });
            await p.goto(`${base}/popout/alex/9`, { maxMs: 9000 });
            const box = await h.eventually(async () => {
                const b = await p.evaluate(`(() => { const pic = document.querySelector('.chat-ev--vod .chat-ev-pic'); if (!pic) return null;
                    const r = pic.getBoundingClientRect(), t = document.querySelector('.chat-ev--vod .chat-ev-title').getBoundingClientRect(), c = pic.closest('.chat-ev').getBoundingClientRect();
                    return { w: Math.round(r.width), h: Math.round(r.height), gap: Math.round(t.left - r.right), title: Math.round(t.width), inside: t.right <= c.right + 1 }; })()`);
                assert.ok(b, 'the saved broadcast stands in the chat');
                return b;
            }, { timeout: 9000 });
            assert.ok(box.w >= 80 && box.w <= 84 && box.h >= 45 && box.h <= 47, `${width} px: the picture fills its place: ${JSON.stringify(box)}`);
            assert.ok(box.gap >= 4 && box.gap <= 14, `${width} px: the words begin beside it: ${JSON.stringify(box)}`);
            assert.ok(box.title >= 100 && box.inside, `${width} px: and have room: ${JSON.stringify(box)}`);
            await p.close();
        }
        console.log('chat-event-picture-size-chrome: a saved broadcast shows its picture at 82 x 46, at 300, 463 and 1280 px');
    } finally { await browser.close(); server.close(); }
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
