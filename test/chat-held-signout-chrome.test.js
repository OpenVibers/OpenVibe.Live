'use strict';
// The lines automod holds back (`held`) are Chat's to give only to who moderates and to their writer. Live's floating window
// list outlives every page and only asks for what came after its newest row, so an admin who signed out left their red rows
// (words held from viewers, with Show and Delete) on screen for whoever uses the browser next. The same happened when the
// admin's history answer came back after the sign-out: it was drawn, and kept in the guest's copy of the room. Real
// Chromium runs Live's chat.js against a Chat that answers per reader.
//   node test/chat-held-signout-chrome.test.js
const assert = require('assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const h = require('openvibe-shared/browser-harness');

if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) {
    console.log('chat-held-signout-chrome: skipped (no Chrome)');
    process.exit(0);
}

const root = path.join(__dirname, '../public');
const feature = JSON.parse(fs.readFileSync(path.join(root, 'features.json'), 'utf8')).features;
const asset = (src) => (src.endsWith('.css') ? `<link rel="stylesheet" href="${src}">` : `<script src="${src}"></script>`);
const NOW = Date.now();
const row = (id, message, extra) => ({ id, username: 'someone', message, message_type: 'chat', is_global: 1, timestamp: new Date(NOW - (600 - id) * 1000).toISOString(), ...extra });
const PLAIN = 'everyone may read this line', HELD = 'automod held this hateful line', PANE = 'a held line in the Global page';
// Chat gives a writer their own held line unmarked (it looks posted to them); their other lines are everyone's.
const OWN = 'the writer\'s own held line', MINE = 'the writer\'s public line', LIVE = 'a line that came live';
const writerRow = (id, message) => row(id, message, { user_id: 7, username: 'writer' });
// Live's own sign-out, as app.js has it (from its start to the next function), run in another window of the browser.
const appJs = fs.readFileSync(path.join(root, 'js/app.js'), 'utf8');
const logoutSrc = appJs.slice(appJs.indexOf('function logout() {'), appJs.indexOf('\nasync function loadUser()'));
assert.ok(logoutSrc.startsWith('function logout() {') && logoutSrc.length < 4000, 'app.js has its logout()');

const app = [
    // ?as=writer: a viewer who wrote a held line; ?as=guest: nobody signed in. Otherwise an admin.
    "var __as = new URLSearchParams(location.search).get('as');",
    "var currentUser = __as === 'guest' ? null : __as === 'writer' ? { id: 7, username: 'writer', display_name: 'Writer', role: 'user' } : { id: 1, username: 'boss', display_name: 'Boss', role: 'admin' }, currentStreamData = null, dvrState = null;",
    "var ovDateText = (d, _x, opts) => d.toLocaleTimeString('en-US', opts);",
    "var esc = (s) => String(s ?? '').replace(/[&<>\"']/g, (c) => ({'&':'&amp;','<':'&lt;','>':'&gt;','\"':'&quot;',\"'\":'&#39;'})[c]);",
    // Live's api(): the token of the moment goes with the request; a test can hold the answer of a history read.
    "var api = async (p, opts) => { const t = localStorage.getItem('token'); const r = await fetch('/api' + p, { ...(opts || {}), headers: t ? { Authorization: 'Bearer ' + t } : {} });" +
    " if (window.__gate && (p.startsWith('/chat/global/history') || p.startsWith('/chat/42/history'))) { window.__asked = true; await window.__gate; } if (!r.ok) throw new Error(p); return r.json(); };",
    "if (__as === 'guest') localStorage.removeItem('token'); else localStorage.setItem('token', __as === 'writer' ? 'writer-token' : 'admin-token');",
    // The cache's 2 s debounce, held for the test to run when it chooses (the clock moved on), and cleared as a real one is.
    "window.__timers = null; const __st = window.setTimeout, __ct = window.clearTimeout;",
    "window.setTimeout = (fn, ms, ...a) => { if (window.__timers && ms === 2000) { const id = 'held-' + Math.random(); window.__timers.push({ id, fn }); return id; } return __st(fn, ms, ...a); };",
    "window.clearTimeout = (id) => { if (typeof id === 'string') { if (window.__timers) window.__timers = window.__timers.filter((t) => t.id !== id); return; } return __ct(id); };",
    "window.__w = []; const __cw = console.warn; console.warn = (...a) => { window.__w.push(a.map((x) => String(x && x.stack || x)).join(' ')); __cw(...a); };",
].join('\n');
const page = '<!doctype html><html lang="en"><head><meta charset="utf-8"><script src="/fixture-app.js"></script></head><body>' +
    '<section id="page-chat" class="active"><div id="global-chat-messages"></div></section><div id="fcw-messages"></div><div id="fullscreen-chat-messages"></div>' +
    [...feature.chatAiMark.css, ...feature.chatAiMark.js, '/css/chat-shared.css', '/js/chat-shared.js', '/js/chat-core.js', '/js/chat.js'].map(asset).join('') + '</body></html>';

const json = (res, body) => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(body)); };
const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://test'), p = u.pathname;
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; frame-src 'none'");
    if (p === '/') { res.setHeader('content-type', 'text/html; charset=utf-8'); return res.end(page); }
    if (p.startsWith('/shared/')) {
        const file = path.join(__dirname, '../node_modules/openvibe-shared', path.basename(p));
        res.setHeader('content-type', p.endsWith('.css') ? 'text/css' : 'text/javascript');
        return res.end(fs.existsSync(file) ? fs.readFileSync(file) : '');
    }
    if (/\.(?:js|css)$/.test(p)) {
        res.setHeader('content-type', p.endsWith('.css') ? 'text/css' : 'text/javascript');
        if (p === '/fixture-app.js') return res.end(app);
        const file = path.join(root, p.slice(1));
        return res.end(fs.existsSync(file) ? fs.readFileSync(file) : '');
    }
    // Chat's Global history, as OpenVibe.Chat's held-lines.js answers it: the held line, marked, to an admin only.
    // A stream's history, as a rejoin's catch-up reads it: the held line to an admin only.
    if (p === '/api/chat/42/history') {
        const admin = req.headers.authorization === 'Bearer admin-token';
        return json(res, { messages: admin ? [row(511, PLAIN, { is_global: 0 }), row(512, HELD, { is_global: 0, held: { why: 'word' } })] : [row(511, PLAIN, { is_global: 0 })], events: [] });
    }
    if (p === '/api/chat/global/history') {
        const admin = req.headers.authorization === 'Bearer admin-token', writer = req.headers.authorization === 'Bearer writer-token';
        if (u.searchParams.get('after_id')) return json(res, { messages: [], complete: true });
        if (writer) return json(res, { messages: [row(501, PLAIN), writerRow(505, OWN), writerRow(506, MINE)] });
        return json(res, { messages: admin ? [row(501, PLAIN), row(502, HELD, { held: { why: 'word' } })] : [row(501, PLAIN), writerRow(506, MINE)] });
    }
    return json(res, {});
});

async function waitFor(p, expr, what) {
    for (let i = 0; i < 100; i++) {
        if (await p.evaluate(expr)) return;
        await new Promise((r) => setTimeout(r, 40));
    }
    throw new Error(`Timed out: ${what}; page errors: ${JSON.stringify(p.state.errors)}; warnings: ${await p.evaluate('JSON.stringify(window.__w)')}`);
}
const has = (sel, text) => `[...document.querySelectorAll(${JSON.stringify(sel)})].some((el) => el.textContent.includes(${JSON.stringify(text)}))`;
// Network's terms registry is outside this local page (its CSP refuses it); anything else is an error.
const errorsOf = (p) => p.state.errors.filter((e) => !/openvibe\.network\/api\/v1\/terms/.test(e.text + ' ' + (e.url || '')));
const signedIn = "window.dispatchEvent(new CustomEvent('openvibe-auth-changed', { detail: { user: currentUser, token: localStorage.getItem('token') } })); true";
// What app.js logout() does: the token goes, then currentUser, then the event.
const signOut = "localStorage.removeItem('token'); currentUser = null; window.dispatchEvent(new CustomEvent('openvibe-auth-changed', { detail: { user: null, token: null } })); true";

let browser;
(async () => {
    await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
    const base = `http://127.0.0.1:${server.address().port}/`;
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-live-held-signout-'));
    try {
        browser = await h.launch({ tmpDir, args: ['--disable-dev-shm-usage', '--disable-background-networking'] });

        // 1. The admin's list is on screen, then they sign out.
        {
            const p = await h.openPage(browser, await browser.newContext(), { width: 1280, height: 900 });
            await p.goto(base, { maxMs: 5000 });
            await p.evaluate(signedIn);
            await p.evaluate('hydrateWidgetOnly().then(() => true)');
            await waitFor(p, has('#fcw-messages .chat-msg.chat-msg-held', HELD), 'the admin sees the held line in red');
            await p.evaluate(`document.getElementById('global-chat-messages').appendChild(buildChatMessageEl(${JSON.stringify(row(503, PANE, { held: { why: 'word' } }))})); true`);
            assert.ok(await p.evaluate(has('#global-chat-messages .chat-msg-held', PANE)), 'the Global page draws a held line too');

            await p.evaluate("_chatCacheLive.room = 'global'; _chatCacheLive.entry = window.__mine = { kind: 'global', data: { messages: [] } }; window.__gen = _chatHydrateGen; true");
            await p.evaluate(signOut);
            await p.evaluate('window.__late = { kept: _chatCacheLive.entry === window.__mine, moved: _chatHydrateGen > window.__gen }; true');
            assert.ok(!await p.evaluate(has('body', HELD)), 'signed out: the floating list no longer shows the held line');
            assert.ok(!await p.evaluate(has('body', PANE)), 'signed out: no list keeps a red row');
            assert.deepStrictEqual(await p.evaluate('window.__late'), { kept: false, moved: true }, 'the room\'s copy in the making and a read on its way end with the admin');
            await waitFor(p, has('#fcw-messages .chat-msg', PLAIN), 'the floating list is the guest\'s again');
            await p.evaluate('hydrateWidgetOnly().then(() => true)');
            assert.ok(!await p.evaluate(has('body', HELD)), 'nor does the next refresh bring it back');
            assert.ok(!(await p.evaluate("localStorage.getItem('ovchat:v1:anon:global') || ''")).includes(HELD), 'the guest\'s copy holds no held line');
            assert.deepStrictEqual(errorsOf(p), [], 'no page errors');
            await p.close();
        }

        // 1b. An admin may keep such lines out of their own chat (chat settings); a viewer and a streamer have no such row.
        {
            const p = await h.openPage(browser, await browser.newContext(), { width: 1280, height: 900 });
            await p.goto(base, { maxMs: 5000 });
            await p.evaluate(signedIn);
            await p.evaluate(`(() => { const box = document.getElementById('global-chat-messages'); box.classList.add('chat-rows');
                for (const m of ${JSON.stringify([row(520, 'first of three', { user_id: 9 }), row(521, HELD, { user_id: 9, held: { why: 'word' } }), row(522, 'third of three', { user_id: 9 })])}) { const el = buildChatMessageEl(m); box.appendChild(el); }
                _chatRowsPass(box); window.__shown = () => [...box.querySelectorAll('.chat-msg')].filter((e) => getComputedStyle(e).display !== 'none').map((e) => [e.dataset.msgId, e.classList.contains('is-cont')]);
                const panel = document.createElement('div'); panel.className = 'chat-settings-panel'; panel.innerHTML = buildSettingsPanelHTML(); document.body.appendChild(panel); syncSettingsPanelUI(); return true; })()`);
            const sw = "document.querySelector('[data-setting=\"showHeldMessages\"]')";
            assert.deepStrictEqual(await p.evaluate(`[${sw}.closest('label').hidden, ${sw}.checked]`), [false, true], 'an admin has the switch, on');
            assert.deepStrictEqual((await p.evaluate('__shown()')).map((x) => x[0]), ['520', '521', '522']);
            await p.evaluate(`${sw}.click(); true`);
            assert.deepStrictEqual(await p.evaluate('__shown()'), [['520', false], ['522', true]], 'off: the red line is gone at once, and the two around it stand together');
            await p.evaluate(`${sw}.click(); true`);
            assert.deepStrictEqual((await p.evaluate('__shown()')).map((x) => x[0]), ['520', '521', '522'], 'on again: it is back');
            await p.evaluate(`${sw}.click(); currentUser = { ...currentUser, role: 'streamer' }; applyChatSettings(); true`);
            assert.deepStrictEqual([(await p.evaluate('__shown()')).length, await p.evaluate(`${sw}.closest('label').getClientRects().length`)], [3, 0], 'without the rank the switch is not on the screen and hides nothing');
            // The chat over a fullscreen picture is what viewers see: the line comes there once somebody lets it through.
            await p.evaluate(`_chatScreenLine(${JSON.stringify(row(530, HELD, { held: { why: 'word' } }))}); _chatScreenLine(${JSON.stringify(row(531, PLAIN))}); true`);
            const screen = '_fullscreenChatRecent.filter((e) => e.id).map((e) => Number(e.id))';
            assert.deepStrictEqual(await p.evaluate(screen), [531]);
            await p.evaluate("handleChatMessage({ type: 'chat_held', ids: [530], why: null }); true");
            assert.deepStrictEqual(await p.evaluate(screen), [531, 530], 'let through: on the picture too');
            await p.evaluate("handleChatMessage({ type: 'delete-messages', ids: [531] }); true");
            assert.deepStrictEqual(await p.evaluate(screen), [530], 'taken away: gone from it');
            assert.deepStrictEqual(errorsOf(p), [], 'no page errors');
            await p.close();
        }

        // 2. The admin's history read answers after they signed out.
        {
            const p = await h.openPage(browser, await browser.newContext(), { width: 390, height: 844 });
            await p.goto(base, { maxMs: 5000 });
            await p.evaluate(signedIn);
            await p.evaluate("window.__gate = new Promise((r) => { window.__let = r; }); window.__h = hydrateWidgetOnly(); true");
            await waitFor(p, 'window.__asked === true', 'the admin\'s read was sent');
            await p.evaluate(signOut);
            await p.evaluate('window.__gate = null; window.__let(); window.__h.then(() => true)');
            await p.evaluate('hydrateWidgetOnly().then(() => true)');
            assert.ok(!await p.evaluate(has('body', HELD)), 'a late answer of the admin\'s read is not drawn for the guest');
            assert.ok(await p.evaluate(has('#fcw-messages .chat-msg', PLAIN)), 'the guest\'s own read is');
            assert.ok(!(await p.evaluate("localStorage.getItem('ovchat:v1:anon:global') || ''")).includes(HELD), 'nor kept in the guest\'s copy');
            assert.deepStrictEqual(errorsOf(p), [], 'no page errors');
            await p.close();
        }

        // 3. Signing in from a guest, or a profile refresh of the same account, takes nothing away.
        {
            const p = await h.openPage(browser, await browser.newContext(), { width: 1280, height: 900 });
            await p.goto(base, { maxMs: 5000 });
            await p.evaluate(signedIn);
            await p.evaluate('hydrateWidgetOnly().then(() => true)');
            await waitFor(p, has('#fcw-messages .chat-msg.chat-msg-held', HELD), 'the admin sees the held line in red');
            await p.evaluate(signedIn);
            assert.ok(await p.evaluate(has('#fcw-messages .chat-msg.chat-msg-held', HELD)), 'the same account again keeps its list');
            await p.close();
        }
        const settled = "!_chatHydrating && document.querySelector('#global-chat-messages .chat-msg') !== null";
        const anonCopy = "localStorage.getItem('ovchat:v1:anon:global') || ''";

        // 4. The Global page's live copy of the room, written late: its debounce fires, link cards and an edit come, a
        //    delete sweeps the copies, after the account changed and before its event (loadUser sets currentUser first;
        //    the event follows), and the socket was already closed, so nothing was rebuilt.
        {
            const p = await h.openPage(browser, await browser.newContext(), { width: 1280, height: 900 });
            await p.goto(base, { maxMs: 5000 });
            await p.evaluate('hydrateActiveChatHistory(null).then(() => true)');
            await waitFor(p, has('#global-chat-messages .chat-msg.chat-msg-held', HELD), 'the admin\'s Global page shows the held line');
            assert.ok((await p.evaluate("localStorage.getItem('ovchat:v1:u1:global') || ''")).includes(HELD), 'the admin\'s own copy keeps it');
            assert.strictEqual(await p.evaluate(`window.__timers = []; _chatCacheNoteLive(${JSON.stringify(row(504, LIVE))}); window.__timers.length`), 1, 'a live line waits on the debounce');
            // This browser keeps a guest's copy of the room from before the admin signed in.
            const before = { at: Date.now(), who: 'ovchat:v1:anon:', kind: 'global', scope: 'global', data: { messages: [row(501, PLAIN)] } };
            const late = await p.evaluate(`(() => { localStorage.setItem('ovchat:v1:anon:global', ${JSON.stringify(JSON.stringify(before))});
                localStorage.removeItem('token'); currentUser = null;
                window.__timers.splice(0).forEach((t) => t.fn());
                _chatCacheEmbeds(502, [{ url: 'https://example.com/' }]);
                _chatCacheEdit(501, { message: 'edited', edited_at: new Date().toISOString() });
                _chatCacheDrop(() => false);
                const copy = ${anonCopy};
                window.dispatchEvent(new CustomEvent('openvibe-auth-changed', { detail: { user: null, token: null } }));
                return copy; })()`);
            assert.ok(!late.includes(HELD), 'no late write keeps the admin\'s held line in the guest\'s copy');
            await waitFor(p, settled, 'the Global page is the guest\'s again');
            await waitFor(p, `!(${has('body', HELD)})`, 'nor is it on screen');
            assert.ok(!(await p.evaluate(anonCopy)).includes(HELD), 'nor in the guest\'s copy once their own read is in');
            assert.deepStrictEqual(errorsOf(p), [], 'no page errors');
            await p.close();
        }

        // 5. The admin's read of the Global page answers after they signed out. The page's chat runs (its socket is closed,
        //    waiting to reconnect: no new one is built at the sign-out).
        {
            const p = await h.openPage(browser, await browser.newContext(), { width: 1280, height: 900 });
            await p.goto(base, { maxMs: 5000 });
            await p.evaluate("_chatActive = true; window.__gate = new Promise((r) => { window.__let = r; }); window.__h = hydrateActiveChatHistory(null); true");
            await waitFor(p, 'window.__asked === true', 'the admin\'s read was sent');
            await p.evaluate(signOut);
            await p.evaluate('window.__gate = null; window.__let(); window.__h.then(() => true)');
            await waitFor(p, settled, 'the guest\'s read is in');
            assert.ok(!await p.evaluate(has('body', HELD)), 'a late answer of the admin\'s read is not drawn for the guest');
            assert.ok(!(await p.evaluate(anonCopy)).includes(HELD), 'nor kept in the guest\'s copy');
            assert.deepStrictEqual(errorsOf(p), [], 'no page errors');
            await p.close();
        }

        // 6. A writer's own held line comes to them unmarked: signed out, it goes from the Global page at once, and the
        //    page is the guest's (their public line back), with no reconnect to redraw it.
        {
            const p = await h.openPage(browser, await browser.newContext(), { width: 1280, height: 900 });
            await p.goto(base + '?as=writer', { maxMs: 5000 });
            await p.evaluate('hydrateActiveChatHistory(null).then(() => true)');
            await waitFor(p, has('#global-chat-messages .chat-msg', OWN), 'the writer sees their own line');
            assert.ok(!await p.evaluate(has('#global-chat-messages .chat-msg-held', OWN)), 'unmarked, as Chat gives it to them');
            // The video's fullscreen chat drew it too (as addChatMessage does while that view is up).
            await p.evaluate(`(() => { const r = document.createElement('div'); r.className = 'fullscreen-chat-msg'; r.textContent = ${JSON.stringify(OWN)}; document.getElementById('fullscreen-chat-messages').appendChild(r); return true; })()`);
            assert.ok(!await p.evaluate(`(() => { ${signOut}; return ${has('body', OWN)}; })()`), 'signed out: the writer\'s held line is gone at once');
            await waitFor(p, settled + ' && ' + has('#global-chat-messages .chat-msg', MINE), 'the Global page is the guest\'s again');
            assert.ok(!await p.evaluate(has('body', OWN)), 'and does not come back');
            assert.ok(await p.evaluate(has('#global-chat-messages .chat-msg', PLAIN)), 'everyone\'s lines are there');
            assert.deepStrictEqual(errorsOf(p), [], 'no page errors');
            await p.close();
        }

        // 6a. The floating window gets its copy of the Global page's history in an idle moment, after the page drew it.
        //     Signed out before that moment came, the writer's rows (their held line among them) are not put in the
        //     guest's floating list. (Idle moments are held here, to come when the test chooses: on a busy machine they
        //     came after the sign-out, and step 6 saw the line come back in the floating list.)
        {
            const p = await h.openPage(browser, await browser.newContext(), { width: 1280, height: 900 });
            await p.goto(base + '?as=writer', { maxMs: 5000 });
            await p.evaluate('window.__idle = []; window.requestIdleCallback = (fn) => { window.__idle.push(fn); return window.__idle.length; }; true');
            const idleNow = "window.__idle.splice(0).forEach((fn) => fn({ didTimeout: false, timeRemaining: () => 50 }))";
            await p.evaluate('hydrateActiveChatHistory(null).then(() => true)');
            assert.ok(await p.evaluate(has('#global-chat-messages .chat-msg', OWN)), 'the writer sees their own line');
            assert.ok(!await p.evaluate(has('#fcw-messages .chat-msg', OWN)), 'the floating list waits for an idle moment');
            await p.evaluate(`${idleNow}; true`);
            assert.ok(await p.evaluate(has('#fcw-messages .chat-msg', OWN)), 'which gives it the writer\'s rows while they are here');
            await p.evaluate('hydrateActiveChatHistory(null, { clear: true }).then(() => true)');
            assert.ok(await p.evaluate('window.__idle.length > 0'), 'the next read\'s copy waits for an idle moment too');
            assert.ok(!await p.evaluate(`(() => { ${signOut}; ${idleNow}; return ${has('body', OWN)}; })()`),
                'signed out before the idle moment: the writer\'s held line is not copied into the guest\'s floating list');
            await waitFor(p, settled + ' && ' + has('#global-chat-messages .chat-msg', MINE), 'the Global page is the guest\'s again');
            await p.evaluate(`${idleNow}; true`);
            assert.ok(!await p.evaluate(has('body', OWN)), 'and the guest\'s own copy does not bring it back');
            assert.ok(await p.evaluate(has('#fcw-messages .chat-msg', MINE)), 'the guest\'s floating list has their rows');
            assert.deepStrictEqual(errorsOf(p), [], 'no page errors');
            await p.close();
        }

        // 6b. The same while the socket is reconnecting at the sign-out: it is rebuilt for the guest, and a reconnect keeps
        //     the rows on screen, so nothing redraws the pane until the guest's read (slow here) answers. The writer's held
        //     line still goes at once.
        {
            const p = await h.openPage(browser, await browser.newContext(), { width: 390, height: 844 });
            await p.goto(base + '?as=writer', { maxMs: 5000 });
            await p.evaluate('hydrateActiveChatHistory(null).then(() => true)');
            await waitFor(p, has('#global-chat-messages .chat-msg', OWN), 'the writer sees their own line');
            const rebuilt = await p.evaluate(`(() => {
                class FakeWs { constructor(url) { this.url = url; this.readyState = 0; } send() {} close() { this.readyState = 3; } addEventListener() {} removeEventListener() {} }
                Object.assign(FakeWs, { CONNECTING: 0, OPEN: 1, CLOSING: 2, CLOSED: 3 });
                window.WebSocket = FakeWs;
                const was = chatWs = new FakeWs('/ws/chat'); was._authToken = 'writer-token'; _chatActive = true; _chatIsReconnecting = true;
                window.__gate = new Promise(() => {});
                ${signOut};
                return chatWs !== was && chatWs._authToken === null; })()`);
            assert.ok(rebuilt, 'the socket was rebuilt for the guest');
            await waitFor(p, `!(${has('body', OWN)})`, 'signed out: the writer\'s held line is gone before the guest\'s read answers (it never does here)');
            assert.ok(await p.evaluate(has('#global-chat-messages .chat-msg', PLAIN)), 'everyone\'s lines stay meanwhile');
            assert.deepStrictEqual(errorsOf(p), [], 'no page errors');
            await p.close();
        }

        // 7. A guest's copy written before copies were stamped with their reader (or by a late write of the account here
        //    before) may hold a moderator's held line: it is not drawn from it, red or not.
        {
            const p = await h.openPage(browser, await browser.newContext(), { width: 1280, height: 900 });
            await p.goto(base + '?as=guest', { maxMs: 5000 });
            const old = { at: Date.now(), kind: 'global', data: { messages: [row(501, PLAIN), row(502, HELD, { held: { why: 'word' } })] } };
            await p.evaluate(`localStorage.setItem('ovchat:v1:anon:global', ${JSON.stringify(JSON.stringify(old))});
                window.__gate = new Promise((r) => { window.__let = r; }); window.__h = hydrateWidgetOnly(); true`);
            await waitFor(p, has('#fcw-messages .chat-msg', PLAIN), 'the guest\'s copy is painted');
            assert.ok(!await p.evaluate(has('body', HELD)), 'without the held line it held');
            await p.evaluate('window.__gate = null; window.__let(); window.__h.then(() => true)');
            assert.ok(!(await p.evaluate(anonCopy)).includes(HELD), 'nor is it kept');
            assert.deepStrictEqual(errorsOf(p), [], 'no page errors');
            await p.close();
        }
        // 8. A rejoin's catch-up read the admin sent before the sign-out answers after it: not drawn for the guest.
        {
            const p = await h.openPage(browser, await browser.newContext(), { width: 390, height: 844 });
            await p.goto(base, { maxMs: 5000 });
            await p.evaluate("chatStreamId = 42; window.__gate = new Promise((r) => { window.__let = r; }); window.__h = _catchUpRejoinedStream(42, document.getElementById('global-chat-messages')); true");
            await waitFor(p, 'window.__asked === true', 'the admin\'s catch-up was sent');
            await p.evaluate(signOut);
            await p.evaluate('window.__gate = null; window.__let(); window.__h.then(() => true)');
            assert.ok(!await p.evaluate(has('body', HELD)), 'a late catch-up of the admin\'s is not drawn for the guest');
            assert.deepStrictEqual(errorsOf(p), [], 'no page errors');
            await p.close();
        }
        // 9. Signed out in another window of this browser (app.js logout(), the code as the file has it): it forgets every copy of
        //    the rooms, and this window's chat, which never hears of it (its currentUser is still the admin), does not write the
        //    admin's copy back: not by the live line's debounce, a link card, an edit, the floating list's new rows, nor a read sent
        //    before the sign-out that answers after it. A token renewed by the other window (the same sign-in) keeps the copy going.
        {
            const ctx = await browser.newContext();
            const b = await h.openPage(browser, ctx, { width: 1280, height: 900 });
            await b.goto(base, { maxMs: 5000 });
            await b.evaluate('hydrateActiveChatHistory(null).then(() => true)');
            await waitFor(b, has('#global-chat-messages .chat-msg.chat-msg-held', HELD), 'the admin\'s Global page shows the held line');
            assert.ok((await b.evaluate("localStorage.getItem('ovchat:v1:u1:global') || ''")).includes(HELD), 'the admin\'s own copy keeps it');
            await b.evaluate(`window.__timers = []; _chatCacheNoteLive(${JSON.stringify(row(504, LIVE))}); true`);
            await b.evaluate("window.__gate = new Promise((r) => { window.__let = r; }); window.__asked = false; window.__h = hydrateWidgetOnly(); true");
            await waitFor(b, 'window.__asked === true', 'the admin\'s read was sent');

            const a = await h.openPage(browser, ctx, { width: 1280, height: 900 });
            await a.goto(base, { maxMs: 5000 });
            await a.evaluate(`(async () => {
                window.__posted = new Promise((resolve) => { window._signalLiveSessionChange = resolve; });
                window._setSsoHint = (v) => localStorage.setItem('ov_sso_hint', v);
                window.onAuthChange = window.toast = window.navigate = () => {}; window.currentPage = 'home';
                (0, eval)(${JSON.stringify(logoutSrc)});
                logout();
                await Promise.race([window.__posted, new Promise((r) => setTimeout(r, 3000))]);
                return true; })()`);
            const kept = "Object.keys(localStorage).filter((k) => k.startsWith('ovchat:') && String(localStorage.getItem(k)).includes(" + JSON.stringify(HELD) + "))";
            assert.deepStrictEqual(await b.evaluate(kept), [], 'the other window\'s sign-out forgot the admin\'s copy');
            assert.strictEqual(await b.evaluate("localStorage.getItem('token')"), null, 'and the sign-in');

            await b.evaluate(`(() => { window.__timers.splice(0).forEach((t) => t.fn());
                _chatCacheEmbeds(502, [{ url: 'https://example.com/' }]);
                _chatCacheEdit(501, { message: 'edited', edited_at: new Date().toISOString() });
                _fcwCacheAppend([${JSON.stringify(row(508, HELD, { held: { why: 'word' } }))}]);
                return true; })()`);
            assert.deepStrictEqual(await b.evaluate(kept), [], 'no late write of this window puts the admin\'s held line back');
            await b.evaluate('window.__gate = null; window.__let(); window.__h.then(() => true)');
            assert.deepStrictEqual(await b.evaluate(kept), [], 'nor does the admin\'s read that answers after the sign-out');
            assert.deepStrictEqual(errorsOf(b), [], 'no page errors');
            await a.close();
            await b.close();

            // The other window renews the token of the same sign-in: this window's copy goes on.
            const jwt = (sub, n) => ['e30', Buffer.from(JSON.stringify({ sub, exp: Math.floor(NOW / 1000) + 3600, n })).toString('base64url'), 'sig'].join('.');
            const c = await h.openPage(browser, await browser.newContext(), { width: 1280, height: 900 });
            await c.goto(base, { maxMs: 5000 });
            await c.evaluate(`localStorage.setItem('token', ${JSON.stringify(jwt('net-1', 1))}); ${signedIn}`);
            await c.evaluate('hydrateActiveChatHistory(null).then(() => true)');
            await c.evaluate(`localStorage.setItem('token', ${JSON.stringify(jwt('net-1', 2))}); window.__timers = []; _chatCacheNoteLive(${JSON.stringify(row(509, LIVE))}); window.__timers.splice(0).forEach((t) => t.fn()); true`);
            assert.ok((await c.evaluate("localStorage.getItem('ovchat:v1:u1:global') || ''")).includes(LIVE), 'a renewed token of the same sign-in keeps the copy going');
            // Another account signed in there since: this window's admin copy is not written for them.
            await c.evaluate(`localStorage.clear(); localStorage.setItem('token', ${JSON.stringify(jwt('net-2', 1))}); _chatCacheNoteLive(${JSON.stringify(row(510, LIVE + ' again'))}); window.__timers.splice(0).forEach((t) => t.fn()); _fcwCacheAppend([${JSON.stringify(row(511, HELD, { held: { why: 'word' } }))}]); true`);
            assert.deepStrictEqual(await c.evaluate("Object.keys(localStorage).filter((k) => k.startsWith('ovchat:'))"), [], 'nor for another account signed in since');
            assert.deepStrictEqual(errorsOf(c), [], 'no page errors');
            await c.close();
        }
        console.log('chat-held-signout-chrome: signed out, no list keeps a held line, a late answer or late cache write of the admin\'s is dropped, a writer\'s own held line goes, an old guest copy draws none, a late catch-up is dropped, and the same account keeps its list');
    } finally {
        try { await browser?.close(); } finally { fs.rmSync(tmpDir, { recursive: true, force: true }); }
    }
})().catch((error) => { console.error(error); process.exitCode = 1; }).finally(() => server.close());
