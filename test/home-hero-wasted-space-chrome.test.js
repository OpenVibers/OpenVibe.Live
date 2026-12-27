'use strict';

const assert = require('node:assert/strict');
const h = require('openvibe-shared/browser-harness');
const crawl = require('./security-crawl');
const { afterPaint, captureTimer, gotoReady, localChromeArgs } = require('./helpers/chrome-ready');

const audiences = ['study walk explorers', 'ad engagement obsessives', 'weekend astronomy clubs with handheld telescopes',
    'chat command maestros', 'kitchen vibe curators', 'coupon strategists', 'Quinn’s cockpit navigators',
    'discord meme archivists', 'OpenVibe code wranglers', 'text-to-speech tinkerers'];

function observeHeroShifts() {
    window.heroShifts = [];
    new PerformanceObserver(list => {
        for (const entry of list.getEntries()) {
            for (const { node } of entry.sources) {
                const element = node?.nodeType === Node.TEXT_NODE ? node.parentElement : node;
                if (element?.closest('.hero-content')) window.heroShifts.push([entry.value, element.id || element.className]);
            }
        }
    }).observe({ type: 'layout-shift' });
}

function measure() {
    const get = sel => document.querySelector(sel);
    const box = sel => get(sel).getBoundingClientRect();
    const ink = sel => {
        const range = document.createRange();
        range.selectNodeContents(get(sel));
        return range.getBoundingClientRect();
    };
    const title = ink('#hero-tagline-generated'), quip = ink('#hero-quip');
    const controls = box('#hero-slogan-timer'), go = box('.hb-stream'), say = get('#hero-say');
    const grid = get('[aria-label="Ways to go live"]');
    const chips = [...grid.querySelectorAll('a')].map(a => a.getBoundingClientRect().toJSON());
    const note = box('.hero-golive-note');
    const text = document.createTreeWalker(get('#hero-tagline-generated'), NodeFilter.SHOW_TEXT);
    const rows = new Set();
    while (text.nextNode()) {
        const range = document.createRange();
        range.selectNodeContents(text.currentNode);
        for (const r of range.getClientRects()) if (r.width) rows.add(Math.round(r.y));
    }
    const first = innerWidth <= 640 ? box('.navbar') : box('.hero-brand');
    const style = getComputedStyle(say);
    return {
        gaps: [title.top - first.bottom, quip.top - title.bottom, controls.top - quip.bottom,
            go.top - controls.bottom, grid.getBoundingClientRect().top - go.bottom, note.top - grid.getBoundingClientRect().bottom],
        positions: [box('.hero-tagline').top, box('.hero-tagline').height, say.getBoundingClientRect().top, controls.top, go.top, grid.offsetTop, note.top],
        fill: style.backgroundColor, image: style.backgroundImage, border: style.borderWidth, shadow: style.boxShadow,
        lines: rows.size, size: parseFloat(getComputedStyle(get('#hero-tagline-generated')).fontSize),
        floor: parseFloat(getComputedStyle(document.documentElement).fontSize) * 1.05,
        cut: ['#hero-tagline-generated', '#hero-quip'].filter(s => {   // a box that hides part of its words
            const el = document.querySelector(s);
            return getComputedStyle(el).overflowY !== 'visible' && el.scrollHeight > el.clientHeight;
        }),
        phrase: get('#hero-rotate').textContent, chips, viewport: document.documentElement.clientWidth, grid: getComputedStyle(grid).display,
        bottom: note.bottom, bar: get('.ovnav-appbar')?.getBoundingClientRect().top
    };
}

// 200 random layouts of the floating cards at their widest (182 px), against the headline where it really is.
function cardsOverHeadline() {
    const area = document.getElementById('hero-collage').getBoundingClientRect(), line = document.querySelector('.hero-tagline').getBoundingClientRect();
    let over = 0;
    for (let i = 0; i < 200; i++) {
        for (const p of _heroCollagePositions(12, innerWidth)) {
            const x = area.left + area.width * p.left / 100, y = area.top + area.height * p.top / 100;
            if (x < line.right && x + 182 > line.left && y < line.bottom && y + 100 > line.top) over++;
        }
    }
    return over;
}

(async () => {
    if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) return console.log('home-hero-wasted-space: skipped (no Chrome)');
    const tmp = crawl.tempEnv('hero-wasted-space');
    let browser;
    try {
        await crawl.seed(tmp, `(async () => {
            const db = require('./server/db/database');
            await db.initDb();
            await db.setSetting('ai_enabled', 'true');
            await db.setState('home_hero_slogans', JSON.stringify({ v: 4, audiences: ${JSON.stringify(audiences)},
                quips: ['Quiet vibes, louder memes', 'Roblox city runs with a sprinkle of giveaways'], updated_at: Date.now() }));
        })()`);
        browser = await h.launch({ args: localChromeArgs });
        const srv = await crawl.boot(tmp);
        for (const [width, height] of [[360, 730], [1280, 800]]) {
            const ctx = await browser.newContext();
            const page = await h.openPage(browser, ctx, { width, height });
            await page.send('Page.addScriptToEvaluateOnNewDocument', { source: "localStorage.setItem('ov_display', JSON.stringify({motion:'reduced'}))" });
            await captureTimer(page, { kind: 'interval', manual: true, name: 'rotateHeroCopy', period: 10400 });
            await page.send('Page.addScriptToEvaluateOnNewDocument', { source: 'window.advanceHeadline = window.advanceFixtureTimer' });
            await captureTimer(page, { kind: 'interval', manual: true, name: 'rotateHeroCopy', period: 13600 });
            await gotoReady(page, srv.base + '/');
            await h.eventually(async () => assert.ok(await page.evaluate('advanceHeadline()'), width + 'px hero rotation started'), { timeout: 30000 });
            await page.evaluate('document.fonts.ready.then(() => true)');
            if (width === 360) await h.eventually(async () => assert.ok(await page.evaluate("document.querySelector('.ovnav-appbar')?.offsetHeight")), { timeout: 15000 });
            await afterPaint(page);
            await page.evaluate('(' + observeHeroShifts.toString() + ')()');
            const seen = new Set();
            let positions;
            for (let i = 0; i < audiences.length; i++) {
                const m = await page.evaluate('(' + measure.toString() + ')()');
                assert.ok(m.gaps.every(g => g >= -1 && g <= 32), width + 'px visible gaps: ' + m.gaps);
                assert.deepEqual([m.fill, m.image, m.border, m.shadow], ['rgba(0, 0, 0, 0)', 'none', '0px', 'none']);
                // A wide font (another computer's) may need a third line, and only at the smallest readable size.
                assert.ok(m.lines <= 2 || (m.lines === 3 && m.size <= m.floor + .01), `${width}px: the headline fits in two lines: ${m.phrase} (${m.lines} at ${m.size}px)`);
                assert.deepEqual(m.cut, [], 'no word and no tail of g, p or y is cut off');
                assert.deepEqual(m.positions, positions || m.positions, 'rotating copy keeps its neighbours still');
                positions = m.positions;
                seen.add(m.phrase);
                assert.equal(m.grid, 'grid');
                assert.equal(m.chips.length, 5);
                const [first] = m.chips, last = m.chips.at(-1);
                assert.ok(m.chips.every(r => r.top === first.top && Math.abs(r.width - first.width) < 1 && r.height === first.height && r.height >= 44));
                assert.ok(first.left >= 0 && Math.abs(first.left - (m.viewport - last.right)) <= 1,
                    'grid margins at ' + width + 'px: ' + [first.left, m.viewport - last.right]);
                if (width === 360) assert.ok(m.bottom <= m.bar, 'the small line clears the bottom bar');
                assert.ok(await page.evaluate('advanceHeadline()'));
                assert.ok(await page.evaluate('advanceFixtureTimer()'));
                await afterPaint(page);
            }
            if (width === 1280) assert.equal(await page.evaluate('(' + cardsOverHeadline.toString() + ')()'), 0, 'no floating card behind the headline');
            assert.deepEqual(await page.evaluate('window.heroShifts'), [], 'Chrome reports zero layout shift in the hero');
            assert.deepEqual(seen, new Set(audiences), 'all phrases including the longest rotated');
            await ctx.dispose();
        }
    } finally {
        await browser?.close();
        tmp.cleanup();
    }
})().then(() => process.exit(0)).catch(error => { console.error(error); process.exit(1); });
