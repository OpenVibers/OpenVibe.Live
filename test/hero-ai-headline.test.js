'use strict';
// Real Live shell, fragment, CSS and app-home startup with controlled hero responses and
// timers. The drill blocks provider, auth and external service traffic.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const h = require('openvibe-shared/browser-harness');
const crawl = require('./security-crawl');

const authored = 'Go live from your browser and watch independent creators.';
const fullStyles = ['/css/style.css', '/css/features/home.css'];
const fragment = fs.readFileSync(path.join(__dirname, '../public/fragments/home.html'), 'utf8');
assert.doesNotMatch(fragment.match(/<div class="hero-stats"[^>]*>[^]*?<\/div>/)[0], /ovsk-bar/, 'the hero never ships stat skeletons');
assert.ok(fragment.includes('id="hero-tagline-static">' + authored));
assert.match(fragment, /id="hero-tagline-generated" hidden><span class="hero-activity" id="hero-activity">Live streaming<\/span> for /);
// 12-21 (the owner: "take on the app style view that all the other domains have"): the site names and the five tiles are one
// row of apps now, drawn by the server (server/web/home-app-row.js); test/home-app-row.test.js checks what is in it.
const APPS = ['Chat', 'Games', 'Tools', 'Build & Mod'];
assert.match(fragment, /<div class="hero-apps" id="hero-apps"><\/div>/);
if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) {
    console.log('hero-ai-headline: skipped (no Chrome)');
    process.exit(0);
}
const now = Date.now();
const unavailable = { slogans: { ai: false, audiences: ['Never show this authored candidate'], next_at: null, updated_at: null } };
const ready = { slogans: { ai: true, audiences: ['copper radio makers', 'weekend astronomy clubs with handheld telescopes', 'wooden boat builders', 'river map readers'], quips: [],
    updated_at: now - 24 * 60 * 60 * 1000, next_at: now - 11 * 60 * 1000 } };
const overdueWithQuips = { slogans: { ...ready.slogans, quips: ['Synthetic garden quip one', 'Synthetic garden quip two'] } };
const future = { slogans: { ...overdueWithQuips.slogans,
    quips: ['In the late evening, the neighborhood garden club gathers to talk about planting seeds and sharing the next harvest.', 'Synthetic garden quip two'],
    updated_at: now - 60 * 1000, next_at: now + 60 * 60 * 1000 } };
const stale = { slogans: { ...ready.slogans, audiences: ['obsolete synthetic audience'], updated_at: ready.slogans.updated_at - 1 } };
const invalid = { slogans: { ...ready.slogans, audiences: [{ bad: true }, '  '], updated_at: ready.slogans.updated_at + 1 } };
const localized = '古いラジオの修理や手作りの望遠鏡で夜空を観ながら仲間と週末の小さな発見を分かち合う人たち';
const wideAudience = (localized + localized).slice(0, 60);
const wideQuip = (localized + '。').repeat(4).slice(0, 120);
const wideActivity = (localized + localized).replaceAll('。', '').slice(0, 60);
const chatStats = `(() => ['weeklyActive', 'chatMessages'].map(key => {
    const number = document.querySelector('#hero-stats .hero-stat-strip [data-stat="' + key + '"] .hero-stat-num');
    return [number.querySelector('.ovnum-sr')?.textContent ?? number.textContent, number.getAttribute('aria-label')];
}))()`;

function installFixture(scheme, documentId) {
    if (location.origin !== 'null') {
        localStorage.setItem('ov_theme', JSON.stringify({ id: scheme === 'light' ? 'paper' : 'vibe' }));
        localStorage.setItem('ov_display', JSON.stringify({ seasonal: 'off', scheme: 'manual', motion: 'full' }));
    }
    const nativeFetch = window.fetch.bind(window), nativeSet = window.setTimeout.bind(window), nativeClear = window.clearTimeout.bind(window);
    const nativeInterval = window.setInterval.bind(window), nativeClearInterval = window.clearInterval.bind(window);
    const scheduled = new Map(), rotations = new Map(), statsPolls = new Map();
    const response = (body, status = 200) => new Response(JSON.stringify(body), {
        status, headers: { 'Content-Type': 'application/json' },
    });
    let id = -1, elapsed = 0, next, pending, hold = true, calls = 0, observedAt = 0, pulse;
    window.fetch = (input, options) => {
        const target = new URL(typeof input === 'string' ? input : input.url || input, location.href);
        if (target.origin !== location.origin) return nativeFetch(input, options);
        if (target.pathname === '/api/home/stats-live' && pulse !== undefined) return Promise.resolve(response(pulse));
        if (target.pathname !== '/api/home/hero') return nativeFetch(input, options);
        calls++;
        const respond = data => {
            observedAt = Math.max(Date.now(), observedAt + 1);
            const payload = data?.slogans ? { ...data, slogans: { ...data.slogans, observed_at: observedAt } } : data;
            return response(payload, data?.fixtureOutage === true ? 503 : 200);
        };
        if (!hold) return Promise.resolve(respond(next));
        hold = false;
        return new Promise(resolve => {
            pending = value => resolve(respond(value));
            if (window === window.top) window.heroFixtureReady(String(documentId));
        });
    };
    window.setTimeout = (fn, delay, ...args) => {
        if (typeof fn === 'function' && fn.name === 'tick' && delay === 10000) {
            statsPolls.set(id, fn);
            return id--;
        }
        if (typeof fn !== 'function' || fn.name !== 'pollHeroSlogans') return nativeSet(fn, delay, ...args);
        scheduled.set(id, { fn, delay });
        return id--;
    };
    window.clearTimeout = (key) => scheduled.delete(key) || statsPolls.delete(key) || nativeClear(key);
    window.setInterval = (fn, delay, ...args) => {
        if (typeof fn !== 'function' || fn.name !== 'rotateHeroCopy') return nativeInterval(fn, delay, ...args);
        if (!(delay > 0)) throw new Error('a hero rotation needs a positive interval');
        rotations.set(id, { fn, delay, due: elapsed + delay });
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
        async pulse(value) {
            const hit = [...statsPolls].at(-1);
            if (!hit) throw new Error('no live stats poll');
            pulse = value;
            statsPolls.delete(hit[0]);
            try { await hit[1](); } finally { pulse = undefined; }
        },
        delays: () => [...scheduled.values()].map(t => t.delay),
        intervals: () => [...rotations.values()].map(t => t.delay).sort((a, b) => a - b),
        // Advance both tracks on one clock while leaving real browser animations intact. The time passes with someone at the
        // page, so a pointer moves first: left untouched for 8 s of real time the hero rests (home-rest.js) and turns no
        // headline, and this test takes longer than that. { untouched: true } moves the clock without them.
        advance(ms, { untouched = false } = {}) {
            if (!untouched) window.dispatchEvent(new Event('pointermove'));
            const end = elapsed + ms;
            for (;;) {
                const next = [...rotations.values()].sort((a, b) => a.due - b.due)[0];
                if (!next || next.due > end) break;
                elapsed = next.due;
                next.due += next.delay;
                next.fn();
            }
            elapsed = end;
        },
    };
}

const read = `(() => {
    const h = document.querySelector('#page-home .hero-tagline');
    const s = document.querySelector('#hero-tagline-static');
    const g = document.querySelector('#hero-tagline-generated');
    const n = document.querySelector('#page-home .ov-app-row');
    const q = document.querySelector('#hero-quip');
    const p = document.querySelector('#hero-copy-pause');
    const t = document.querySelector('#hero-slogan-timer');
    const cta = document.querySelector('#page-home .hb-stream');
    const btn = cta.getBoundingClientRect();
    const hits = [btn.top + 1, (btn.top + btn.bottom) / 2, btn.bottom - 1].map(y =>
        document.elementFromPoint((btn.left + btn.right) / 2, y));
    const bar = document.querySelector('.ovnav-appbar');
    const barRect = bar?.getBoundingClientRect();
    const display = el => { const c = getComputedStyle(el); return c.display !== 'none' && c.visibility === 'visible'; };
    // Where the words really are: every line of text inside its box, no box that cuts, and nothing over the next one.
    const lines = el => { const r = document.createRange(); r.selectNodeContents(el); return [...r.getClientRects()].filter(b => b.width > 0); };
    const cut = [], head = display(s) ? s : g;
    for (const [name, el, below] of [['headline', head, q.getBoundingClientRect().top], ['quip', q, (t.parentElement.offsetHeight ? t.parentElement : cta).getBoundingClientRect().top]]) {   // the row under it, or Go Live when that row is empty
        const box = el.getBoundingClientRect();
        if (getComputedStyle(el).overflowY !== 'visible' && el.scrollHeight > el.clientHeight + 1) cut.push(name + ' is clipped: ' + [el.scrollHeight, el.clientHeight]);
        for (const b of lines(el)) {
            if (b.top < box.top - 6 || b.bottom > box.bottom + 6) cut.push(name + ' leaves its box: ' + [b.top, b.bottom, box.top, box.bottom]);
            if (b.left < -1 || b.right > innerWidth + 1) cut.push(name + ' leaves the screen: ' + [b.left, b.right]);
            if (b.bottom > below + 4) cut.push(name + ' runs over what is below: ' + [b.bottom, below]);
        }
    }
    return { cut, viewport: [innerWidth, innerHeight], h1: document.querySelectorAll('#page-home h1').length,
        shimmer: getComputedStyle(h, '::after').content,
        controlsHeight: t.parentElement.getBoundingClientRect().height,
        text: [...h.children].filter((c) => !c.classList.contains('hero-ghost') && c.getClientRects().length).map((c) => c.innerText).join(' ').replace(/\\s+/g, ' ').trim(), fallback: display(s), generated: display(g),
        apps: n ? [...n.querySelectorAll('.ov-row-name')].map(e => e.textContent.trim()) : [],
        appLinks: n ? [...n.querySelectorAll('a[href]')].map(a => a.href) : [],
        appsFit: n ? n.getBoundingClientRect().left >= -1 && n.getBoundingClientRect().right <= document.documentElement.clientWidth + 1 && document.documentElement.scrollWidth <= document.documentElement.clientWidth : false,
        appTapTargets: n ? [...n.querySelectorAll('a[href]')].every(a => {
            const r = a.getBoundingClientRect();
            return r.width >= 44 && r.height >= 44;
        }) : false,
        authoredAria: s.getAttribute('aria-hidden'), noLive: !h.closest('[aria-live]') && !h.querySelector('[aria-live]'),
        height: h.getBoundingClientRect().height, fits: h.scrollWidth <= h.clientWidth + 1,
        buttonVisible: btn.top >= 0 && btn.bottom < innerHeight && btn.left >= 0 && btn.right <= innerWidth, buttonBottom: btn.bottom, buttonTop: btn.top, buttonLeft: btn.left,
        buttonUncovered: hits.every(target => cta.contains(target)),
        appBarTop: barRect?.height > 0 && getComputedStyle(bar).visibility === 'visible' ? barRect.top : null,
        timerHeight: t.getBoundingClientRect().height, timerAria: t.getAttribute('aria-hidden'),
        timerWraps: t.clientHeight > parseFloat(getComputedStyle(t).lineHeight) + 1,
        timerFits: t.scrollWidth <= t.clientWidth + 1,
        quip: q.textContent, quipVisible: q.classList.contains('visible'),
        motion: document.documentElement.dataset.ovMotion, scheme: document.documentElement.dataset.themeMode,
        theme: document.documentElement.dataset.theme,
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
    let browser, context, page;
    const regressions = [];
    const compare = (actual, expected, message) => {
        try { assert.deepStrictEqual(actual, expected, message); }
        catch (err) { regressions.push(err); }
    };
    try {
        // Connect to Chromium before LIVE_DRILL installs the server's outbound guards.
        browser = await h.launch({ args: ['--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'] });
        const srv = await crawl.boot(tmp);
        context = await browser.newContext();
        page = await h.openPage(browser, context, { width: 390, height: 844 });
        let fixtureId, documentId = 0, blockRequests, notifyReady, documentRoot;
        await page.send('Runtime.addBinding', { name: 'heroFixtureReady' });
        page.on('Runtime.bindingCalled', ({ name, payload }) => {
            if (name === 'heroFixtureReady') notifyReady?.(payload);
        });
        const openHome = async scheme => {
            documentRoot = null;
            if (fixtureId) await page.send('Page.removeScriptToEvaluateOnNewDocument', { identifier: fixtureId });
            const id = ++documentId;
            const source = '(' + installFixture.toString() + ')(' + JSON.stringify(scheme) + ', ' + id + ')';
            ({ identifier: fixtureId } = await page.send('Page.addScriptToEvaluateOnNewDocument', { source }));
            // Only the requested document's held reply can complete this navigation.
            let deadline;
            const ready = new Promise((resolve, reject) => {
                notifyReady = payload => { if (payload === String(id)) resolve(); };
                deadline = setTimeout(() => reject(new Error('The newly mounted hero did not request its data')), 12000);
            });
            try {
                const navigation = page.send('Page.navigate', { url: srv.base + '/' })
                    .then(result => assert.ifError(result.errorText));
                await Promise.all([navigation, ready]);
            } finally {
                clearTimeout(deadline);
                notifyReady = null;
            }
        };
        const resetPage = async (width, height) => {
            if (documentId) {
                await page.evaluate('sessionStorage.clear()');
                const navigation = await page.send('Page.navigate', { url: 'about:blank' });
                assert.ifError(navigation.errorText);
                await h.eventually(async () => assert.equal(await page.evaluate('location.href'), 'about:blank'));
            }
            await page.send('Storage.clearDataForOrigin', { origin: srv.base, storageTypes: 'all' });
            const mobile = width < 700;
            const ua = mobile
                ? browser.userAgent.replace(/\([^)]*\)/, '(Linux; Android 10; K)').replace(/ Safari\//, ' Mobile Safari/')
                : browser.userAgent;
            await Promise.all([
                page.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile }),
                page.send('Emulation.setTouchEmulationEnabled', { enabled: mobile, ...(mobile ? { maxTouchPoints: 5 } : {}) }),
                page.send('Network.setUserAgentOverride', { userAgent: ua + ' OpenVibe-BrowserCheck/1' }),
            ]);
        };
        page.on('Fetch.requestPaused', ({ requestId }) => {
            blockRequests.push(page.send('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' })
                .then(() => null, error => error));
        });
        const combo = async (width, height, scheme) => {
            await resetPage(width, height);
            // A classic scrollbar takes room from the page, and a row as wide as the window then sticks out (12-21).
            await page.send('Emulation.setScrollbarsHidden', { hidden: width < 700 });
            // Fail only the two deferred assets at the request stage. Checking populated rules below
            // distinguishes applied CSS from empty stylesheet objects left by a failed link.
            blockRequests = [];
            await page.send('Fetch.enable', {
                patterns: fullStyles.map(url => ({ urlPattern: srv.base + url + '*' })),
            });
            const expect = async (generated, label, audience = 'copper radio makers') => {
                // What the next frame draws: the headline's sizes and room are written in the Frame's beat (app-home.js _measureHeroCopy).
                await page.evaluate('new Promise((ok) => requestAnimationFrame(() => requestAnimationFrame(ok)))');
                // Query all static text in this document, including any duplicate copy outside the hero.
                documentRoot ??= (await page.send('DOM.getDocument', { depth: 0 })).root.backendNodeId;
                const [found, ax] = await Promise.all([
                    page.evaluate(read),
                    page.send('Accessibility.queryAXTree', { backendNodeId: documentRoot, role: 'StaticText' }),
                ]);
                assert.deepStrictEqual(found.viewport, [width, height]);
                assert.strictEqual(found.scheme, scheme, label + ': actual theme');
                assert.strictEqual(found.theme, scheme === 'light' ? 'paper' : 'vibe', label + ': named theme');
                assert.strictEqual(found.background, scheme === 'light' ? '#faf8f5' : '#0a0f1c', label + ': theme CSS tokens');
                assert.strictEqual(found.h1, 1, label + ': one headline');
                assert.strictEqual(found.text, generated ? 'Live streaming for ' + audience : authored, label);
                assert.strictEqual(found.fallback, !generated, label);
                assert.strictEqual(found.shimmer, 'none', label + ': no headline shimmer');
                assert.strictEqual(found.generated, generated, label);
                assert.strictEqual(found.authoredAria, generated ? 'true' : null, label);
                for (const name of APPS) assert.ok(found.apps.includes(name), label + ': the row of apps has ' + name);
                assert.ok(found.appsFit, label + ': the row runs edge to edge and the page does not scroll sideways');
                assert.ok(found.appLinks.length >= 12 && found.appLinks.every(u => /^https?:/.test(u)), label + ': each app opens something');
                assert.ok(found.noLive && found.fits && found.buttonVisible, width + 'px ' + scheme + ' ' + label + ': no live announcements, clipping or hidden Go live button (' + JSON.stringify({ noLive: found.noLive, fits: found.fits, buttonVisible: found.buttonVisible, buttonTop: found.buttonTop, height: found.height }) + ')');
                const words = ax.nodes.filter(n => !n.ignored && n.role?.value === 'StaticText').map(n => n.name?.value).join(' ');
                assert.strictEqual(words.includes(authored), !generated, label + ': canonical label in accessibility tree');
                assert.strictEqual(words.includes(audience), generated, label + ': generated label in accessibility tree');
                return found;
            };
            await openHome(scheme);
            const first = await expect(false, 'first paint before any answer');
            assert.strictEqual(first.controlsHeight, 0, 'cold first paint has no empty controls row');
            if (width === 390) {
                const phone = await h.eventually(async () => {
                    const state = await page.evaluate(read);
                    assert.notEqual(state.appBarTop, null);
                    return state;
                }, { timeout: 6000 });
                compare(phone.buttonUncovered && phone.buttonBottom <= phone.appBarTop, true, scheme + ': first-paint Go Live is above the real appbar (' + phone.buttonBottom + ' vs ' + phone.appBarTop + ')');
                assert.ok(phone.appTapTargets, scheme + ': the apps have 44px touch targets before deferred CSS');
                // Mobile browser chrome can leave a shorter usable viewport than the screen height.
                // Exercise the real Shared appbar without injecting an overlay or changing the page's CSS.
                await page.send('Emulation.setDeviceMetricsOverride', { width, height: 780, deviceScaleFactor: 1, mobile: true });
                const compact = await h.eventually(async () => {
                    const state = await page.evaluate(read);
                    assert.deepStrictEqual(state.viewport, [390, 780]);
                    return state;
                }, { timeout: 6000 });
                assert.notEqual(compact.appBarTop, null);
                compare(compact.buttonVisible && compact.buttonUncovered && compact.buttonBottom <= compact.appBarTop, true,
                    scheme + ': Go Live clears the actual appbar on a compact first viewport (' + compact.buttonBottom + ' vs ' + compact.appBarTop + ')');
                await page.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: true });
                await h.eventually(async () => assert.deepStrictEqual((await page.evaluate(read)).viewport, [width, height]), { timeout: 6000 });
            }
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
            await page.send('Fetch.disable');
            for (const error of await Promise.all(blockRequests)) assert.ifError(error);
            await page.evaluate("Promise.all(" + JSON.stringify(fullStyles) + ".map(url => new Promise((resolve, reject) => { const link = document.createElement('link'); link.rel='stylesheet'; link.href=url; link.onload=resolve; link.onerror=reject; document.head.append(link); })))");
            const loaded = await expect(true, 'late styles retain a single headline');
            assert.equal(loaded.rotationStyles, 2);
            assert.strictEqual(loaded.height, shown.height, 'late styles do not jump the headline');
            assert.strictEqual(loaded.buttonTop, shown.buttonTop, 'late styles do not move Go Live');
            if (width === 390) assert.ok(loaded.buttonUncovered && loaded.appBarTop !== null && loaded.buttonBottom <= loaded.appBarTop,
                scheme + ': late styles keep Go Live above the appbar');
            const turning = await page.evaluate(`(async () => {
                heroFixture.advance(5200);
                await new Promise((ok) => requestAnimationFrame(ok));   // the copies are laid over the line in the Frame's beat
                const copies = [...document.querySelectorAll('.hero-tagline .hero-ghost')], line = document.getElementById('hero-tagline-generated');
                const at = line.getBoundingClientRect(), drawn = copies.map((c) => c.getBoundingClientRect());
                return { copies: copies.length, words: copies.map((c) => c.querySelectorAll('.hero-w').length), last: copies[1]?.textContent.includes('weekend astronomy clubs'),
                    quiet: copies.every((c) => c.getAttribute('aria-hidden') === 'true' && c.inert && !c.querySelector('[id]')), line: getComputedStyle(line).opacity,
                    off: Math.max(...drawn.map((r) => Math.max(Math.abs(r.left - at.left), Math.abs(r.top - at.top)))) };
            })()`);
            assert.deepEqual([turning.copies, turning.last, turning.quiet, turning.line], [2, true, true, '0'], 'the old and the new words turn in two copies, unseen by a screen reader, while the line itself is hidden');
            assert.ok(turning.words.every((n) => n > 3) && turning.off <= 1, 'word by word, exactly over the line: ' + JSON.stringify(turning));
            const rotated = await expect(true, 'a confirmed audience actually rotates, without a blank frame', 'weekend astronomy clubs with handheld telescopes');
            assert.equal(rotated.height, loaded.height, 'the long phrase fits the reserved headline');
            // The words turn in copies over the line: hidden from a screen reader, in its place, and gone when the turn is over.
            await h.eventually(async () => assert.equal(await page.evaluate("document.querySelectorAll('.hero-ghost').length"), 0), { timeout: 8000 });
            assert.equal(rotated.buttonTop, loaded.buttonTop, 'rotating the headline preserves the CTA top');
            const mode = motion => page.evaluate('OpenVibeThemeLoader.display.set({motion:' + JSON.stringify(motion) + '}, {local:true, noRepaint:true})');
            await mode('off');
            const off = await expect(true, 'Motion Off during rotation keeps the displayed AI copy', 'weekend astronomy clubs with handheld telescopes');
            assert.deepEqual([off.motion, off.pause, await page.evaluate('heroFixture.intervals()')], ['off', false, []]);
            await mode('reduced');
            assert.deepEqual(await page.evaluate('heroFixture.intervals()'), [4800, 10400], 'Calm rotates at half pace, the ways to go live too');
            // While the hero rests (data-fx-rest, nobody there) the turn waits; with someone back the next one swaps.
            const resting = on => "document.querySelector('#page-home .hero').toggleAttribute('data-fx-rest', " + on + ')';
            await page.evaluate(resting(true) + "; heroFixture.advance(10400, { untouched: true })");
            await expect(true, 'a resting hero turns no headline', 'weekend astronomy clubs with handheld telescopes');
            await page.evaluate(resting(false) + '; heroFixture.advance(10400)');
            await expect(true, 'Calm swaps without animation', 'wooden boat builders');
            assert.equal(await page.evaluate("document.getElementById('hero-rotate').getAnimations().length"), 0);
            // A previous release wrote the full hero response into this cache. It must not reveal
            // generated copy before a fresh response, nor block an identical freshly confirmed batch.
            await page.evaluate('localStorage.setItem("ovswr:0:/home/hero", JSON.stringify({v:2, at:Date.now(), d:' + JSON.stringify(overdueWithQuips) + '}))');
            await openHome(scheme);
            await h.eventually(async () => {
                const warm = await page.evaluate(read);
                assert.equal(warm.rotationStyles, 2);
                if (width === 390) assert.notEqual(warm.appBarTop, null);
            }, { timeout: 6000 });
            const noTimer = await expect(false, 'reload still starts with authored markup despite warm old cache');
            await page.evaluate('heroFixture.initial(' + JSON.stringify(overdueWithQuips) + ')');
            await h.eventually(async () => assert.equal(await page.evaluate("!document.getElementById('hero-tagline-generated').hidden"), true), { timeout: 6000 });
            const beforeTimer = await expect(true, 'identical fresh response unlocks the generated audience');
            assert.deepEqual(await page.evaluate('heroFixture.intervals()'), [2400, 5200, 6800], 'full motion starts the text loops: the way to go live, the headline, the quip');
            // A device that asks for less motion decides for Auto only; a person who chose Full gets Full.
            await page.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
            for (const [motion, pace] of [['full', [2400, 5200, 6800]], ['auto', [4800, 10400, 13600]]]) {
                await mode(motion);
                assert.deepEqual(await page.evaluate('heroFixture.intervals()'), pace, motion + ' on a device that prefers less motion');
            }
            await page.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: '' }] });
            await mode('full');
            // Activate the visible native button with the keyboard, in the middle of a Full-mode animation.
            await page.evaluate("heroFixture.advance(6800); document.getElementById('hero-copy-pause').focus()");
            assert.equal(await page.evaluate('document.activeElement.id'), 'hero-copy-pause');
            await page.send('Input.dispatchKeyEvent', {
                type: 'keyDown', key: 'Enter', code: 'Enter', text: '\r', unmodifiedText: '\r', windowsVirtualKeyCode: 13,
            });
            await page.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
            const paused = await expect(true, 'Pause freezes both lines during rotation', 'weekend astronomy clubs with handheld telescopes');
            assert.deepEqual([paused.paused, paused.quip, paused.quipVisible, await page.evaluate('heroFixture.intervals()')],
                ['true', 'Synthetic garden quip two', true, []]);
            assert.equal(await page.evaluate("document.getElementById('hero-quip').getAnimations().length"), 0, 'Pause cancels the effect');
            assert.equal(await page.evaluate("document.querySelectorAll('.hero-ghost').length"), 0, 'and takes the turning words away');
            await page.evaluate("document.getElementById('hero-copy-pause').click()");
            assert.deepEqual(await page.evaluate('heroFixture.intervals()'), [2400, 5200, 6800], 'resume restarts the clocks');

            // The fresh countdown arrives alongside a quip long enough to wrap on the phone.
            await page.evaluate('heroFixture.poll(' + JSON.stringify(future) + ', 60000)');
            await h.eventually(async () => assert.ok(await page.evaluate("document.querySelector('#hero-slogan-timer b[data-clock]') !== null")), { timeout: 6000 });
            await page.evaluate('heroFixture.advance(6800)');
            const withTimer = await expect(true, 'future-dated batch shows the countdown', 'wooden boat builders');
            assert.equal(withTimer.quip, future.slogans.quips[0], 'the long quip is visible beside the countdown');
            assert.ok(withTimer.timerFits && withTimer.timerHeight > 0, 'the countdown fits at its content height');
            assert.ok(!withTimer.timerWraps, 'the countdown fits on one line beside Pause');
            compare(beforeTimer.buttonTop, noTimer.buttonTop, width + 'px: the first fresh batch and the overdue countdown preserve the CTA top');
            // A batch with a longer line takes the room for it once, when it comes; its rotation moves nothing.
            assert.ok(withTimer.buttonTop >= noTimer.buttonTop && withTimer.buttonTop <= noTimer.buttonTop + 20, width + 'px: room for one more line at most: ' + [withTimer.buttonTop, noTimer.buttonTop]);
            await page.evaluate('heroFixture.advance(6800)');
            await h.eventually(async () => assert.equal((await page.evaluate(read)).quip, future.slogans.quips[1]), { timeout: 6000 });
            assert.equal((await page.evaluate(read)).buttonTop, withTimer.buttonTop, width + 'px: a short quip after the long one keeps the CTA still');
            await page.evaluate('heroFixture.advance(55000)');   // a whole minute: both lines are back where they were
            compare([withTimer.buttonLeft, beforeTimer.buttonLeft], [noTimer.buttonLeft, noTimer.buttonLeft],
                width + 'px: countdown preserves CTA alignment');
            compare([noTimer.timerHeight, beforeTimer.timerHeight], [0, 0],
                width + 'px: missing and overdue countdowns use no height');
            compare([noTimer.timerAria, beforeTimer.timerAria, withTimer.timerAria], ['true', 'true', null],
                width + 'px: placeholder is hidden from AT');
            await mode('off');
            const timerWithoutPause = await expect(true, 'Motion Off hides Pause beside the active countdown', 'wooden boat builders');
            assert.deepEqual([timerWithoutPause.pause, timerWithoutPause.buttonTop], [false, withTimer.buttonTop]);
            await mode('full');
            await page.evaluate('startSloganCountdown(_heroSloganView, Date.now() - 1000)');
            const brewing = await expect(true, 'a just-expired countdown shows the brewing line', 'wooden boat builders');
            assert.ok(brewing.timerHeight > 0);
            assert.equal(brewing.buttonTop, withTimer.buttonTop);
            await page.evaluate('startSloganCountdown(_heroSloganView, ' + future.slogans.next_at + ')');
            console.log(`hero-ai-headline: ${width}px ${scheme} CTA top ${beforeTimer.buttonTop} → ${withTimer.buttonTop}; timer slot ${beforeTimer.timerHeight} → ${withTimer.timerHeight}`);

            // Leave during a real quip animation, then come back to the retained home page.
            const keptQuip = await page.evaluate(`(() => {
                heroFixture.advance(6800);
                const quip = document.getElementById('hero-quip').textContent;
                window.keptHome = document.getElementById('page-home');
                navigate('/content');
                return quip;
            })()`);
            await h.eventually(async () => assert.strictEqual(await page.evaluate("location.pathname === '/content' && !window.keptHome.classList.contains('active')"), true), { timeout: 6000 });
            await page.evaluate("heroFixture.holdNext(); navigate('/');");
            await h.eventually(async () => assert.strictEqual(await page.evaluate("window.keptHome === document.getElementById('page-home') && heroFixture.ready()"), true), { timeout: 12000 });
            const back = await expect(true, 'SPA re-entry retains the displayed copy while refreshing', 'river map readers');
            compare([back.quip, back.quipVisible], [keptQuip, true], width + 'px: mid-fade teardown retains the displayed quip');
            assert.deepEqual(await page.evaluate('heroFixture.intervals()'), [], 'old context has no clocks');
            await page.evaluate('heroFixture.initial(' + JSON.stringify(unavailable) + ');');
            await h.eventually(async () => assert.strictEqual(await page.evaluate('_heroSloganView.loading'), false), { timeout: 6000 });
            const noBatch = await expect(true, 'SPA re-entry keeps the last batch through an unavailable result', 'river map readers');
            compare([noBatch.quip, noBatch.quipVisible], [keptQuip, true], width + 'px: the old fade cannot overwrite or hide the quip');
            await page.evaluate('heroFixture.poll({ slogans: { state: "disabled", ai: false } }, 60000)');
            const withdrawn = await expect(false, 'a disabled response restores authored copy');
            assert.match(withdrawn.quip, /^No investors/);
            assert.deepEqual([withdrawn.timerHeight, withdrawn.pause, withdrawn.buttonTop], [0, false, noTimer.buttonTop]);

            // A legitimate localized batch can use the full public limit. Measure it as a
            // real transition from authored copy, with all countdown and Pause states.
            const wide = { slogans: { ...future.slogans, audiences: [wideAudience, 'radio clubs'],
                quips: [wideQuip, 'Quiet harbors'], activities: [wideActivity],
                updated_at: Date.now() - 1000, next_at: Date.now() + 60000 } };
            await page.evaluate("heroFixture.holdNext(); void loadHeroData();");
            await h.eventually(async () => assert.equal(await page.evaluate('heroFixture.ready()'), true), { timeout: 6000 });
            await page.evaluate('heroFixture.initial(' + JSON.stringify(wide) + ')');
            await h.eventually(async () => assert.equal(await page.evaluate("document.getElementById('hero-rotate').textContent"), wideAudience), { timeout: 6000 });
            let wideTop = null;   // this batch needs more room: it's reserved once, then nothing moves
            const states = await page.evaluate(`(async () => {
                const states = [];
                for (const [timer, nextAt] of [
                    ['active', Date.now() + 60000], ['brewing', Date.now() - 1000], ['hidden', Date.now() - 11 * 60000], ['absent', null],
                ]) {
                    startSloganCountdown(_heroSloganView, nextAt);
                    for (const motion of ['full', 'off']) {
                        await OpenVibeThemeLoader.display.set({ motion }, { local: true, noRepaint: true });
                        await new Promise((ok) => requestAnimationFrame(() => requestAnimationFrame(ok)));   // as the frame draws it
                        states.push({ timer, motion, state: ${read} });
                    }
                }
                return states;
            })()`);
            for (const { timer, motion, state } of states) {
                assert.equal(state.text, wideActivity + ' for ' + wideAudience, timer + ': full localized headline is present');
                assert.equal(state.quip, wideQuip, timer + ': full localized quip is present');
                assert.ok(state.fits && state.buttonVisible && state.buttonUncovered &&
                    (width !== 390 || (state.appBarTop !== null && state.buttonBottom <= state.appBarTop)),
                    timer + ': localized copy fits and Go Live stays tappable');
                assert.deepEqual(state.cut, [], width + 'px ' + scheme + ', ' + motion + ': every line of the long localized copy is on screen, uncut');
                wideTop ??= state.buttonTop;
                compare([state.buttonTop, state.buttonLeft], [wideTop, withdrawn.buttonLeft],
                    width + 'px ' + scheme + ': full localized copy, ' + timer + ' countdown, and ' + motion + ' preserve CTA position');
                compare([state.timerHeight > 0, state.pause], [timer === 'active' || timer === 'brewing', motion === 'full'],
                    width + 'px ' + scheme + ': countdown and Pause visibility remain independent');
            }
            // Rotating to the batch's short lines and back moves nothing, and larger text is still whole.
            await mode('full');
            await page.evaluate('heroFixture.advance(6800)');
            const turned = await page.evaluate(read);
            assert.notEqual(turned.text, wideActivity + ' for ' + wideAudience, 'the batch rotated');
            assert.equal(turned.buttonTop, wideTop, width + 'px ' + scheme + ': a short line keeps the long line\'s room');
            await page.evaluate('heroFixture.advance(7000)');   // 12 s in: both lines are round to the long one again
            for (const text of ['125', '100']) {
                await page.evaluate('OpenVibeThemeLoader.display.set({text:' + JSON.stringify(text) + '}, {local:true, noRepaint:true})');
                await h.eventually(async () => assert.deepEqual((await page.evaluate(read)).cut, [], width + 'px ' + scheme + ': whole at ' + text + '% text'), { timeout: 6000 });
            }
        };
        for (const [width, height] of [[390, 844], [1280, 900]]) {
            for (const scheme of ['light', 'dark']) await combo(width, height, scheme);
        }
        const db = require('../server/db/database');
        await db.setSetting('ai_enabled', 'true');
        const revision = Date.now();
        const audiences = ['cedar radio makers', 'fire tower lookouts', 'velvet drum makers', 'coastal field reporters'];
        const activities = ["Maker's radio repairs", 'Baker’s café sessions'];
        await db.setState('home_hero_slogans', JSON.stringify({ updated_at: revision, audiences, activities }));
        await resetPage(390, 844);
        const seededPage = page;
        await openHome('light');
        const seededAudience = await seededPage.evaluate("document.getElementById('hero-rotate').textContent");
        assert.ok(audiences.includes(seededAudience), 'first paint shows the server revision');
        assert.strictEqual(await seededPage.evaluate("document.getElementById('hero-activity').textContent"),
            require('../public/js/home-hero-copy').activity(activities, seededAudience), 'first paint keeps the actual saved activity');
        await seededPage.evaluate('heroFixture.initial(' + JSON.stringify({ ...ready, stats: { weeklyActive: null, chatMessages: 0 } }) + ')');
        await h.eventually(async () => assert.strictEqual(await seededPage.evaluate('_heroSloganView.loading'), false), { timeout: 6000 });
        assert.deepEqual(await seededPage.evaluate("[document.getElementById('hero-rotate').textContent, _heroSloganView.updatedAt]"), [seededAudience, revision]);
        assert.deepEqual(await seededPage.evaluate(chatStats), [['—', 'Unavailable'], ['0', null]]);
        const unknown = [['—', 'Unavailable'], ['—', 'Unavailable']];
        const cached = { stats: { weeklyActive: 0, chatMessages: 103 } };
        const different = { stats: { weeklyActive: 12, chatMessages: null } };
        // Check the mounted renderer before the network reply and after a 503,
        // an identical confirmation, a changed confirmation and old/no cache.
        const cacheCases = [
            ['cache hit plus outage', cached, 60000, { fixtureOutage: true }, unknown],
            ['cache hit plus identical success', cached, 60000, cached, [['0', null], ['103', null]]],
            ['cache hit plus changed success', cached, 60000, different, [['12', null], ['—', 'Unavailable']]],
            ['expired cache plus success', cached, 16 * 60000, cached, [['0', null], ['103', null]]],
            ['no cache plus outage', null, 0, { fixtureOutage: true }, unknown],
            ['no cache plus success', null, 0, different, [['12', null], ['—', 'Unavailable']]],
        ];
        for (const [name, saved, age, reply, expected] of cacheCases) {
            await seededPage.evaluate(saved
                ? "localStorage.setItem(_swrKey('/home/hero'), JSON.stringify({ v: _SWR_SCHEMA, at: Date.now() - " + age + ", d: " + JSON.stringify(saved) + " }))"
                : "localStorage.removeItem(_swrKey('/home/hero'))");
            await openHome('light');
            compare(await seededPage.evaluate(chatStats), unknown, name + ': first-paint unavailable counts survive until a verified reply');
            await seededPage.evaluate('heroFixture.initial(' + JSON.stringify(reply) + ')');
            await h.eventually(async () => assert.equal(await seededPage.evaluate('_heroSloganView.loading'), false), { timeout: 6000 });
            compare(await seededPage.evaluate(chatStats), expected, name + ': only a current success may hydrate the counts');
        }
        await seededPage.evaluate("heroFixture.holdNext(); void loadHeroData();");
        await h.eventually(async () => assert.equal(await seededPage.evaluate('heroFixture.ready()'), true), { timeout: 6000 });
        await seededPage.evaluate('heroFixture.pulse({ weeklyActive: null, chatMessages: null })');
        await seededPage.evaluate('heroFixture.initial(' + JSON.stringify(cached) + ')');
        await h.eventually(async () => assert.strictEqual(await seededPage.evaluate('_heroSloganView.loading'), false), { timeout: 6000 });
        compare(await seededPage.evaluate(chatStats), unknown, 'a late hero response cannot undo a newer pulse');
        await seededPage.evaluate('heroFixture.pulse({ weeklyActive: 0, chatMessages: 103 })');
        compare(await seededPage.evaluate(chatStats), [['0', null], ['103', null]], 'a subsequent pulse can confirm zero and a positive count');
        await seededPage.evaluate("heroFixture.holdNext(); void loadHeroData();");
        await h.eventually(async () => assert.equal(await seededPage.evaluate('heroFixture.ready()'), true), { timeout: 6000 });
        await seededPage.evaluate('heroFixture.initial({ stats: { weeklyActive: 12, prevWeeklyActive: 5, chatMessages: 103 } })');
        await h.eventually(async () => assert.equal(await seededPage.evaluate('_heroSloganView.loading'), false), { timeout: 6000 });
        await seededPage.evaluate("document.getElementById('hero-stat-more').click(); window.weeklyChip = document.querySelector('#hero-stat-full [data-stat=weeklyActive]'); weeklyChip.focus({ preventScroll: true });");
        const comparisons = "(() => [...document.querySelectorAll('#hero-stats [data-stat=weeklyActive]')].map(chip => [...chip.querySelectorAll('.hero-stat-delta')].map(p => [p.textContent, p.title])))()";
        const cases = [
            [12, 5, '7 days140%', '12 in the last 7 days, against 5 the seven days before'],
            [15, null, null, null],
            [null, 5, null, null],
            [null, null, null, null],
            [17, 6, '7 days183%', '17 in the last 7 days, against 6 the seven days before'],
            [0, 6, '7 days100%', '0 in the last 7 days, against 6 the seven days before'],
            [17, 0, '7 daysnew', '17 in the last 7 days, against 0 the seven days before'],
            [0, 0, null, null],
            [12, 5, '7 days140%', '12 in the last 7 days, against 5 the seven days before'],
            [12, 5, '7 days140%', '12 in the last 7 days, against 5 the seven days before'],
        ];
        const pills = (trend, title) => trend === null ? [[], []] : [[[trend, title]], [[trend, title]]];
        compare(await seededPage.evaluate(comparisons), pills(cases[0][2], cases[0][3]), 'hero response renders both initial comparisons');
        const results = await seededPage.evaluate(`(async () => {
            const results = [];
            for (const [weeklyActive, prevWeeklyActive] of ${JSON.stringify(cases.map(([now, prior]) => [now, prior]))}) {
                await heroFixture.pulse({ weeklyActive, prevWeeklyActive, chatMessages: 103 });
                results.push({ comparison: ${comparisons}, stat: ${chatStats}[0] });
            }
            return results;
        })()`);
        for (const [index, [current, previous, trend, title]] of cases.entries()) {
            compare(results[index].comparison, pills(trend, title), 'pulse comparison in both views: ' + current + ' against ' + previous);
            compare(results[index].stat, current === null ? ['—', 'Unavailable'] : [String(current), null],
                'pulse keeps verified zero distinct from unavailable: ' + current);
        }
        compare(await seededPage.evaluate("weeklyChip === document.querySelector('#hero-stat-full [data-stat=weeklyActive]') && document.activeElement === weeklyChip && !document.getElementById('hero-stat-full').hidden"),
            true, 'pulses preserve the expanded view, statistic chip, and keyboard focus');
        if (regressions.length) throw new AggregateError(regressions, 'Hero countdown/re-entry regressions');
        console.log('hero-ai-headline: 390x844/780 and 1280x900 in Paper and Vibe, first paint, bounded recovery, motion, accessible pause and weekly Chat comparisons');
    } finally {
        await page?.close().catch(() => {});
        await context?.dispose().catch(() => {});
        await browser?.close().catch(() => {});
        tmp.cleanup();
    }
    process.exit(0);
})().catch(error => { console.error(error); process.exit(1); });
