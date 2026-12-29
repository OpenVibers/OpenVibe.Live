'use strict';
// Real digest controls keep equal, centred registry glyph cells in Chrome at both widths and themes.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const harness = require('openvibe-shared/browser-harness');
assert(harness.findChrome(), 'real Chrome is required for the digest icon gate');
const { render } = require('../server/home/digest');

const ROOT = path.join(__dirname, '..');
async function pseudoStates(page, state) {
    await page.send('DOM.enable'); await page.send('CSS.enable');
    const { root } = await page.send('DOM.getDocument');
    const { nodeIds } = await page.send('DOM.querySelectorAll', { nodeId: root.nodeId, selector: '.digest-person-actions a' });
    for (const nodeId of nodeIds) await page.send('CSS.forcePseudoState', { nodeId, forcedPseudoClasses: state === 'focus' ? ['focus', 'focus-visible'] : state ? [state] : [] });
}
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
            for (const state of ['', 'hover', 'focus', 'active']) {
                await pseudoStates(p, state);
                await p.settle({ minMs: 200, maxMs: 400 });
                const cells = await p.evaluate(`([...document.querySelectorAll('.digest-person-actions a')].map((button) => {
                    const glyph = button.querySelector('svg'), b = button.getBoundingClientRect(), g = glyph && glyph.getBoundingClientRect();
                    return { width: b.width, height: b.height, x: g && g.x + g.width / 2 - b.x - b.width / 2,
                        y: g && g.y + g.height / 2 - b.y - b.height / 2, glyphWidth: g && g.width, margin: glyph && getComputedStyle(glyph).marginLeft };
                }))`);
                assert.equal(cells.length, 2, 'Watch and Rundown use registry drawings');
                for (const cell of cells) {
                    assert.equal(cell.width, touch ? 44 : 40, `${w}/${theme}/${state}: shared cell size`);
                    assert.equal(cell.height, cell.width, 'same square targets');
                    assert.equal(cell.glyphWidth, touch ? 26 : 24, 'one glyph size for this kind');
                    assert(Math.abs(cell.x) <= 0.5 && Math.abs(cell.y) <= 0.5, `no local optical nudge: ${JSON.stringify(cell)}`);
                    assert.equal(cell.margin, '0px', 'optical correction belongs to the registry');
                }
            }
            await p.close();
            await ctx.dispose();
        }
        console.log('home-digest-controls-stay-centred-chrome: Watch and Rundown keep centred, equal registry cells across hover/focus/press at 390/1280 dark/light');
    } finally {
        await browser.close().catch(() => {});
        server.close();
        sink.close();
    }
})().catch((e) => { console.error(e); process.exit(1); });
