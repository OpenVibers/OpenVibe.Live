'use strict';

// Real Live channel fragment, renderer and styles, with only loopback Chat fixtures. Control
// history completion after ordinary socket delivery/removal so these races are deterministic.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { WebSocketServer } = require('ws');
const h = require('openvibe-shared/browser-harness');
const shared = require('openvibe-shared/files');
const { BUILTIN_THEMES } = require('openvibe-shared/builtin-themes');

if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) {
    if (process.env.OV_REQUIRE_CHROME === '1') throw new Error('required Chromium unavailable');
    console.log('chat-hydrate-removals-chrome: skipped (no Chrome)');
    process.exit(0);
}
const root = path.join(__dirname, '..', 'public');
const read = (name) => fs.readFileSync(path.join(root, name), 'utf8');
const assets = new Set([
    '/css/style.css', '/css/chat-shared.css', '/css/features/channel.css', '/js/chat-shared.js',
    '/js/chat-core.js', '/js/chat.js', '/js/dvr-chat-replay.js',
]);
const file = (p) => p.endsWith('.css') ? `<link rel="stylesheet" href="${p}">` : `<script src="${p}"></script>`;
const fixtureEsc = (value) => String(value ?? '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
})[c]);
const shell = [
    'var currentUser=null, currentStreamData=null, dvrState=null;',
    'var ovDateText=(d,_x,opts)=>d.toLocaleTimeString("en-US",opts);',
    'var esc=' + fixtureEsc.toString() + ';',
    'window.ovVibes={text:(n)=>String(n)};',
    'var api=async(p,opts)=>{const r=await fetch("/api"+p,opts); if(!r.ok)throw Error(p); return r.json();};',
    'localStorage.setItem("openvibe_chat_settings",JSON.stringify({showBadges:false,showAllStreamsInStream:true}));',
].join('\n');
const epoch = Date.now();
const stamp = (n) => new Date(epoch + n * 1000).toISOString();
const row = (id, text, seconds, meta = {}) => ({
    type: 'chat', message_type: 'chat', id, username: 'fixture', message: text, timestamp: stamp(seconds), ...meta,
});
const room = (id, text, n, extra) => row(id, text, n, { stream_id: 9, channel_user_id: 7, ...extra });
const globe = (id, text, n) => row(id, text, n, { is_global: 1 });
const mirror = (id, text, n) => row(id, text, n, { is_global: 0, stream_id: 88, stream_channel: 'neighbor' });
const notice = (id, rec) => ({
    ...globe(id, 'Fixture saved a broadcast', -4), message_type: 'system',
    metadata: { kind: 'vod_link', vod_id: rec, url: `https://openvibe.live/vod/${rec}`, name: 'Fixture', title: `Recording ${rec}` },
});
const initialRoom = [
    room(610, 'oldest anchor', -150), room(611, 'older room copy', -149),
    room(612, 'expired main', -148, { auto_delete_at: stamp(-1) }),
    room(613, 'room must be deleted by room', -147),
    room(614, 'valid at exactly the same time as the Global purge', -8),
    room(615, 'room-only copy after a Global delete', -5),
    ...Array.from({ length: 56 }, (_, i) => room(800 + i, `history filler ${i}`, -100 + i)),
    room(641, 'donation row', -4, { message_type: 'donation', metadata: { kind: 'donation', username: 'donor', amount: 50, message: 'tip line' } }),
    room('616', 'authoritative primary duplicate', -2),
    room(617, 'retired duplicate hidden by later status', -1),
    room('617', 'same row flagged expired', -1, { expired: true }),
];
const initialGlobal = [
    mirror('611', 'older duplicate mirror', -10),
    mirror(616, 'duplicate mirror of latest', -3),
    globe('620', 'Global time-purged', -8), mirror(621, 'unrelated mirror must remain', -8),
    mirror('622', 'Global-only retraction', -7), globe(623, 'expired global', -149),
    notice(630, 502),
];
initialGlobal.find((m) => m.id === 623).expires_at = stamp(-1);
const streamEvent = (id, gap, n) => ({ type: 'stream-event', id, kind: 'reconnect', gap_s: gap, timestamp: stamp(n) });
let pending = [], connected = new Map(), origin;
const json = (res, contents) => { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(contents)); };
const server = http.createServer((req, res) => {
    const url = new URL(req.url, origin);
    const p = url.pathname;
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; connect-src 'self' ws://127.0.0.1:*; img-src 'self' data:; frame-src 'none'");
    if (p === '/@fixtures') {
        const theme = BUILTIN_THEMES.find((v) => v.id === url.searchParams.get('theme'));
        assert.ok(theme);
        const css = Object.entries(theme.variables).map(([k, v]) => `${k}:${v}`).join(';');
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        return res.end(`<!doctype html><html lang="en" data-theme="${theme.id}" data-theme-mode="${theme.id === 'paper' ? 'light' : 'dark'}" style="${css}"><head>
            <meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
            ${[...assets].filter(a => a.endsWith('.css')).map(file).join('')}
            ${file('/shared/chat-ai-mark.css')}${file('/shared/chat-ai-mark-client.js')}${file('/fixture-shell.js')}
            </head><body><section id="page-channel" class="page active ch-is-live">${read('fragments/channel.html')}</section>
            ${[...assets].filter(a => a.endsWith('.js')).map(file).join('')}
            <script>document.getElementById('ch-live-area').style.display='block';
            document.getElementById('ch-offline-area').style.display='none'; initChat(9,7);</script></body></html>`);
    }
    if (p === '/fixture-shell.js' || assets.has(p) || ['/shared/chat-ai-mark.css', '/shared/chat-ai-mark-client.js'].includes(p)) {
        res.setHeader('Content-Type', p.endsWith('.css') ? 'text/css' : 'text/javascript');
        return res.end(p === '/fixture-shell.js' ? shell : p.startsWith('/shared/') ? fs.readFileSync(shared.path(path.basename(p))) : read(p.slice(1)));
    }
    if (p === '/api/chat/9/history') {
        pending.push(() => json(res, { channel: 'fixtures', messages: initialRoom, events: [streamEvent('se0', 3, -6)] }));
        return;
    }
    if (p === '/api/chat/10/history') return json(res, { channel: 'second', messages: [row(900, 'other room only', 1, { stream_id: 10 })] });
    if (p === '/api/chat/global/history') return json(res, { messages: initialGlobal });
    return json(res, {});
});
const sockets = new WebSocketServer({ server, path: '/ws/chat' });
sockets.on('connection', (ws) => ws.on('message', (raw) => {
    const msg = JSON.parse(String(raw));
    if (msg.type === 'join') connected.set(msg.streamId || 0, ws);
}));
const emit = (key, ...rows) => { for (const msg of rows) connected.get(key).send(JSON.stringify(msg)); };
const visible = (id) => `document.querySelectorAll('#chat-messages [data-msg-id="${id}"]:not(.chat-msg-deleted)').length`;
const evShown = (id) => `document.querySelectorAll('#chat-messages .chat-stream-ev:not(.chat-msg-deleted) [data-stream-ev-id="${id}"]').length`;
const lines = (text) => `[...document.querySelectorAll('#chat-messages .chat-msg.system:not(.chat-msg-deleted)')].filter((e) => e.textContent.includes(${JSON.stringify(text)})).length`;
const fsQueued = (text) => `window.__fs.filter((h) => h.includes(${JSON.stringify(text)})).length`;
async function until(condition, message) {
    for (let i = 0; i < 110; i++) { if (await condition()) return; await new Promise((r) => setTimeout(r, 35)); }
    assert.fail(message);
}
const together = (p, expr) => until(() => p.evaluate(expr), expr);
const release = () => { assert.ok(pending.length); pending.shift()(); };

async function reviewCell(browser, width, theme) {
    pending = []; connected = new Map();
    const context = await browser.newContext();
    const page = await h.openPage(browser, context, { width, height: width === 390 ? 844 : 900 });
    try {
        await page.goto(`${origin}/@fixtures?theme=${theme}`, { maxMs: 7000 });
        await until(() => connected.has(9) && connected.has(0) && pending.length === 1, 'channel and Global sockets plus held initial history');
        emit(9, room(615, 'room-only copy after a Global delete', -5), room('613', 'room pending then deleted', -7));
        emit(0, mirror(622, 'Global-only retraction', -7), globe(620, 'Global time-purged', -8),
            notice(631, 501), notice('631', 501), notice(632, 502));
        await together(page, `${visible(615)} === 1 && ${visible(631)} === 1 && ${visible(613)} === 1`);
        // Live notices while history is held: a system line, a stream event, a donation history also has, a goal.
        await page.evaluate(`window.__fs = []; { const q = queueFullscreenChatEntry; window.queueFullscreenChatEntry = (e) => { window.__fs.push(e && e.html || ''); return q(e); }; } true`);
        emit(9, { type: 'system', id: 640, message: 'fixture system notice', timestamp: stamp(-4) }, streamEvent('se1', 5, -4),
            { type: 'donation', id: 641, username: 'donor', amount: 50, message: 'tip line', timestamp: stamp(-4), stream_id: 9 },
            { type: 'goal-reached', id: 642, goal: { title: 'Fixture goal', target_amount: 100 }, by: 'donor', timestamp: stamp(-4) });
        await together(page, `${visible(640)} === 1 && ${evShown('se1')} === 1 && ${visible(641)} === 1 && ${visible(642)} === 1`);
        const queuedLive = await page.evaluate(`[${fsQueued('fixture system notice')}, ${fsQueued('Back after 5 s')}, ${fsQueued('Fixture goal')}]`);
        assert.deepEqual(queuedLive, [1, 1, 1], 'each live notice reached the fullscreen feed once');
        emit(0, { type: 'delete-messages', ids: ['615', 622] }, { type: 'purge', from: stamp(-9), to: stamp(-7) });
        emit(9, { type: 'delete-messages', ids: [613] });
        await together(page, `${visible(615)} === 1 && ${visible(620)} === 0 && ${visible(622)} === 0 && ${visible(613)} === 0`);
        release();
        await together(page, `${visible(616)} === 1 && ${visible(631)} === 1 && ${visible(614)} === 1 && ${visible(621)} === 1`);
        // The swap keeps the live notices, once each (the donation history also has stays one row), and
        // puts back the shown rows rather than drawing them again: no second fullscreen entry.
        assert.deepEqual(await page.evaluate(`[${visible(640)}, ${evShown('se0')}, ${evShown('se1')}, ${visible(641)}, ${visible(642)}]`), [1, 1, 1, 1, 1], 'live notices survive the history swap');
        assert.deepEqual(await page.evaluate(`[${fsQueued('fixture system notice')}, ${fsQueued('Back after 5 s')}, ${fsQueued('Fixture goal')}]`), queuedLive, 'no notice side effect replayed');
        for (const id of [612, 613, 617, 620, 622, 623]) assert.equal(await page.evaluate(visible(id)), 0, `hidden after swap: ${id}`);
        assert.equal(await page.evaluate("document.querySelectorAll('#chat-messages .chat-ev--vod').length"), 2, 'one socket-only recording and one shared live/history recording');
        // Scroll into the real sentinel the way a reader does (a wheel over the pane), rather than
        // invoking the renderer: a bare scrollTop=0 has no reader intent, so the pin watcher puts
        // a pinned pane back at the bottom. Force older chunks to materialize and check both a
        // visible anchor and every deliberately stale row there.
        for (let i = 0; i < 20 && !await page.evaluate(visible(610)); i++) {
            const pane = await page.evaluate(`(() => { const m = document.getElementById('chat-messages');
                m.scrollIntoView({ block: 'center' }); const r = m.getBoundingClientRect();
                return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2), top: m.scrollTop,
                    rows: m.querySelectorAll('.chat-msg').length }; })()`);
            await page.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: pane.x, y: pane.y, deltaX: 0, deltaY: -100000 });
            // The wheel moved the pane up, or the sentinel already built older rows above it.
            await together(page, `${visible(610)} === 1 || document.getElementById('chat-messages').scrollTop < ${pane.top}
                || document.querySelectorAll('#chat-messages .chat-msg').length > ${pane.rows}`);
        }
        await together(page, `${visible(610)} === 1 && ${visible(611)} === 1`);
        for (const id of [612, 613, 623]) assert.equal(await page.evaluate(visible(id)), 0, `hidden from older history: ${id}`);
        assert.match(await page.evaluate("document.querySelector('#chat-messages [data-msg-id=\"611\"]').textContent"), /older room copy/);
        assert.match(await page.evaluate("document.querySelector('#chat-messages [data-msg-id=\"616\"]').textContent"), /authoritative primary duplicate/);

        await page.evaluate("void hydrateActiveChatHistory(9, {clear:true}); true");
        await until(() => pending.length === 1, 'held refresh');
        emit(0, { type: 'clear' });
        await together(page, `${visible(621)} === 0 && ${visible(615)} === 1`);
        assert.equal(await page.evaluate(evShown('se0')), 1, "Global's clear leaves the room's own stream-event card");
        emit(9, { type: 'system', message: 'room line before clear', timestamp: stamp(-1) }, streamEvent('se2', 7, -1));
        await together(page, `${lines('room line before clear')} === 1 && ${evShown('se2')} === 1`);
        emit(9, { type: 'clear' }, room('633', 'fresh room after clear', 0));
        emit(0, globe(634, 'fresh Global after clear', 0));
        await together(page, `${visible(633)} === 1 && ${visible(634)} === 1`);
        await together(page, `${evShown('se0')} === 0 && ${evShown('se2')} === 0 && ${lines('room line before clear')} === 0 && ${visible(641)} === 0`);
        release();
        await together(page, `${visible(633)} === 1 && ${visible(634)} === 1 && !document.querySelector('#chat-messages .chat-loading-history')`);
        for (const id of [614, 615, 616, 620, 621, 630, 631, 640, 641, 642]) assert.equal(await page.evaluate(visible(id)), 0, `clear must survive refresh: ${id}`);
        for (const id of ['se0', 'se1', 'se2']) assert.equal(await page.evaluate(evShown(id)), 0, `a cleared stream event stays gone: ${id}`);
        assert.equal(await page.evaluate(lines('room line before clear')), 0, 'a cleared system line is not put back');
        assert.equal(await page.evaluate(lines('Chat was cleared by a moderator')), 1, 'the clear notice itself survives the refresh');
        // Sent now and expiring 1.4 s later: a live line's expiry is judged against its send time (_chatLineExpired).
        const sentAt = Date.now(), deadline = new Date(sentAt + 1400).toISOString();
        emit(9, room(635, 'a normal expiring live line', 1, { timestamp: new Date(sentAt).toISOString(), auto_delete_at: deadline }));
        await together(page, `${visible(635)} === 1`);
        await together(page, `${visible(635)} === 0`);
        const geometry = await page.evaluate('({width:innerWidth,doc:document.scrollingElement.scrollWidth,theme:document.documentElement.dataset.theme})');
        assert.equal(geometry.width, width);
        assert.equal(geometry.theme, theme);
        assert.ok(geometry.doc <= width, 'chat does not cause horizontal overflow');

        await page.evaluate("void hydrateActiveChatHistory(9); true");
        await until(() => pending.length === 1, 'old room refresh held through navigation');
        await page.evaluate('initChat(10,8); true');
        await together(page, `${visible(900)} === 1`);
        release();
        await together(page, `${visible(900)} === 1 && ${visible(633)} === 0`);
        console.log(`chat delivery matrix: ${width}px ${theme}, scope/older/clear/events/switch`);
    } finally {
        for (const send of pending.splice(0)) send();
        await page.close();
    }
}
let browser;
(async () => {
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    origin = `http://127.0.0.1:${server.address().port}`;
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'live-chat-hydrate-'));
    try {
        browser = await h.launch({ tmpDir, args: ['--disable-dev-shm-usage', '--disable-background-networking', '--disable-gpu'] });
        const widths = process.env.FIXTURE_WIDTH ? [Number(process.env.FIXTURE_WIDTH)] : [390, 1280];
        const themes = process.env.FIXTURE_THEME ? [process.env.FIXTURE_THEME] : ['paper', 'vibe'];
        for (const width of widths) for (const theme of themes) await reviewCell(browser, width, theme);
    } finally { try { await browser?.close(); } finally { fs.rmSync(tmpDir, { recursive: true, force: true }); } }
})().catch((error) => { console.error(error); process.exitCode = 1; }).finally(() => {
    for (const ws of sockets.clients) ws.terminate();
    sockets.close();
    server.close();
});
