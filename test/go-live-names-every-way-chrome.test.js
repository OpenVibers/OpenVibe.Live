'use strict';
/**
 * The words behind Go live turn through every way to stream (the owner, 12-31: "make this text change with an
 * animation/transition since there is many dif ways to stream"). In a real Chrome, at 390 and 1280 px, on the booted app:
 *   - the page sends "in your browser" (the first paint, crawlers, no script); the five ways follow, each with its tile marked;
 *   - the change is drawn by the hero's own turn, and the button and all under it keep their boxes to the pixel;
 *   - a hand or the keyboard on a way names it at once and holds it, across the AI's lines withdrawn and back; a hand
 *     that leaves gives the keyboard's way back;
 *     Pause and motion Off stop the change;
 *   - a screen reader hears "Go live" all the while.
 *   node --import ./test/helpers/pg-preload.mjs test/go-live-names-every-way-chrome.test.js
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const h = require('openvibe-shared/browser-harness');
const crawl = require('./security-crawl');
const { gotoReady, localChromeArgs } = require('./helpers/chrome-ready');

const html = fs.readFileSync(path.join(__dirname, '../public/fragments/home.html'), 'utf8');
const WAYS = [...html.matchAll(/data-way="([^"]+)"/g)].map((m) => m[1]);
assert.deepStrictEqual(WAYS, ['in your browser', 'with OBS Studio', 'from any encoder', 'with FFmpeg', 'from your phone'], 'five ways, the browser first');
assert.match(html, /aria-label="Go live"[^>]*>.*?Go live <small class="hero-way" id="hero-way" data-room="[^"]+">in your browser<\/small>/, 'the page itself says in your browser');
const room = html.match(/data-room="([^"]+)"/)[1];
assert.ok(WAYS.includes(room), 'its place is kept for one of the ways');

const LINES = { ai: true, audiences: ['copper radio makers', 'wooden boat builders', 'river map readers'], quips: ['Synthetic garden quip one', 'Synthetic garden quip two'],
    next_at: Date.now() + 3600e3, updated_at: Date.now() + 60e3, observed_at: Date.now() + 60e3 };

const boxes = `(() => { const r = (s) => { const b = document.querySelector(s).getBoundingClientRect(); return [b.left, b.top, b.width, b.height].map((v) => Math.round(v * 10) / 10); };
    const hero = document.querySelector('#page-home .hero-cta').getBoundingClientRect().top;
    const at = (s) => { const b = r(s); b[1] = Math.round((b[1] - hero) * 10) / 10; return b; };
    return { button: at('.hb-stream'), ways: at('.hero-methods'), note: at('.hero-golive-note') }; })()`;
const said = `(() => { const w = document.getElementById('hero-way'); return { text: w.textContent, marked: [...document.querySelectorAll('.hero-methods a.is-way')].map((a) => a.dataset.way), name: document.querySelector('.hb-stream').getAttribute('aria-label'), ghosts: document.querySelectorAll('.hb-stream .hero-ghost').length }; })()`;

(async () => {
    if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) return console.log('go-live-names-every-way: skipped (no Chrome)');
    const tmp = crawl.tempEnv('go-live-names-every-way');
    let browser;
    try {
        browser = await h.launch({ args: localChromeArgs });
        const srv = await crawl.boot(tmp);
        for (const [width, height] of [[390, 844], [1280, 860]]) {
            const L = `${width}px`, ctx = await browser.newContext(), p = await h.openPage(browser, ctx, { width, height });
            await p.send('Page.addScriptToEvaluateOnNewDocument', { source: `localStorage.setItem('ov_motion', 'full'); document.addEventListener('DOMContentLoaded', () => { document.documentElement.dataset.ovMotion = 'full';
                window.__ghosts = 0; new MutationObserver((l) => { for (const r of l) for (const n of r.addedNodes) if (n.classList?.contains('hero-ghost')) window.__ghosts++; }).observe(document.querySelector('.hb-stream'), { childList: true }); });` });
            await gotoReady(p, srv.base + '/');
            await h.eventually(async () => assert.deepStrictEqual((await p.evaluate(said)).marked, ['in your browser'], `${L}: the first way is marked`), { timeout: 20000 });
            // Without the AI's lines the hero has no Pause, so nothing turns; with them all three lines do.
            await p.evaluate('new Promise((r) => setTimeout(() => r(1), 3000))');
            assert.strictEqual((await p.evaluate(said)).text, 'in your browser', `${L}: no Pause, no change`);
            assert.strictEqual(await p.evaluate(`_applyHeroSlogans(_heroSloganView, ${JSON.stringify(LINES)})`), true, `${L}: the AI's lines came`);
            let k = 0;
            const here = () => p.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 4 + (k++ % 9), y: 4 });   // the hero rests 8 s after the last sign of a person
            const start = await p.evaluate(boxes), seen = new Set(), heard = new Set();
            await h.eventually(async () => {
                await here();
                const now = await p.evaluate(said), box = await p.evaluate(boxes);
                assert.ok(now.name === 'Go live', `${L}: a screen reader hears Go live`);
                assert.deepStrictEqual(now.marked, [now.text], `${L}: the tile of the way it names is marked, alone`);
                if (JSON.stringify(box) !== JSON.stringify(start)) heard.add(JSON.stringify({ way: now.text, box, start }));
                seen.add(now.text);
                assert.deepStrictEqual([...seen].sort(), [...WAYS].sort(), `${L}: every way comes`);
            }, { timeout: 40000, every: 150 });
            assert.deepStrictEqual([...heard], [], `${L}: the button and what is under it stand still`);
            assert.ok(await p.evaluate('window.__ghosts') >= 6, `${L}: the change is drawn, not a jump`);

            await p.evaluate(`document.querySelector('.hero-methods a[data-way="with FFmpeg"]').focus(), 1`);
            assert.strictEqual((await p.evaluate(said)).text, 'with FFmpeg', `${L}: the way the keyboard is on is named at once`);
            // held-across-withdrawal: the AI's lines go and a fresh batch comes while the keyboard stays on FFmpeg.
            const way = () => p.evaluate(said).then(({ text, marked }) => ({ text, marked })), ffmpeg = { text: 'with FFmpeg', marked: ['with FFmpeg'] };
            const withdraw = (n) => p.evaluate(`_applyHeroSlogans(_heroSloganView, { state: 'disabled', observed_at: ${LINES.observed_at + n} })`);
            const fresh = (n) => p.evaluate(`_applyHeroSlogans(_heroSloganView, ${JSON.stringify({ ...LINES, updated_at: LINES.updated_at + n, observed_at: LINES.observed_at + n })})`);
            assert.strictEqual(await withdraw(1), true, `${L}: the AI's lines are withdrawn`);
            assert.deepStrictEqual(await way(), ffmpeg, `${L}: held-across-withdrawal: the keyboard's way stays named and marked`);
            assert.strictEqual(await p.evaluate(`_heroSloganView.copy.sync(), 1`), 1);
            assert.deepStrictEqual(await way(), ffmpeg, `${L}: held-across-withdrawal: a sync with no lines keeps it`);
            await p.evaluate(`document.activeElement.blur(), 1`);
            assert.deepStrictEqual(await way(), { text: 'in your browser', marked: ['in your browser'] }, `${L}: let go with no lines that turn, Go live names the browser`);
            await p.evaluate(`document.querySelector('.hero-methods a[data-way="with FFmpeg"]').focus(), 1`);
            assert.deepStrictEqual(await way(), ffmpeg, `${L}: the keyboard names it again`);
            assert.strictEqual(await fresh(2), true, `${L}: a fresh batch of lines came`);
            assert.deepStrictEqual(await way(), ffmpeg, `${L}: held-across-withdrawal: still FFmpeg with the fresh batch`);
            assert.strictEqual(await withdraw(3), true, `${L}: withdrawn once more`);
            assert.deepStrictEqual(await way(), ffmpeg, `${L}: held-across-withdrawal: and again`);
            assert.strictEqual(await fresh(4), true, `${L}: the lines come back for the rest`);
            assert.deepStrictEqual(await way(), ffmpeg, `${L}: held-across-withdrawal: held through it all`);
            await p.evaluate('new Promise((r) => setTimeout(() => r(1), 4200))');
            assert.strictEqual((await p.evaluate(said)).text, 'with FFmpeg', `${L}: and held`);
            // focus-survives-pointerleave: a hand passes over another way and goes, the keyboard is still on FFmpeg.
            const phone = await p.evaluate(`(() => { const a = document.querySelector('.hero-methods a[data-way="from your phone"]'); a.scrollIntoView({ block: 'nearest' });
                const b = a.getBoundingClientRect(); return { x: b.left + b.width / 2, y: b.top + b.height / 2 }; })()`);
            await p.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...phone });
            assert.strictEqual((await p.evaluate(said)).text, 'from your phone', `${L}: the way the hand is on is named`);
            await here();
            assert.deepStrictEqual(await p.evaluate(said).then(({ text, marked }) => ({ text, marked })), { text: 'with FFmpeg', marked: ['with FFmpeg'] }, `${L}: the hand gone, the keyboard's way comes back`);
            await p.evaluate('new Promise((r) => setTimeout(() => r(1), 3000))');   // longer than one 2400 ms turn
            assert.deepStrictEqual(await p.evaluate(said).then(({ text, marked }) => ({ text, marked })), { text: 'with FFmpeg', marked: ['with FFmpeg'] }, `${L}: focus-survives-pointerleave: held until blur`);
            await p.evaluate(`document.activeElement.blur(), 1`);
            await here();
            await h.eventually(async () => assert.notStrictEqual((await p.evaluate(said)).text, 'with FFmpeg', `${L}: then it goes on`), { timeout: 9000 });
            // Nobody there any more: the hero rests, and Go live says the browser again and stays there.
            await h.eventually(async () => assert.ok(await p.evaluate(`!!document.querySelector('#page-home .hero[data-fx-rest]')`), `${L}: the hero rests`), { timeout: 20000 });
            await h.eventually(async () => assert.strictEqual((await p.evaluate(said)).text, 'in your browser', `${L}: at rest it names the browser`), { timeout: 6000 });
            await p.evaluate('new Promise((r) => setTimeout(() => r(1), 3200))');
            assert.strictEqual((await p.evaluate(said)).text, 'in your browser', `${L}: and rests there`);
            await here();
            await h.eventually(async () => assert.notStrictEqual((await p.evaluate(said)).text, 'in your browser', `${L}: it wakes with the person`), { timeout: 9000 });

            await here();
            await p.evaluate(`document.getElementById('hero-copy-pause').click(), 1`);
            const held = (await p.evaluate(said)).text;
            await p.evaluate('new Promise((r) => setTimeout(() => r(1), 3600))');
            assert.strictEqual((await p.evaluate(said)).text, held, `${L}: Pause holds it`);
            assert.ok(await p.evaluate('document.documentElement.scrollWidth <= innerWidth'), `${L}: no sideways scroll`);
            await ctx.dispose();
        }
        console.log('go-live-names-every-way: ok');
    } finally {
        await browser?.close(); tmp.cleanup();
    }
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
