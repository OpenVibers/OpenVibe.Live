'use strict';
// Plan card 44 (CHAT-UX-02): a signed-in member's stream chat panel never draws a relayed line that is already past its
// expiry. Real Chromium runs Live's chat.js on the channel page (the stream panel, the Global feed inside it and the
// floating widget) against a Chat from before OpenVibe.Chat#1030, which still pushes such a line: in the stream room
// (and again, as a late retry), as a /tts line, and as Global's mirror copy. This browser's cached copy of the room
// holds one too. Every node the page ever adds is recorded, so a line painted and then replaced still fails.
//   node test/chat-expired-relay-chrome.test.js
const assert = require('assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { WebSocketServer } = require('ws');
const h = require('openvibe-shared/browser-harness');

if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) {
    console.log('chat-expired-relay-chrome: skipped (no Chrome)');
    process.exit(0);
}

const root = path.join(__dirname, '../public');
const read = (file) => fs.readFileSync(path.join(root, file), 'utf8');
const feature = JSON.parse(read('features.json')).features;
const asset = (src) => src.endsWith('.css') ? `<link rel="stylesheet" href="${src}">` : `<script src="${src}"></script>`;
const coreFiles = ['/js/chat-shared.js', '/js/chat-core.js', '/js/chat.js'];

const NOW = Date.now();
const iso = (ms) => new Date(ms).toISOString();
const TEXT = {
    cachedKept: 'p44 cached kept line',
    cachedGone: 'p44 cached line that expired since',
    cachedGlobalGone: 'p44 cached Global line that expired since',
    history: 'p44 history line',
    real: 'p44 real relay line',
    skewed: 'p44 relay line judged by the server clock',
    expired: 'p44 expired relay line',
    expiredTts: 'p44 expired tts line',
    globalReal: 'p44 Global line',
    globalExpired: 'p44 Global copy of an expired relay line',
};
const GONE = ['cachedGone', 'cachedGlobalGone', 'expired', 'expiredTts', 'globalExpired'].map((k) => TEXT[k]);
const relay = (id, message, extra) => ({ type: 'chat', id, stream_id: 9, channel_user_id: 7, username: '[Twitch] RealGuy',
    message, message_type: 'chat', source_platform: 'twitch', role: 'external', timestamp: iso(NOW), ...extra });

const cache = {
    at: NOW, kind: 'stream',
    data: { channel: 'fixtures', messages: [
        { id: 401, stream_id: 9, username: 'p44viewer', message: TEXT.cachedKept, message_type: 'chat', timestamp: iso(NOW - 120e3) },
        { id: 402, stream_id: 9, username: '[Twitch] RealGuy', message: TEXT.cachedGone, message_type: 'chat', source_platform: 'twitch',
            timestamp: iso(NOW - 100e3), auto_delete_at: iso(NOW - 30e3) },
    ] },
    globalMsgs: [{ id: 403, username: 'someone', message: TEXT.cachedGlobalGone, message_type: 'chat', timestamp: iso(NOW - 90e3),
        auto_delete_at: iso(NOW - 20e3).replace('T', ' ').replace(/\.\d+Z$/, '') }],   // the database's zone-less UTC shape
};

const app = [
    "var currentUser = { id: 44, username: 'p44viewer', display_name: 'P44 Viewer', role: 'user' }, currentStreamData = null, dvrState = null;",
    "var ovDateText = (d, _x, opts) => d.toLocaleTimeString('en-US', opts);",
    "var esc = (s) => String(s ?? '').replace(/[&<>\"']/g, (c) => ({'&':'&amp;','<':'&lt;','>':'&gt;','\"':'&quot;',\"'\":'&#39;'})[c]);",
    "var api = async (p, opts) => { const r = await fetch('/api' + p, opts); if (!r.ok) throw new Error(p); return r.json(); };",
    "localStorage.setItem('openvibe_chat_settings', JSON.stringify({ showBadges:false, showAllStreamsInStream:true }));",
    `localStorage.setItem('ovchat:v1:u44:s9', ${JSON.stringify(JSON.stringify(cache))});`,
].join('\n');
// Every element the page ever adds, as text: a line drawn and then swapped out by the fetched history still counts.
const recorder = "window.__drawn = []; new MutationObserver((ms) => { for (const m of ms) for (const n of m.addedNodes)" +
    " if (n.nodeType === 1 && n.textContent) window.__drawn.push(n.textContent); }).observe(document, { subtree: true, childList: true });";
const page = (theme) => `<!doctype html><html lang="en" data-theme-mode="${theme}"><head><meta charset="utf-8">` +
    '<meta name="viewport" content="width=device-width,initial-scale=1"><script>' + recorder + '</script>' +
    '<link rel="stylesheet" href="/css/style.css">' + [...feature.chatAiMark.css, ...feature.chatAiMark.js].map(asset).join('') +
    asset('/css/features/channel.css') + '<script src="/fixture-app.js"></script></head><body>' +
    '<section id="page-channel" class="page active ch-is-live">' + read('fragments/channel.html') + '</section>' +
    '<div id="fcw-messages"></div>' + ['/css/chat-shared.css', ...coreFiles].map(asset).join('') +
    "<script>chatSettings.showBadges = false; chatSettings.showAllStreamsInStream = true;" +
    " document.getElementById('ch-live-area').style.display = 'block';" +
    " document.getElementById('ch-offline-area').style.display = 'none'; initChat(9, 7);</script></body></html>";

const json = (res, body) => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(body)); };
const server = http.createServer((req, res) => {
    const p = new URL(req.url, 'http://test').pathname;
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; connect-src 'self' ws://127.0.0.1:*; img-src 'self' data:; frame-src 'none'");
    if (p === '/@fixtures') {
        res.setHeader('content-type', 'text/html; charset=utf-8');
        return res.end(page(new URL(req.url, 'http://test').searchParams.get('theme') || 'dark'));
    }
    if (p.startsWith('/shared/')) {
        const file = path.join(__dirname, '../node_modules/openvibe-shared', path.basename(p));
        res.setHeader('content-type', p.endsWith('.css') ? 'text/css' : 'text/javascript');
        return res.end(fs.existsSync(file) ? fs.readFileSync(file) : '');
    }
    if (/\.(?:js|css)$/.test(p)) {
        res.setHeader('content-type', p.endsWith('.css') ? 'text/css' : 'text/javascript');
        if (p === '/fixture-app.js') return res.end(app);
        const file = path.join(root, p.slice(1));
        return res.end(p !== '/js/app.js' && fs.existsSync(file) ? fs.readFileSync(file) : '');
    }
    // Chat's history reads leave an expired line out (OpenVibe.Chat#893/#987); they answer a moment after the cached paint.
    if (p === '/api/chat/9/history') {
        return setTimeout(() => json(res, { channel: 'fixtures', messages: [
            { id: 404, stream_id: 9, username: 'p44viewer', message: TEXT.history, message_type: 'chat', timestamp: iso(NOW - 60e3) },
        ] }), 400);
    }
    if (p === '/api/chat/global/history') return json(res, { messages: [] });
    return json(res, {});
});
// A Chat from before OpenVibe.Chat#1030: it still pushes a relayed line whose expiry has passed.
const socket = new WebSocketServer({ server, path: '/ws/chat' });
socket.on('connection', (ws) => ws.on('message', (raw) => {
    const join = JSON.parse(String(raw));
    if (join.type !== 'join') return;
    const send = (frame) => { if (ws.readyState === 1) ws.send(JSON.stringify(frame)); };
    if (Number(join.streamId) === 9) {
        const expired = relay(411, TEXT.expired, { auto_delete_at: iso(NOW - 5e3) });
        send(relay(410, TEXT.real, { auto_delete_at: iso(NOW + 3600e3) }));
        send(expired);
        send({ ...relay(412, TEXT.expiredTts, { auto_delete_at: iso(NOW - 1e3) }), type: 'tts' });
        // Sent by a server whose clock is an hour behind this browser's: still live when it was sent, so it is drawn.
        send(relay(413, TEXT.skewed, { timestamp: iso(NOW - 3600e3), auto_delete_at: iso(NOW - 3600e3 + 60e3) }));
        // The same expired line again, after the history has landed (a late delivery retry).
        setTimeout(() => send({ ...expired, timestamp: iso(Date.now()) }), 700);
    } else {
        // Global's feed, once the room's history has replaced the panel (a line it carried earlier is redrawn by no one).
        setTimeout(() => {
            send({ ...relay(421, TEXT.globalExpired, { auto_delete_at: iso(NOW - 5e3) }), stream_id: 77, channel_user_id: 70, is_global: true, stream_channel: 'elsewhere' });
            send({ type: 'chat', id: 420, username: 'someone', message: TEXT.globalReal, message_type: 'chat', stream_channel: 'elsewhere', timestamp: iso(NOW) });
        }, 700);
    }
}));

async function waitFor(p, expr) {
    for (let i = 0; i < 100; i++) {
        if (await p.evaluate(expr)) return;
        await new Promise((r) => setTimeout(r, 40));
    }
    throw new Error(`Timed out: ${expr}; page errors: ${JSON.stringify(p.state.errors)}`);
}
const shown = (sel, text) => `[...document.querySelectorAll(${JSON.stringify(sel)})].some((el) => el.textContent.includes(${JSON.stringify(text)}))`;

let browser;
(async () => {
    await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-live-expired-relay-'));
    try {
        browser = await h.launch({ tmpDir, args: ['--disable-dev-shm-usage', '--disable-background-networking'] });
        for (const [width, height, theme] of [[390, 880, 'dark'], [1280, 900, 'light']]) {
            const context = await browser.newContext();
            const p = await h.openPage(browser, context, { width, height });
            await p.goto(`http://127.0.0.1:${server.address().port}/@fixtures?theme=${theme}`, { maxMs: 5000 });
            const at = `${width} px ${theme}`;
            // What must be drawn: the fetched history, the real relay line (in the panel and the floating widget),
            // the line judged by the server's clock, and Global's live line.
            for (const text of [TEXT.history, TEXT.real, TEXT.skewed, TEXT.globalReal]) await waitFor(p, shown('#chat-messages .chat-msg', text));
            await waitFor(p, shown('#fcw-messages .chat-msg', TEXT.real));
            const real = await p.evaluate("(() => { const el = document.querySelector('#chat-messages [data-msg-id=\"410\"]'); return el && [el.textContent.includes('RealGuy'), !!el.querySelector('[class*=relay], [class*=platform], [class*=twitch], .fa-twitch')]; })()");
            assert.deepStrictEqual(real, [true, true], `${at}: the real relay line is drawn as a Twitch line`);
            await waitFor(p, `window.__drawn.some((t) => t.includes(${JSON.stringify(TEXT.cachedKept)}))`);   // the cached copy did paint
            await new Promise((r) => setTimeout(r, 1000));   // the late retry has come and gone
            const drawn = await p.evaluate('window.__drawn');
            for (const text of GONE) assert.ok(!drawn.some((t) => t.includes(text)), `${at}: "${text}" is never drawn`);
            const kept = await p.evaluate("localStorage.getItem('ovchat:v1:u44:s9') || ''");
            for (const text of GONE) assert.ok(!kept.includes(text), `${at}: "${text}" is not kept in this browser's copy`);
            // Network's terms registry is outside this local page (its CSP refuses it); anything else is an error.
            const errors = p.state.errors.filter((e) => !/openvibe\.network\/api\/v1\/terms/.test(e.text));
            assert.deepStrictEqual(errors, [], `${at}: no page errors`);
            await p.close();
        }
        console.log('chat-expired-relay-chrome: at 390 dark and 1280 light, a signed-in member\'s stream panel, Global feed and widget never draw an expired relay line (live, retried, /tts, Global copy, cached); live lines judged by the server clock');
    } finally {
        try { await browser?.close(); } finally { fs.rmSync(tmpDir, { recursive: true, force: true }); }
    }
})().catch((error) => { console.error(error); process.exitCode = 1; }).finally(() => {
    for (const ws of socket.clients) ws.terminate();
    socket.close();
    server.close();
});
