'use strict';
// Real Chromium fixture: Live's chat client (classic Global, channel live chat and popout) draws
// shared-item name effects, hats and badges on existing rows and on new rows posted later.
// The decor-updated frame can arrive before shared items.js loads; it is kept and applied once the
// renderer is ready, and stale shared-item cache data cannot repaint a row with an older look.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { WebSocketServer } = require('ws');
const h = require('openvibe-shared/browser-harness');
const sharedFiles = require('openvibe-shared/files');
const { BUILTIN_THEMES } = require('openvibe-shared/builtin-themes');

if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) {
    console.log('decor-updated-chat-chrome: skipped (no Chrome)');
    process.exit(0);
}
const root = path.join(__dirname, '../public');
const read = (file) => fs.readFileSync(path.join(root, file), 'utf8');
const feature = JSON.parse(read('features.json')).features;
const asset = (src) => src.endsWith('.css') ? '<link rel="stylesheet" href="' + src + '">' : '<script src="' + src + '"></script>';
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
const SUBJ = 'usr_01JQ8Z6K6M0V8Y2Q3R4S5T6V7W';
const THEMES = {
    paper: BUILTIN_THEMES.find((theme) => theme.id === 'paper').variables,
    vibe: BUILTIN_THEMES.find((theme) => theme.id === 'vibe').variables,
};
const html = (head, body, boot) => '<!doctype html><html lang="en" data-theme-mode="dark"><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<link rel="stylesheet" href="/css/style.css">' +
    '<script src="/fixture-app.js"></script>' + head + '</head><body>' + body + '<script>' + boot + '</script></body></html>';
const app = [
    "var currentUser = null, currentStreamData = null, dvrState = null;",
    "var ovDateText = (d, _x, opts) => d.toLocaleTimeString('en-US', opts);",
    "var esc = (s) => String(s ?? '').replace(/[&<>\"']/g, (c) => ({'&':'&amp;','<':'&lt;','>':'&gt;','\"':'&quot;',\"'\":'&#39;'})[c]);",
    "var api = async (p, opts) => { const r = await fetch('/api' + p, opts); if (!r.ok) throw new Error(p); return r.json(); };",
    "window.OpenVibeItemsConfig = { api: location.origin, media: location.origin };",
    "localStorage.setItem('openvibe_chat_settings', JSON.stringify({ showBadges:false, friendlyGlobal:true, showAllStreamsInStream:true }));",
].join('\n');
const history = (offset) => [
    { id: offset + 1, user_id: 7, username: 'ann', core_username: 'ann', display_name: 'Ann', subject: SUBJ,
      message: 'existing decor line', message_type: 'chat', role: 'user', timestamp: '2026-12-18T10:00:00Z', is_global: true },
];
// No shared items.js in the document: the decor-updated event has to load it (popout also has no navbar).
const chatHead = [
    ...feature.chatAiMark.css.map(asset), ...feature.chatAiMark.js.map(asset),
    asset('/css/chat-shared.css'), asset('/css/cosmetics.css'), asset('/css/features/channel.css'),
    asset('/js/chat-core.js'), asset('/js/chat-shared.js'),
    ...feature.chatUI.css.map(asset), ...feature.chatUI.js.map(asset),
    asset('/js/app-chatpage.js'), asset('/js/chat-spoilers.js'),
].join('');
const fixture = {
    '/chat': html(chatHead, `<section id="page-chat" class="page active">${read('fragments/chat.html')}</section><div id="fcw-messages"></div>`,
        'chatSettings.showBadges = false; chatSettings.friendlyGlobal = true; chatSettings.showAllStreamsInStream = true; loadChatPage();'),
    '/@fixtures': html(chatHead, `<section id="page-channel" class="page active ch-is-live">${read('fragments/channel.html')}</section><div id="fcw-messages"></div>`,
        "chatSettings.showBadges = false; chatSettings.friendlyGlobal = true; chatSettings.showAllStreamsInStream = true;" +
        " document.getElementById('ch-live-area').style.display = 'block'; document.getElementById('ch-offline-area').style.display = 'none'; initChat(9, 7);"),
    '/popout/fixtures/9': html(chatHead,
        '<div class="pc-chat-col"><ol id="pc-msgs" class="pc-messages chat-messages"></ol><textarea id="pc-input" class="chat-textarea"></textarea></div>',
        'chatSettings.showBadges = false; chatSettings.friendlyGlobal = true; initChat(9, 7);'),
};
const paths = new Set([
    '/css/style.css', '/css/chat-shared.css', '/css/cosmetics.css', '/css/features/channel.css',
    '/js/chat-shared.js', '/js/chat-core.js', '/js/chat.js', '/js/app-chatpage.js', '/js/chat-spoilers.js',
    '/js/composer.js', '/shared/ov-composer.js',
]);
const json = (res, body) => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(body)); };
let itemsGate = null;
let itemsRequests = 0;
let nextGlobal = 15;
let nextLocal = 25;
const server = http.createServer(async (req, res) => {
    const p = new URL(req.url, 'http://test').pathname;
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; connect-src 'self' ws://127.0.0.1:*; img-src 'self' data:; frame-src 'none'");
    if (Object.hasOwn(fixture, p)) { res.setHeader('content-type', 'text/html; charset=utf-8'); return res.end(fixture[p]); }
    if (p === '/shared/items.js') {
        itemsRequests++;
        if (itemsGate) await itemsGate;
        res.setHeader('content-type', 'text/javascript');
        return res.end(fs.readFileSync(sharedFiles.path('items.js')));
    }
    if (p === '/shared/items.css') {
        res.setHeader('content-type', 'text/css');
        return res.end(fs.readFileSync(sharedFiles.path('items.css')));
    }
    if (p.startsWith('/shared/')) {
        try { res.setHeader('content-type', p.endsWith('.css') ? 'text/css' : 'text/javascript'); return res.end(fs.readFileSync(sharedFiles.path(path.basename(p)))); }
        catch { return json(res, {}); }
    }
    if (p.startsWith('/o/med_')) { res.setHeader('content-type', 'image/png'); return res.end(png); }
    if (p === '/fixture-app.js') { res.setHeader('content-type', 'text/javascript'); return res.end(app); }
    if (paths.has(p)) { res.setHeader('content-type', p.endsWith('.css') ? 'text/css' : 'text/javascript'); return res.end(read(p.slice(1))); }
    if (p === '/api/chat/global/history') return json(res, { messages: history(10), latest_id: 11 });
    if (p === '/api/chat/9/history') return json(res, { messages: history(20), channel: 'fixtures' });
    if (p === '/api/chat/filters/friendly') return json(res, { categories: [] });
    if (p === '/api/chat/ai/global') return json(res, { insight: null });
    if (p === '/api/v1/definitions') {
        return json(res, { definitions: [
            { id: 'itd_old_hat', kind: 'live.hat', art: { emoji: '🧢' }, attributes: { hat_char: '🧢' } },
        ] });
    }
    if (p === '/api/v1/equipped') {
        // A stale shared-items read: the old cap. Event rows must never regress to this.
        return json(res, { equipped: [{ subject: SUBJ, slots: { 'live.hat': { definition_id: 'itd_old_hat' } } }] });
    }
    if (p === '/__decor') {
        const step = new URL(req.url, 'http://test').searchParams.get('step');
        const decor = step === '1' ? { nameFX: { itemId: 'fx_rainbow', cssClass: 'name-fx-rainbow' }, particleFX: { itemId: 'px_star', cssClass: 'px-star', chars: '✦✦✦' }, hatFX: { itemId: 'hat_crown', hatChar: '👑', cssClass: '👑', animated: 'pulse' }, badgeFX: { mediaId: 'med_01JZ00000000000000000000B1' } }
            : step === '2' ? { hatFX: { itemId: 'hat_wizard', hatChar: '🧙', cssClass: '🧙', animated: 'float' } } : {};
        const frame = JSON.stringify({ type: 'decor-updated', user_id: 7, decor });
        for (const ws of socket.clients) if (ws.readyState === 1) ws.send(frame);
        return json(res, { sent: socket.clients.size, step });
    }
    if (p === '/__new') {
        const globalId = nextGlobal++;
        const localId = nextLocal++;
        for (const ws of socket.clients) {
            if (ws.readyState !== 1) continue;
            const local = !!ws._local;
            const id = local ? localId : globalId;
            ws.send(JSON.stringify({ type: 'chat', id, user_id: 7, username: 'ann', core_username: 'ann', display_name: 'Ann',
                subject: SUBJ, message: `Live new row ${id}`, message_type: 'chat', role: 'user', is_global: !local,
                timestamp: '2026-12-18T10:00:01Z' }));
        }
        return json(res, { sockets: socket.clients.size, locals: [...socket.clients].filter((ws) => ws._local).length });
    }
    if (p.startsWith('/api/')) return json(res, {});
    return json(res, {});
});
const socket = new WebSocketServer({ server, path: '/ws/chat' });
socket.on('connection', (ws) => {
    ws._local = false;
    ws.on('message', (raw) => {
        let m; try { m = JSON.parse(String(raw)); } catch { return; }
        if (m.type !== 'join') return;
        ws._local = !!Number(m.streamId);
        ws.send(JSON.stringify({ type: 'auth', authenticated: false, username: 'anon1', role: 'anon', channel_language: 'en', newcomer: false }));
    });
});
async function waitFor(p, expr, what, ms = 8000) {
    const end = Date.now() + ms;
    let last;
    for (;;) {
        try { if (await p.evaluate(expr)) return; } catch (err) { last = err; }
        if (Date.now() > end) throw new Error(`Timed out: ${what}${last ? ': ' + last.message : ''}; page errors: ${JSON.stringify(p.state.errors)}`);
        await new Promise((r) => setTimeout(r, 30));
    }
}
const trigger = (step) => fetch(`http://127.0.0.1:${server.address().port}/__decor?step=${step}`);
const pushNew = () => fetch(`http://127.0.0.1:${server.address().port}/__new`);

const surfaceOf = (pathname) => pathname.startsWith('/@') ? 'channel' : pathname.startsWith('/popout') ? 'popout' : 'global';
const rowSelector = (surface, kind) => surface === 'global' ? `#global-chat-messages .chat-msg[data-msg-id="${kind}"]`
    : surface === 'channel' ? `#chat-messages .chat-msg[data-msg-id="${kind}"]`
    : `#pc-msgs .chat-msg[data-msg-id="${kind}"]`;
const nameSelector = (row) => `${row} .chat-user[data-user-id="7"]`;
const rowStateExpr = (selector) => `(() => {
    const row = document.querySelector(${JSON.stringify(selector)});
    if (!row) return { found: false };
    const u = row.querySelector('.chat-user[data-user-id="7"]');
    if (!u) return { found: true, named: false };
    const hat = row.querySelector('.ov-hat');
    const badge = row.querySelector('.ov-badge');
    const r = row.getBoundingClientRect(), ur = u.getBoundingClientRect(), hr = hat && hat.getBoundingClientRect();
    return {
        found: true, named: true,
        fx: [...u.classList].filter((c) => /^(ov-fx|name-fx-|ov-px|px-)/.test(c)),
        pxChars: u.dataset.ovPxChars || '',
        hat: hat ? hat.textContent : '',
        hatCount: row.querySelectorAll('.ov-hat').length,
        hatVisible: !hat || (hr.width > 0 && hr.height > 0),
        badge: !!badge, badgeCount: row.querySelectorAll('.ov-badge').length,
        badgeLoaded: !badge || badge.tagName !== 'IMG' || (badge.complete && badge.naturalWidth > 0),
        mark: u.dataset.ovItems || '',
        rowLeft: Math.round(r.left), rowRight: Math.round(r.right), rowWidth: Math.round(r.width),
        nameLeft: Math.round(ur.left), nameRight: Math.round(ur.right),
        overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
        vw: window.innerWidth,
        bgVar: document.documentElement.style.getPropertyValue('--bg-primary').trim(),
        bodyBg: getComputedStyle(document.body).backgroundColor,
    };
})()`;

function assertState(state, label, look, expectBg) {
    assert.ok(state.found && state.named, `${label}: row and paid name rendered: ${JSON.stringify(state)}`);
    assert.strictEqual(state.vw, look.width, `${label}: viewport`);
    assert.ok(state.overflow <= 1, `${label}: no horizontal overflow (${state.overflow})`);
    assert.ok(state.rowLeft >= -1 && state.rowRight <= state.vw + 1, `${label}: row fits viewport`);
    assert.ok(state.nameLeft >= state.rowLeft - 1 && state.nameRight <= state.rowRight + 1, `${label}: name fits row`);
    assert.strictEqual(state.bgVar, expectBg, `${label}: theme applied (${state.bgVar})`);
    assert.ok(state.bodyBg && state.bodyBg !== 'rgba(0, 0, 0, 0)', `${label}: theme paints the page`);
    if (look.state === 'crown') {
        assert.ok(state.fx.includes('ov-fx') && state.fx.includes('name-fx-rainbow'), `${label}: rainbow name (${state.fx.join(' ')})`);
        assert.ok(state.fx.includes('ov-px') && state.fx.includes('px-star') && state.pxChars === '✦✦✦', `${label}: particles (${state.fx.join(' ')})`);
        assert.strictEqual(state.hat, '👑', `${label}: crown hat`);
        assert.strictEqual(state.hatCount, 1, `${label}: one hat`);
        assert.ok(state.hatVisible, `${label}: hat visible`);
        assert.strictEqual(state.badge, true, `${label}: badge`);
        assert.strictEqual(state.badgeCount, 1, `${label}: one badge`);
        assert.ok(state.badgeLoaded, `${label}: badge image loaded`);
        assert.strictEqual(state.mark, '1', `${label}: latest decor marked for shared renderer`);
    } else if (look.state === 'wizard') {
        assert.deepStrictEqual(state.fx, [], `${label}: old classes cleared (${state.fx.join(' ')})`);
        assert.strictEqual(state.pxChars, '', `${label}: old particle chars cleared`);
        assert.strictEqual(state.hat, '🧙', `${label}: wizard hat`);
        assert.strictEqual(state.hatCount, 1, `${label}: one hat`);
        assert.ok(state.hatVisible, `${label}: hat visible`);
        assert.strictEqual(state.badge, false, `${label}: badge cleared`);
        assert.strictEqual(state.badgeCount, 0, `${label}: no badge`);
    } else {
        assert.deepStrictEqual(state.fx, [], `${label}: plain name (${state.fx.join(' ')})`);
        assert.strictEqual(state.pxChars, '', `${label}: no particle chars`);
        assert.strictEqual(state.hat, '', `${label}: no hat`);
        assert.strictEqual(state.hatCount, 0, `${label}: no hat node`);
        assert.strictEqual(state.badge, false, `${label}: no badge`);
        assert.strictEqual(state.badgeCount, 0, `${label}: no badge node`);
    }
    assert.strictEqual(state.mark, '1', `${label}: latest decor applied by shared renderer`);
}

async function setCombo(pg, look) {
    const height = look.width === 390 ? 844 : 900;
    await pg.send('Emulation.setDeviceMetricsOverride', { width: look.width, height, deviceScaleFactor: 1, mobile: look.width < 700 });
    await waitFor(pg, `window.innerWidth === ${look.width}`, `${look.surface} ${look.width} viewport`);
    const ok = await pg.evaluate(`(() => {
        const vars = ${JSON.stringify(THEMES[look.theme])};
        const root = document.documentElement;
        root.setAttribute('data-theme-mode', ${JSON.stringify(look.theme === 'paper' ? 'light' : 'dark')});
        for (const [k, v] of Object.entries(vars)) if (k.startsWith('--')) root.style.setProperty(k, v);
        return root.style.getPropertyValue('--bg-primary') === vars['--bg-primary'];
    })()`);
    assert.strictEqual(ok, true, `${look.surface} ${look.theme}: theme variables applied`);
}

let browser;
(async () => {
    await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
    const base = `http://127.0.0.1:${server.address().port}`;
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-live-decor-chat-'));
    try {
        browser = await h.launch({ tmpDir, args: ['--disable-dev-shm-usage', '--disable-background-networking'] });
        const pathsToOpen = ['/chat?classic=1', '/@fixtures', '/popout/fixtures/9'];
        const pages = [];
        for (const pathname of pathsToOpen) {
            const context = await browser.newContext();
            const p = await h.openPage(browser, context, { width: 390, height: 844 });
            await p.goto(base + pathname, { maxMs: 5000 });
            const surface = surfaceOf(pathname);
            const existingId = surface === 'global' ? '11' : '21';
            await waitFor(p, `!!document.querySelector(${JSON.stringify(nameSelector(rowSelector(surface, existingId)))})`, `${surface} history row`);
            pages.push({ surface, pg: p });
        }
        // Events arrive before shared items.js is available: hold its response until all three are waiting.
        let releaseItems;
        itemsGate = new Promise((resolve) => { releaseItems = resolve; });
        const eqResponse = await trigger(1);
        assert.strictEqual(eqResponse.status, 200);
        const endWait = Date.now() + 5000;
        while (itemsRequests < pages.length && Date.now() < endWait) await new Promise((r) => setTimeout(r, 25));
        assert.ok(itemsRequests >= pages.length, `all pages asked for shared items.js (${itemsRequests})`);
        // A new row arrives while shared items.js has not loaded yet.
        assert.strictEqual((await pushNew()).status, 200);
        for (const { surface, pg } of pages) {
            await waitFor(pg, `!!document.querySelector(${JSON.stringify(rowSelector(surface, surface === 'global' ? '15' : '25'))})`, `${surface} new row while items pending`);
            assert.strictEqual(await pg.evaluate(`!!window.OpenVibeItems`), false, `${surface}: shared renderer still absent before release`);
        }
        releaseItems();
        itemsGate = null;
        await waitFor(pages[0].pg, `!!window.OpenVibeItems && !!document.querySelector('.ov-hat')`, 'shared items loaded and applied');

        const looks = [];
        for (const surface of ['global', 'channel', 'popout']) {
            for (const width of [390, 1280]) for (const theme of ['paper', 'vibe']) looks.push({ surface, width, theme });
        }
        const pageOf = Object.fromEntries(pages.map((x) => [x.surface, x.pg]));
        async function checkSurface(surface, state, ids) {
            const page = pageOf[surface];
            for (const look of looks.filter((l) => l.surface === surface)) {
                await setCombo(page, look);
                for (const id of ids) {
                    const selector = rowSelector(surface, id);
                    const stateValue = await page.evaluate(rowStateExpr(selector));
                    assertState(stateValue, `${look.width}px ${look.theme} ${surface} row ${id} ${state}`, { ...look, state }, THEMES[look.theme]['--bg-primary']);
                }
            }
        }

        await checkSurface('global', 'crown', ['11', '15']);
        await checkSurface('channel', 'crown', ['21', '25']);
        await checkSurface('popout', 'crown', ['21', '25']);
        // A stale shared-item decorate call cannot repaint an announced row with old cached inventory art.
        for (const { surface, pg } of pages) {
            const id = surface === 'global' ? '15' : '25';
            await pg.evaluate(`(() => { const row = document.querySelector(${JSON.stringify(rowSelector(surface, id))}); window.OpenVibeItems.decorate(row); })()`);
            await new Promise((r) => setTimeout(r, 120));
            const s = await pg.evaluate(rowStateExpr(rowSelector(surface, id)));
            assert.strictEqual(s.hat, '👑', `${surface}: stale shared cache does not overwrite the announced hat`);
            assert.ok(s.fx.includes('name-fx-rainbow'), `${surface}: stale shared cache does not overwrite the name effect`);
        }

        // Swap and clear redraw existing and new rows, and rows posted after each update use it.
        assert.strictEqual((await trigger(2)).status, 200);
        for (const { surface, pg } of pages) {
            await waitFor(pg, `(() => { const row = document.querySelector(${JSON.stringify(rowSelector(surface, surface === 'global' ? '15' : '25'))}); const u = row && row.querySelector('.chat-user[data-user-id="7"]'); return !!(row && row.querySelector('.ov-hat') && row.querySelector('.ov-hat').textContent === '🧙' && !row.querySelector('.ov-badge') && u && !u.classList.contains('name-fx-rainbow')); })()`, `${surface} swap redraw`);
        }
        assert.strictEqual((await pushNew()).status, 200);
        for (const { surface, pg } of pages) {
            const id = surface === 'global' ? '16' : '26';
            await waitFor(pg, `!!document.querySelector(${JSON.stringify(rowSelector(surface, id))})`, `${surface} new swap row`);
        }
        await checkSurface('global', 'wizard', ['11', '15', '16']);
        await checkSurface('channel', 'wizard', ['21', '25', '26']);
        await checkSurface('popout', 'wizard', ['21', '25', '26']);

        assert.strictEqual((await trigger(3)).status, 200);
        for (const { surface, pg } of pages) {
            await waitFor(pg, `(() => { const row = document.querySelector(${JSON.stringify(rowSelector(surface, surface === 'global' ? '16' : '26'))}); const u = row && row.querySelector('.chat-user[data-user-id="7"]'); return !!(row && !row.querySelector('.ov-hat') && !row.querySelector('.ov-badge') && u && ![...u.classList].some((c) => c.startsWith('name-fx-'))); })()`, `${surface} clear redraw`);
        }
        assert.strictEqual((await pushNew()).status, 200);
        for (const { surface, pg } of pages) {
            const id = surface === 'global' ? '17' : '27';
            await waitFor(pg, `!!document.querySelector(${JSON.stringify(rowSelector(surface, id))})`, `${surface} new clear row`);
        }
        await checkSurface('global', 'plain', ['11', '15', '16', '17']);
        await checkSurface('channel', 'plain', ['21', '25', '26', '27']);
        await checkSurface('popout', 'plain', ['21', '25', '26', '27']);

        for (const { surface, pg } of pages) {
            assert.deepStrictEqual(pg.state.errors.filter((e) => e.source === 'exception'), [], `${surface}: no page exceptions`);
        }
        console.log('decor-updated-chat-chrome: Global, channel and popout existing/new rows wait for shared items, redraw crown/rainbow/badge, swap and clear at 390/1280 Paper/Vibe; stale cached art cannot overwrite');
    } finally {
        try { if (browser) await browser.close(); } finally { fs.rmSync(tmpDir, { recursive: true, force: true }); }
    }
})().catch((error) => { console.error(error); process.exitCode = 1; }).finally(() => {
    for (const ws of socket.clients) ws.terminate();
    socket.close();
    server.close();
});
