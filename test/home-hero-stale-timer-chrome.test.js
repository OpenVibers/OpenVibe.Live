'use strict';
// Task BL (12-17): on the rendered home page, a slogan batch more than 10 minutes overdue hides the timer copy
// instead of sitting on "brewing fresh slogans…", and the old slogans keep rotating.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const h = require('openvibe-shared/browser-harness');
if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) { console.log('home-hero-stale-timer-chrome: skipped (no Chrome)'); process.exit(0); }
const crawl = require('./security-crawl');
const { captureTimer, gotoReady, localChromeArgs } = require('./helpers/chrome-ready');

const SEED = `(async () => {
    const db = require('./server/db/database');
    await db.initDb();
    await db.setSetting('ai_enabled', 'true');
    const updatedAt = Date.now() - (6 * 60 * 60 * 1000 + 30 * 60 * 1000);
    await db.setState('home_hero_slogans', JSON.stringify({
        v: 4,
        audiences: ['stale nerds one', 'stale nerds two', 'stale nerds three', 'stale nerds four'],
        quips: ['Old quip one', 'Old quip two', 'Old quip three', 'Old quip four'],
        updated_at: updatedAt,
    }));
    return { updatedAt };
})()`;

(async () => {
    const tmp = crawl.tempEnv('hero-stale');
    const browserTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-hero-stale-'));
    let browser = null;
    try {
        const seeded = await crawl.seed(tmp, SEED, { NODE_ENV: 'test' });
        assert.ok(seeded && seeded.updatedAt, 'seeded a stale slogan batch');
        // Chrome must connect to its DevTools socket before LIVE_DRILL's outbound guards are installed.
        browser = await h.launch({ tmpDir: browserTmp, args: localChromeArgs });
        const srv = await crawl.boot(tmp);
        const hero = await srv.request('GET', '/api/home/hero', { timeoutMs: 15000 });
        assert.strictEqual(hero.status, 200, hero.text.slice(0, 300));
        const sl = JSON.parse(hero.text).slogans;
        const overdueMs = Date.now() - Number(sl.next_at);
        assert.ok(overdueMs > 10 * 60 * 1000, `fixture next_at is over 10 minutes overdue (${overdueMs} ms)`);

        const ctx = await browser.newContext();
        const p = await h.openPage(browser, ctx, { width: 1280, height: 900 });
        // Capture the actual scheduled quip callback. The production timer and
        // its guard still run; drive exactly one active tick instead of wall time.
        await p.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] });
        await captureTimer(p, { kind: 'interval', name: 'rotateHeroCopy', period: 5000 });
        await gotoReady(p, srv.base + '/');
        await h.eventually(async () => {
            const state = await p.evaluate(`(() => {
                const t = document.getElementById('hero-slogan-timer');
                const q = document.getElementById('hero-quip');
                return { timer: !!t, hidden: t ? t.getAttribute('aria-hidden') === 'true' : null, quip: q ? q.textContent : null };
            })()`);
            assert.ok(state.timer, 'the timer element rendered');
            assert.strictEqual(state.hidden, true, 'the timer line is hidden when the batch is more than 10 minutes overdue');
            assert.ok(/^Old quip /.test(state.quip || ''), `an old slogan is shown (${JSON.stringify(state.quip)})`);
            return state;
        }, { timeout: 20000 });
        const before = await p.evaluate(`(() => {
            const t = document.getElementById('hero-slogan-timer');
            return { hidden: t.getAttribute('aria-hidden') === 'true', display: getComputedStyle(t).display, height: t.getBoundingClientRect().height, text: t.textContent, quip: document.getElementById('hero-quip').textContent };
        })()`);
        assert.strictEqual(before.hidden, true);
        assert.strictEqual(before.display, 'none', 'the inactive timer is not drawn');
        assert.equal(before.height, 0, 'an inactive countdown leaves no empty space');
        assert.strictEqual(before.text, '', 'no stale copy or placeholder sits in the hidden timer');
        // The old slogans keep rotating while the timer is hidden (quips rotate every 5 s).
        assert.ok(await p.evaluate('window.advanceFixtureTimer()'), 'the real 5 s quip rotation was scheduled');
        await h.eventually(async () => {
            const now = await p.evaluate("document.getElementById('hero-quip').textContent");
            assert.notStrictEqual(now, before.quip, 'the old slogans keep rotating');
            assert.ok(/^Old quip /.test(now), 'the next old slogan is shown');
        }, { timeout: 9000 });
        const after = await p.evaluate(`(() => { const t = document.getElementById('hero-slogan-timer'); return { hidden: t.getAttribute('aria-hidden') === 'true', quip: document.getElementById('hero-quip').textContent }; })()`);
        assert.strictEqual(after.hidden, true, 'the timer stays hidden');
        assert.ok(/^Old quip /.test(after.quip || ''), 'the old quips are still the rotating set');
        console.log('home-hero-stale-timer-chrome: stale next_at hides the timer copy and old slogans keep rotating');
    } finally {
        if (browser) await browser.close().catch(() => {});
        try { fs.rmSync(browserTmp, { recursive: true, force: true }); } catch { /* */ }
        tmp.cleanup();
    }
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
