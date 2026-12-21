'use strict';
// Real Live shell, fragment, CSS and app-home startup. Only the public hero response and its
// minute-scale timeout are controlled; no provider, auth or external service traffic.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const h = require('openvibe-shared/browser-harness');
const crawl = require('./security-crawl');

const authored = 'Go live from your browser, watch streams and catch up on recordings from independent creators.';
const fullStyles = ['/css/style.css', '/css/features/home.css'];
const fragment = fs.readFileSync(path.join(__dirname, '../public/fragments/home.html'), 'utf8');
assert.doesNotMatch(fragment.match(/<div class="hero-stats"[^>]*>[^]*?<\/div>/)[0], /ovsk-bar/, 'the hero never ships stat skeletons');
assert.ok(fragment.includes('id="hero-tagline-static">' + authored));
assert.match(fragment, /id="hero-tagline-generated" hidden><span class="hero-activity" id="hero-activity">Live streaming<\/span> for /);
// 12-18: the OpenVibe row sits under the headline (the owner: "expand beyond Live"), and the AI headline stays above it
// (the owner, 14:38: the authored sentence alone is "lame, not generated").
// 12-19 (the owner): the words are the sites' own names by their domain (AI Experts, Bot, Chat, Codes …; Agents stays for now), as chips
const NET = ['AI Experts', 'Agents', 'Bot', 'Chat', 'Codes', 'Community', 'Compare', 'Games', 'Live', 'Video', 'Services', 'Exchange', '50 more'];
assert.match(fragment, /<p class="hero-net" aria-label="OpenVibe is more than Live">/);
assert.match(fragment, /<b class="hn-here" aria-current="page" style="--c:#ff4d6d">Live<i class="hn-sheen" aria-hidden="true"><\/i><\/b>/, 'Live is marked as the site you are on');
if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) {
    console.log('hero-ai-headline: skipped (no Chrome)');
    process.exit(0);
}
const now = Date.now();
const unavailable = { slogans: { ai: false, audiences: ['Never show this authored candidate'], next_at: null, updated_at: null } };
const ready = { slogans: { ai: true, audiences: ['copper radio makers', 'weekend astronomy clubs with handheld telescopes', 'wooden boat builders', 'river map readers'], quips: [],
    updated_at: now - 24 * 60 * 60 * 1000, next_at: now - 11 * 60 * 1000 } };
const overdueWithQuips = { slogans: { ...ready.slogans, quips: ['Synthetic garden quip one', 'Synthetic garden quip two'] } };
const future = { slogans: { ...overdueWithQuips.slogans, updated_at: now - 60 * 1000, next_at: now + 60 * 60 * 1000 } };
const stale = { slogans: { ...ready.slogans, audiences: ['obsolete synthetic audience'], updated_at: ready.slogans.updated_at - 1 } };
const invalid = { slogans: { ...ready.slogans, audiences: [{ bad: true }, '  '], updated_at: ready.slogans.updated_at + 1 } };

function installFixture(scheme) {
    if (location.origin !== 'null') {
        localStorage.setItem('ov_theme', JSON.stringify({ id: scheme === 'light' ? 'snowfall' : 'frost' }));
        localStorage.setItem('ov_display', JSON.stringify({ scheme: 'manual', motion: 'full' }));
    }
    const nativeFetch = window.fetch.bind(window), nativeSet = window.setTimeout.bind(window), nativeClear = window.clearTimeout.bind(window);
    const nativeInterval = window.setInterval.bind(window), nativeClearInterval = window.clearInterval.bind(window);
    const scheduled = new Map(), rotations = new Map();
    let id = -1, next, pending, hold = true, calls = 0;
    window.fetch = (input, options) => {
        const target = new URL(typeof input === 'string' ? input : input.url || input, location.href);
        if (target.origin !== location.origin || target.pathname !== '/api/home/hero') return nativeFetch(input, options);
        calls++;
        const respond = data => new Response(JSON.stringify(data), { headers: { 'Content-Type': 'application/json' } });
        if (!hold) return Promise.resolve(respond(next));
        hold = false;
        return new Promise(resolve => { pending = value => resolve(respond(value)); });
    };
    window.setTimeout = (fn, delay, ...args) => {
        if (typeof fn !== 'function' || fn.name !== 'pollHeroSlogans') return nativeSet(fn, delay, ...args);
        scheduled.set(id, { fn, delay });
        return id--;
    };
    window.clearTimeout = (key) => scheduled.delete(key) || nativeClear(key);
    window.setInterval = (fn, delay, ...args) => {
        if (typeof fn !== 'function' || fn.name !== 'rotateHeroCopy') return nativeInterval(fn, delay, ...args);
        rotations.set(id, { fn, delay });
        return id--;
    };
    window.clearInterval = (key) => rotations.delete(key) || nativeClearInterval(key);
    window.heroFixture = {
        calls: () => calls,
        ready: () => typeof pending === 'function',
        holdNext() { hold = true; },
        initial(value) { const reply = pending; pending = null; reply(value); },
        async poll(value, delay) {
            const hit = [...scheduled];
            if (hit.length !== 1 || hit[0][1].delay !== delay) throw new Error('unexpected recovery cadence');
            next = value;
            scheduled.delete(hit[0][0]);
            await hit[0][1].fn();
        },
        delays: () => [...scheduled.values()].map(t => t.delay),
        intervals: () => [...rotations.values()].map(t => t.delay).sort((a, b) => a - b),
        tick(delay) {
            const hit = [...rotations.values()].find(t => t.delay === delay);
            if (!hit) throw new Error('no timer at ' + delay + 'ms');
            hit.fn();
        },
    };
}

const read = `(() => {
    const h = document.querySelector('#page-home .hero-tagline');
    const s = document.querySelector('#hero-tagline-static');
    const g = document.querySelector('#hero-tagline-generated');
    const n = document.querySelector('#page-home .hero-net');
    const q = document.querySelector('#hero-quip');
    const p = document.querySelector('#hero-copy-pause');
    const t = document.querySelector('#hero-slogan-timer');
    const timerText = document.createRange();
    timerText.selectNodeContents(t);
    const btn = document.querySelector('#page-home .hb-stream').getBoundingClientRect();
    const display = el => { const c = getComputedStyle(el); return c.display !== 'none' && c.visibility === 'visible'; };
    return { viewport: [innerWidth, innerHeight], h1: document.querySelectorAll('#page-home h1').length,
        shimmer: getComputedStyle(h, '::after').content,
        controlsHeight: t.parentElement.getBoundingClientRect().height,
        text: h.innerText.replace(/\\s+/g, ' ').trim(), fallback: display(s), generated: display(g),
        net: n ? [...n.children].map(e => e.textContent.trim()) : [], netHrefs: n ? [...n.querySelectorAll('a')].map(a => a.href) : [],
        netFits: n ? n.scrollWidth <= n.clientWidth + 1 && n.getBoundingClientRect().right <= innerWidth : false,
        netHere: n ? (n.querySelector('[aria-current="page"]') || {}).textContent : null,
        authoredAria: s.getAttribute('aria-hidden'), noLive: !h.closest('[aria-live]') && !h.querySelector('[aria-live]'),
        height: h.getBoundingClientRect().height, fits: h.scrollWidth <= h.clientWidth + 1,
        buttonVisible: btn.bottom < innerHeight, buttonTop: btn.top, buttonLeft: btn.left,
        timerHeight: t.getBoundingClientRect().height, timerAria: t.getAttribute('aria-hidden'),
        timerWraps: timerText.getBoundingClientRect().height > parseFloat(getComputedStyle(t).lineHeight),
        timerFits: t.scrollWidth <= t.clientWidth + 1,
        quip: q.textContent, quipVisible: q.classList.contains('visible'),
        motion: document.documentElement.dataset.ovMotion, scheme: document.documentElement.dataset.themeMode,
        pause: display(p), paused: p.getAttribute('aria-pressed'),
        background: getComputedStyle(document.documentElement).getPropertyValue('--bg-primary').trim(),
        rotationStyles: new Set([...document.styleSheets].flatMap(sheet => {
            if (!sheet.href) return [];
            const url = new URL(sheet.href);
            if (url.origin !== location.origin || !${JSON.stringify(fullStyles)}.includes(url.pathname)) return [];
            try { return sheet.cssRules.length ? [url.pathname] : []; }
            catch (err) { if (err.name === 'SecurityError') return []; throw err; }
        })).size };
})()`;

(async () => {
    const tmp = crawl.tempEnv('hero-headline');
    let browser;
    const regressions = [];
    const compare = (actual, expected, message) => {
        try { assert.deepStrictEqual(actual, expected, message); }
        catch (err) { regressions.push(err); }
    };
    try {
        // Connect to Chromium before LIVE_DRILL installs the server's outbound guards.
        browser = await h.launch({ args: ['--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'] });
        const srv = await crawl.boot(tmp);
        // The four viewport/theme combos are independent pages on one browser (each with its own
        // context and fixture): run them together instead of one after another.
        const combo = async (width, height, scheme) => {
            const context = await browser.newContext();
            const page = await h.openPage(browser, context, { width, height });
            await page.send('Page.addScriptToEvaluateOnNewDocument', { source: '(' + installFixture.toString() + ')(' + JSON.stringify(scheme) + ')' });
            // Fail only the two deferred assets at the request stage. Checking populated rules below
            // distinguishes applied CSS from empty stylesheet objects left by a failed link.
            let blockError;
            page.on('Fetch.requestPaused', ({ requestId }) => {
                page.send('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' })
                    .catch(err => { blockError = err; });
            });
            await page.send('Fetch.enable', {
                patterns: fullStyles.map(url => ({ urlPattern: srv.base + url + '*' })),
            });
            const expect = async (generated, label, audience = 'copper radio makers') => {
                const found = await page.evaluate(read);
                assert.deepStrictEqual(found.viewport, [width, height]);
                assert.strictEqual(found.scheme, scheme, label + ': actual theme');
                assert.strictEqual(found.background, scheme === 'light' ? '#f2f8fb' : '#08111b', label + ': theme CSS tokens');
                assert.strictEqual(found.h1, 1, label + ': one headline');
                assert.strictEqual(found.text, generated ? 'Live streaming for ' + audience : authored, label);
                assert.strictEqual(found.fallback, !generated, label);
                assert.strictEqual(found.shimmer, 'none', label + ': no headline shimmer');
                assert.strictEqual(found.generated, generated, label);
                assert.strictEqual(found.authoredAria, generated ? 'true' : null, label);
                assert.deepStrictEqual(found.net, NET, label + ': the OpenVibe row');
                assert.strictEqual(found.netHere, 'Live', label + ': Live marked as here');
                assert.ok(found.netFits, label + ': the row fits the width');
                assert.ok(found.netHrefs.length === 12 && found.netHrefs.every(u => /^https:\/\/openvibe\.[a-z]+\/(#network)?$/.test(u)), label + ': each word opens its site');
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
            assert.strictEqual(first.controlsHeight, 0, 'cold first paint has no empty controls row');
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
            assert.strictEqual(shown.rotationStyles, 0, 'the first AI phrase arrived before either full stylesheet');
            assert.ifError(blockError);
            await page.send('Fetch.disable');
            await page.evaluate("Promise.all(" + JSON.stringify(fullStyles) + ".map(url => new Promise((resolve, reject) => { const link = document.createElement('link'); link.rel='stylesheet'; link.href=url; link.onload=resolve; link.onerror=reject; document.head.append(link); })))");
            const loaded = await expect(true, 'late styles retain a single headline');
            assert.equal(loaded.rotationStyles, 2);
            assert.strictEqual(loaded.height, shown.height, 'late styles do not jump the headline');
            await page.evaluate('heroFixture.tick(3000)');
            const rotated = await expect(true, 'a confirmed audience actually rotates, without a blank frame', 'weekend astronomy clubs with handheld telescopes');
            assert.equal(rotated.height, loaded.height, 'the long phrase fits the reserved headline');
            assert.equal(rotated.buttonTop, loaded.buttonTop, 'rotating the headline preserves the CTA top');
            const mode = motion => page.evaluate('OpenVibeThemeLoader.display.set({motion:' + JSON.stringify(motion) + '}, {local:true, noRepaint:true})');
            await mode('off');
            const off = await expect(true, 'Motion Off during rotation keeps the displayed AI copy', 'weekend astronomy clubs with handheld telescopes');
            assert.deepEqual([off.motion, off.pause, await page.evaluate('heroFixture.intervals()')], ['off', false, []]);
            await mode('reduced');
            assert.deepEqual(await page.evaluate('heroFixture.intervals()'), [6000], 'Calm rotates at half pace');
            await page.evaluate('heroFixture.tick(6000)');
            await expect(true, 'Calm swaps without animation', 'wooden boat builders');
            assert.equal(await page.evaluate("document.getElementById('hero-rotate').getAnimations().length"), 0);
            // A previous release wrote the full hero response into this cache. It must not reveal
            // generated copy before a fresh response, nor block an identical freshly confirmed batch.
            await page.evaluate('localStorage.setItem("ovswr:0:/home/hero", JSON.stringify({v:2, at:Date.now(), d:' + JSON.stringify(overdueWithQuips) + '}))');
            await page.goto(srv.base + '/', { maxMs: 15000 });
            await h.eventually(async () => assert.strictEqual(await page.evaluate('heroFixture.ready()'), true), { timeout: 12000 });
            // Simulate less inline space from wider fonts beside Pause on phones, which wrapped the countdown on CI.
            if (width === 390) await page.evaluate("document.getElementById('hero-slogan-timer').style.maxInlineSize = '150px'");
            const noTimer = await expect(false, 'reload still starts with authored markup despite warm old cache');
            await page.evaluate('heroFixture.initial(' + JSON.stringify(overdueWithQuips) + ')');
            await h.eventually(async () => assert.strictEqual((await page.evaluate(read)).generated, true), { timeout: 6000 });
            const beforeTimer = await expect(true, 'identical fresh response unlocks the generated audience');
            assert.deepEqual(await page.evaluate('heroFixture.intervals()'), [3000, 5000], 'full motion starts both text loops');
            // Activate the visible native button with the keyboard, in the middle of a Full-mode animation.
            await page.evaluate("heroFixture.tick(5000); document.getElementById('hero-copy-pause').focus()");
            assert.equal(await page.evaluate('document.activeElement.id'), 'hero-copy-pause');
            await page.send('Input.dispatchKeyEvent', {
                type: 'keyDown', key: 'Enter', code: 'Enter', text: '\r', unmodifiedText: '\r', windowsVirtualKeyCode: 13,
            });
            await page.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
            const paused = await expect(true, 'Pause freezes both lines during rotation');
            assert.deepEqual([paused.paused, paused.quip, paused.quipVisible, await page.evaluate('heroFixture.intervals()')],
                ['true', 'Synthetic garden quip two', true, []]);
            assert.equal(await page.evaluate("document.getElementById('hero-quip').getAnimations().length"), 0, 'Pause cancels the effect');
            await page.evaluate("document.getElementById('hero-copy-pause').click()");
            assert.deepEqual(await page.evaluate('heroFixture.intervals()'), [3000, 5000], 'resume restarts both clocks');

            // Keep headline and quip text fixed across an on-time batch so this measures only the timer.
            await page.evaluate('heroFixture.poll(' + JSON.stringify(future) + ', 60000)');
            await h.eventually(async () => assert.ok(await page.evaluate("document.querySelector('#hero-slogan-timer b[data-clock]') !== null")), { timeout: 6000 });
            const withTimer = await expect(true, 'future-dated batch shows the countdown');
            assert.ok(withTimer.timerFits && withTimer.timerHeight > 0, 'the countdown fits at its content height');
            if (width === 390) assert.ok(withTimer.timerWraps, 'the constrained countdown wraps');
            compare([withTimer.buttonLeft, beforeTimer.buttonLeft], [noTimer.buttonLeft, noTimer.buttonLeft],
                width + 'px: countdown preserves CTA alignment');
            compare([noTimer.timerHeight, beforeTimer.timerHeight], [0, 0],
                width + 'px: missing and overdue countdowns use no height');
            compare([noTimer.timerAria, beforeTimer.timerAria, withTimer.timerAria], ['true', 'true', null],
                width + 'px: placeholder is hidden from AT');
            console.log(`hero-ai-headline: ${width}px ${scheme} CTA top ${beforeTimer.buttonTop} → ${withTimer.buttonTop}; timer slot ${beforeTimer.timerHeight} → ${withTimer.timerHeight}`);

            // Leave during a real quip animation, then come back to the retained home page.
            const keptQuip = await page.evaluate(`(() => {
                heroFixture.tick(5000);
                const quip = document.getElementById('hero-quip').textContent;
                window.keptHome = document.getElementById('page-home');
                navigate('/content');
                return quip;
            })()`);
            await h.eventually(async () => assert.strictEqual(await page.evaluate("location.pathname === '/content' && !window.keptHome.classList.contains('active')"), true), { timeout: 6000 });
            await page.evaluate("heroFixture.holdNext(); navigate('/');");
            await h.eventually(async () => assert.strictEqual(await page.evaluate("window.keptHome === document.getElementById('page-home') && heroFixture.ready()"), true), { timeout: 12000 });
            const back = await expect(true, 'SPA re-entry retains the displayed copy while refreshing');
            compare([back.quip, back.quipVisible], [keptQuip, true], width + 'px: mid-fade teardown retains the displayed quip');
            assert.deepEqual(await page.evaluate('heroFixture.intervals()'), [], 'old context has no clocks');
            await page.evaluate('heroFixture.initial(' + JSON.stringify(unavailable) + ');');
            await h.eventually(async () => assert.strictEqual(await page.evaluate('_heroSloganView.loading'), false), { timeout: 6000 });
            const noBatch = await expect(true, 'SPA re-entry keeps the last batch through an unavailable result');
            compare([noBatch.quip, noBatch.quipVisible], [keptQuip, true], width + 'px: the old fade cannot overwrite or hide the quip');
            await page.close();
            await context.dispose();
        };
        await Promise.all([[390, 844], [1280, 900]].flatMap(([width, height]) => ['light', 'dark'].map((scheme) => combo(width, height, scheme))));
        if (regressions.length) throw new AggregateError(regressions, 'Hero countdown/re-entry regressions');
        console.log('hero-ai-headline: 390x844 and 1280x900 in light and dark, first paint, bounded recovery, motion and accessible pause');
    } finally {
        await browser?.close().catch(() => {});
        tmp.cleanup();
    }
    process.exit(0);
})().catch(error => { console.error(error); process.exit(1); });
