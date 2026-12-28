'use strict';
// The Kick card's live cover in real Chrome (public/js/channel-socials.js, review 12-21), at 390 (touch) and 1280 px in
// dark and light, with the real style.css and channel.css:
//   - a cover that fails to load (an ended stream's frame answers 404 with ?live=1) goes, and LIVE, the title and the
//     viewer count stay on screen, the count on its own line;
//   - the open card asks for its preview again (its own timer, driven here, no sleeps), and while the answer has no
//     cover it keeps LIVE, title and count; once an answer carries a cover that loads, the cover is back, count on it;
//   - no broken image, nothing outside the card, no sideways scroll; the count line is readable in both themes.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const h = require('openvibe-shared/browser-harness');
if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) { console.log('social-live-cover-chrome: skipped (no Chrome)'); process.exit(0); }

const ROOT = path.join(__dirname, '..');
let FRAME = null;   // a 16x9 live frame, made below (the card only needs it to load)
const LINK = { kind: 'kick', url: 'https://kick.com/alex', handle: 'alex', name: 'Kick', icon: 'fa-brands fa-kickstarter-k', color: '#53fc18', auto: true };
const live = (thumbnail) => ({ kind: 'kick', url: LINK.url, items: [], title: 'alex', subtitle: '10 followers', live: { live: true, title: 'Building a castle', viewers: 1234, thumbnail } });

const page = (theme) => `<!doctype html><html lang="en" data-theme="${theme}" data-theme-mode="${theme}" class="${theme === 'light' ? 'theme-light' : ''}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<link rel="stylesheet" href="/css/style.css"><link rel="stylesheet" href="/css/features/channel.css"><title>Links</title>${theme === 'light' ? '<style>:root{--bg-primary:#f6f7fb;--bg-secondary:#eef0f5;--bg-card:#fff;--text-primary:#14161c;--text-secondary:#4a5060;--text-muted:#5f6675;--border:#d9dce4;color-scheme:light}body{background:#f6f7fb!important;color:#14161c}</style>' : ''}</head><body style="padding:16px">
<section id="host" class="ch-socials" style="max-width:720px"></section>
<script>
// The card's recovery timer, held for the test to fire (every other timer runs as usual).
const realSetTimeout = window.setTimeout;
window.__recover = [];
window.setTimeout = function (fn, ms, ...args) {
    if (typeof fn === 'function' && fn.name === 'ovRecoverCover') { __recover.push({ fn, ms }); return 2147483000 + __recover.length; }
    return realSetTimeout.call(window, fn, ms, ...args);
};
window.__fireRecover = () => { const t = __recover.shift(); if (!t) return null; t.fn(); return t.ms; };
</script>
<script src="/js/channel-socials.js"></script>
<script>ChannelSocials.cards(document.getElementById('host'), ${JSON.stringify([LINK])}, 'alex');</script></body></html>`;

let answers = [];
let previewAsks = [];
const server = http.createServer((req, res) => {
    const u = req.url.split('?')[0];
    if (u.startsWith('/page-')) { res.writeHead(200, { 'content-type': 'text/html' }); return res.end(page(u.slice(6))); }
    if (u === '/api/social/preview/alex/0') {
        previewAsks.push(req.headers['cache-control'] || '');
        res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'private, max-age=30' });
        return res.end(JSON.stringify(answers.shift() || live(null)));
    }
    if (u === '/api/thumbnails/stream-7-1.jpg') { res.writeHead(404, { 'content-type': 'application/json' }); return res.end('{"error":"Not live"}'); }
    if (u === '/api/thumbnails/stream-7-2.jpg') { res.writeHead(200, { 'content-type': 'image/jpeg' }); return res.end(FRAME); }
    const f = path.join(ROOT, 'public', u);
    if (f.startsWith(path.join(ROOT, 'public')) && fs.existsSync(f) && fs.statSync(f).isFile()) {
        res.writeHead(200, { 'content-type': f.endsWith('.css') ? 'text/css' : 'text/javascript' }); return res.end(fs.readFileSync(f));
    }
    res.writeHead(404); res.end();
});
const sink = http.createServer((_req, res) => { res.writeHead(404); res.end(); });
sink.on('connect', (_req, socket) => socket.destroy());
const listen = (s) => new Promise((resolve) => s.listen(0, '127.0.0.1', resolve));

const STATE = `JSON.stringify((() => {
    const card = document.querySelector('.ch-social-card');
    const box = (el) => { if (!el) return null; const r = el.getBoundingClientRect(); const cs = getComputedStyle(el); return { l: r.left, r: r.right, t: r.top, b: r.bottom, w: r.width, h: r.height, shown: r.width > 0 && r.height > 0 && cs.visibility !== 'hidden' && cs.display !== 'none' }; };
    const rgb = (c) => (c.match(/[\\d.]+/g) || []).slice(0, 3).map(Number);
    const lum = (c) => { const [r, g, b] = rgb(c).map((v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
    const bgOf = (el) => { for (let e = el; e; e = e.parentElement) { const c = getComputedStyle(e).backgroundColor; if (c && !/rgba\\(.*, 0\\)$/.test(c) && c !== 'transparent') return c; } return 'rgb(255, 255, 255)'; };
    const contrast = (el) => { if (!el) return 0; const a = lum(getComputedStyle(el).color), b = lum(bgOf(el)); return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05); };
    const img = card && card.querySelector('.ch-social-body img');
    const count = card && card.querySelector('.ch-social-livecount');
    const meta = card && card.querySelector('.ch-social-livemeta');
    return {
        loaded: !!(card && card.dataset.loaded), isLive: !!(card && card.classList.contains('is-live')),
        badge: box(card && card.querySelector('.ch-social-live')),
        title: card && (card.querySelector('.ch-social-livetitle') || {}).textContent, titleBox: box(card && card.querySelector('.ch-social-livetitle')),
        count: count && count.textContent.trim(), countBox: box(count), countOnCover: !!(count && count.closest('.ch-social-livethumb')),
        metaContrast: contrast(meta),
        img: img ? { src: img.getAttribute('src'), ok: img.complete && img.naturalWidth > 0, broken: img.complete && img.naturalWidth === 0 } : null,
        tile: box(card && card.querySelector('.ch-social-livethumb')),
        card: box(card), sw: document.documentElement.scrollWidth, vw: innerWidth,
        pending: __recover.map((t) => t.ms),
    };
})())`;

(async () => {
    FRAME = await require('sharp')({ create: { width: 160, height: 90, channels: 3, background: '#3b82f6' } }).jpeg().toBuffer();
    await Promise.all([listen(server), listen(sink)]);
    const base = `http://127.0.0.1:${server.address().port}`;
    const browser = await h.launch({ args: ['--proxy-server=http://127.0.0.1:' + sink.address().port] });
    try {
        for (const [w, theme, touch] of [[390, 'dark', true], [390, 'light', true], [1280, 'dark', false], [1280, 'light', false]]) {
            const tag = `${w}/${theme}`;
            answers = [live('/api/thumbnails/stream-7-1.jpg?live=1'), live(null), live('/api/thumbnails/stream-7-2.jpg?live=1')];
            previewAsks = [];
            const ctx = await browser.newContext();
            const p = await h.openPage(browser, ctx, { width: w, height: 900 });
            if (touch) await p.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
            await p.goto(`${base}/page-${theme}`, { maxMs: 8000 });
            const state = async () => JSON.parse(await p.evaluate(STATE));
            const standing = (s, what) => {
                assert.ok(s.isLive && s.badge && s.badge.shown, `${tag} ${what}: LIVE stays`);
                assert.strictEqual(s.title, 'Building a castle', `${tag} ${what}: the title stays`);
                assert.ok(s.titleBox.shown, `${tag} ${what}: the title is on screen`);
                assert.ok(s.count && /1,234/.test(s.count) && s.countBox && s.countBox.shown, `${tag} ${what}: the viewer count stays (${JSON.stringify(s.count)})`);
                assert.ok(s.countBox.l >= s.card.l - 0.5 && s.countBox.r <= s.card.r + 0.5, `${tag} ${what}: the count sits inside the card`);
                assert.ok(!s.img || !s.img.broken, `${tag} ${what}: no broken image`);
                assert.ok(s.sw <= s.vw, `${tag} ${what}: no sideways scroll (${s.sw} > ${s.vw})`);
            };

            // 1. The first answer's cover fails to load: it goes, LIVE, title and count stay, a recovery is pending.
            let s;
            await h.eventually(async () => { s = await state(); assert.ok(s.loaded && !s.img && s.pending.length === 1, `${tag}: the failed cover dropped and a new ask pending (${JSON.stringify(s)})`); }, { timeout: 8000 });
            standing(s, 'failed cover');
            assert.strictEqual(s.countOnCover, false, `${tag}: the count has its own line once the cover is gone`);
            assert.ok(s.metaContrast >= 3, `${tag}: the count line is readable (contrast ${s.metaContrast.toFixed(2)})`);
            assert.strictEqual(s.pending[0], 30000, `${tag}: the card asks again in 30 s`);

            // 2. The card asks again; still no cover: everything stands, and it asks again later (backing off).
            assert.strictEqual(await p.evaluate('__fireRecover()'), 30000);
            await h.eventually(async () => { s = await state(); assert.ok(previewAsks.length === 2 && s.pending.length === 1, `${tag}: second ask answered (${previewAsks.length})`); }, { timeout: 8000 });
            standing(s, 'no cover yet');
            assert.strictEqual(s.img, null);
            assert.strictEqual(s.pending[0], 60000, `${tag}: then in a minute`);
            assert.match(previewAsks[1], /no-cache|max-age=0/, `${tag}: the new ask goes past the browser's copy`);

            // 3. The next answer has a cover that loads: the cover is back, the count on it, nothing pending.
            assert.strictEqual(await p.evaluate('__fireRecover()'), 60000);
            await h.eventually(async () => { s = await state(); assert.ok(s.img && s.img.ok, `${tag}: the recovered cover loaded (${JSON.stringify(s.img)})`); }, { timeout: 8000 });
            standing(s, 'recovered cover');
            assert.strictEqual(s.img.src, '/api/thumbnails/stream-7-2.jpg?live=1');
            assert.ok(s.countOnCover, `${tag}: the count sits on the cover again`);
            assert.ok(s.tile.shown && s.tile.r <= s.card.r + 0.5 && s.tile.l >= s.card.l - 0.5, `${tag}: the cover sits inside the card`);
            assert.deepStrictEqual(s.pending, [], `${tag}: a card with its cover asks nothing more`);
            assert.strictEqual(previewAsks.length, 3);
            await p.close();
        }
        console.log('social-live-cover-chrome: a failed or missing live cover keeps LIVE, title and count, and an open card gets its cover back');
    } finally { await browser.close(); server.close(); sink.close(); }
})().catch((e) => { console.error(e); process.exit(1); });
