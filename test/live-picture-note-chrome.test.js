'use strict';
/**
 * "Your stream may need the 18+ mark" in real Chrome (public/js/live-picture-note.js), with the real stylesheets and the
 * real top of the dashboard (.container), against a fake Live:
 *   - the owner sees it as a card in the place of the help notices: right under them when they are there, at the very
 *     top when they are not, in their look, at 390 and 1280 px, dark and light: theme colours, both presses at least
 *     44 px, no sideways scroll; a picture of each is written to $LIVE_NOTE_SHOTS (else a temporary folder);
 *   - a real click on It is fine / Mark it 18+ sends that answer for that stream and the row goes; a 409 (answered in
 *     another tab) removes it too, and the empty place is hidden;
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
    '/css/features/dashboard.css': ['text/css', read('public/css/features/dashboard.css')],
};
const vars = (slug) => {
    const t = themes.BUILTIN_THEMES.find((x) => x.slug === slug);
    const all = { ...t.variables, ...themes.deriveTokens(t.variables, t.mode) };
    return { mode: t.mode, css: Object.entries(all).map(([k, v]) => `${k}:${v}`).join(';') };
};
// The help notices' box as dashboard-help-notices.js leaves it (?help=1: one open notice), else none.
const HELP = '<div id="dash-help-notices" class="dash-help-notices" role="region" aria-label="Somebody may need help"><article class="dash-help-notice"><p class="dash-help-head"><strong>Sam may need help</strong></p><p class="dash-help-line">help</p></article></div>';
const PAGE = (help) => `<section id="page-dashboard" class="page active"><div class="container">${help ? HELP : ''}<div class="section-header"><h2>Streamer Dashboard</h2></div><p>Home</p></div></section>`;
function fixture(q) {
    const t = vars(q.get('theme') === 'light' ? 'daylight' : 'vibe');
    const user = Number(q.get('user') || 0);
    return `<!doctype html><html data-theme-mode="${t.mode}"><head><meta name="viewport" content="width=device-width,initial-scale=1">
<link rel="stylesheet" href="/css/style.css"><link rel="stylesheet" href="/css/features/dashboard.css">
<style>:root{${t.css};--navbar-h:56px;color-scheme:${t.mode}}</style></head><body class="${t.mode === 'light' ? 'theme-light' : ''}">${PAGE(q.get('help') === '1')}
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

        // ── The owner sees it in the help notices' place, at both widths, in both themes ──
        for (const help of [true, false]) {
            for (const width of [390, 1280]) {
                for (const theme of ['dark', 'light']) {
                    const p = await open(width, { theme, user: 51, help: help ? 1 : 0 });
                    await c.until(p, "!!document.querySelector('.dash-picture-note button')");
                    const m = await c.run(p, () => {
                        const card = document.querySelector('.dash-picture-note');
                        const box = card.parentElement;
                        const css = getComputedStyle(card);
                        const like = getComputedStyle(document.querySelector('#dash-help-notices .dash-help-notice') || card);
                        const probe = document.createElement('i');
                        probe.style.cssText = 'color:var(--text-primary)';
                        document.body.append(probe);
                        const buttons = [...card.querySelectorAll('button')].map((x) => { const r = x.getBoundingClientRect(); return { t: x.textContent, w: r.width, h: r.height, right: r.right }; });
                        const top = box.parentElement;
                        return { text: card.textContent, bg: css.backgroundColor, likeBg: like.backgroundColor, color: css.color, wantColor: getComputedStyle(probe).color,
                            buttons, box: box.id, region: box.getAttribute('role'), hidden: box.hidden, first: top.firstElementChild.id, second: top.children[1] && top.children[1].id,
                            top: top.className, cards: document.querySelectorAll('.dash-picture-note').length, rows: document.querySelectorAll('.ov-pnote').length,
                            sideways: document.documentElement.scrollWidth > innerWidth, right: card.getBoundingClientRect().right, vw: innerWidth };
                    });
                    const where = `${help ? 'with' : 'without'} help notices ${width} ${theme}`;
                    assert.equal(m.text, 'Your stream may need the 18+ mark"Night walk": a picture of it may show nudity. Only you see this.Mark it 18+It is fine', where);
                    assert.deepEqual(m.buttons.map((x) => x.t), ['Mark it 18+', 'It is fine'], where);
                    assert.ok(m.buttons.every((x) => x.h >= 44 && x.w >= 44 && x.right <= m.vw), `${where}: 44 px targets inside the screen ${JSON.stringify(m.buttons)}`);
                    assert.ok(!m.sideways && m.right <= m.vw, `${where}: no sideways scroll`);
                    assert.deepEqual([m.top, m.box, m.region, m.hidden, m.cards, m.rows], ['container', 'dash-picture-notes', 'region', false, 1, 0], `${where}: one card, no row of its own`);
                    assert.deepEqual(help ? [m.first, m.second] : [m.first], help ? ['dash-help-notices', 'dash-picture-notes'] : ['dash-picture-notes'], `${where}: right under the help notices, else at the top`);
                    assert.equal(m.bg, m.likeBg, `${where}: in the help notices' look`);
                    assert.equal(m.color, m.wantColor, `${where}: theme colours`);
                    await c.screenshot(p, path.join(shots, `picture-note-dashboard-${help ? 'help-' : ''}${width}-${theme}.png`));
                    assert.deepEqual(c.thrown(p), [], where);
                    await p.close();
                }
            }
        }
        {
            // The help notices' script puts its box back at the very top (render): the card stays right under it.
            const p = await open(390, { theme: 'dark', user: 51 });
            await c.until(p, "!!document.querySelector('.dash-picture-note')");
            const order = await c.run(p, () => {
                const top = document.querySelector('#page-dashboard .container');
                const box = document.createElement('div');
                box.id = 'dash-help-notices';
                top.prepend(box);
                window.LivePictureNote.look();
                return new Promise((r) => setTimeout(() => r([...top.children].slice(0, 2).map((x) => x.id)), 300));
            });
            assert.deepEqual(order, ['dash-help-notices', 'dash-picture-notes'], 'help notices first, then the card');
            await p.close();
        }
        c.say(`live-picture-note-chrome: pictures in ${shots}`);

        // ── A real click answers for that stream, and the row goes ──
        for (const [label, answer] of [['It is fine', 'fine'], ['Mark it 18+', 'mark']]) {
            hits.length = 0;
            const p = await open(390, { theme: 'dark', user: 51 });
            await c.click(p, `.dash-picture-note button[data-answer="${answer}"]`);
            await c.until(p, "!document.querySelector('.dash-picture-note') && document.getElementById('dash-picture-notes').hidden", { why: `${label} removes the card` });
            assert.deepEqual(hits.filter((h) => h.method === 'POST'), [{ method: 'POST', path: '/api/live-pictures/note/7', body: { answer } }], label);
            assert.equal((await c.run(p, () => window.__toasts))[0][1], 'success');
            await p.close();
        }
        answerStatus = 409;
        {
            const p = await open(1280, { theme: 'light', user: 51, help: 1 });
            await c.click(p, '.dash-picture-note button[data-answer="fine"]');
            await c.until(p, "!document.querySelector('.dash-picture-note')", { why: 'answered in another tab: the card goes' });
            assert.equal(await c.run(p, () => document.querySelectorAll('#dash-help-notices .dash-help-notice').length), 1, 'the help notice stays');
            await p.close();
        }

        // ── Off, signed out, in a frame: nothing ──
        reply = { on: false, notes: [] };
        hits.length = 0;
        {
            const p = await open(390, { theme: 'dark', user: 51 });
            await c.until(p, 'document.readyState === "complete"');
            await sleep(300);
            await c.run(p, () => { document.dispatchEvent(new Event('visibilitychange')); });
            await sleep(300);
            assert.equal(await c.run(p, () => document.querySelectorAll('.dash-picture-note').length), 0, 'off: no card');
            assert.equal(hits.length, 1, 'off: asked once, then quiet');
            await p.close();
        }
        reply = { on: true, notes: [{ stream_id: 7, title: '' }] };
        hits.length = 0;
        {
            const p = await open(390, { theme: 'dark', user: 0 });
            await sleep(500);
            assert.equal(hits.length, 0, 'signed out: no question');
            await p.close();
            const f = await require('openvibe-shared/browser-harness').openPage(b, context, { width: 1280, height: 800 });
            await f.send('Page.navigate', { url: `${base}/framed?theme=dark&user=51` });
            await sleep(1200);
            assert.equal(hits.length, 0, 'inside a frame: no question, no card');
            await f.close();
        }
        c.say('live-picture-note-chrome: all passed');
    } finally {
        await b.close();
        server.close();
    }
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
