'use strict';
/**
 * "Your stream may need the 18+ mark" in real Chrome (public/js/live-picture-note.js), with the real stylesheets and the
 * real top of the studio (.broadcast-main) and of the dashboard (.container), against a fake Live:
 *   - the owner sees the quiet row at the top of both, at 390 and 1280 px, dark and light: theme colours, both presses
 *     at least 44 px, no sideways scroll; a picture of each is written to $LIVE_NOTE_SHOTS (else a temporary folder);
 *   - a real click on It is fine / Mark it 18+ sends that answer for that stream and the row goes; a 409 (answered in
 *     another tab) removes it too;
 *   - the switch off: one question, no row, and no more questions; signed out: no question; inside a frame (an overlay
 *     or a captured page): no question.
 *
 *   node test/live-picture-note-chrome.test.js
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const c = require('./helpers/chrome');
const { gotoReady } = require('./helpers/chrome-ready');
const themes = require('openvibe-shared/builtin-themes');

c.needChrome('live-picture-note-chrome');
const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
const FILES = {
    '/js/live-picture-note.js': ['application/javascript', read('public/js/live-picture-note.js')],
    '/css/style.css': ['text/css', read('public/css/style.css')],
    '/css/broadcast.css': ['text/css', read('public/css/broadcast.css')],
    '/css/features/broadcast.css': ['text/css', read('public/css/features/broadcast.css')],
    '/css/features/dashboard.css': ['text/css', read('public/css/features/dashboard.css')],
};
const vars = (slug) => {
    const t = themes.BUILTIN_THEMES.find((x) => x.slug === slug);
    const all = { ...t.variables, ...themes.deriveTokens(t.variables, t.mode) };
    return { mode: t.mode, css: Object.entries(all).map(([k, v]) => `${k}:${v}`).join(';') };
};
const PAGE = {
    dashboard: '<section id="page-dashboard" class="page active"><div class="container"><div class="section-header"><h2>Streamer Dashboard</h2></div><p>Home</p></div></section>',
    broadcast: '<section id="page-broadcast" class="page active"><div class="broadcast-layout"><div class="broadcast-main"><div id="bc-stream-manager"><h1>Go Live</h1></div></div></div></section>',
};
function fixture(q) {
    const t = vars(q.get('theme') === 'light' ? 'daylight' : 'vibe');
    const user = Number(q.get('user') || 0);
    return `<!doctype html><html data-theme-mode="${t.mode}"><head><meta name="viewport" content="width=device-width,initial-scale=1">
<link rel="stylesheet" href="/css/style.css"><link rel="stylesheet" href="/css/features/${q.get('page')}.css"><link rel="stylesheet" href="/css/broadcast.css">
<style>:root{${t.css};--navbar-h:56px;color-scheme:${t.mode}}</style></head><body class="${t.mode === 'light' ? 'theme-light' : ''}">${PAGE[q.get('page')]}
<script>let currentUser = ${user ? JSON.stringify({ id: user, username: 'lpn_owner' }) : 'null'}; window.__toasts = [];
async function api(p, opts = {}) { const r = await fetch('/api' + p, { method: opts.method || 'GET', headers: { 'Content-Type': 'application/json' }, body: opts.body ? JSON.stringify(opts.body) : undefined });
  const d = await r.json().catch(() => ({})); if (!r.ok) throw { status: r.status, message: d.error }; return d; }
function toast(m, t) { window.__toasts.push([m, t]); }</script><script src="/js/live-picture-note.js"></script></body></html>`;
}

const hits = [];
let reply = { on: true, notes: [{ stream_id: 7, title: 'Night walk' }] };
let answerStatus = 200;
const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname === '/') { res.writeHead(200, { 'Content-Type': 'text/html' }); res.end(fixture(url.searchParams)); return; }
    if (url.pathname === '/framed') { res.writeHead(200, { 'Content-Type': 'text/html' }); res.end(`<!doctype html><iframe src="/?${url.searchParams}" width="600" height="400"></iframe>`); return; }
    if (FILES[url.pathname]) { res.writeHead(200, { 'Content-Type': FILES[url.pathname][0] }); res.end(FILES[url.pathname][1]); return; }
    if (url.pathname.startsWith('/api/live-pictures/note')) {
        const chunks = [];
        for await (const ch of req) chunks.push(ch);
        hits.push({ method: req.method, path: url.pathname, body: chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : null });
        const [status, body] = req.method === 'GET' ? [200, reply] : [answerStatus, answerStatus === 200 ? { answer: 'x' } : { error: 'This note is answered already' }];
        res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); return;
    }
    res.writeHead(404); res.end();
});
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
    const shots = process.env.LIVE_NOTE_SHOTS || fs.mkdtempSync(path.join(os.tmpdir(), 'live-picture-note-shots-'));
    fs.mkdirSync(shots, { recursive: true });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    const b = await c.start();
    try {
        const context = await b.newContext();
        const open = async (width, query) => {
            const p = await require('openvibe-shared/browser-harness').openPage(b, context, { width, height: 800 });
            await gotoReady(p, `${base}/?${new URLSearchParams(query)}`);
            return p;
        };

        // ── The owner sees it at the top of both pages, at both widths, in both themes ──
        for (const page of ['broadcast', 'dashboard']) {
            for (const width of [390, 1280]) {
                for (const theme of ['dark', 'light']) {
                    const p = await open(width, { page, theme, user: 51 });
                    await c.until(p, "!!document.querySelector('.ov-pnote button')");
                    const m = await c.run(p, () => {
                        const row = document.querySelector('.ov-pnote');
                        const css = getComputedStyle(row);
                        const probe = document.createElement('i');
                        probe.style.cssText = 'background:var(--bg-card);color:var(--text-primary)';
                        document.body.append(probe);
                        const want = getComputedStyle(probe);
                        const buttons = [...row.querySelectorAll('button')].map((x) => { const r = x.getBoundingClientRect(); return { t: x.textContent, w: r.width, h: r.height, right: r.right }; });
                        const top = row.parentElement.firstElementChild === row;
                        return { text: row.textContent, bg: css.backgroundColor, color: css.color, wantBg: want.backgroundColor, wantColor: want.color,
                            buttons, top, rows: document.querySelectorAll('.ov-pnote').length, sideways: document.documentElement.scrollWidth > innerWidth,
                            right: row.getBoundingClientRect().right, vw: innerWidth, parent: row.parentElement.className };
                    });
                    const where = `${page} ${width} ${theme}`;
                    assert.match(m.text, /^Your stream may need the 18\+ mark"Night walk": a picture of it may show nudity\. Only you see this\./, where);
                    assert.deepEqual(m.buttons.map((x) => x.t), ['Mark it 18+', 'It is fine'], where);
                    assert.ok(m.buttons.every((x) => x.h >= 44 && x.w >= 44 && x.right <= m.vw), `${where}: 44 px targets inside the screen ${JSON.stringify(m.buttons)}`);
                    assert.ok(!m.sideways && m.right <= m.vw, `${where}: no sideways scroll`);
                    assert.ok(m.top && m.rows === 1, `${where}: one row, at the top of ${m.parent}`);
                    assert.equal(m.parent, page === 'broadcast' ? 'broadcast-main' : 'container', where);
                    assert.deepEqual([m.bg, m.color], [m.wantBg, m.wantColor], `${where}: theme colours`);
                    await c.screenshot(p, path.join(shots, `picture-note-${page}-${width}-${theme}.png`));
                    assert.deepEqual(c.thrown(p), [], where);
                    await p.close();
                }
            }
        }
        c.say(`live-picture-note-chrome: pictures in ${shots}`);

        // ── A real click answers for that stream, and the row goes ──
        for (const [label, answer] of [['It is fine', 'fine'], ['Mark it 18+', 'mark']]) {
            hits.length = 0;
            const p = await open(390, { page: 'broadcast', theme: 'dark', user: 51 });
            await c.click(p, `.ov-pnote button[data-answer="${answer}"]`);
            await c.until(p, "!document.querySelector('.ov-pnote')", { why: `${label} removes the row` });
            assert.deepEqual(hits.filter((h) => h.method === 'POST'), [{ method: 'POST', path: '/api/live-pictures/note/7', body: { answer } }], label);
            assert.equal((await c.run(p, () => window.__toasts))[0][1], 'success');
            await p.close();
        }
        answerStatus = 409;
        {
            const p = await open(1280, { page: 'dashboard', theme: 'light', user: 51 });
            await c.click(p, '.ov-pnote button[data-answer="fine"]');
            await c.until(p, "!document.querySelector('.ov-pnote')", { why: 'answered in another tab: the row goes' });
            await p.close();
        }

        // ── Off, signed out, in a frame: nothing ──
        reply = { on: false, notes: [] };
        hits.length = 0;
        {
            const p = await open(390, { page: 'dashboard', theme: 'dark', user: 51 });
            await c.until(p, 'document.readyState === "complete"');
            await sleep(300);
            await c.run(p, () => { document.dispatchEvent(new Event('visibilitychange')); });
            await sleep(300);
            assert.equal(await c.run(p, () => document.querySelectorAll('.ov-pnote').length), 0, 'off: no row');
            assert.equal(hits.length, 1, 'off: asked once, then quiet');
            await p.close();
        }
        reply = { on: true, notes: [{ stream_id: 7, title: '' }] };
        hits.length = 0;
        {
            const p = await open(390, { page: 'broadcast', theme: 'dark', user: 0 });
            await sleep(500);
            assert.equal(hits.length, 0, 'signed out: no question');
            await p.close();
            const f = await require('openvibe-shared/browser-harness').openPage(b, context, { width: 1280, height: 800 });
            await f.send('Page.navigate', { url: `${base}/framed?page=broadcast&theme=dark&user=51` });
            await sleep(1200);
            assert.equal(hits.length, 0, 'inside a frame: no question, no row');
            await f.close();
        }
        c.say('live-picture-note-chrome: all passed');
    } finally {
        await b.close();
        server.close();
    }
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
