'use strict';
// Somebody in the chat may need help (OpenVibe.Chat request #1271): the notice at the very top of the streamer's
// dashboard, in real Chrome with the real dashboard markup, styles, dashboard.js, dashboard-moderation.js and
// dashboard-help-notices.js. A fake Chat answers /api/chat/… and /ws/chat; its socket is leaky on purpose (every frame
// goes to every socket), so what each person sees is Live's own doing.
//   1. Chat without the notices (no help_notice_enabled in its settings): nothing is asked, nothing shows, no switch.
//   2. The owner: the open notice first in the page (who, the line, the two before it, the time, the help numbers and
//      Copy, Answer in chat, Open the line, Done); a new one and a follow-up's count come in live; another room's frame
//      is dropped; Done hides it, also after a reload. 390 and 1280 px, light and dark: 44 px targets, no sideways scroll.
//   3. The switch in the Moderation tab with Chat's sentence, sent on Save; not offered to a moderator.
//   4. Open the line, ?line= and ?pending=: the line in the Moderation tab, scrolled to and marked.
//   5. An anon and a viewer get nothing, a moderator only the room they moderate, and nobody asks for a room that is not theirs.
//   6. What breaks it: a notice sent while the socket was down shows after it is back; a failed read (503) still listens
//      and reads again; a follow-up after Done (a higher count) comes back; switched off, what shows goes at once and
//      nothing shows on the way back; signed out in another tab, what shows goes and nothing more comes in.
//   7. Who is here changes: signed in as another person in another tab (the token changed, not removed), what shows goes,
//      the socket closes, and it stays gone while /auth/me names somebody else; the session marked changed with the same
//      person, it comes back. Signed in in this tab (openvibe-auth-changed), the notices come without a reload; signed in
//      as another person or out in this tab, the old person's go.
//   8. What Chat closed goes: a notice no longer in the list when the socket is back, and a frame with done_at at once; a
//      frame that came while the list was read is not taken away by that read; an answer without a list takes nothing away.
// OV_SHOTS=<dir> keeps pictures of the notice at each width and theme.
//   node test/dashboard-help-notices-chrome.test.js
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
let h, WebSocketServer, BUILTIN_THEMES;
try { h = require('openvibe-shared/browser-harness'); ({ WebSocketServer } = require('ws')); ({ BUILTIN_THEMES } = require('openvibe-shared/builtin-themes')); } catch { h = null; }
if (process.env.OV_SKIP_BROWSER === '1' || !h || !h.findChrome()) { console.log('dashboard-help-notices-chrome: skipped'); process.exit(0); }

const root = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(root, 'public', f), 'utf8');
const frag = read('fragments/dashboard.html');
const files = ['css/style.css', 'css/features/dashboard.css', 'css/features/help-notices.css', 'js/dashboard.js', 'js/dashboard-moderation.js', 'js/dashboard-help-notices.js'];
assert.ok(JSON.parse(read('features.json')).features.dashboard.js.includes('/js/dashboard-help-notices.js'), 'the dashboard loads the notices');

// app.js's globals the dashboard uses. The person is sessionStorage 'as' (0: an anon); api() names them to the fake Chat.
const boot = `
const as = Number(sessionStorage.getItem('as') || 0);
let currentUser = as ? { id: as, username: 'user' + as, role: 'streamer' } : null;
if (as) localStorage.setItem('token', 'tok-' + as);
window.toast = () => {};
window.confirm = () => true;
window.ov = { url: (p) => p };
window.hasCapability = () => true;
window.esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
window.copyWords = async (text) => { window.__copied = text; return true; };
window.navigate = (p) => { if (!p.startsWith('/dashboard')) { window.__left = p; return; } history.pushState(null, '', p); loadDashboard(); };
window.handleLinkClick = (e, p) => { e.preventDefault(); navigate(p); return false; };
// Like Live's api(): the stored token says who asks, so another tab's sign-in changes who this tab asks as.
window.__apiDone = [];
async function api(p, opts = {}) {
    const who = Number(String(localStorage.getItem('token') || '').replace('tok-', '')) || 0;
    const r = await fetch('/api' + p, { method: opts.method || 'GET', headers: { 'Content-Type': 'application/json', 'X-As': String(who) },
        body: opts.body ? JSON.stringify(opts.body) : undefined });
    const data = await r.json().catch(() => ({}));
    window.__apiDone.push(p);
    if (!r.ok) throw { status: r.status, message: data.error || 'Request failed', data };
    return data;
}`;
const page = `<!doctype html><html lang="en" data-theme-mode="dark"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<link rel="stylesheet" href="/css/style.css"><link rel="stylesheet" href="/css/features/dashboard.css"><link rel="stylesheet" href="/css/features/help-notices.css"></head>
<body><main><section class="page active" id="page-dashboard">${frag}</section></main>
<script>${boot}</script><script src="/js/dashboard-moderation.js"></script><script src="/js/dashboard-help-notices.js"></script>
<script src="/js/dashboard.js"></script><script>loadDashboard();</script></body></html>`;

// The fake Chat. People: 7 owns channel 70 (the room with the notices), 8 a viewer who owns 80, 9 moderates 100 (owner 10)
// and owns 90. `known`: Chat serves the notices (its settings carry help_notice_enabled).
let known = false;
const asked = [];   // [person, path] of every /api/chat request
const puts = [];
const HELP = { text: 'Help lines to pass on: findahelpline.com · US 988 · Australia 000 or 13 11 14 · 112', href: 'https://findahelpline.com' };
const notice = (id, owner, at, line, extra = {}) => ({ id, at, who: { name: 'Sam', anon: false }, line, before: ['first line before', 'second line before'],
    room: { channel_id: owner * 10, channel_user_id: owner, stream_id: null, name: `user${owner}` }, link: `http://chat.test/dashboard/moderation?line=501`, help: HELP, more: 0, ...extra });
const notices = { 7: [notice('hn_7_a', 7, '2026-12-30T10:00:00Z', 'I do not feel safe tonight')] };
let failList = 0;            // the next n reads of the notices answer 503
let keepSwitch = false;      // the fake keeps what Save sends (section 6)
let bareList = 0;            // the next n reads of the notices answer 200 without a list
let holdList = null;         // a promise: the next read of the notices answers with the list as it was asked, once it settles
const me = [];               // the person of every /api/auth/me
const off = new Set();       // rooms whose owner switched it off
const settingsOf = (ch) => ({ channel_id: ch, ip_approval_mode: 1, ...(known ? { help_notice_enabled: off.has(ch) ? 0 : 1 } : {}) });
function mine(who) {
    const out = [];
    if (who) out.push({ id: who * 10, user_id: who, title: `user${who}`, moderation_settings: settingsOf(who * 10), moderators: [] });
    if (who === 9) out.push({ id: 100, user_id: 10, title: 'user10', moderation_settings: settingsOf(100), moderators: [] });
    return out;
}
const lines = Array.from({ length: 20 }, (_, i) => ({ id: 480 + i, username: 'p' + i, message: 'an ordinary line ' + i, timestamp: '2026-12-30T09:00:00Z' }));
function chat(req, res, who, u) {
    const json = (status, body) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
    asked.push([who, u.pathname]);
    if (!who) return json(401, { error: 'Sign in' });
    if (u.pathname === '/api/chat/channels/moderation/mine') return json(200, { channels: mine(who) });
    const m = /^\/api\/chat\/channels\/(\d+)\/moderation(\/[a-z-]+)?$/.exec(u.pathname);
    if (!m) return json(404, { error: 'Not found' });
    const ch = Number(m[1]);
    if (m[2] === '/help-notices') {
        if (!known) return json(404, { error: 'Not found' });
        if (failList > 0) { failList--; return json(503, { error: 'Chat is restarting' }); }
        if (bareList > 0 && ch === who * 10) { bareList--; return json(200, {}); }
        if (holdList && ch === who * 10) { const was = [...(notices[who] || [])]; const wait = holdList; holdList = null; wait.then(() => json(200, { notices: was })); return; }
        if (ch === 100 && who === 9) return json(200, { notices: notices[10] || [] });   // a moderator reads the room (Chat #1271)
        return ch === who * 10 ? json(200, { notices: notices[who] || [] }) : json(403, { error: 'Only the room\'s owner and moderators read these' });
    }
    if (m[2] === '/chat-search') return json(200, { messages: [...lines, { id: 501, username: 'Sam', message: 'I do not feel safe tonight', timestamp: '2026-12-30T10:00:00Z' }] });
    if (m[2] === '/logs') return json(200, { actions: [] });
    if (!m[2] && req.method === 'PUT') {
        let body = '';
        req.on('data', (c) => { body += c; });
        req.on('end', () => {
            const b = JSON.parse(body);
            puts.push([who, ch, b]);
            if (keepSwitch && b.help_notice_enabled !== undefined) { if (b.help_notice_enabled) off.delete(ch); else off.add(ch); }
            json(200, { settings: settingsOf(ch) });
        });
        return;
    }
    json(404, { error: 'Not found' });
}
const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    const who = Number(req.headers['x-as']) || 0;
    const send = (status, body, type) => { res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store' }); res.end(body); };
    if (u.pathname.startsWith('/api/chat/')) return chat(req, res, who, u);
    if (u.pathname === '/api/auth/me') { me.push(who); return who ? send(200, JSON.stringify({ user: { id: who, username: 'user' + who } }), 'application/json') : send(401, '{"error":"Sign in"}', 'application/json'); }
    if (u.pathname.startsWith('/api/mod/ip-approval/')) {
        return send(200, JSON.stringify({ pending: [{ id: 600, ip_address: '10.0.0.1', username: 'Kim', message: 'hello', created_at: '2026-12-30T09:59:00Z' },
            { id: 601, ip_address: '10.0.0.2', username: 'Sam', message: 'I do not feel safe tonight', created_at: '2026-12-30T10:00:00Z' }] }), 'application/json');
    }
    if (u.pathname.startsWith('/api/')) return send(200, '{}', 'application/json');   // the dashboard's other cards
    const f = files.find((x) => u.pathname === '/' + x);
    if (f) return send(200, read(f), f.endsWith('.css') ? 'text/css' : 'text/javascript');
    if (u.pathname.startsWith('/dashboard')) return send(200, page, 'text/html');
    if (u.pathname === '/blank') return send(200, '<!doctype html><title>blank</title>', 'text/html');
    if (u.pathname === '/favicon.ico') return send(204, '', 'image/x-icon');
    send(404, '', 'text/plain');
});
const wss = new WebSocketServer({ noServer: true });
const sockets = new Set();
server.on('upgrade', (req, socket, head) => {
    if (!req.url.startsWith('/ws/chat')) return socket.destroy();
    wss.handleUpgrade(req, socket, head, (ws) => {
        ws.on('message', (d) => { try { const m = JSON.parse(d); if (m.type === 'join') ws.person = Number(String(m.token || '').replace('tok-', '')) || 0; } catch { /* */ } });
        sockets.add(ws);
        ws.on('close', () => sockets.delete(ws));
    });
});
// Chat keeps what it sends for the owner's dashboard, newest first (a follow-up replaces its notice; Done closes it).
const push = (n) => {
    const own = n.room.channel_user_id;
    notices[own] = [...(n.done_at ? [] : [n]), ...(notices[own] || []).filter((x) => x.id !== n.id)];
    for (const ws of sockets) ws.send(JSON.stringify({ type: 'help_notice', notice: n }));
};
const joined = (person) => [...sockets].some((ws) => ws.person === person);
const drop = (person) => { for (const ws of sockets) if (ws.person === person) { sockets.delete(ws); ws.terminate(); } };

(async () => {
    await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
    const base = `http://127.0.0.1:${server.address().port}`;
    const browser = await h.launch({ tmpDir: fs.mkdtempSync(path.join(os.tmpdir(), 'dash-help-')) });
    const open = async (person, at = '/dashboard', width = 1280) => {
        const p = await h.openPage(browser, await browser.newContext(), { width, height: 900 });
        await p.goto(`${base}/blank`, { maxMs: 6000 });
        await p.evaluate(`sessionStorage.setItem('as', '${person}'); location.href = ${JSON.stringify(at)}; 1`);
        await new Promise((r) => setTimeout(r, 300));
        await p.settle({ quietMs: 400, maxMs: 6000 });
        return p;
    };
    const until = (p, expr, what) => h.eventually(async () => assert.ok(await p.evaluate(expr), what), { timeout: 5000 });
    const cards = (p) => p.evaluate(`[...document.querySelectorAll('#dash-help-notices:not([hidden]) .dash-help-notice')].map((c) => c.textContent.replace(/\\s+/g, ' ').trim())`);
    const helpAsked = () => asked.filter(([, x]) => x.endsWith('/help-notices'));
    try {
        // 1. Chat does not serve the notices yet.
        let p = await open(7, '/dashboard/moderation');
        await until(p, `!!document.getElementById('dash-mod-ipapproval-70')`, 'the Moderation tab drew the room');
        assert.deepStrictEqual(helpAsked(), [], 'nothing asks for an address Chat does not know');
        assert.deepStrictEqual(await cards(p), [], 'nothing shows');
        assert.strictEqual(await p.evaluate(`!!document.getElementById('dash-mod-help-70')`), false, 'no switch Chat would not keep');
        assert.ok(!joined(7), 'no chat socket for the notices');
        assert.deepStrictEqual(p.state.errors, [], 'nothing is logged as an error');
        await p.close();

        // 2. The owner.
        known = true;
        p = await open(7);
        await until(p, `document.querySelectorAll('.dash-help-notice').length === 1`, 'the open notice shows');
        const first = (await cards(p))[0];
        for (const words of ['Sam may need help', 'first line before', 'second line before', 'I do not feel safe tonight', 'US 988', 'Copy', 'Answer in chat', 'Open the line', 'Done']) {
            assert.ok(first.includes(words), `the notice says "${words}": ${first}`);
        }
        assert.ok(await p.evaluate(`(() => { const c = document.querySelector('#page-dashboard .container'); return c.firstElementChild.id === 'dash-help-notices'
            && c.firstElementChild.getBoundingClientRect().bottom <= c.querySelector('.section-header').getBoundingClientRect().top; })()`), 'at the very top');
        assert.ok(await p.evaluate(`!!document.querySelector('.dash-help-notice time[datetime="2026-12-30T10:00:00Z"]')`), 'it says when');
        assert.strictEqual(await p.evaluate(`document.querySelector('.dash-help-notice a').getAttribute('href')`), '/@user7', 'Answer in chat opens the room');
        await p.evaluate(`[...document.querySelectorAll('.dash-help-notice button')].find((b) => b.textContent.includes('Copy')).click(); 1`);
        assert.strictEqual(await p.evaluate('window.__copied'), HELP.text, 'Copy copies the help numbers');
        await h.eventually(() => assert.ok(joined(7), 'the dashboard listens for new notices'), { timeout: 5000 });
        push(notice('hn_7_b', 7, '2026-12-30T10:05:00Z', 'nobody would notice if I was gone', { link: 'http://chat.test/dashboard/moderation?pending=601' }));
        await until(p, `document.querySelectorAll('.dash-help-notice').length === 2`, 'a new notice comes in live');
        assert.strictEqual(await p.evaluate(`document.querySelector('.dash-help-notice').dataset.noticeId`), 'hn_7_b', 'newest first');
        push(notice('hn_7_b', 7, '2026-12-30T10:05:00Z', 'nobody would notice if I was gone', { more: 2 }));
        await until(p, `document.querySelector('.dash-help-notice').textContent.includes('2 more lines since')`, 'a follow-up raises the count');
        push(notice('hn_10_x', 10, '2026-12-30T10:06:00Z', 'a line in another room'));
        await new Promise((r) => setTimeout(r, 300));
        assert.strictEqual((await cards(p)).length, 2, 'another room\'s frame is dropped');
        assert.ok(!(await cards(p)).some((c) => c.includes('another room')), 'never another room\'s line');

        for (const width of [390, 1280]) for (const theme of ['dark', 'light']) {
            const vars = BUILTIN_THEMES.find((t) => t.id === (theme === 'light' ? 'paper' : 'vibe')).variables;
            const q = await open(7, '/dashboard', width);
            await until(q, `document.querySelectorAll('.dash-help-notice').length === 2`, 'both notices');
            await q.evaluate(`(() => { document.documentElement.dataset.themeMode = ${JSON.stringify(theme)};
                for (const [k, v] of Object.entries(${JSON.stringify(vars)})) document.documentElement.style.setProperty(k, v); window.scrollTo(0, 0); return 1; })()`);
            await new Promise((r) => setTimeout(r, 500));   // the buttons' colour transition
            const m = await q.evaluate(`(() => {
                const t = [...document.querySelectorAll('.dash-help-notice :is(a, button)')];
                const box = document.querySelector('.dash-help-notice');
                return { small: t.filter((x) => x.getBoundingClientRect().height < 44 || x.getBoundingClientRect().width < 44).map((x) => x.textContent.trim()),
                    doc: document.documentElement.scrollWidth - document.documentElement.clientWidth, right: Math.max(...t.map((x) => x.getBoundingClientRect().right)),
                    fg: getComputedStyle(box).color, bg: getComputedStyle(box).backgroundColor };
            })()`);
            assert.deepStrictEqual(m.small, [], `${width} px ${theme}: every target 44 px`);
            assert.ok(m.doc <= 0, `${width} px ${theme}: no sideways scroll (${m.doc})`);
            assert.ok(m.right <= width, `${width} px ${theme}: every button on the screen`);
            assert.notStrictEqual(m.fg, m.bg, `${width} px ${theme}: the words stand out`);
            if (process.env.OV_SHOTS) {
                fs.mkdirSync(process.env.OV_SHOTS, { recursive: true });
                const shot = await q.send('Page.captureScreenshot', { format: 'png' });
                fs.writeFileSync(path.join(process.env.OV_SHOTS, `help-notice-${width}-${theme}.png`), Buffer.from(shot.data, 'base64'));
            }
            await q.close();
        }

        // 4. Open the line: the Moderation tab, the line scrolled to and marked.
        await p.evaluate(`[...document.querySelectorAll('.dash-help-notice[data-notice-id="hn_7_a"] a')].find((a) => a.textContent.includes('Open the line')).click(); 1`);
        await until(p, `!!document.querySelector('#dash-mod-search-results-70 [data-msg-id="501"].dash-mod-marked')`, 'the line is marked');
        assert.strictEqual(await p.evaluate('location.pathname + location.search'), '/dashboard/moderation?line=501');
        await until(p, `(() => { const r = document.querySelector('.dash-mod-marked').getBoundingClientRect(); return r.top >= 0 && r.bottom <= innerHeight; })()`, 'scrolled to');
        assert.strictEqual(await p.evaluate(`document.getElementById('dash-mod-search-70').value`), 'I do not feel safe tonight', 'found by its words');
        assert.strictEqual(await p.evaluate(`document.activeElement.dataset.msgId`), '501', 'focus is on it');

        // 3. The switch, with Chat's sentence, sent on Save.
        assert.ok(await p.evaluate(`document.getElementById('dash-mod-help-70').checked
            && document.getElementById('dash-mod-help-70').closest('label').textContent.includes('Tell me and my moderators here when somebody in the chat may need help.')`), 'the switch and its sentence');
        await p.evaluate(`document.getElementById('dash-mod-help-70').click(); dashSaveChannelModerationSettings(70); 1`);
        await h.eventually(() => assert.strictEqual(puts.at(-1) && puts.at(-1)[2].help_notice_enabled, false, 'Save sends it'), { timeout: 5000 });

        // Done, also after a reload; the other stays.
        await p.evaluate(`[...document.querySelectorAll('.dash-help-notice[data-notice-id="hn_7_a"] button')].find((b) => b.textContent.includes('Done')).click(); 1`);
        assert.deepStrictEqual(await p.evaluate(`[...document.querySelectorAll('.dash-help-notice')].map((c) => c.dataset.noticeId)`), ['hn_7_b'], 'Done hides it');
        await until(p, `(localStorage.getItem('ov-help-done:7') || '').includes('hn_7_a')`, 'Chat has no Done route here: kept in this browser');
        await p.evaluate(`history.replaceState(null, '', '/dashboard'); location.reload(); 1`);
        await new Promise((r) => setTimeout(r, 300));
        await p.settle({ quietMs: 400, maxMs: 6000 });
        await new Promise((r) => setTimeout(r, 300));
        assert.ok(!(await cards(p)).some((c) => c.includes('I do not feel safe tonight')), 'Done stays done after a reload');
        await p.close();

        // ?pending=: the held line in the review queue.
        p = await open(7, '/dashboard/moderation?pending=601', 390);
        await until(p, `!!document.querySelector('#dash-mod-ip-queue-70 [data-pending-id="601"].dash-mod-marked')`, 'the held line is marked');
        await until(p, `(() => { const r = document.querySelector('.dash-mod-marked').getBoundingClientRect(); return r.top >= 0 && r.bottom <= innerHeight; })()`, 'scrolled to');
        assert.ok(await p.evaluate('document.documentElement.scrollWidth <= document.documentElement.clientWidth'), 'no sideways scroll');
        await p.close();

        // 5. An anon, a viewer and a moderator of another room.
        asked.length = 0;
        const anon = await open(0);
        const viewer = await open(8);
        const mod = await open(9, '/dashboard/moderation');
        await until(mod, `!!document.getElementById('dash-mod-ipapproval-100')`, 'the moderator sees the room they moderate');
        push(notice('hn_7_c', 7, '2026-12-30T10:10:00Z', 'a frame that reaches everybody'));
        push(notice('hn_10_y', 10, '2026-12-30T10:10:00Z', 'a frame of the room they moderate'));
        await new Promise((r) => setTimeout(r, 400));
        for (const [who, q] of [['an anon', anon], ['a viewer', viewer]]) {
            assert.deepStrictEqual(await cards(q), [], `${who} sees nothing`);
            assert.deepStrictEqual(q.state.errors, [], `${who}: nothing is logged as an error`);
        }
        await until(mod, `[...document.querySelectorAll('.dash-help-notice')].some((c) => c.textContent.includes('a frame of the room they moderate'))`, 'the moderator sees the room they moderate');
        const modCards = await cards(mod);
        assert.ok(modCards.every((c) => c.includes("in user10's chat") && !c.includes('Answer in chat')) && !modCards.some((c) => c.includes('a frame that reaches everybody')), `only the room they moderate: ${modCards}`);
        assert.deepStrictEqual(mod.state.errors, [], 'a moderator: nothing is logged as an error');
        assert.ok(!asked.some(([who]) => who === 0), 'an anon asks Chat nothing');
        // 9 moderates 100: it asks for that room too.
        assert.deepStrictEqual(helpAsked().filter(([who, x]) => x !== `/api/chat/channels/${who * 10}/moderation/help-notices`
            && !(who === 9 && x === '/api/chat/channels/100/moderation/help-notices')), [], 'nobody asks for a room they neither own nor moderate');
        assert.strictEqual(await mod.evaluate(`!!document.getElementById('dash-mod-help-100')`), false, 'a moderator is not offered the owner\'s switch');
        await anon.close(); await viewer.close(); await mod.close();

        // 6a. The socket was down when a notice went out: it shows once the socket is back.
        p = await open(7);
        await h.eventually(() => assert.ok(joined(7), 'listening'), { timeout: 5000 });
        drop(7);
        push(notice('hn_7_gap', 7, '2026-12-30T10:20:00Z', 'a line sent while the socket was down'));
        await h.eventually(() => assert.ok(joined(7), 'the socket is back'), { timeout: 5000 });
        await until(p, `!!document.querySelector('.dash-help-notice[data-notice-id="hn_7_gap"]')`, 'the notice sent in the gap shows');

        // 6c. Done, then the same person writes more (Chat sends the notice again with a higher count): it comes back.
        await p.evaluate(`[...document.querySelectorAll('.dash-help-notice[data-notice-id="hn_7_gap"] button')].find((b) => b.textContent.includes('Done')).click(); 1`);
        assert.ok(!(await p.evaluate(`!!document.querySelector('.dash-help-notice[data-notice-id="hn_7_gap"]')`)), 'Done hides it');
        push(notice('hn_7_gap', 7, '2026-12-30T10:20:00Z', 'a line sent while the socket was down', { more: 1 }));
        await until(p, `(document.querySelector('.dash-help-notice[data-notice-id="hn_7_gap"]') || {}).textContent?.includes('1 more line since')`, 'a follow-up after Done comes back');
        await p.evaluate(`[...document.querySelectorAll('.dash-help-notice[data-notice-id="hn_7_gap"] button')].find((b) => b.textContent.includes('Done')).click(); 1`);
        push(notice('hn_7_gap', 7, '2026-12-30T10:20:00Z', 'a line sent while the socket was down', { more: 1 }));
        push(notice('hn_7_mark', 7, '2026-12-30T10:21:00Z', 'a later notice, sent after it'));
        await until(p, `!!document.querySelector('.dash-help-notice[data-notice-id="hn_7_mark"]')`, 'the frame after it arrived');
        assert.ok(!(await p.evaluate(`!!document.querySelector('.dash-help-notice[data-notice-id="hn_7_gap"]')`)), 'the same count again stays done');

        // 6e. Signed out in another tab: what shows goes, the socket closes, and nothing more comes in.
        assert.ok((await cards(p)).length > 0, 'notices show before');
        await p.evaluate(`localStorage.removeItem('token'); window.dispatchEvent(new StorageEvent('storage', { key: 'token', oldValue: 'tok-7', newValue: null })); 1`);
        await until(p, `!document.querySelector('#dash-help-notices:not([hidden]) .dash-help-notice')`, 'signed out elsewhere: nothing shows');
        await h.eventually(() => assert.ok(!joined(7), 'the socket is closed'), { timeout: 5000 });
        push(notice('hn_7_out', 7, '2026-12-30T10:25:00Z', 'a line after the sign-out'));
        assert.deepStrictEqual(await cards(p), [], 'nothing comes in after the sign-out');
        await p.close();

        // 6b. Chat answers 503 to the first read: the dashboard still listens, and reads again.
        failList = 1;
        p = await open(7);
        await h.eventually(() => assert.ok(joined(7), 'listening although the read failed'), { timeout: 5000 });
        push(notice('hn_7_after503', 7, '2026-12-30T10:30:00Z', 'a line after the failed read'));
        await until(p, `!!document.querySelector('.dash-help-notice[data-notice-id="hn_7_after503"]')`, 'a live notice shows after a failed read');
        await until(p, `!!document.querySelector('.dash-help-notice[data-notice-id="hn_7_out"]')`, 'the earlier notices are read again');
        assert.deepStrictEqual(p.state.errors.filter((e) => e.source !== 'network'), [], 'nothing but the 503 itself is logged as an error');

        // 6d. Switched off: what shows goes at once, and nothing shows on the way back to the dashboard.
        keepSwitch = true;
        await p.evaluate(`navigate('/dashboard/moderation'); 1`);
        await until(p, `!!document.getElementById('dash-mod-help-70')`, 'the switch');
        await p.evaluate(`document.getElementById('dash-mod-help-70').checked = false; dashSaveChannelModerationSettings(70); 1`);
        await until(p, `!document.querySelector('#dash-help-notices:not([hidden]) .dash-help-notice')`, 'switched off: nothing shows');
        await h.eventually(() => assert.ok(!joined(7), 'switched off: the socket is closed'), { timeout: 5000 });
        await p.evaluate(`navigate('/dashboard'); 1`);
        await p.settle({ quietMs: 300, maxMs: 4000 });
        assert.deepStrictEqual(await cards(p), [], 'switched off: nothing on the way back');
        await p.evaluate(`navigate('/dashboard/moderation'); 1`);
        await until(p, `!!document.getElementById('dash-mod-help-70') && !document.getElementById('dash-mod-help-70').checked`, 'the switch, off');
        await p.evaluate(`document.getElementById('dash-mod-help-70').checked = true; dashSaveChannelModerationSettings(70); 1`);
        await until(p, `!!document.querySelector('.dash-help-notice[data-notice-id="hn_7_after503"]')`, 'switched on again: the notices are back');
        await p.close();
        // 7a. Signed in as another person in another tab: the token is overwritten, not removed.
        const ids = (q) => q.evaluate(`[...document.querySelectorAll('#dash-help-notices:not([hidden]) .dash-help-notice')].map((c) => c.dataset.noticeId)`);
        const storage = (key, value) => `localStorage.setItem(${JSON.stringify(key)}, ${JSON.stringify(value)}); window.dispatchEvent(new StorageEvent('storage', { key: ${JSON.stringify(key)}, newValue: ${JSON.stringify(value)} })); 1`;
        p = await open(7);
        await until(p, `!!document.querySelector('.dash-help-notice[data-notice-id="hn_7_after503"]')`, 'the owner\'s notices show');
        await h.eventually(() => assert.ok(joined(7), 'listening as 7'), { timeout: 5000 });
        me.length = 0;
        await p.evaluate(storage('token', 'tok-8'));
        await until(p, `!document.querySelector('#dash-help-notices:not([hidden]) .dash-help-notice')`, 'another person signed in elsewhere: 7\'s notices go');
        await h.eventually(() => assert.ok(!joined(7), 'the socket that joined as 7 is closed'), { timeout: 5000 });
        await until(p, `window.__apiDone.includes('/auth/me')`, 'it asks who the session is now');
        assert.deepStrictEqual(me, [8], 'the session is 8 now');
        push(notice('hn_7_b_tab', 7, '2026-12-30T10:40:00Z', 'a line for 7 after 8 signed in elsewhere'));
        assert.deepStrictEqual(await cards(p), [], 'nothing of 7 shows under 8\'s session');
        assert.ok(!joined(7) && !joined(8), 'no socket for either');
        // 7b. The session marked changed, and it is still 7: the notices come back.
        await p.evaluate(`localStorage.setItem('token', 'tok-7'); 1`);
        me.length = 0;
        await p.evaluate(storage('ov_live_session_epoch', 'e2'));
        await until(p, `!!document.querySelector('.dash-help-notice[data-notice-id="hn_7_b_tab"]')`, 'still 7: the notices are back');
        assert.deepStrictEqual(me, [7], 'after /auth/me said it is 7');
        await h.eventually(() => assert.ok(joined(7), 'listening as 7 again'), { timeout: 5000 });
        await p.close();
        // 7b2. Signed in elsewhere as a moderator of this page's room (9 moderates 10's): Chat would let 9 read 10's notices,
        // but this page is 10's, so nothing of them shows under 9's session, also when the dashboard is opened again.
        p = await open(10);
        await until(p, `!!document.querySelector('.dash-help-notice[data-notice-id="hn_10_y"]')`, '10\'s notices show');
        me.length = 0;
        asked.length = 0;
        await p.evaluate(storage('token', 'tok-9'));
        await until(p, `!document.querySelector('#dash-help-notices:not([hidden]) .dash-help-notice')`, 'a moderator signed in elsewhere: 10\'s notices go');
        await until(p, `window.__apiDone.includes('/auth/me')`, 'it asks who the session is now');
        await p.evaluate(`navigate('/dashboard'); 1`);
        await until(p, `window.__apiDone.filter((x) => x === '/auth/me').length === 2`, 'opened again, it asks again');
        assert.deepStrictEqual(me, [9, 9], 'the session is 9');
        assert.deepStrictEqual(asked.filter(([who, x]) => who === 9 && /\/(mine|help-notices)$/.test(x)), [], 'nothing of the notices is asked as 9 for 10\'s page');
        assert.ok(!joined(9) && !joined(10), 'no socket for either');
        assert.deepStrictEqual(await cards(p), [], 'nothing of 10 shows under 9\'s session');
        await p.close();
        p = await open(7);
        await until(p, `!!document.querySelector('.dash-help-notice[data-notice-id="hn_7_b_tab"]')`, 'the owner\'s notices show');
        // 7c. Signed in as another person in this tab, then out: the old person's notices go.
        await p.evaluate(`localStorage.setItem('token', 'tok-8'); currentUser = { id: 8, username: 'user8', role: 'streamer' };
            window.dispatchEvent(new CustomEvent('openvibe-auth-changed', { detail: { user: currentUser, token: 'tok-8' } })); 1`);
        await until(p, `!document.querySelector('#dash-help-notices:not([hidden]) .dash-help-notice')`, 'another person in this tab: 7\'s notices go');
        await h.eventually(() => assert.ok(!joined(7), 'the socket that joined as 7 is closed'), { timeout: 5000 });
        await p.close();
        p = await open(7);
        await until(p, `document.querySelectorAll('.dash-help-notice').length > 0`, 'the owner\'s notices show');
        await p.evaluate(`localStorage.removeItem('token'); currentUser = null; window.dispatchEvent(new CustomEvent('openvibe-auth-changed', { detail: { user: null, token: null } })); 1`);
        await until(p, `!document.querySelector('#dash-help-notices:not([hidden]) .dash-help-notice')`, 'signed out in this tab: nothing shows');
        await h.eventually(() => assert.ok(!joined(7), 'signed out in this tab: the socket is closed'), { timeout: 5000 });
        await p.close();
        // 7d. Signed in in this tab on an open dashboard (a silent sign-in): the notices come without a reload.
        p = await open(0);
        assert.deepStrictEqual(await cards(p), [], 'an anon sees nothing');
        await p.evaluate(`localStorage.setItem('token', 'tok-7'); currentUser = { id: 7, username: 'user7', role: 'streamer' };
            window.dispatchEvent(new CustomEvent('openvibe-auth-changed', { detail: { user: currentUser, token: 'tok-7' } })); 1`);
        await until(p, `!!document.querySelector('.dash-help-notice[data-notice-id="hn_7_b_tab"]')`, 'signed in here: the notices come without a reload');
        await h.eventually(() => assert.ok(joined(7), 'and it listens'), { timeout: 5000 });

        // 8a. Chat closed a notice while the socket was down: gone once it is back.
        const before = await ids(p);
        assert.ok(before.includes('hn_7_after503') && before.includes('hn_7_b_tab'), `both show: ${before}`);
        notices[7] = notices[7].filter((n) => n.id !== 'hn_7_after503');
        drop(7);
        await until(p, `!document.querySelector('.dash-help-notice[data-notice-id="hn_7_after503"]')`, 'closed by Chat: gone after the read');
        await h.eventually(() => assert.ok(joined(7), 'the socket is back'), { timeout: 5000 });
        assert.ok((await ids(p)).includes('hn_7_b_tab'), 'the open one stays');
        // 8b. Done by a moderator: Chat sends it again with done_at, and it goes at once.
        push(notice('hn_7_b_tab', 7, '2026-12-30T10:40:00Z', 'a line for 7 after 8 signed in elsewhere', { done_at: '2026-12-30T10:41:00Z', done_by: { name: 'mod' } }));
        await until(p, `!document.querySelector('.dash-help-notice[data-notice-id="hn_7_b_tab"]')`, 'Done by a moderator: gone at once');
        // 8c. A frame while the list is read: the read (as it was asked) does not take it away, nor bring back a closed one.
        const open8 = (await ids(p)).length;
        let release;
        holdList = new Promise((r) => { release = r; });
        const stale = notice('hn_7_stale', 7, '2026-12-30T10:44:00Z', 'closed while the list was read');
        notices[7] = [stale, ...notices[7]];
        drop(7);
        await h.eventually(() => assert.ok(joined(7) && holdList === null, 'back, the list asked'), { timeout: 5000 });
        push(notice('hn_7_during', 7, '2026-12-30T10:45:00Z', 'a line while the list was read'));
        push({ ...stale, done_at: '2026-12-30T10:45:30Z' });
        await until(p, `!!document.querySelector('.dash-help-notice[data-notice-id="hn_7_during"]')`, 'the frame shows');
        const reads = await p.evaluate(`window.__apiDone.filter((x) => x.endsWith('/help-notices')).length`);
        release();
        await until(p, `window.__apiDone.filter((x) => x.endsWith('/help-notices')).length > ${reads}`, 'the held read answered');
        const after = await ids(p);
        assert.ok(after.includes('hn_7_during'), `the frame newer than the read stays: ${after}`);
        assert.ok(!after.includes('hn_7_stale'), `a notice closed meanwhile does not come back from the older read: ${after}`);
        assert.strictEqual(after.length, open8 + 1, 'nothing else changed');
        // 8d. An answer without the list is not "none open": nothing goes, and it is read again.
        const reads2 = await p.evaluate(`window.__apiDone.filter((x) => x.endsWith('/help-notices')).length`);
        bareList = 1;
        drop(7);
        await until(p, `window.__apiDone.filter((x) => x.endsWith('/help-notices')).length > ${reads2}`, 'the bare answer came');
        assert.deepStrictEqual(await ids(p), after, 'a bare answer takes nothing away');
        await until(p, `window.__apiDone.filter((x) => x.endsWith('/help-notices')).length > ${reads2 + 1}`, 'and it reads again');
        await p.close();
        console.log('dashboard-help-notices-chrome: silent without Chat; the owner\'s notice at the top, live, Copy, Done; the switch; ?line= and ?pending= marked; 390/1280 light/dark; nothing for an anon or a viewer, a moderator only their room; a gap, a 503, a follow-up after Done, switched off, signed out elsewhere; another person elsewhere and here, signed in here; closed by Chat');
    } finally {
        await browser.close();
        for (const ws of sockets) ws.terminate();
        server.close();
    }
})().catch((e) => { console.error(e); process.exit(1); });
