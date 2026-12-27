'use strict';
// Real Chromium, 390 and 1280 px: the OBS chat overlay loads openvibe-shared items.css/items.js +
// ov-glyphs, draws names through the shared renderer (no inlined name effects, no old emoji
// hatChar), keeps the newest decor across cold/warm reads (a decor-updated holds against older messages
// in flight until a message agrees or the hold times out; the hold survives reconnect so a stale
// first row cannot replace the confirmed appearance, while every message's own decor wins otherwise,
// so an equip/unequip with no announcement shows on the next row), redraws
// existing and new rows on equip/swap/clear, and falls back to the hat glyph when art is missing or fails.
// Chat's frames that carry identity but no visual decor (/tts, soundboard, /me, /shrug) keep the known
// decor: another person's decor update afterwards must not take Ann's crown off her earlier rows.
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
const SUBJ_BEN = 'usr_01JQ8Z6K6M0V8Y2Q3R4S5T6V8X';
const med = (suffix) => `med_${suffix}`;
const HAT_INITIAL = med('01JZ0000000000000000000HAT');
const HAT_CROWN = med('01JZ0000000000000000000CRW');
const HAT_WIZARD = med('01JZ0000000000000000000W1Z');
const HAT_BROKEN = med('01JZ0000000000000000000BAD');
const BADGE = med('01JZ00000000000000000000B1');
const html = read('obs/chat.html').replace('<script src="/shared/items.js" defer></script>',
    '<script>window.OpenVibeItemsConfig={network:location.origin,media:location.origin};</script>\n<script src="/shared/items.js" defer></script>\n<script src="/__probe.js" defer></script>');
// Counts the overlay's shared items reads once each has settled and the overlay's own follow-up
// (re-applying the confirmed decor) has run: a macrotask after the read, so every microtask is done.
const PROBE = `(() => {
    const items = window.OpenVibeItems;
    window.__ovReads = { settled: 0, applied: 0 };
    if (!items || typeof items.decorate !== 'function') return;
    const decorate = items.decorate;
    items.decorate = function (node) {
        const pending = decorate.call(this, node);
        Promise.resolve(pending).catch(() => 0).then((n) => setTimeout(() => { window.__ovReads.settled++; if (n) window.__ovReads.applied++; }, 0));
        return pending;
    };
})();`;
const json = (res, body) => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(body)); };
let inventoryGate = null;
let inventoryRequests = 0;
let inventoryArrived = null;
let connectCount = 0;
let nextMessageId = 22;
const STALE_MESSAGE_HAT = { itemId: 'hat_initial', hatChar: '🎩', mediaId: HAT_INITIAL, animated: 'float' };
// The decor fields Chat puts on a message (from its decor cache when the message is sent).
const MESSAGE_DECOR = {
    stale: { hatFX: STALE_MESSAGE_HAT },
    crown: { nameFX: { itemId: 'fx_rainbow', cssClass: 'name-fx-rainbow' }, hatFX: { itemId: 'hat_crown', mediaId: HAT_CROWN, animated: 'pulse' }, badgeFX: { mediaId: BADGE } },
    wizard: { hatFX: { itemId: 'hat_wizard', mediaId: HAT_WIZARD, animated: 'float' } },
    none: {},
};
const PEOPLE = { 7: { username: 'ann', display_name: 'Ann', core_username: 'ann', subject: SUBJ }, 8: { username: 'ben', display_name: 'Ben', core_username: 'ben', subject: SUBJ_BEN } };
const server = http.createServer(async (req, res) => {
    const u = new URL(req.url, 'http://test');
    const p = u.pathname;
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; connect-src 'self' ws://127.0.0.1:*; img-src 'self' data:; frame-src 'none'");
    if (p === '/obs/chat/fixtures') { res.setHeader('content-type', 'text/html; charset=utf-8'); return res.end(html); }
    if (p === '/__probe.js') { res.setHeader('content-type', 'text/javascript'); return res.end(PROBE); }
    if (p.startsWith('/shared/')) {
        try { res.setHeader('content-type', p.endsWith('.css') ? 'text/css' : 'text/javascript'); return res.end(fs.readFileSync(sharedFiles.path(path.basename(p)))); }
        catch { res.statusCode = 404; return res.end(''); }
    }
    if (p.startsWith('/o/med_')) {
        if (p.includes('0BAD')) { res.statusCode = 404; return res.end(''); }
        res.setHeader('content-type', 'image/png'); return res.end(png);
    }
    if (p === '/api/emotes/all/9' || p.startsWith('/api/emotes/all/')) return json(res, { defaults: [], channel: [], emote_scale: 100 });
    if (p === '/api/streams/channel/fixtures') return json(res, { channel: { user_id: 7, username: 'fixtures' }, streams: [{ id: 9, title: 'Loopback' }] });
    if (p === '/api/chat/9/history') return json(res, { messages: [{
        type: 'chat', id: 21, user_id: 7, username: 'ann', display_name: 'Ann', core_username: 'ann', subject: SUBJ, message: 'existing overlay line', role: 'user',
        message_type: 'chat', timestamp: '2026-12-18T10:00:00Z',
    }] });
    if (p === '/api/frame/items/equipped') {
        inventoryRequests++;
        if (inventoryArrived) inventoryArrived.check();
        if (inventoryGate) await inventoryGate;
        return json(res, { equipped: [{ subject: SUBJ, slots: { 'live.hat:hat': { definition_id: 'itd_hat_initial' } } }] });
    }
    if (p === '/api/frame/items/definitions') return json(res, { definitions: [
        { id: 'itd_hat_initial', kind: 'live.hat', aliases: ['hat_initial'], art: { media_id: HAT_INITIAL }, attributes: { animated: 'float', tier: 1 } },
        { id: 'itd_hat_crown', kind: 'live.hat', aliases: ['hat_crown'], art: { media_id: HAT_CROWN }, attributes: { animated: 'pulse', tier: 4 } },
        { id: 'itd_hat_wizard', kind: 'live.hat', aliases: ['hat_wizard'], art: { media_id: HAT_WIZARD }, attributes: { animated: 'float', tier: 3 } },
        { id: 'itd_hat_broken', kind: 'live.hat', aliases: ['hat_broken'], art: { media_id: HAT_BROKEN }, attributes: { animated: 'float', tier: 3 } },
    ] });
    if (p === '/__decor') {
        const step = u.searchParams.get('step');
        const decor = step === '1' ? { nameFX: { itemId: 'fx_rainbow', cssClass: 'name-fx-rainbow' }, hatFX: { itemId: 'hat_crown', mediaId: HAT_CROWN, animated: 'pulse' }, badgeFX: { mediaId: BADGE } }
            : step === '2' ? { hatFX: { itemId: 'hat_wizard', mediaId: HAT_WIZARD, animated: 'float' } }
            : step === '3' ? { hatFX: { itemId: 'hat_missing', hatChar: '🧢', animated: 'float' } }
            : step === '4' ? { hatFX: { itemId: 'hat_broken', hatChar: '👺', mediaId: HAT_BROKEN, animated: 'float' } }
            : {};
        const frame = JSON.stringify({ type: 'decor-updated', user_id: Number(u.searchParams.get('user') || 7), decor });
        for (const ws of socket.clients) if (ws.readyState === 1) ws.send(frame);
        return json(res, { sent: socket.clients.size, step });
    }
    if (p === '/__new') {
        const id = nextMessageId++;
        const userId = Number(u.searchParams.get('user') || 7);
        // Default: stale fields, as a message built before the latest announcement could carry.
        const decor = MESSAGE_DECOR[u.searchParams.get('decor') || 'stale'];
        const kind = u.searchParams.get('kind') || 'chat';
        const who = PEOPLE[userId];
        const text = `Live overlay row ${id}`;
        // The frames Chat sends with identity and no visual decor (chat-server.js): /tts (at most
        // voiceFX), a soundboard line, /me and /shrug. A reply names the other person, handle and display spelling.
        const other = PEOPLE[userId === 7 ? 8 : 7];
        const frame = JSON.stringify(kind === 'reply'
            ? { type: 'chat', id, user_id: userId, ...who, message: text, message_type: 'chat', role: 'user', timestamp: '2026-12-18T10:00:01Z', ...decor,
                reply_to: { id: 21, user_id: userId === 7 ? 8 : 7, username: other.username, display_name: other.display_name, message: 'the line answered' } }
            : kind === 'tts'
            ? { type: 'tts', ...who, user_id: userId, message: text, timestamp: '2026-12-18T10:00:01Z', voiceFX: { itemId: 'voice_robot', voice: 'robot' } }
            : kind === 'soundboard'
                ? { type: 'chat', id, ...who, user_id: userId, role: 'user', message_type: 'soundboard', message: `played ${text}`,
                    soundboard: { soundId: 1, title: text }, timestamp: '2026-12-18T10:00:01Z' }
                : kind === 'me'
                    ? { type: 'chat', ...who, user_id: userId, role: 'user', message: `* ${who.username} ${text}`, is_action: true, timestamp: '2026-12-18T10:00:01Z' }
                    : kind === 'shrug'
                        ? { type: 'chat', ...who, user_id: userId, role: 'user', message: `${text} ¯\\_(ツ)_/¯`, transient_action: true, timestamp: '2026-12-18T10:00:01Z' }
                        : { type: 'chat', id, user_id: userId, ...who, message: text, message_type: 'chat', role: 'user', timestamp: '2026-12-18T10:00:01Z', ...decor });
        for (const ws of socket.clients) if (ws.readyState === 1) ws.send(frame);
        return json(res, { id, sent: socket.clients.size });
    }
    if (p === '/__drop') {
        for (const ws of socket.clients) ws.terminate();
        return json(res, { dropped: socket.clients.size });
    }
    if (p === '/__stats') return json(res, { connections: connectCount, inventoryRequests });
    if (p.startsWith('/api/')) return json(res, {});
    return json(res, {});
});
const socket = new WebSocketServer({ server, path: '/ws/chat' });
let connectWaiter = null;
socket.on('connection', (ws) => {
    connectCount++;
    if (connectWaiter) connectWaiter();
    ws.on('message', (raw) => {
        let m; try { m = JSON.parse(String(raw)); } catch { return; }
        if (m.type === 'join') ws.send(JSON.stringify({ type: 'auth', authenticated: false, username: 'anon1', role: 'anon', channel_language: 'en', newcomer: false }));
    });
});
async function waitFor(p, expr, what, ms = 8000) {
    const end = Date.now() + ms;
    let last;
    for (;;) {
        try { if (await p.evaluate(expr)) return; } catch (err) { last = err; }
        if (Date.now() > end) {
            const state = await p.evaluate(`(() => { const rows = [...document.querySelectorAll('.username[data-user-id="7"]')].map((u) => ({ cls: u.className, mark: u.dataset.ovItems || '', hat: u.previousElementSibling && (u.previousElementSibling.className + ':' + (u.previousElementSibling.getAttribute('src') || u.previousElementSibling.textContent)), parent: u.parentNode.innerHTML.slice(0, 300) })); return rows; })()`).catch(() => null);
            throw new Error(`Timed out: ${what}${last ? ': ' + last.message : ''}; state=${JSON.stringify(state)}; page errors: ${JSON.stringify((p.state.errors || []).map((e) => e.text || e))}`);
        }
        await new Promise((r) => setTimeout(r, 30));
    }
}
const base = () => `http://127.0.0.1:${server.address().port}`;
const trigger = (step, user = 7) => fetch(`${base()}/__decor?step=${step}&user=${user}`);
const pushNew = async (decor = 'stale', user = 7, kind = 'chat') => {
    const r = await fetch(`${base()}/__new?decor=${decor}&user=${user}&kind=${kind}`);
    return await r.json();
};
// Resolves once the server has seen `n` chat connections in all (no polling).
const connectionsReach = (n, ms = 8000) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => { connectWaiter = null; reject(new Error(`connections ${connectCount} < ${n}`)); }, ms);
    connectWaiter = () => { if (connectCount >= n) { clearTimeout(timer); connectWaiter = null; resolve(); } };
    connectWaiter();
});
// Per-message selector by visible text is safer (fade timers may remove old rows after 30s; test is faster).
const rowText = (text) => `[...document.querySelectorAll('.msg')].find((m) => m.textContent.includes(${JSON.stringify(text)}))`;
const stateExpr = (text, userId = 7) => `(() => {
    const row = ${rowText(text)};
    if (!row) return { found: false };
    const u = row.querySelector('.username[data-user-id="${userId}"]');
    if (!u) return { found: true, named: false };
    const hats = [...row.querySelectorAll('.ov-hat')];
    const hat = hats[0];
    const badge = row.querySelector('.ov-badge');
    const r = row.getBoundingClientRect();
    const ur = u.getBoundingClientRect();
    const hr = hat && hat.getBoundingClientRect();
    return {
        found: true, named: true, uid: ${userId}, spelling: u.textContent,
        reply: (() => { const r = row.querySelector('.fa-reply'); return r ? r.parentNode.textContent.trim() : ''; })(),
        fx: [...u.classList].filter((c) => /^(ov-fx|name-fx-|ov-px|px-)/.test(c)),
        hatCount: hats.length,
        hatTag: hat ? hat.tagName : '',
        hatText: hat ? hat.textContent : '',
        hatSrc: hat ? (hat.getAttribute('src') || '') : '',
        hatVisible: !hat || (hr.width > 0 && hr.height > 0),
        badge: !!badge,
        badgeCount: row.querySelectorAll('.ov-badge').length,
        mark: u.dataset.ovItems || '',
        oldHat: row.querySelectorAll('.chat-hat').length,
        rowLeft: Math.round(r.left), rowRight: Math.round(r.right),
        nameLeft: Math.round(ur.left), nameRight: Math.round(ur.right),
        overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
        vw: window.innerWidth,
    };
})()`;

function assertRow(s, width, text, expect) {
    const label = `${width}px ${text} ${expect}`;
    assert.ok(s.found && s.named, `${label}: row exists: ${JSON.stringify(s)}`);
    // The row's own person, in display spelling (user 8 is Ben, every other row Ann's), never the other's name.
    assert.match(s.spelling, s.uid === 8 ? /\bBen\b/ : /\bAnn\b/, `${label}: display spelling survives redraws (${s.spelling})`);
    assert.strictEqual(s.vw, width, `${label}: viewport`);
    assert.ok(s.overflow <= 1, `${label}: no horizontal overflow (${s.overflow})`);
    assert.ok(s.rowLeft >= -1 && s.rowRight <= s.vw + 1, `${label}: row fits viewport (${s.rowLeft}..${s.rowRight})`);
    assert.ok(s.nameLeft >= s.rowLeft - 1 && s.nameRight <= s.rowRight + 1, `${label}: name fits row`);
    assert.strictEqual(s.oldHat, 0, `${label}: no old emoji hat markup`);
    assert.strictEqual(s.mark, '1', `${label}: latest decor applied`);
    if (expect === 'crown') {
        assert.ok(s.fx.includes('name-fx-rainbow'), `${label}: rainbow effect (${s.fx.join(' ')})`);
        assert.strictEqual(s.hatCount, 1, `${label}: one hat`);
        assert.ok(s.hatTag === 'IMG' && s.hatSrc.includes(HAT_CROWN), `${label}: crown art (${s.hatTag} ${s.hatSrc})`);
        assert.ok(s.hatVisible, `${label}: hat visible`);
        assert.strictEqual(s.badge, true, `${label}: badge present`);
        assert.strictEqual(s.badgeCount, 1, `${label}: one badge`);
    } else if (expect === 'initial') {
        assert.deepStrictEqual(s.fx, [], `${label}: no name effect`);
        assert.strictEqual(s.hatCount, 1, `${label}: one hat`);
        assert.ok(s.hatTag === 'IMG' && s.hatSrc.includes(HAT_INITIAL), `${label}: the message's hat art (${s.hatTag} ${s.hatSrc})`);
        assert.strictEqual(s.badge, false, `${label}: no badge`);
    } else if (expect === 'wizard') {
        assert.deepStrictEqual(s.fx, [], `${label}: wizard replaces an old effect`);
        assert.strictEqual(s.hatCount, 1, `${label}: one hat`);
        assert.ok(s.hatTag === 'IMG' && s.hatSrc.includes(HAT_WIZARD), `${label}: wizard art`);
        assert.ok(s.hatVisible, `${label}: hat visible`);
        assert.strictEqual(s.badge, false, `${label}: old badge cleared`);
    } else if (expect === 'missing-art') {
        assert.deepStrictEqual(s.fx, [], `${label}: no name effect`);
        assert.strictEqual(s.hatCount, 1, `${label}: hat glyph fallback rendered (not disappeared)`);
        assert.strictEqual(s.hatTag, 'SPAN', `${label}: missing artwork uses shared span fallback`);
        assert.strictEqual(s.hatText, '🧢', `${label}: missing artwork glyph`);
        assert.ok(s.hatVisible, `${label}: glyph visible`);
        assert.strictEqual(s.badge, false, `${label}: no badge`);
    } else if (expect === 'failed-art') {
        assert.strictEqual(s.hatCount, 1, `${label}: failed art falls back to glyph (not disappeared)`);
        assert.strictEqual(s.hatTag, 'SPAN', `${label}: failed image replaced by span`);
        assert.strictEqual(s.hatText, '👺', `${label}: failed art glyph`);
        assert.ok(s.hatVisible, `${label}: glyph visible`);
        assert.strictEqual(s.badge, false, `${label}: no badge`);
    } else {
        assert.deepStrictEqual(s.fx, [], `${label}: plain name clears effect (${s.fx.join(' ')})`);
        assert.strictEqual(s.hatCount, 0, `${label}: clear removes hat`);
        assert.strictEqual(s.badge, false, `${label}: clear removes badge`);
        assert.strictEqual(s.badgeCount, 0, `${label}: no badge node`);
    }
}

let browser;
(async () => {
    await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-live-obs-decor-'));
    try {
        browser = await h.launch({ tmpDir, args: ['--disable-dev-shm-usage', '--disable-background-networking'] });
        const pages = [];
        // Hold the cold shared-items read (stale hat_initial) from before the first page loads, so it
        // can only answer after the live equip update below.
        let releaseInventory;
        inventoryGate = new Promise((resolve) => { releaseInventory = resolve; });
        const bothAsked = new Promise((resolve) => { inventoryArrived = { check: () => { if (inventoryRequests >= 2) resolve(); } }; });
        for (const width of [390, 1280]) {
            const context = await browser.newContext();
            const p = await h.openPage(browser, context, { width, height: width === 390 ? 844 : 720 });
            const nav = await p.send('Page.navigate', { url: base() + '/obs/chat/fixtures' });
            assert.ok(!nav.errorText, `navigate at ${width}: ${nav.errorText || ''}`);
            await waitFor(p, `!!document.querySelector('.msg .username[data-user-id="7"][data-ov-subject="${SUBJ}"]')`, `overlay existing row at ${width}`);
            pages.push({ p, width, text: 'existing overlay line' });
        }
        let askTimer;
        await Promise.race([bothAsked, new Promise((resolve, reject) => { askTimer = setTimeout(() => reject(new Error(`cold shared read not started (${inventoryRequests})`)), 8000); })])
            .finally(() => clearTimeout(askTimer));
        for (const { p, width, text } of pages) {
            const s = await p.evaluate(stateExpr(text));
            assert.ok(s.found && s.named && s.hatCount === 0 && !s.badge && s.fx.length === 0 && s.mark === '1',
                `${width}px cold row waits for shared read: ${JSON.stringify(s)}`);
            const reads = await p.evaluate('window.__ovReads');
            assert.strictEqual(reads && reads.applied, 0, `${width}px the shared read has not answered before the equip: ${JSON.stringify(reads)}`);
        }

        // 1. Equip: existing rows redraw crown/rainbow/badge even while the cold shared read is held.
        assert.strictEqual((await trigger(1)).status, 200);
        for (const { p, width, text } of pages) {
            await waitFor(p, `(() => { const s = ${stateExpr(text)}; return s.found && s.hatTag === 'IMG' && s.hatSrc.includes('${HAT_CROWN}') && s.fx.includes('name-fx-rainbow') && s.badge; })()`, `crown redraw at ${width}`);
        }
        // Release the stale shared-items response: its late answer must not restore the old hat.
        releaseInventory();
        inventoryGate = null;
        for (const { p, width } of pages) {
            await waitFor(p, 'window.__ovReads.applied >= 1', `late shared read answered and settled at ${width}`);
        }
        for (const { p, width, text } of pages) {
            const s = await p.evaluate(stateExpr(text));
            assertRow(s, width, text, 'crown');
        }
        let pushed = await pushNew();
        for (const { p, width } of pages) {
            await waitFor(p, `!!(${stateExpr(`Live overlay row ${pushed.id}`)}).found`, `new crown row at ${width}`);
            assertRow(await p.evaluate(stateExpr(`Live overlay row ${pushed.id}`)), width, `row ${pushed.id}`, 'crown');
        }

        // Reconnect: the latest confirmed appearance survives; a stale first row after the dropped
        // socket must not replace the announced crown.
        const beforeConnections = connectCount;
        await fetch(base() + '/__drop');
        await connectionsReach(beforeConnections + pages.length);
        pushed = await pushNew('stale');
        for (const { p, width } of pages) {
            await waitFor(p, `!!(${stateExpr(`Live overlay row ${pushed.id}`)}).found`, `stale-first-row-after-reconnect at ${width}`);
            assertRow(await p.evaluate(stateExpr(`Live overlay row ${pushed.id}`)), width, `stale-first-row-after-reconnect ${pushed.id}`, 'crown');
        }

        // 2. Swap to wizard art; existing and new rows follow.
        assert.strictEqual((await trigger(2)).status, 200);
        for (const { p, width, text } of pages) {
            await waitFor(p, `(() => { const s = ${stateExpr(text)}; return s.hatTag === 'IMG' && s.hatSrc.includes('${HAT_WIZARD}') && !s.badge && s.fx.length === 0; })()`, `wizard swap at ${width}`);
        }
        pushed = await pushNew();
        for (const { p, width } of pages) {
            await waitFor(p, `!!(${stateExpr(`Live overlay row ${pushed.id}`)}).found`, `new wizard row at ${width}`);
            assertRow(await p.evaluate(stateExpr(`Live overlay row ${pushed.id}`)), width, `row ${pushed.id}`, 'wizard');
        }

        // 3. Missing artwork: uses the glyph fallback instead of vanishing.
        assert.strictEqual((await trigger(3)).status, 200);
        for (const { p, width, text } of pages) {
            await waitFor(p, `(() => { const s = ${stateExpr(text)}; return s.hatTag === 'SPAN' && s.hatText === '🧢' && s.hatVisible; })()`, `missing-art glyph at ${width}`);
        }
        pushed = await pushNew();
        for (const { p, width } of pages) {
            await waitFor(p, `!!(${stateExpr(`Live overlay row ${pushed.id}`)}).found`, `new missing-art row at ${width}`);
            assertRow(await p.evaluate(stateExpr(`Live overlay row ${pushed.id}`)), width, `row ${pushed.id}`, 'missing-art');
        }

        // 4. Failed artwork (404): falls back to the shared glyph, separately from unequip.
        assert.strictEqual((await trigger(4)).status, 200);
        for (const { p, width, text } of pages) {
            await waitFor(p, `(() => { const s = ${stateExpr(text)}; return s.hatCount === 1 && s.hatTag === 'SPAN' && s.hatText === '👺'; })()`, `failed-art fallback at ${width}`);
        }
        pushed = await pushNew();
        for (const { p, width } of pages) {
            await waitFor(p, `(() => { const s = ${stateExpr(`Live overlay row ${pushed.id}`)}; return s.found && s.hatCount === 1 && s.hatTag === 'SPAN' && s.hatText === '👺'; })()`, `new failed-art row at ${width}`);
        }

        // 5. Clear: every row is plain (stale message cosmetic fields cannot resurrect the hat).
        assert.strictEqual((await trigger(5)).status, 200);
        for (const { p, width, text } of pages) {
            await waitFor(p, `(() => { const s = ${stateExpr(text)}; return s.found && s.hatCount === 0 && !s.badge && s.fx.length === 0; })()`, `clear redraw at ${width}`);
        }
        pushed = await pushNew();
        for (const { p, width } of pages) {
            await waitFor(p, `!!(${stateExpr(`Live overlay row ${pushed.id}`)}).found`, `new clear row at ${width}`);
            assertRow(await p.evaluate(stateExpr(`Live overlay row ${pushed.id}`)), width, `row ${pushed.id}`, 'clear');
        }

        // A message that agrees with the announcement releases the hold; the next equip (no
        // decor-updated sent) then shows on the next row from the message's own fields.
        pushed = await pushNew('none');
        for (const { p, width } of pages) {
            await waitFor(p, `!!(${stateExpr(`Live overlay row ${pushed.id}`)}).found`, `agreeing row at ${width}`);
            assertRow(await p.evaluate(stateExpr(`Live overlay row ${pushed.id}`)), width, `agreeing row ${pushed.id}`, 'clear');
        }
        pushed = await pushNew('wizard');
        for (const { p, width } of pages) {
            await waitFor(p, `!!(${stateExpr(`Live overlay row ${pushed.id}`)}).found`, `unannounced equip row at ${width}`);
            assertRow(await p.evaluate(stateExpr(`Live overlay row ${pushed.id}`)), width, `unannounced equip row ${pushed.id}`, 'wizard');
        }

        // A hold never outlives Chat's decor cache: once it times out, a message's newer decor wins.
        assert.strictEqual((await trigger(5)).status, 200);
        pushed = await pushNew('wizard');
        for (const { p, width } of pages) {
            await waitFor(p, `!!(${stateExpr(`Live overlay row ${pushed.id}`)}).found`, `held row at ${width}`);
            assertRow(await p.evaluate(stateExpr(`Live overlay row ${pushed.id}`)), width, `held row ${pushed.id}`, 'clear');
            await p.evaluate('(() => { const real = Date.now.bind(Date); Date.now = () => real() + 121000; return true; })()');
        }
        pushed = await pushNew('wizard');
        for (const { p, width } of pages) {
            await waitFor(p, `!!(${stateExpr(`Live overlay row ${pushed.id}`)}).found`, `hold timed out row at ${width}`);
            assertRow(await p.evaluate(stateExpr(`Live overlay row ${pushed.id}`)), width, `hold timed out row ${pushed.id}`, 'wizard');
        }

        // No decor-updated at all (main today: no sender until Chat #1007 and Live #1700 land): each
        // message's own decor is the newest, so an equip, a swap and an unequip show on the next row.
        for (const [decor, expect] of [['crown', 'crown'], ['wizard', 'wizard'], ['none', 'clear']]) {
            pushed = await pushNew(decor, 8);
            for (const { p, width } of pages) {
                await waitFor(p, `!!(${stateExpr(`Live overlay row ${pushed.id}`, 8)}).named`, `Ben ${decor} row at ${width}`);
                assertRow(await p.evaluate(stateExpr(`Live overlay row ${pushed.id}`, 8)), width, `Ben row ${pushed.id}`, expect);
            }
        }

        // Ann wears the crown again, then speaks in frames that carry no visual decor (/tts, a soundboard
        // line, /me, /shrug): each shows her crown and none clears it, so when Ben's decor update redraws
        // every row with each person's latest decor, Ann's earlier chat row keeps her crown.
        const annCrown = await pushNew('crown', 7);
        for (const { p, width } of pages) {
            await waitFor(p, `!!(${stateExpr(`Live overlay row ${annCrown.id}`)}).named`, `Ann crown row at ${width}`);
            assertRow(await p.evaluate(stateExpr(`Live overlay row ${annCrown.id}`)), width, `Ann crown row ${annCrown.id}`, 'crown');
        }
        const quiet = [];
        for (const kind of ['tts', 'soundboard', 'me', 'shrug']) {
            const sent = await pushNew('none', 7, kind);
            quiet.push({ kind, text: `Live overlay row ${sent.id}` });
            for (const { p, width } of pages) {
                await waitFor(p, `!!(${stateExpr(`Live overlay row ${sent.id}`)}).named`, `Ann ${kind} row at ${width}`);
                assertRow(await p.evaluate(stateExpr(`Live overlay row ${sent.id}`)), width, `Ann ${kind} row ${sent.id}`, 'crown');
            }
        }
        const benLast = `Live overlay row ${pushed.id}`;
        assert.strictEqual((await trigger(2, 8)).status, 200);
        for (const { p, width, text } of pages) {
            await waitFor(p, `(() => { const s = ${stateExpr(benLast, 8)}; return s.hatTag === 'IMG' && s.hatSrc.includes('${HAT_WIZARD}'); })()`, `Ben's decor update at ${width}`);
            assertRow(await p.evaluate(stateExpr(benLast, 8)), width, `Ben updated row`, 'wizard');
            assertRow(await p.evaluate(stateExpr(`Live overlay row ${annCrown.id}`)), width, `Ann's earlier row after Ben's update`, 'crown');
            for (const q of quiet) assertRow(await p.evaluate(stateExpr(q.text)), width, `Ann ${q.kind} row after Ben's update`, 'crown');
            // The update redraws every row with each person's latest decor: Ann's history line too.
            assertRow(await p.evaluate(stateExpr(text)), width, text, 'crown');
        }

        // A reply names whom it answers in display spelling (@Ben, not the handle @ben), as the main chat does.
        const benReply = await pushNew('none', 7, 'reply');
        for (const { p, width } of pages) {
            await waitFor(p, `!!(${stateExpr(`Live overlay row ${benReply.id}`)}).named`, `Ann's reply to Ben at ${width}`);
            const s = await p.evaluate(stateExpr(`Live overlay row ${benReply.id}`));
            assert.match(s.reply, /^@Ben the line answered$/, `${width}px reply names Ben by display spelling: ${JSON.stringify(s.reply)}`);
            assert.match(s.spelling, /\bAnn\b/, `${width}px the reply row stays Ann's`);
        }

        for (const { p, width } of pages) {
            const bad = (p.state.errors || []).filter((e) => e.source === 'exception');
            assert.deepStrictEqual(bad, [], `no page exceptions at ${width}`);
            assert.deepStrictEqual((p.state.errors || []).filter((e) => !/openvibe\.network|favicon|404|Failed to load resource/.test(String(e.text || ''))), [], `no unexpected page errors at ${width}`);
        }
        console.log('obs-decor-chrome: 390/1280 overlay uses shared items/glyphs, keeps the newest decor across cold/delayed reads, holds, reconnect and unannounced equips, redraws existing/new rows on equip/swap/missing-art/failed-art/clear');
    } finally {
        try { if (browser) await browser.close(); } finally { fs.rmSync(tmpDir, { recursive: true, force: true }); }
    }
})().catch((error) => { console.error(error); process.exitCode = 1; }).finally(() => {
    for (const ws of socket.clients) ws.terminate();
    socket.close();
    server.close();
});
