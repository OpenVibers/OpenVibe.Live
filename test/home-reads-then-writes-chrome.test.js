'use strict';
// The home's own scripts read sizes first, then write, once a frame (12-29). At 390 px with the processor slowed 4x the
// home's first 8 s forced some 120 restyles and layouts from Live's own files: the headline's fit set a size and read the
// height back 2 px at a time, its room showed every phrase in turn and read the box, a turn read the line right after the
// page changed, the collage read the window's width after emptying itself, a background frame restarted its drift with a
// layout, every AI overview read its clamp after the one before dropped its chevron, and every rail read its sizes right
// after the one before had written. Now they read in the Frame's beat (OpenVibeFrame.measure: every part's reads, then
// every part's writes, once a frame) or not at all. In real Chrome, with the home's styles, the hero's markup, app-home.js's
// headline, background and collage, app.js's AI overviews and ov-rail.js, at 390 and 1280 px:
//   - a batch of phrases and quips arrives, the background and the collage are drawn, twelve cards with AI overviews and
//     four rails are put in, and each line turns once, the page changing under all of it: nothing in the trace was forced
//     from those files outside the Frame's beat, and the beat forced at most BEAT_LAYOUTS restyles and layouts in all;
//   - the headline's sizes and the room kept for the headline and the quip are the ones the old measuring found, phrase by
//     phrase (done here the old way: set a size, read the height);
//   - the turn's copies sit on the line; the background frame drifts anew; the collage has its cards; each chevron stays
//     only where there is more to read; each rail says where it is.
//   node test/home-reads-then-writes-chrome.test.js
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

const h = require('openvibe-shared/browser-harness');
if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) { console.log('home-reads-then-writes-chrome: skipped (no Chrome)'); process.exit(0); }
const root = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
const slice = (src, from, to) => {
    const a = src.indexOf(from), b = src.indexOf(to, a);
    assert.ok(a >= 0 && b > a, `${from} … ${to}`);
    return src.slice(a, b);
};
const home = read('public/js/app-home.js');
const parts = `const esc = (s) => String(s).replace(/[&<>"']/g, (c) => '&#' + c.charCodeAt(0) + ';'), ovImgW = (u) => u, OV_IMG_RETRY = '', handleLinkClick = () => {};
let _heroSloganView = null;
const _heroSlogansCurrent = (view) => _heroSloganView === view;
${slice(home, '/* ── Home Page', '// ── Hero stats bar')}
${slice(home, '// ── Hero floating thumbnail collage', '// ── Hero data:')}
${slice(read('public/js/app.js'), '// AI-overview snippet', '// How long a stream slot')}`;
const fragment = read('public/fragments/home.html');
const heroTop = slice(fragment, '<div class="hero-content">', '<div class="hero-cta"');

// The Frame's beat as navbar.js runs it (openvibe-shared docs/bottom.md): every read, then every write, once a frame.
// Its runner is named, so the trace tells what was read in the beat. Intervals wait for the test to run them.
const FRAME = `<script>(() => {
    const jobs = new Map();
    let raf = 0;
    function frameBeat() {
        raf = 0;
        const writes = [...jobs.values()].map((r) => r()).filter((w) => typeof w === 'function');
        jobs.clear();
        writes.forEach((w) => w());
    }
    window.OpenVibeFrame = { measure(key, read) { jobs.set(key, read); if (!raf) raf = requestAnimationFrame(frameBeat); } };
    window.__intervals = [];
    const every = window.setInterval;
    window.setInterval = (f, ms) => { window.__intervals.push(f); return every(() => {}, 1e9); };
})();</script>`;
const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<style>:root{color-scheme:dark;--bg-primary:#0d1017;--bg-secondary:#121621;--bg-tertiary:#1b2030;--bg-card:#151923;--border:#343947;--text-primary:#f0f2f6;--text-secondary:#c3c8d4;--text-muted:#8b93a6;--accent:#2dd4bf;--accent-light:#5eead4}body{margin:0;background:var(--bg-primary);color:var(--text-primary);font:15px "DejaVu Sans",system-ui}.stream-card{margin:8px;padding:8px;background:var(--bg-card)}.rail-card{flex:0 0 160px;height:90px;margin-right:8px;background:var(--bg-card)}.rail-track{display:flex;overflow-x:auto}</style>
<link rel="stylesheet" href="/css/style.css"><link rel="stylesheet" href="/css/features/home.css">
${FRAME}</head><body><section id="page-home" class="page active"><div class="container">
<div class="hero" data-fx-viewport>
  <div class="hero-bg" id="hero-bg" aria-hidden="true"><div class="hero-bg-layer"></div><div class="hero-bg-layer"></div></div>
  <div class="hero-collage" id="hero-collage" aria-hidden="true"></div>
  ${heroTop}</div>
</div>
<div id="cards"></div><div id="rails"></div><div style="height:1600px"></div>
</div></section>
<script src="/js/home-hero-copy.js"></script><script src="/js/home-parts.js"></script><script src="/js/ov-rail.js"></script></body></html>`;

const server = http.createServer((req, res) => {
    const url = req.url.split('?')[0];
    if (url === '/') { res.writeHead(200, { 'content-type': 'text/html' }); return res.end(html); }
    if (url === '/js/home-parts.js') { res.writeHead(200, { 'content-type': 'application/javascript' }); return res.end(parts); }
    if (url.startsWith('/img/')) { res.writeHead(200, { 'content-type': 'image/svg+xml' }); return res.end('<svg xmlns="http://www.w3.org/2000/svg" width="16" height="9"><rect width="16" height="9" fill="#345"/></svg>'); }
    const file = { '/css/style.css': 1, '/css/features/home.css': 1, '/js/home-hero-copy.js': 1, '/js/ov-rail.js': 1 }[url] && path.join(root, 'public', url);
    if (!file) { res.writeHead(404); return res.end(); }
    res.writeHead(200, { 'content-type': url.endsWith('.css') ? 'text/css' : 'application/javascript' });
    res.end(fs.readFileSync(file));
});
const FRAMES = 'new Promise((ok) => requestAnimationFrame(() => requestAnimationFrame(ok)))';
// Restyles and layouts the Frame's beat may force in the whole run: one of each in a frame whose reads found the page
// changed (the batch, the cards, the rails, the turn).
const BEAT_LAYOUTS = 10;
const OURS = ['/js/home-parts.js', '/js/ov-rail.js'];

const AUDIENCES = ['copper radio makers', 'weekend astronomy clubs with handheld telescopes and paper star maps', 'wooden boat builders',
    '古いラジオの修理や手作りの望遠鏡で夜空を観ながら仲間と週末の小さな発見を分かち合う人たち', 'river map readers'];
const QUIPS = ['No investors. No suits.', 'In the late evening, the neighborhood garden club gathers to talk about planting seeds and sharing the next harvest with everyone nearby.', 'Just vibes.'];
const MEDIA = Array.from({ length: 14 }, (_, i) => ({ kind: i % 2 ? 'moment' : 'vod', title: 'Moment ' + i, thumbnail: `/img/${i}.svg`, href: '/v/' + i }));
const LONG = 'A long look back at the stream: what was built, which parts broke, how the chat helped fix the wiring, and what comes next week. '.repeat(2);

async function trace(page, run) {
    const events = [];
    let done;
    const complete = new Promise((ok) => { done = ok; });
    page.on('Tracing.dataCollected', (p) => events.push(...p.value));
    page.on('Tracing.tracingComplete', () => done());
    await page.send('Tracing.start', { categories: 'devtools.timeline,disabled-by-default-devtools.timeline,disabled-by-default-devtools.timeline.stack', transferMode: 'ReportEvents' });
    const out = await run();
    await page.send('Tracing.end');
    await complete;
    return { events, out };
}

(async () => {
    await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
    const base = `http://127.0.0.1:${server.address().port}/`;
    const browser = await h.launch({ tmpDir: fs.mkdtempSync(path.join(os.tmpdir(), 'ov-reads-writes-')) });
    try {
        const context = await browser.newContext();
        for (const width of [390, 1280]) {
            const page = await h.openPage(browser, context, { width, height: 844 });
            await page.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] });
            await page.goto(base, { maxMs: 8000 });
            await page.evaluate(FRAMES);
            const { events, out } = await trace(page, () => page.evaluate(`(async () => {
                const changed = (v) => document.body.style.setProperty('--changed', String(v));
                const view = { page: document.getElementById('page-home') };
                _heroSloganView = view;
                _mountHeroCopy(view);
                view.copy.audience.next = ${JSON.stringify(AUDIENCES)};
                view.copy.quip.next = ${JSON.stringify(QUIPS)};
                view.copy.sync();
                changed(1);
                renderHeroBackground(${JSON.stringify(MEDIA)}, []);
                renderHeroCollage(${JSON.stringify(MEDIA)});
                changed(2);
                document.getElementById('cards').innerHTML = Array.from({ length: 12 }, (_, i) =>
                    '<div class="stream-card">' + _cardAiHTML(${JSON.stringify(LONG)}.slice(0, 60 + i * 12), i % 3 ? '' : ${JSON.stringify(LONG)}) + '</div>').join('');
                for (let i = 0; i < 4; i++) {
                    changed('r' + i);
                    const track = document.createElement('div');
                    track.className = 'rail-track';
                    track.innerHTML = '<div class="rail-card"></div>'.repeat(i === 3 ? 1 : 10);
                    document.getElementById('rails').append(track);
                    OVRail.attach(track, { label: 'Rail ' + i });
                }
                await ${FRAMES}; await ${FRAMES}; await ${FRAMES};
                // A new background frame on the layer already showing, and each line turns once, the page changing under them.
                const layer = document.querySelector('#hero-bg .hero-bg-layer');
                renderHeroBackground([{ kind: 'moment', thumbnail: '/img/new.svg' }], []);
                const restarting = !layer.classList.contains('active');
                changed(3);
                const turns = window.__intervals.filter((f) => f.name === 'rotateHeroCopy');
                turns.forEach((f) => f());
                await ${FRAMES}; await ${FRAMES};
                const ghosts = [...document.querySelectorAll('#page-home .hero-ghost')].map((g) => {
                    const line = g.parentElement.querySelector(g.classList.contains('hero-quip') ? '#hero-quip' : '#hero-tagline-generated');
                    return [g.style.left, g.style.top, g.style.width, g.style.height].join(' ') === [line.offsetLeft, line.offsetTop, line.offsetWidth, line.offsetHeight].map((n) => n + 'px').join(' ');
                });
                return { turns: turns.length, ghosts, restarting, layer: layer.classList.contains('active') && layer.style.backgroundImage.includes('/img/new.svg'),
                    cards: document.querySelectorAll('#hero-collage .hero-float').length, rulers: document.querySelectorAll('.hero-ruler').length };
            })()`));
            const stackOf = (e) => (e.args && e.args.beginData && e.args.beginData.stackTrace) || [];
            const ours = events.filter((e) => (e.name === 'UpdateLayoutTree' || e.name === 'Layout') && stackOf(e).some((f) => OURS.some((u) => (f.url || '').endsWith(u))));
            const outside = ours.filter((e) => !stackOf(e).some((f) => f.functionName === 'frameBeat'));
            const describe = (e) => `${e.name} ${stackOf(e).slice(0, 3).map((f) => `${(f.url || '').split('/').pop()} ${f.functionName}:${f.lineNumber}`).join(' < ')}`;
            assert.deepStrictEqual(outside.map(describe), [], `${width}: nothing is read after a write outside the Frame's beat`);
            assert.ok(ours.length <= BEAT_LAYOUTS, `${width}: the beat forced ${ours.length} restyles and layouts (at most ${BEAT_LAYOUTS}): ${ours.map(describe).join('; ')}`);
            assert.strictEqual(out.turns, 2, `${width}: the headline and the quip each turned`);
            assert.ok(out.ghosts.length === 4 && out.ghosts.every(Boolean), `${width}: the turn's copies sit on their lines (${out.ghosts})`);
            assert.ok(out.restarting && out.layer, `${width}: the frame showing goes for a frame and comes back with the new picture, drifting anew`);
            assert.strictEqual(out.cards, width < 640 ? 5 : 12, `${width}: the collage has its cards`);
            assert.strictEqual(out.rulers, 0, `${width}: no measuring copy is left`);

            // The sizes and the room, against the old way of finding them: set a size, read the height.
            const check = await page.evaluate(`(() => {
                const copy = _heroSloganView.copy, line = copy.generated, place = copy.authored.parentElement, quip = copy.quip.node;
                const kept = [place.style.minHeight, quip.style.minHeight];
                place.style.removeProperty('min-height'); quip.style.removeProperty('min-height');
                const sizes = [], heights = [];
                for (const phrase of ${JSON.stringify(AUDIENCES)}) {
                    copy.audience.show(phrase);
                    const fitted = line.style.fontSize;
                    line.style.removeProperty('font-size'); line.style.alignSelf = 'center';
                    const floor = parseFloat(getComputedStyle(document.documentElement).fontSize) * 1.05, style = getComputedStyle(line);
                    let size = parseFloat(style.fontSize);
                    while (size > floor && line.offsetHeight > 2.5 * parseFloat(style.lineHeight)) { size = Math.max(floor, size - 2); line.style.fontSize = size + 'px'; }
                    line.style.removeProperty('align-self');
                    sizes.push([phrase.slice(0, 12), parseFloat(fitted) || 0, parseFloat(line.style.fontSize) || 0]);
                    heights.push(place.getBoundingClientRect().height);
                }
                const said = ${JSON.stringify(QUIPS)}.map((q) => { quip.textContent = q; return quip.getBoundingClientRect().height; });
                const room = (all) => (Math.max(...all) > Math.min(...all) + 1 ? Math.max(...all) : 0);
                return { sizes, room: [parseFloat(kept[0]) || 0, room(heights)], said: [parseFloat(kept[1]) || 0, room(said)] };
            })()`);
            check.sizes.forEach(([phrase, got, want]) => assert.ok(Math.abs(got - want) < 0.05, `${width}: "${phrase}…" takes ${got || 'its own size'}, the old fit ${want || 'its own size'}`));
            assert.ok(check.sizes.some(([, got]) => got > 0), `${width}: a long phrase is shrunk`);
            assert.ok(Math.abs(check.room[0] - check.room[1]) < 0.5, `${width}: the headline's room ${check.room[0]} is the old one, ${check.room[1]}`);
            assert.ok(check.said[1] > 0 && Math.abs(check.said[0] - check.said[1]) < 0.5, `${width}: the quip's room ${check.said[0]} is the old one, ${check.said[1]}`);

            // Each chevron stays only where there is more to read; each rail says where it is.
            const rest = await page.evaluate(`(() => ({
                ai: [...document.querySelectorAll('.card-ai-overview')].map((box) => {
                    const clamp = box.querySelector('.card-ai-clamp');
                    return [!!box.dataset.aiRefined, !!box.querySelector('.card-ai-toggle'), !!box.dataset.full || clamp.scrollHeight > clamp.clientHeight + 1];
                }),
                rails: [...document.querySelectorAll('.ov-rail')].map((r) => [r.classList.contains('is-scrollable'), r.classList.contains('is-start'), r.classList.contains('is-end'), r.querySelector('.ov-rail-bar').hidden]),
            }))()`);
            assert.strictEqual(rest.ai.length, 12);
            rest.ai.forEach(([refined, chevron, more], i) => assert.ok(refined && chevron === more, `${width}: overview ${i}: refined ${refined}, chevron ${chevron}, more to read ${more}`));
            assert.ok(rest.ai.some(([, chevron]) => chevron) && rest.ai.some(([, chevron]) => !chevron), `${width}: some chevrons stay and some go`);
            assert.deepStrictEqual(rest.rails, [[true, true, false, false], [true, true, false, false], [true, true, false, false], [false, true, true, true]], `${width}: the rails`);
            console.log(`  ${width}: ${outside.length} forced outside the beat, ${ours.length} in it`);
            await page.close();
        }
    } finally {
        await browser.close();
        server.close();
    }
    console.log('home-reads-then-writes-chrome: the home reads, then writes, once a frame');
})().catch((e) => { console.error(e); process.exit(1); });
