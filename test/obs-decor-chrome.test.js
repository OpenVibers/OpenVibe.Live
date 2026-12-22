'use strict';
// Real Chromium, 390 and 1280 px: the OBS chat overlay loads openvibe-shared items.css/items.js +
// ov-glyphs, draws names through the shared renderer (no inlined name effects, no old emoji
// hatChar), and redraws an existing message's hat/name effect/badge live on `decor-updated`.
const assert = require('assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { WebSocketServer } = require('ws');
const h = require('openvibe-shared/browser-harness');
const sharedFiles = require('openvibe-shared/files');

if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) {
    console.log('obs-decor-chrome: skipped (no Chrome)');
    process.exit(0);
}
const root = path.join(__dirname, '../public');
const read = (file) => fs.readFileSync(path.join(root, file), 'utf8');
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
const SUBJ = 'usr_01JQ8Z6K6M0V8Y2Q3R4S5T6V7W';
const med = (suffix) => `med_${suffix}`;
const HAT_INITIAL = med('01JZ0000000000000000000HAT');
const HAT_CROWN = med('01JZ0000000000000000000CRW');
const HAT_WIZARD = med('01JZ0000000000000000000W1Z');
const BADGE = med('01JZ00000000000000000000B1');
const html = read('obs/chat.html').replace('<script src="/shared/items.js" defer></script>',
    '<script>window.OpenVibeItemsConfig={network:location.origin,media:location.origin};</script>\n<script src="/shared/items.js" defer></script>');
const json = (res, body) => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(body)); };
const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://test');
    const p = u.pathname;
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; connect-src 'self' ws://127.0.0.1:*; img-src 'self' data:; frame-src 'none'");
    if (p === '/obs/chat/fixtures') { res.setHeader('content-type', 'text/html; charset=utf-8'); return res.end(html); }
    if (p.startsWith('/shared/')) {
        try { res.setHeader('content-type', p.endsWith('.css') ? 'text/css' : 'text/javascript'); return res.end(fs.readFileSync(sharedFiles.path(path.basename(p)))); }
        catch { res.statusCode = 404; return res.end(''); }
    }
    if (p.startsWith('/o/med_')) { res.setHeader('content-type', 'image/png'); return res.end(png); }
    if (p === '/api/emotes/all/9' || p.startsWith('/api/emotes/all/')) return json(res, { defaults: [], channel: [], emote_scale: 100 });
    if (p === '/api/streams/channel/fixtures') return json(res, { channel: { user_id: 7, username: 'fixtures' }, streams: [{ id: 9, title: 'Loopback' }] });
    if (p === '/api/chat/9/history') return json(res, { messages: [{
        type: 'chat', id: 21, user_id: 7, username: 'Ann', core_username: 'ann', subject: SUBJ, message: 'existing overlay line', role: 'user',
        message_type: 'chat', timestamp: '2026-12-18T10:00:00Z',
    }] });
    if (p === '/api/frame/items/equipped') return json(res, { equipped: [{ subject: SUBJ, slots: { 'live.hat:hat': { definition_id: 'itd_hat_initial' } } }] });
    if (p === '/api/frame/items/definitions') return json(res, { definitions: [
        { id: 'itd_hat_initial', kind: 'live.hat', aliases: ['hat_initial'], art: { media_id: HAT_INITIAL }, attributes: { animated: 'float', tier: 1 } },
        { id: 'itd_hat_crown', kind: 'live.hat', aliases: ['hat_crown'], art: { media_id: HAT_CROWN }, attributes: { animated: 'pulse', tier: 4 } },
        { id: 'itd_hat_wizard', kind: 'live.hat', aliases: ['hat_wizard'], art: { media_id: HAT_WIZARD }, attributes: { animated: 'float', tier: 3 } },
    ] });
    if (p === '/__decor') {
        const step = u.searchParams.get('step');
        const decor = step === '1' ? { nameFX: { itemId: 'fx_rainbow', cssClass: 'name-fx-rainbow' }, hatFX: { itemId: 'hat_crown', mediaId: HAT_CROWN, animated: 'pulse' }, badgeFX: { mediaId: BADGE } }
            : step === '2' ? { hatFX: { itemId: 'hat_wizard', mediaId: HAT_WIZARD, animated: 'float' } } : {};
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
    const state = await p.evaluate(`(() => { const u = document.querySelector('.username[data-user-id="7"]'); return u ? { cls: u.className, parent: u.parentNode.innerHTML.slice(0, 600) } : null; })()`).catch(() => null);
    throw new Error(`Timed out: ${what}; state=${JSON.stringify(state)}; page errors: ${JSON.stringify((p.state.errors || []).map((e) => e.text || e))}`);
}
const trigger = (step) => fetch(`http://127.0.0.1:${server.address().port}/__decor?step=${step}`);
let browser;
(async () => {
    await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
    const base = `http://127.0.0.1:${server.address().port}`;
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-live-obs-decor-'));
    try {
        browser = await h.launch({ tmpDir, args: ['--disable-dev-shm-usage', '--disable-background-networking'] });
        const pages = [];
        for (const width of [390, 1280]) {
            const context = await browser.newContext({ viewport: { width, height: width === 390 ? 844 : 720 } });
            const p = await h.openPage(browser, context, { width, height: width === 390 ? 844 : 720 });
            await p.goto(base + '/obs/chat/fixtures', { maxMs: 5000 });
            await waitFor(p, `!!document.querySelector('.username[data-user-id="7"][data-ov-subject="${SUBJ}"]')`, `overlay message at ${width}`);
            await waitFor(p, `!!document.querySelector('.username[data-user-id="7"]') && !!document.querySelector('.username[data-user-id="7"]').previousElementSibling && document.querySelector('.username[data-user-id="7"]').previousElementSibling.classList.contains('ov-hat')`, `initial shared hat at ${width}`);
            const initial = await p.evaluate(`(() => { const u = document.querySelector('.username[data-user-id="7"]'); const hat = u.previousElementSibling; const r = u.getBoundingClientRect(); return { hat: hat.tagName + ':' + (hat.getAttribute('src') || hat.textContent), w: innerWidth, scroll: document.documentElement.scrollWidth, visible: r.width > 0 && r.height > 0 && r.left >= 0 && r.right <= innerWidth + 1, noOldHat: !document.querySelector('.chat-hat') }; })()`);
            assert.ok(initial.hat.includes(HAT_INITIAL), `initial shared hat drawing at ${width}: ${initial.hat}`);
            assert.ok(initial.visible && initial.noOldHat && initial.scroll <= initial.w + 1, `overlay geometry at ${width}: ${JSON.stringify(initial)}`);
            pages.push({ p, width });
        }
        await trigger(1);
        for (const { p, width } of pages) {
            await waitFor(p, `(() => { const u = document.querySelector('.username[data-user-id="7"]'); const hats = u ? [...u.parentNode.querySelectorAll('.ov-hat')] : []; return !!(u && u.classList.contains('name-fx-rainbow') && hats.some((h) => h.tagName === 'IMG' && (h.getAttribute('src') || '').includes('${HAT_CROWN}')) && u.parentNode.querySelector('.ov-badge')); })()`, `crown/rainbow/badge live redraw at ${width}`);
            const g = await p.evaluate(`(() => { const u = document.querySelector('.username[data-user-id="7"]'); const r = u.getBoundingClientRect(); return { w: innerWidth, scroll: document.documentElement.scrollWidth, visible: r.width > 0 && r.height > 0 && r.left >= 0 && r.right <= innerWidth + 1, hat: u.parentNode.querySelector('.ov-hat').getAttribute('src'), noOldHat: !document.querySelector('.chat-hat') }; })()`);
            assert.ok(g.visible && g.noOldHat && g.scroll <= g.w + 1, `live redraw geometry at ${width}: ${JSON.stringify(g)}`);
        }
        await trigger(2);
        for (const { p, width } of pages) {
            await waitFor(p, `(() => { const u = document.querySelector('.username[data-user-id="7"]'); const hats = u ? [...u.parentNode.querySelectorAll('.ov-hat')] : []; return !!(u && hats.length === 1 && hats[0].getAttribute('src').includes('${HAT_WIZARD}') && !u.classList.contains('name-fx-rainbow') && !u.parentNode.querySelector('.ov-badge')); })()`, `swap redraw at ${width}`);
        }
        await trigger(3);
        for (const { p, width } of pages) {
            await waitFor(p, `(() => { const u = document.querySelector('.username[data-user-id="7"]'); return !!(u && !u.parentNode.querySelector('.ov-hat') && !u.parentNode.querySelector('.ov-badge') && ![...u.classList].some((c) => c.startsWith('name-fx-'))); })()`, `unequip redraw at ${width}`);
            assert.deepStrictEqual((p.state.errors || []).filter((e) => !/openvibe\.network|favicon/.test(String((e && e.text) || ''))), [], 'no page errors');
        }
        console.log('obs-decor-chrome: 390/1280 overlay uses shared items/glyphs, no inlined name effects or old hat, redraws hat/effect/badge live on swap and unequip');
    } finally {
        try { await browser?.close(); } finally { fs.rmSync(tmpDir, { recursive: true, force: true }); }
    }
})().catch((error) => { console.error(error); process.exitCode = 1; }).finally(() => {
    for (const ws of socket.clients) ws.terminate();
    socket.close();
    server.close();
});
