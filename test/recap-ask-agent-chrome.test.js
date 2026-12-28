'use strict';
// The after-show report (/recap/:id, Live's article page) carries one Ask your agent chip beside Share (plan card 122).
// In a real headless Chrome at 390 and 1280 px, dark and light, Live's own recap.js draws the report with the installed
// openvibe-shared kit, navbar, Dock and menu; only the report's JSON and the Frame are fixtures:
//   • exactly one chip, the shared kit's, in the share row, 44 px tall, the headline escaped, nothing wider than the page;
//   • the reader picks Codes in the menu's Vibe and closes the menu; the report's chip (pressed twice) opens Vibe with the
//     report's words in the box once and nothing is sent; Codes is still the choice;
//   • the reader sends, and the Frame's POST /runs names Codes and carries the report's words.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const h = require('openvibe-shared/browser-harness');
const shared = require('openvibe-shared/files');
const { localChromeArgs } = require('./helpers/chrome-ready');

if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) {
    console.log('recap-ask-agent-chrome: skipped (no Chrome; set CHROME_BIN)');
    process.exit(0);
}

const pub = (f) => fs.readFileSync(path.join(__dirname, '..', 'public', f), 'utf8');
const app = pub('js/app.js');
// Live's own page helpers that recap.js calls, taken from app.js as they are.
const helpers = ['esc', 'timeAgo', 'videoHref', 'shareButtonHtml'].map((name) => {
    const fn = app.match(new RegExp(`^function ${name}\\([\\s\\S]*?\\n\\}`, 'm'));
    assert.ok(fn, `app.js has ${name}()`);
    return fn[0];
}).join('\n');
const recapFeature = JSON.parse(pub('features.json')).features.recap;
assert.ok(recapFeature, 'features.json has the recap feature');

const HEADLINE = 'Night "streams" <b>Lisbon</b> & co';
const RECAP = {
    recap: {
        ai: true,
        write: { grade: 'A', headline: HEADLINE, summary: 'A long night of travel talk.', tags: ['travel'] },
        stream: { id: 41, title: 'Lisbon at night', started_at: '2026-12-20 20:00:00', duration_seconds: 7200, peak_viewers: 40, category: 'Travel' },
        streamer: { id: 9, username: 'ada', display_name: 'Ada' },
        viewers: { avg: 21, curve: [] },
        chat: { messages: 300, chatters: 25, top: [], busiest_at: null },
        love: { follows: 3, tips: 0, tips_total: 0 },
        clips: [], vod: null, takes: [],
    },
    more: [],
};
const FRAME = { nav: [{ id: 'live', name: 'Live', url: 'https://openvibe.live/', icon: 'live', group: 'play' }], groups: [{ id: 'play', name: 'Play' }], soon: [], footer: {} };
const page = (theme) => `<!doctype html><html lang="en" data-theme="${theme}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Report</title><link rel="icon" href="data:,">
${recapFeature.css.map((c) => `<link rel="stylesheet" href="${c}">`).join('')}
<style>:root{color-scheme:${theme}} body{margin:0;font-family:sans-serif} #recap-root{padding:12px}</style>
<script>
  window.__calls = [];
  const J = (b, ok = true, status = 200) => Promise.resolve({ ok, status, json: async () => b, text: async () => JSON.stringify(b), headers: new Headers({ 'content-type': 'application/json' }) });
  const realFetch = window.fetch;
  window.fetch = (u, o) => {
    const s = String(u); window.__calls.push({ u: s, m: (o && o.method) || 'GET', body: o && o.body });
    if (s.startsWith('https://openvibe.network/api/frame?')) return J(${JSON.stringify(FRAME)});
    if (s === 'https://openvibe.network/api/frame/actor/faces') return J({ agents: [] });
    if (s.startsWith('https://openvibe.network/api/frame/actor')) return J({ id: 'act_1', name: 'Juniper', enabled: true, status: 'idle', now: {}, asks: [] });
    if (s.startsWith('https://openvibe.network/api/frame/runs') && (!o || !o.method || o.method === 'GET')) return J({ runs: [], next: null });
    if (s === 'https://openvibe.network/api/frame/runs') return J({ id: 'run_1', ref: 'actor:tsk_1', status: 'running', title: 'Report' }, true, 201);
    if (s.startsWith('https://')) return J({}, false, 404);
    return realFetch(u, o);
  };
  ${helpers}
  window.currentUser = null;
  window.api = async (p) => { if (p === '/recap/41') return ${JSON.stringify(RECAP)}; throw new Error('not found'); };
  window.handleLinkClick = () => false;
</script>
<script src="/shared/navbar.js" defer></script>
${recapFeature.js.map((j) => `<script src="${j}" defer></script>`).join('')}
</head><body><div id="navbar-mount"></div><main><div id="recap-root"></div></main>
<script>document.addEventListener('DOMContentLoaded', function () { try { localStorage.clear(); sessionStorage.clear(); } catch (e) {} OpenVibeNavbar.init({ service: 'live', user: { id: 'u1', username: 'bo', display_name: 'Bo' }, token: 'tok-1', countViews: false, notifications: false }); loadRecapPage('41'); });</script>
</body></html>`;

const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    const m = /^\/shared\/([A-Za-z0-9._-]+)$/.exec(u.pathname);
    if (m) {
        if (!shared.isBrowserFile(m[1])) { res.writeHead(404); return res.end(); }
        const type = m[1].endsWith('.js') ? 'application/javascript' : m[1].endsWith('.css') ? 'text/css' : 'application/octet-stream';
        res.writeHead(200, { 'content-type': type }); return res.end(fs.readFileSync(shared.path(m[1])));
    }
    if (/^\/(js|css)\/[a-z0-9-]+\.(js|css)$/.test(u.pathname)) {
        res.writeHead(200, { 'content-type': u.pathname.endsWith('.js') ? 'application/javascript' : 'text/css' });
        return res.end(pub(u.pathname.slice(1)));
    }
    if (u.pathname === '/recap/41') { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); return res.end(page(u.searchParams.get('theme') === 'light' ? 'light' : 'dark')); }
    res.writeHead(404); return res.end();
});

(async () => {
    await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
    const base = `http://127.0.0.1:${server.address().port}`;
    const QUESTION = `About the after-show report “${HEADLINE}” on Ada's stream (${base}/recap/41):`;
    const browser = await h.launch({ tmpDir: fs.mkdtempSync(path.join(os.tmpdir(), 'ov-recap-ask-')), args: localChromeArgs });
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    const until = async (p, expr, what, ms = 10000) => { const end = Date.now() + ms; for (;;) { const v = await p.evaluate(expr); if (v) return v; if (Date.now() > end) throw new Error(`timed out: ${what}`); await wait(60); } };
    const posted = (p) => p.evaluate(`window.__calls.filter((c) => c.u === 'https://openvibe.network/api/frame/runs' && c.m === 'POST').map((c) => JSON.parse(c.body || '{}'))`);
    const box = `document.querySelector('.ovs.is-open .ovs-door-host .ovse-compose textarea')`;
    try {
        for (const [width, theme] of [[390, 'dark'], [1280, 'light'], [390, 'light'], [1280, 'dark']]) {
            const p = await h.openPage(browser, await browser.newContext(), { width, height: 844 });
            await p.goto(`${base}/recap/41?theme=${theme}`, { maxMs: 8000 });
            await until(p, `!!document.querySelector('#recap-root .recap-share') && !!(window.OpenVibeDock && window.OpenVibeDock.mountInto)`, 'the report and the Dock');

            // One chip, the kit's, beside Share; the headline is escaped, so it adds no markup.
            const chip = await p.evaluate(`(() => { const all = [...document.querySelectorAll('[data-ov-ask]')].filter((b) => !b.closest('.ovs, #navbar-mount, .openvibe-navbar')); const b = all[0]; return b && { n: all.length, inShare: !!b.closest('.recap-share'), kit: b.classList.contains('ovk-ask'), text: b.getAttribute('data-ov-ask'), label: b.textContent.trim(), h: b.getBoundingClientRect().height, tags: document.querySelectorAll('#recap-root b').length }; })()`);
            assert.ok(chip, `${width} ${theme}: the report has an Ask your agent chip`);
            assert.strictEqual(chip.n, 1, `${width} ${theme}: exactly one chip on the report`);
            assert.ok(chip.inShare && chip.kit, `${width} ${theme}: the shared kit's chip, in the share row`);
            assert.strictEqual(chip.label, 'Ask your agent');
            assert.strictEqual(chip.text.trim(), QUESTION, `${width} ${theme}: the report's headline, whose stream, its address`);
            assert.ok(chip.h >= 44, `${width} ${theme}: a 44 px target (${chip.h})`);
            assert.strictEqual(await p.evaluate(`document.querySelectorAll('#recap-root .recap-headline b').length`), 0, 'the headline stays text');
            assert.strictEqual(await p.evaluate('document.documentElement.scrollWidth'), width, `${width} ${theme}: nothing wider than the page`);

            // The reader picks Codes in the menu's Vibe, then closes the menu.
            await p.evaluate(`(document.getElementById('openvibe-burger') || document.getElementById('openvibe-search-btn')).click(), 1`);
            await until(p, `!!document.querySelector('.ovs.is-open .ovs-input')`, 'the menu opened');
            await p.evaluate(`OpenVibeSearch.door('vibe'), 1`);
            await until(p, `(() => { const b = document.querySelector('.ovs-door-host .ovse-codes .ovse-actor-who'); return !!b && !b.closest('[hidden]'); })()`, "Codes' row in Vibe");
            await p.evaluate(`document.querySelector('.ovs-door-host .ovse-codes .ovse-actor-who').click(), 1`);
            await until(p, `JSON.parse(localStorage.getItem('ov:composer:run') || '{}').agent === 'codes'`, 'Codes kept as the choice');
            await p.evaluate(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })), 1`);
            await until(p, `!document.querySelector('.ovs.is-open')`, 'the menu closed');

            // The report's chip, pressed twice: Vibe opens with the report's words in the box once, unsent, Codes still chosen.
            await p.evaluate(`(() => { const b = document.querySelector('#recap-root [data-ov-ask]'); b.click(); b.click(); return 1; })()`);
            await until(p, `(() => { const t = ${box}; return !!t && t.value.trim() === ${JSON.stringify(QUESTION)}; })()`, "the report's words in Vibe's box");
            await wait(300);
            assert.strictEqual((await posted(p)).length, 0, `${width} ${theme}: the question waits; nothing is sent`);
            assert.strictEqual(await p.evaluate(`JSON.parse(localStorage.getItem('ov:composer:run') || '{}').agent`), 'codes', `${width} ${theme}: Codes is still the choice`);
            assert.ok(await p.evaluate(`document.querySelector('.ovs-door-host .ovse-codes').classList.contains('is-on')`), `${width} ${theme}: Codes' row stays marked`);
            assert.strictEqual(await p.evaluate('document.documentElement.scrollWidth'), width, `${width} ${theme}: nothing wider than the page with Vibe open`);

            // The reader sends: Codes answers, about this report.
            await p.evaluate(`(() => { const t = ${box}; const f = t.closest('form'); if (f && f.requestSubmit) f.requestSubmit(); else t.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })); return 1; })()`);
            await until(p, `window.__calls.some((c) => c.u === 'https://openvibe.network/api/frame/runs' && c.m === 'POST')`, 'the question sent');
            const runs = await posted(p);
            assert.strictEqual(runs.length, 1, `${width} ${theme}: sent once`);
            assert.strictEqual(runs[0].agent, 'codes', `${width} ${theme}: Codes answers the report's question`);
            assert.ok(JSON.stringify(runs[0]).includes(`${base}/recap/41`), `${width} ${theme}: the report's address goes with it`);
        }
        console.log('recap-ask-agent-chrome: the after-show report has one Ask your agent chip; it fills Vibe unsent and keeps the picked agent (390/1280, dark/light)');
    } finally {
        await browser.close().catch(() => {});
        server.close();
    }
})().catch((err) => { console.error(err); process.exit(1); });
