'use strict';
/**
 * Live#1638 review round 2: the L2 targets measured in real Chrome, not as CSS strings —
 *  - at 390 px with the DVR LIVE button showing, the viewer-count button keeps a >=44 px box
 *    and the fullscreen button stays inside the player bar (time/uptime give way first);
 *  - every button in the real chat tools rows (channel sidebar, offline/pop-out rows and the
 *    classic Broadcast chat row) measures >=44x44 at 390 and 1280, in both themes;
 *  - the search page's short "All" filter pill measures >=44x44.
 * Markup is lifted from the real fragments (channel.html player bar + chat rows,
 * broadcast.html chat row, search.html filter pills); the stylesheets are the real files.
 *
 *   node test/live-polish-targets-chrome.test.js
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const h = require('openvibe-shared/browser-harness');

if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) {
    console.log('live-polish-targets-chrome: skipped (no Chrome)');
    process.exit(0);
}
const root = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

// The player bar, exactly as shipped (same slice player-controls-fit.test.js uses).
const channelFrag = read('public/fragments/channel.html');
const barHtml = channelFrag.slice(channelFrag.indexOf('<div class="video-controls">'), channelFrag.indexOf('<!-- Stream stats overlay'));

// Every <div class="chat-tools-row"> block (indent-matched close) from channel + broadcast.
function extractRows(html, cls) {
    const out = [];
    let from = 0;
    for (;;) {
        const i = html.indexOf(`<div class="${cls}"`, from);
        if (i < 0) break;
        const lineStart = html.lastIndexOf('\n', i) + 1;
        const indent = html.slice(lineStart, i).match(/^\s*/)[0];
        const close = `\n${indent}</div>`;
        const end = html.indexOf(close, i);
        assert.ok(end > i, `row block closes (${cls})`);
        out.push(html.slice(i, end + close.length));
        from = end + close.length;
    }
    return out;
}
const rows = [
    ...extractRows(channelFrag, 'chat-tools-row'),
    ...extractRows(read('public/fragments/broadcast.html'), 'chat-tools-row'),
    ...extractRows(channelFrag, 'pc-tools-row'),
    ...extractRows(read('public/popout-chat.html'), 'chat-tools-row'),
];
assert.ok(rows.length >= 3, `chat rows extracted (got ${rows.length})`);
const searchFrag = read('public/fragments/search.html');
const lsTypes = extractRows(searchFrag, 'ls-types');
assert.ok(lsTypes.length === 1, 'search filter row extracted');

const page = '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Polish targets</title>'
    + '<link rel="stylesheet" href="/css/style.css">'
    + '<link rel="stylesheet" href="/css/features/channel.css">'
    + '<link rel="stylesheet" href="/css/features/search.css">'
    // The real channel page context: full-bleed video column, body margin 0, and the
    // server-drawn eye glyph is 12px inside the viewer badge (the <i> here is empty).
    + '<style>body{margin:0}#barwrap{width:100%}.viewer-badge i{display:inline-block;width:12px}</style></head><body>'
    + `<div id="page-channel"><div id="barwrap">${barHtml}</div></div>`
    + rows.map((r, i) => `<div data-row="${i}"><div class="chat-input-area">${r}</div></div>`).join('')
    + '<div class="chat-input-area" id="empty-row-wrap"><div class="chat-tools-row"></div></div>'
    + `<div class="ls-wrap">${lsTypes[0]}</div>`
    + '</body></html>';
const files = {
    '/css/style.css': 'public/css/style.css',
    '/css/features/channel.css': 'public/css/features/channel.css',
    '/css/features/search.css': 'public/css/features/search.css',
};
const server = http.createServer((req, res) => {
    const u = req.url.split('?')[0];
    if (u === '/') { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); return res.end(page); }
    if (u === '/favicon.ico') { res.writeHead(204); return res.end(); }
    if (files[u]) {
        res.writeHead(200, { 'content-type': 'text/css', 'cache-control': 'no-store' });
        return fs.createReadStream(path.join(root, files[u])).pipe(res);
    }
    res.writeHead(404); res.end();
});

const MEASURE = `(() => {
    const box = (el) => { const r = el.getBoundingClientRect(); return { w: Math.round(r.width * 10) / 10, h: Math.round(r.height * 10) / 10, left: r.left, right: r.right }; };
    const bar = document.querySelector('.video-controls');
    const badge = bar && bar.querySelector('.viewer-badge');
    const fsBtn = document.getElementById('btn-fullscreen');
    const rows = [...document.querySelectorAll('[data-row] .chat-tools-row')].map((row) =>
        [...row.querySelectorAll(':scope > button')].filter((b) => b.getClientRects().length)
            .map((b) => ({ cls: b.className, title: b.title || '', ...box(b) })));
    const pills = [...document.querySelectorAll('.ls-type')].filter((b) => b.getClientRects().length)
        .map((b) => ({ text: b.textContent.trim(), ...box(b) }));
    return {
        bar: bar ? box(bar) : null,
        badge: badge ? box(badge) : null,
        badgeVisible: !!(badge && badge.getClientRects().length),
        fullscreen: fsBtn ? box(fsBtn) : null,
        rows, pills,
        emptyRowH: (() => { const el = document.querySelector('#empty-row-wrap .chat-tools-row'); return el ? el.getBoundingClientRect().height : 0; })(),
        fullRowH: (() => { const el = document.querySelector('[data-row] .chat-tools-row'); return el ? el.getBoundingClientRect().height : 0; })(),
    };
})()`;

(async () => {
    await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
    const base = `http://127.0.0.1:${server.address().port}`;
    const browser = await h.launch({ tmpDir: fs.mkdtempSync(path.join(os.tmpdir(), 'ov-polish-targets-')) });
    try {
        for (const width of [390, 1280]) {
            for (const theme of ['dark', 'light']) {
                const p = await h.openPage(browser, await browser.newContext(), { width, height: 900 });
                await p.goto(`${base}/`, { maxMs: 8000 });
                await p.evaluate(theme === 'light'
                    ? `document.documentElement.dataset.themeMode = 'light'`
                    : `document.documentElement.removeAttribute('data-theme-mode')`);
                // The review scenario: rewound, so the DVR LIVE button shows in the bar.
                await p.evaluate(`(() => { const d = document.getElementById('dvr-live-btn'); if (d) d.style.display = ''; })()`);
                const m = await p.evaluate(MEASURE);
                const at = `@${width} ${theme}`;
                if (m.badgeVisible) {
                    assert.ok(m.badge.w >= 44 && m.badge.h >= 44, `${at}: viewer button is >=44x44 (got ${m.badge.w}x${m.badge.h})`);
                }
                assert.ok(m.fullscreen && m.bar && m.fullscreen.right <= m.bar.right + 1 && m.fullscreen.left >= m.bar.left - 1,
                    `${at}: fullscreen stays inside the player bar (fs ${JSON.stringify(m.fullscreen)} bar ${JSON.stringify(m.bar)})`);
                for (const [i, row] of m.rows.entries()) {
                    for (const b of row) {
                        assert.ok(b.w >= 44 && b.h >= 44, `${at}: chat row ${i} button "${b.title || b.cls}" is >=44x44 (got ${b.w}x${b.h})`);
                    }
                }
                if (width === 390) {
                    assert.ok(Math.abs(m.fullRowH - m.emptyRowH) <= 0.5, `${at}: tools row keeps its reserved height with controls (empty ${m.emptyRowH}, full ${m.fullRowH})`);
                    assert.ok(m.emptyRowH >= 48, `${at}: reserved tools row is 48px incl padding (got ${m.emptyRowH})`);
                    // Rewound with the bot toggle on the video: every control reachable together.
                    for (const [viewers, ai] of [['1', 0], ['17', 3]]) {
                        await p.evaluate(`(() => {
                            const d = document.getElementById('dvr-live-btn'); if (d) d.style.display = '';
                            const bot = document.getElementById('ch-bot-mode-inline'); if (bot) bot.hidden = false;
                            const t = document.getElementById('dvr-time-display'); if (t) { t.hidden = false; t.style.display = ''; t.textContent = '-12:34'; }
                            const v = document.getElementById('vc-viewers'); if (v) v.textContent = '${viewers}';
                            const a = document.getElementById('vc-ai'); if (a) { a.hidden = ${ai} === 0; a.textContent = ${ai} > 0 ? '· ${ai} AI' : ''; }
                        })()`);
                        const b = await p.evaluate(MEASURE);
                        const over = b.fullscreen.right - b.bar.right;
                        assert.ok(over <= 1, `${at}: rewound DVR + bot, ${viewers} viewers${ai ? ` + ${ai} AI` : ''}: fullscreen inside the bar (overflow ${Math.round(over * 10) / 10}px, badge ${b.badgeVisible ? `${b.badge.w}x${b.badge.h}` : 'hidden'})`);
                    }
                    await p.evaluate(`(() => { const d = document.getElementById('dvr-live-btn'); if (d) d.style.display = 'none'; })()`);
                }
                const all = m.pills.find((x) => x.text === 'All');
                assert.ok(all && all.w >= 44 && all.h >= 44, `${at}: search All pill is >=44x44 (got ${all && `${all.w}x${all.h}`})`);
                await p.close();
                console.log(`live-polish-targets-chrome ${at}: badge ${m.badgeVisible ? `${m.badge.w}x${m.badge.h}` : 'hidden'}, rows ${m.rows.map((r) => r.length).join('+')} buttons, All ${all.w}x${all.h}`);
            }
        }
        console.log('live-polish-targets-chrome: rendered targets >=44px at 390/1280 in both themes; fullscreen stays on the bar');
    } finally {
        await browser.close().catch(() => {});
        server.close();
    }
})().catch((err) => { console.error(err); process.exit(1); });
