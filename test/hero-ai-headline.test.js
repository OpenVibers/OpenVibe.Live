'use strict';
// Real Live shell, fragment, CSS and app-home startup. Only the public hero response and its
// minute-scale timeout are controlled; no provider, auth or external service traffic.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const h = require('openvibe-shared/browser-harness');
const crawl = require('./security-crawl');

const authored = 'Go live from your browser, watch streams and catch up on recordings from independent creators.';
const fragment = fs.readFileSync(path.join(__dirname, '../public/fragments/home.html'), 'utf8');
assert.ok(fragment.includes('id="hero-tagline-static">' + authored));
assert.match(fragment, /id="hero-tagline-generated" hidden>Live streaming for /);
if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) {
    console.log('hero-ai-headline: skipped (no Chrome)');
    process.exit(0);
}
const now = Date.now();
const unavailable = { slogans: { ai: false, audiences: ['Never show this authored candidate'], next_at: null, updated_at: null } };
const ready = { slogans: { ai: true, audiences: ['copper radio makers', 'night garden painters', 'wooden boat builders', 'river map readers'], quips: [],
    updated_at: now - 24 * 60 * 60 * 1000, next_at: now - 11 * 60 * 1000 } };
const stale = { slogans: { ...ready.slogans, audiences: ['obsolete synthetic audience'], updated_at: ready.slogans.updated_at - 1 } };
const invalid = { slogans: { ...ready.slogans, audiences: [{ bad: true }, '  '], updated_at: ready.slogans.updated_at + 1 } };

function installFixture() {
    const nativeFetch = window.fetch.bind(window), nativeSet = window.setTimeout.bind(window), nativeClear = window.clearTimeout.bind(window);
    const nativeInterval = window.setInterval.bind(window), nativeClearInterval = window.clearInterval.bind(window);
    const scheduled = new Map(), rotations = new Map();
    let id = -1, next, pending, calls = 0;
    window.fetch = (input, options) => {
        const target = new URL(typeof input === 'string' ? input : input.url || input, location.href);
        if (target.origin !== location.origin || target.pathname !== '/api/home/hero') return nativeFetch(input, options);
        calls++;
        const respond = data => new Response(JSON.stringify(data), { headers: { 'Content-Type': 'application/json' } });
        return calls === 1 ? new Promise(resolve => { pending = value => resolve(respond(value)); }) : Promise.resolve(respond(next));
    };
    window.setTimeout = (fn, delay, ...args) => {
        if (typeof fn !== 'function' || fn.name !== 'pollHeroSlogans') return nativeSet(fn, delay, ...args);
        scheduled.set(id, { fn, delay });
        return id--;
    };
    window.clearTimeout = (key) => scheduled.delete(key) || nativeClear(key);
    window.setInterval = (fn, delay, ...args) => {
        if (typeof fn !== 'function' || fn.name !== 'rotateHeroAudience') return nativeInterval(fn, delay, ...args);
        rotations.set(id, { fn, delay });
        return id--;
    };
    window.clearInterval = (key) => rotations.delete(key) || nativeClearInterval(key);
    window.heroFixture = {
        calls: () => calls,
        ready: () => typeof pending === 'function',
        initial(value) { const reply = pending; pending = null; reply(value); },
        async poll(value, delay) {
            const hit = [...scheduled];
            if (hit.length !== 1 || hit[0][1].delay !== delay) throw new Error('unexpected recovery cadence');
            next = value;
            scheduled.delete(hit[0][0]);
            await hit[0][1].fn();
        },
        delays: () => [...scheduled.values()].map(t => t.delay),
        rotate() {
            const hit = [...rotations.values()];
            if (hit.length !== 1 || hit[0].delay !== 3000) throw new Error('unexpected rotation cadence');
            hit[0].fn();
        },
    };
}

const read = `(() => {
    const h = document.querySelector('#page-home .hero-tagline');
    const s = document.querySelector('#hero-tagline-static');
    const g = document.querySelector('#hero-tagline-generated');
    const display = el => { const c = getComputedStyle(el); return c.display !== 'none' && c.visibility === 'visible'; };
    return { viewport: [innerWidth, innerHeight], h1: document.querySelectorAll('#page-home h1').length,
        text: h.innerText.replace(/\\s+/g, ' ').trim(), fallback: display(s), generated: display(g),
        authoredAria: s.getAttribute('aria-hidden'), noLive: !h.closest('[aria-live]') && !h.querySelector('[aria-live]'),
        height: h.getBoundingClientRect().height, fits: h.scrollWidth <= h.clientWidth + 1,
        buttonVisible: document.querySelector('#page-home .hb-stream').getBoundingClientRect().bottom < innerHeight };
})()`;

(async () => {
    const tmp = crawl.tempEnv('hero-headline');
    let browser;
    try {
        // Connect to Chromium before LIVE_DRILL installs the server's outbound guards.
        browser = await h.launch({ args: ['--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'] });
        const srv = await crawl.boot(tmp);
        for (const [width, height] of [[390, 844], [1280, 900]]) {
            const context = await browser.newContext();
            const page = await h.openPage(browser, context, { width, height });
            await page.send('Page.addScriptToEvaluateOnNewDocument', { source: '(' + installFixture.toString() + ')()' });
            const expect = async (generated, label, audience = 'copper radio makers') => {
                const found = await page.evaluate(read);
                assert.deepStrictEqual(found.viewport, [width, height]);
                assert.strictEqual(found.h1, 1, label + ': one headline');
                assert.strictEqual(found.text, generated ? 'Live streaming for ' + audience : authored, label);
                assert.strictEqual(found.fallback, !generated, label);
                assert.strictEqual(found.generated, generated, label);
                assert.strictEqual(found.authoredAria, generated ? 'true' : null, label);
                assert.ok(found.noLive && found.fits && found.buttonVisible, label + ': no live announcements, clipping or hidden Go live button');
                const ax = await page.send('Accessibility.getFullAXTree');
                const words = ax.nodes.filter(n => !n.ignored && n.role?.value === 'StaticText').map(n => n.name?.value).join(' ');
                assert.strictEqual(words.includes(authored), !generated, label + ': canonical label in accessibility tree');
                assert.strictEqual(words.includes(audience), generated, label + ': generated label in accessibility tree');
                return found;
            };
            await page.goto(srv.base + '/', { maxMs: 15000 });
            await h.eventually(async () => assert.strictEqual(await page.evaluate('heroFixture.ready()'), true), { timeout: 12000 });
            const first = await expect(false, 'first paint before any answer');
            await page.evaluate('heroFixture.initial(' + JSON.stringify(unavailable) + ')');
            await h.eventually(async () => assert.deepStrictEqual(await page.evaluate('heroFixture.delays()'), [60000]), { timeout: 6000 });
            await expect(false, 'ai:false arrays are not a batch');
            await page.evaluate('heroFixture.poll(' + JSON.stringify(ready) + ', 60000)');
            const shown = await expect(true, 'bounded cold recovery without navigation');
            assert.strictEqual(shown.height, first.height, 'revealing this audience preserves the tagline geometry');
            await page.evaluate('heroFixture.poll(' + JSON.stringify(unavailable) + ', 60000)');
            await expect(true, 'a later unavailable result retains last good');
            await page.evaluate('heroFixture.poll(' + JSON.stringify(invalid) + ', 120000)');
            await expect(true, 'a malformed newer result retains last good');
            await page.evaluate('heroFixture.poll(' + JSON.stringify(stale) + ', 240000)');
            await expect(true, 'an older successful result retains last good');
            assert.deepStrictEqual(await page.evaluate('heroFixture.delays()'), [300000]);
            await page.evaluate('heroFixture.rotate()');
            await h.eventually(async () => assert.strictEqual((await page.evaluate(read)).text, 'Live streaming for night garden painters'), { timeout: 6000 });
            await expect(true, 'a confirmed audience actually rotates', 'night garden painters');
            // A previous release wrote the full hero response into this cache. It must not reveal
            // generated copy before a fresh response, nor block an identical freshly confirmed batch.
            await page.evaluate('localStorage.setItem("ovswr:0:/home/hero", JSON.stringify({v:2, at:Date.now(), d:' + JSON.stringify(ready) + '}))');
            await page.goto(srv.base + '/', { maxMs: 15000 });
            await h.eventually(async () => assert.strictEqual(await page.evaluate('heroFixture.ready()'), true), { timeout: 12000 });
            await expect(false, 'reload still starts with authored markup despite warm old cache');
            await page.evaluate('heroFixture.initial(' + JSON.stringify(ready) + ')');
            await h.eventually(async () => assert.strictEqual((await page.evaluate(read)).generated, true), { timeout: 6000 });
            await expect(true, 'identical fresh response unlocks the generated audience');
            await page.evaluate('_stopHeroSlogans(_heroSloganView)');
            assert.deepStrictEqual(await page.evaluate('heroFixture.delays()'), [], 'view teardown cancels its pending recovery');
            await expect(false, 'teardown restores the authored tagline on the retained DOM');
            await page.close();
            await context.dispose();
        }
        console.log('hero-ai-headline: real 390x844 and 1280x900 shells preserve authored paint, bounded recovery, accessibility and last-good copy');
    } finally {
        await browser?.close().catch(() => {});
        tmp.cleanup();
    }
    process.exit(0);
})().catch(error => { console.error(error); process.exit(1); });
