'use strict';
// The help notice says where to answer, and Done is for the room's whole staff (OpenVibe.Chat request #1271's
// who.platform_name and POST …/help-notices/:id/done), in real Chrome with the real dashboard markup, styles and scripts.
// A fake Chat answers /api/chat/… and /ws/chat; its socket sends every frame to every socket, so what each person sees is
// Live's own doing.
//   1. A line from Twitch: "NightOwl on Twitch may need help", and Answer in chat says an answer there does not reach
//      Twitch. A line typed here says nothing of the kind.
//   2. Chat without the Done route (it goes out later): Done is kept in this browser, as before.
//   3. The room's moderator sees the room's notices (in whose chat, no Answer in chat). Done by the owner: the notice goes
//      from both dashboards at once, both say "Done by user7" for a moment, then nothing; Done by the moderator: the same,
//      with their name. Nothing is kept in the browser: Chat closed it.
//   4. A removed moderator: Chat answers 403, so the room's notices go and its frames show nothing more; Done answers 403 too.
//      Made a moderator again: the next open of the dashboard reads the room again, without a reload.
//   5. 390 and 1280 px, light and dark: 44 px targets, no sideways scroll, the words stand out.
// OV_SHOTS=<dir> keeps pictures of the notice and of "Done by" at each width and theme.
//   node test/dashboard-help-notices-staff-chrome.test.js
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
let h, WebSocketServer, BUILTIN_THEMES;
try { h = require('openvibe-shared/browser-harness'); ({ WebSocketServer } = require('ws')); ({ BUILTIN_THEMES } = require('openvibe-shared/builtin-themes')); } catch { h = null; }
if (process.env.OV_SKIP_BROWSER === '1' || !h || !h.findChrome()) { console.log('dashboard-help-notices-staff-chrome: skipped'); process.exit(0); }

const root = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(root, 'public', f), 'utf8');
const frag = read('fragments/dashboard.html');
const files = ['css/style.css', 'css/features/dashboard.css', 'css/features/help-notices.css', 'js/dashboard.js', 'js/dashboard-moderation.js', 'js/dashboard-help-notices.js'];

// app.js's globals the dashboard uses. The person is sessionStorage 'as'; api() names them to the fake Chat.
const boot = `
const as = Number(sessionStorage.getItem('as') || 0);
let currentUser = as ? { id: as, username: 'user' + as, role: 'streamer' } : null;
if (as) localStorage.setItem('token', 'tok-' + as);
window.toast = () => {};
window.confirm = () => true;
window.ov = { url: (p) => p };
window.hasCapability = () => true;
window.esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
window.copyWords = async () => true;
window.navigate = (p) => { if (!p.startsWith('/dashboard')) { window.__left = p; return; } history.pushState(null, '', p); loadDashboard(); };
window.handleLinkClick = (e, p) => { e.preventDefault(); navigate(p); return false; };
async function api(p, opts = {}) {
    const who = Number(String(localStorage.getItem('token') || '').replace('tok-', '')) || 0;
    const r = await fetch('/api' + p, { method: opts.method || 'GET', headers: { 'Content-Type': 'application/json', 'X-As': String(who) },
        body: opts.body ? JSON.stringify(opts.body) : undefined });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) throw { status: r.status, message: data.error || 'Request failed', data };
    return data;
}`;
const page = `<!doctype html><html lang="en" data-theme-mode="dark"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<link rel="stylesheet" href="/css/style.css"><link rel="stylesheet" href="/css/features/dashboard.css"><link rel="stylesheet" href="/css/features/help-notices.css"></head>
<body><main><section class="page active" id="page-dashboard">${frag}</section></main>
<script>${boot}</script><script src="/js/dashboard-moderation.js"></script><script src="/js/dashboard-help-notices.js"></script>
<script src="/js/dashboard.js"></script><script>loadDashboard();</script></body></html>`;

// The fake Chat. 7 owns room 70; 9 and 11 moderate it. `doneRoute`: Chat serves POST …/done.
const mods = new Set([9, 11]);
let doneRoute = false;
let fail503 = 0;
const posts = [];   // [person, path] of every POST …/done
const HELP = { text: 'Help lines to pass on: findahelpline.com · US 988 · Australia 000 or 13 11 14 · 112', href: 'https://findahelpline.com' };
const notice = (id, line, who = { name: 'Sam', anon: false, platform: null, platform_name: null }, extra = {}) => ({ id, at: '2026-12-30T10:00:00Z', who, line,
    before: ['a line before'], room: { channel_id: 70, channel_user_id: 7, stream_id: 5, name: 'user7' }, link: 'http://chat.test/dashboard/moderation?line=501',
    help: HELP, more: 0, done_at: null, done_by: null, ...extra });
const TWITCH = { name: 'NightOwl', anon: false, platform: 'twitch', platform_name: 'Twitch' };
let open = [];
const staff = (who) => who === 7 || mods.has(who);
const settings = { channel_id: 70, ip_approval_mode: 1, help_notice_enabled: 1 };
function mine(who) {
    const out = [{ id: who * 10, user_id: who, title: `user${who}`, moderation_settings: { channel_id: who * 10, help_notice_enabled: 0 }, moderators: [] }];
    if (who !== 7) out.push({ id: 70, user_id: 7, title: 'user7', moderation_settings: settings, moderators: [] });
    else out[0].moderation_settings = settings;
    return out;
}
const wss = new WebSocketServer({ noServer: true });
const sockets = new Set();
const push = (n) => {
    open = [...(n.done_at ? [] : [n]), ...open.filter((x) => x.id !== n.id)];
    for (const ws of sockets) ws.send(JSON.stringify({ type: 'help_notice', notice: n }));
};
function chat(req, res, who, u) {
    const json = (status, body) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
    if (!who) return json(401, { error: 'Sign in' });
    if (u.pathname === '/api/chat/channels/moderation/mine') return json(200, { channels: mine(who) });
    if (u.pathname === '/api/chat/channels/70/moderation/help-notices') return staff(who) ? json(200, { notices: open }) : json(403, { error: 'Only the room\'s owner and moderators read these' });
    const d = /^\/api\/chat\/channels\/70\/moderation\/help-notices\/([^/]+)\/done$/.exec(u.pathname);
    if (d && req.method === 'POST') {
        posts.push([who, u.pathname]);
        if (!doneRoute) return json(404, { error: 'Not found' });
        if (fail503 > 0) { fail503--; return json(503, { error: 'Chat is restarting' }); }
        if (!staff(who)) return json(403, { error: 'Only the room\'s owner and moderators close these' });
        const n = open.find((x) => x.id === decodeURIComponent(d[1]));
        if (!n) return json(404, { error: 'No such notice here' });
        const closed = { ...n, done_at: '2026-12-30T10:05:00Z', done_by: { name: `user${who}` } };
        push(closed);
        return json(200, { notice: closed });
    }
    if (/^\/api\/chat\/channels\/\d+\/moderation(\/[a-z-]+)?$/.test(u.pathname)) return json(200, { messages: [], actions: [], settings });
    json(404, { error: 'Not found' });
}
const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    const who = Number(req.headers['x-as']) || 0;
    const send = (status, body, type) => { res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store' }); res.end(body); };
    if (u.pathname.startsWith('/api/chat/')) return chat(req, res, who, u);
    if (u.pathname.startsWith('/api/')) return send(200, '{}', 'application/json');   // the dashboard's other cards
    const f = files.find((x) => u.pathname === '/' + x);
    if (f) return send(200, read(f), f.endsWith('.css') ? 'text/css' : 'text/javascript');
    if (u.pathname.startsWith('/dashboard')) return send(200, page, 'text/html');
    if (u.pathname === '/blank') return send(200, '<!doctype html><title>blank</title>', 'text/html');
    if (u.pathname === '/favicon.ico') return send(204, '', 'image/x-icon');
    send(404, '', 'text/plain');
});
server.on('upgrade', (req, socket, head) => {
    if (!req.url.startsWith('/ws/chat')) return socket.destroy();
    wss.handleUpgrade(req, socket, head, (ws) => {
        ws.on('message', (d) => { try { const m = JSON.parse(d); if (m.type === 'join') ws.person = Number(String(m.token || '').replace('tok-', '')) || 0; } catch { /* */ } });
        sockets.add(ws);
        ws.on('close', () => sockets.delete(ws));
    });
});
const joined = (person) => [...sockets].some((ws) => ws.person === person);
const drop = (person) => { for (const ws of sockets) if (ws.person === person) { sockets.delete(ws); ws.terminate(); } };

(async () => {
    await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
    const base = `http://127.0.0.1:${server.address().port}`;
    const browser = await h.launch({ tmpDir: fs.mkdtempSync(path.join(os.tmpdir(), 'dash-help-staff-')) });
    const openAs = async (person, width = 1280) => {
        const p = await h.openPage(browser, await browser.newContext(), { width, height: 900 });
        await p.goto(`${base}/blank`, { maxMs: 6000 });
        await p.evaluate(`sessionStorage.setItem('as', '${person}'); location.href = '/dashboard'; 1`);
        await new Promise((r) => setTimeout(r, 300));
        await p.settle({ quietMs: 400, maxMs: 6000 });
        return p;
    };
    const until = (p, expr, what, timeout = 5000) => h.eventually(async () => assert.ok(await p.evaluate(expr), what), { timeout });
    const card = (p, id) => p.evaluate(`(document.querySelector('.dash-help-notice[data-notice-id="${id}"]') || { textContent: '' }).textContent.replace(/\\s+/g, ' ').trim()`);
    const has = (p, id) => p.evaluate(`!!document.querySelector('.dash-help-notice[data-notice-id="${id}"]')`);
    const press = (p, id) => p.evaluate(`[...document.querySelectorAll('.dash-help-notice[data-notice-id="${id}"] button')].find((b) => b.textContent.includes('Done')).click(); 1`);
    const said = (p) => p.evaluate(`[...document.querySelectorAll('#dash-help-notices:not([hidden]) .dash-help-done')].map((x) => x.textContent.trim())`);
    try {
        // 1. Where to answer.
        const before = (n) => { const { done_at: _a, done_by: _b, ...rest } = n; return rest; };   // Chat before its Done route
        open = [before(notice('hn_7_tw', 'I am not safe here', TWITCH)), before(notice('hn_7_here', 'nobody would notice'))];
        let p = await openAs(7);
        await until(p, `document.querySelectorAll('.dash-help-notice').length === 2`, 'both notices show');
        const tw = await card(p, 'hn_7_tw');
        assert.ok(tw.includes('NightOwl on Twitch may need help'), `it says where the person is: ${tw}`);
        assert.ok(tw.includes('An answer in your chat does not reach Twitch. To reach NightOwl, answer on Twitch.'), `it says where to answer: ${tw}`);
        assert.ok(await p.evaluate(`(() => { const a = [...document.querySelectorAll('.dash-help-notice[data-notice-id="hn_7_tw"] a')].find((x) => x.textContent.includes('Answer in chat'));
            return a && document.getElementById(a.getAttribute('aria-describedby')).textContent.includes('does not reach Twitch'); })()`), 'Answer in chat is described by it');
        const here = await card(p, 'hn_7_here');
        assert.ok(here.includes('Sam may need help') && !/ on |does not reach/.test(here), `a line typed here says nothing of the kind: ${here}`);
        assert.ok(!/guest/i.test(tw + here), 'never "guest"');

        // 2. Chat without the Done route (its notices carry no done_by yet): this browser only, as before, and nothing is asked.
        await press(p, 'hn_7_here');
        assert.ok(!(await has(p, 'hn_7_here')), 'Done hides it at once');
        await until(p, `(localStorage.getItem('ov-help-done:7') || '').includes('hn_7_here')`, 'kept in this browser');
        assert.deepStrictEqual(posts, [], 'no call Chat would answer 404');
        assert.deepStrictEqual(await said(p), [], 'no "Done by" without Chat');
        assert.deepStrictEqual(p.state.errors, [], 'nothing is logged as an error');
        await p.close();

        // 3. The room's staff.
        doneRoute = true;
        open = [notice('hn_7_a', 'I do not feel safe tonight', TWITCH), notice('hn_7_b', 'everything hurts')];
        const owner = await openAs(7), mod = await openAs(9);
        await until(mod, `document.querySelectorAll('.dash-help-notice').length === 2`, 'the moderator sees the room\'s notices');
        const m = await card(mod, 'hn_7_a');
        assert.ok(m.includes('NightOwl on Twitch may need help') && m.includes("in user7's chat"), `the moderator sees whose chat: ${m}`);
        assert.ok(!m.includes('Answer in chat'), 'no Answer in chat into a room that is not theirs');
        await until(owner, `document.querySelectorAll('.dash-help-notice').length === 2`, 'the owner sees them');
        await h.eventually(() => assert.ok(joined(7) && joined(9), 'both listen'), { timeout: 5000 });

        // Shots and sizes, while "Done by" is not there yet and then while it is.
        for (const width of [390, 1280]) for (const theme of ['dark', 'light']) {
            const vars = BUILTIN_THEMES.find((t) => t.id === (theme === 'light' ? 'paper' : 'vibe')).variables;
            const q = await openAs(7, width);
            await until(q, `document.querySelectorAll('.dash-help-notice').length === 2`, `${width} ${theme}: shows`);
            await q.evaluate(`(() => { document.documentElement.dataset.themeMode = ${JSON.stringify(theme)};
                for (const [k, v] of Object.entries(${JSON.stringify(vars)})) document.documentElement.style.setProperty(k, v); scrollTo(0, 0); })()`);
            const s = await q.evaluate(`(() => { const t = [...document.querySelectorAll('#dash-help-notices a, #dash-help-notices button')];
                const w = document.querySelector('.dash-help-where'); const cs = getComputedStyle(w);
                return { small: t.filter((x) => x.getBoundingClientRect().height < 44 || x.getBoundingClientRect().width < 44).map((x) => x.textContent.trim()),
                    doc: document.documentElement.scrollWidth - document.documentElement.clientWidth, right: Math.max(...t.map((x) => x.getBoundingClientRect().right)),
                    fg: cs.color, bg: getComputedStyle(w.closest('.dash-help-notice')).backgroundColor }; })()`);
            assert.deepStrictEqual(s.small, [], `${width} px ${theme}: every target 44 px`);
            assert.ok(s.doc <= 0, `${width} px ${theme}: no sideways scroll (${s.doc})`);
            assert.ok(s.right <= width, `${width} px ${theme}: every button on the screen`);
            assert.notStrictEqual(s.fg, s.bg, `${width} px ${theme}: the words stand out`);
            if (process.env.OV_SHOTS) {
                fs.mkdirSync(process.env.OV_SHOTS, { recursive: true });
                const shot = await q.send('Page.captureScreenshot', { format: 'png' });
                fs.writeFileSync(path.join(process.env.OV_SHOTS, `help-notice-where-${width}-${theme}.png`), Buffer.from(shot.data, 'base64'));
            }
            await q.close();
        }

        // Done by the owner: gone at once on both, "Done by user7" for a moment on both, then nothing.
        posts.length = 0;
        await press(owner, 'hn_7_a');
        assert.ok(!(await has(owner, 'hn_7_a')), 'gone at once where it was pressed');
        await until(owner, `[...document.querySelectorAll('.dash-help-done')].some((x) => x.textContent.trim() === 'Done by user7')`, 'the owner sees who');
        await until(mod, `[...document.querySelectorAll('.dash-help-done')].some((x) => x.textContent.trim() === 'Done by user7')`, 'the moderator sees who');
        assert.ok(!(await has(mod, 'hn_7_a')), 'gone from the moderator\'s dashboard');
        assert.ok(await has(mod, 'hn_7_b') && await has(owner, 'hn_7_b'), 'the other stays');
        assert.deepStrictEqual(posts, [[7, '/api/chat/channels/70/moderation/help-notices/hn_7_a/done']], 'one call to Chat');
        assert.ok(!(await owner.evaluate(`localStorage.getItem('ov-help-done:7') || ''`)).includes('hn_7_a'), 'nothing kept in the browser: Chat closed it');
        if (process.env.OV_SHOTS) {
            for (const [q, who] of [[owner, 'owner'], [mod, 'moderator']]) {
                const shot = await q.send('Page.captureScreenshot', { format: 'png' });
                fs.writeFileSync(path.join(process.env.OV_SHOTS, `help-notice-done-by-${who}-1280-dark.png`), Buffer.from(shot.data, 'base64'));
            }
        }
        await until(owner, `!document.querySelector('.dash-help-done')`, '"Done by" goes after a moment', 8000);
        await until(mod, `!document.querySelector('.dash-help-done')`, '"Done by" goes after a moment', 8000);

        // The route fails (Chat 503): kept in this browser, the notice stays for the others.
        push(notice('hn_7_e', 'one more'));
        await until(owner, `!!document.querySelector('.dash-help-notice[data-notice-id="hn_7_e"]')`, 'a new one shows');
        await until(mod, `!!document.querySelector('.dash-help-notice[data-notice-id="hn_7_e"]')`, 'for both');
        fail503 = 1;
        await press(owner, 'hn_7_e');
        await until(owner, `(localStorage.getItem('ov-help-done:7') || '').includes('hn_7_e')`, 'a failed call: kept in this browser');
        assert.ok(!(await has(owner, 'hn_7_e')) && await has(mod, 'hn_7_e'), 'gone here, still open for the moderator');
        assert.deepStrictEqual(await said(owner), [], 'no "Done by" for a failed call');

        // Done by the moderator: the owner sees their name.
        await press(mod, 'hn_7_b');
        await until(owner, `[...document.querySelectorAll('.dash-help-done')].some((x) => x.textContent.trim() === 'Done by user9')`, 'the owner sees the moderator did it');
        assert.ok(!(await has(owner, 'hn_7_b')), 'gone from the owner\'s dashboard');
        assert.deepStrictEqual(mod.state.errors, [], 'nothing is logged as an error');
        await mod.close();

        // 4. A removed moderator: the next read is 403, the room's notices go, and its frames show nothing more.
        push(notice('hn_7_c', 'still here?'));
        const gone = await openAs(11);
        await until(gone, `!!document.querySelector('.dash-help-notice[data-notice-id="hn_7_c"]')`, 'the moderator sees it');
        mods.delete(11);
        drop(11);
        await h.eventually(() => assert.ok(joined(11), 'the socket is back'), { timeout: 8000 });
        await until(gone, `!document.querySelector('.dash-help-notice')`, 'a removed moderator: the room\'s notices go');
        push(notice('hn_7_d', 'a frame of the room they no longer moderate'));
        await until(owner, `!!document.querySelector('.dash-help-notice[data-notice-id="hn_7_d"]')`, 'the owner has it');
        await new Promise((r) => setTimeout(r, 300));
        assert.ok(!(await has(gone, 'hn_7_d')), 'the removed moderator sees nothing more');
        await gone.close();
        // Removed while the dashboard showed it: Done answers 403, and the room's notices go.
        mods.add(11);
        const late = await openAs(11);
        await until(late, `!!document.querySelector('.dash-help-notice[data-notice-id="hn_7_d"]')`, 'a moderator again');
        mods.delete(11);
        await press(late, 'hn_7_d');
        await until(late, `!document.querySelector('.dash-help-notice')`, 'Done answered 403: the room\'s notices go');
        assert.ok(!(await late.evaluate(`localStorage.getItem('ov-help-done:11') || ''`)).includes('hn_7_d'), 'nothing kept for a room they left');
        assert.ok(await has(owner, 'hn_7_d'), 'still open for the owner');
        // Made a moderator again (or the 403 has passed): the next time the dashboard opens, the room is read again,
        // in the same tab, without a reload.
        mods.add(11);
        await late.evaluate(`document.dispatchEvent(new CustomEvent('ov:page', { detail: { page: 'home' } })); navigate('/dashboard'); 1`);
        await until(late, `!!document.querySelector('.dash-help-notice[data-notice-id="hn_7_d"]')`, 'a moderator again: the room\'s notices show again on the next open');
        mods.delete(11);
        await late.close();
        await owner.close();
        console.log('dashboard-help-notices-staff-chrome: "NightOwl on Twitch" and where to answer; Done here only without Chat\'s route; with it, gone for the owner and the moderator with "Done by NAME"; a removed moderator sees nothing; 390/1280 light/dark');
    } finally {
        await browser.close().catch(() => {});
        for (const ws of sockets) ws.terminate();
        server.close();
    }
})().catch((e) => { console.error(e); process.exit(1); });
