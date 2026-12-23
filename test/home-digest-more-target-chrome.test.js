'use strict';
// "Since you were here" (server/home/digest.js) with Live's real CSS in real Chrome: on a touch phone the "+N more" link
// under a streamer's take cards is a 44 px target (it was a 30 px strip: the touch rule came before the base rule that
// overrode it), and the row stays inside the screen at 390 and 1280, dark and light.
//   node test/home-digest-more-target-chrome.test.js
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const harness = require('openvibe-shared/browser-harness');
if (process.env.OV_SKIP_BROWSER === '1' || !harness.findChrome()) { console.log('home-digest-more-target-chrome: skipped (no Chrome)'); process.exit(0); }
const { render } = require('../server/home/digest');

const ROOT = path.join(__dirname, '..');
const ago = (m) => new Date(Date.now() - m * 60000).toISOString();
const take = (id, topic, headline, said) => ({ id, stream_id: 88, topic, kind: 'tech', headline, quote: headline, text: headline, said_at: ago(said), username: 'alex', display_name: 'Alex' });
const html = render({
    since: ago(360), stats: { streams: 1, takes: 5, new_follows: 0, chat_lines: 0, new_members: 0 }, changes: {},
    newPeople: [], liveNow: [],
    streamed: [{ username: 'alex', display_name: 'Alex', sessions: 1, hours: 1, peak_viewers: 12, watch_url: '/vod/1', last_title: 'Building keyboards' }],
    topics: [take(11, 'Shrimp farming', 'Warm water is the whole trick', 10), take(12, 'Desk lighting', 'Soft light behind the monitor', 20),
        take(13, 'Night streams', 'The quiet hours are the best', 30), take(14, 'Budget keyboards', 'A good switch beats a brand', 40),
        take(15, 'Cables', 'Label both ends', 50)],
});
assert.ok(/class="digest-take-more" href="\/rundown">\+2 more/.test(html), 'five takes: three cards and +2 more');

const page = (theme) => `<!doctype html><html lang="en" data-theme-mode="${theme}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<link rel="stylesheet" href="/css/style.css"><link rel="stylesheet" href="/css/features/home.css"><title>Digest</title>
${theme === 'light' ? '<style>:root{--bg-primary:#f6f7fb;--bg-card:#fff;--text-primary:#14161c;--text-secondary:#4a5060;color-scheme:light}</style>' : ''}</head>
<body><main id="page-home"><div class="home-digest" id="home-digest">${html}</div></main></body></html>`;

const server = http.createServer((req, res) => {
    const u = req.url.split('?')[0];
    if (u.startsWith('/page-')) { res.writeHead(200, { 'content-type': 'text/html' }); return res.end(page(u.slice(6))); }
    const f = path.join(ROOT, 'public', u);
    if (f.startsWith(path.join(ROOT, 'public') + path.sep) && u.endsWith('.css') && fs.existsSync(f)) {
        res.writeHead(200, { 'content-type': 'text/css' }); return res.end(fs.readFileSync(f));
    }
    res.writeHead(404); res.end();
});
const sink = http.createServer((_req, res) => { res.writeHead(404); res.end(); });
sink.on('connect', (_req, socket) => socket.destroy());
const listen = (s) => new Promise((resolve) => s.listen(0, '127.0.0.1', resolve));

(async () => {
    await Promise.all([listen(server), listen(sink)]);
    const base = `http://127.0.0.1:${server.address().port}`;
    const browser = await harness.launch({ args: ['--proxy-server=http://127.0.0.1:' + sink.address().port] });
    try {
        for (const [w, theme, touch] of [[390, 'dark', true], [390, 'light', true], [1280, 'dark', false], [1280, 'light', false]]) {
            const ctx = await browser.newContext();
            const p = await harness.openPage(browser, ctx, { width: w, height: 900 });
            if (touch) await p.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
            await p.goto(`${base}/page-${theme}`, { maxMs: 8000 });
            const m = JSON.parse(await p.evaluate(`JSON.stringify((() => {
                const more = document.querySelector('.digest-take-more').getBoundingClientRect();
                const row = document.querySelector('.digest-who').getBoundingClientRect();
                return { coarse: matchMedia('(pointer: coarse)').matches, h: more.height, w: more.width, right: Math.max(more.right, row.right),
                    sw: document.documentElement.scrollWidth, sr: document.querySelector('.digest-take-more .sr-only').getBoundingClientRect().width };
            })())`));
            assert.equal(m.coarse, touch, `${w}/${theme}: pointer is ${touch ? 'coarse' : 'fine'}`);
            assert.ok(m.sr <= 1, `${w}/${theme}: " takes" is for screen readers only (${m.sr} px wide)`);
            if (touch) assert.ok(m.h >= 44 - 0.5 && m.w >= 44 - 0.5, `${w}/${theme}: "+2 more" is a 44 px target on touch (${m.w}x${m.h})`);
            assert.ok(m.sw <= w, `${w}/${theme}: no sideways scroll (${m.sw})`);
            assert.ok(m.right <= w + 0.5, `${w}/${theme}: the row and its link inside the screen (${m.right})`);
            await p.close();
            await ctx.dispose();
        }
        console.log('home-digest-more-target-chrome: "+N more" is 44 px on touch at 390, inside the screen at 390 and 1280, dark and light');
    } finally {
        await browser.close().catch(() => {});
        server.close();
        sink.close();
    }
})().catch((e) => { console.error(e); process.exit(1); });
