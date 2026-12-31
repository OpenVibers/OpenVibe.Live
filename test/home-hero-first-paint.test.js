'use strict';

const assert = require('node:assert/strict');
const h = require('openvibe-shared/browser-harness');
const crawl = require('./security-crawl');

// Each cell of the home stat board: its label, its pill and where it sits inside the board.
const readBoard = `(() => {
    const strip = document.querySelector('#hero-stats .hero-stat-strip');
    if (!strip) return null;
    const box = strip.getBoundingClientRect();
    const text = (el) => (el ? el.textContent.replace(/\\s+/g, ' ').trim() : '');
    return {
        browser: !!document.getElementById('hero-stat-more'),
        size: [Math.round(box.width), Math.round(box.height)],
        sections: [...strip.children].map((s) => s.className + ':' + s.getAttribute('aria-label')),
        cells: [...strip.querySelectorAll('.hero-stat')].map((c) => {
            const r = c.getBoundingClientRect();
            return {
                stat: c.dataset.stat || '', label: text(c.querySelector('.hero-stat-label')?.firstChild), pill: text(c.querySelector('.hero-stat-delta')),
                spark: !!c.querySelector('svg'), at: [Math.round(r.left - box.left), Math.round(r.top - box.top), Math.round(r.width), Math.round(r.height)],
            };
        }),
    };
})()`;

// The board the server draws is the board the browser draws over it: the same cells in the same places, with the same
// labels and week pills. The server drew an older three-row board (#1675) after the browser moved to the "Right now" +
// grid dashboard (#1619), so every home load redrew the board in another shape and grew it by about 100 px.
// `ready` runs before each load: the server has its quiet panel's facts at hand, as a warm server does (a read that
// misses the page's wait draws the panel without them, and the browser adds them: that path is not the one compared).
async function compareBoards(browser, base, ready) {
    for (const [width, theme] of [[390, 'paper'], [1280, 'vibe']]) {
        const boards = [];
        // The first load keeps the server's board (the hero answer and the live pulse are still on their way); the
        // second is the board the browser draws once its answer lands.
        for (const hold of [true, false]) {
            const context = await browser.newContext();
            const page = await h.openPage(browser, context, { width, height: 844 });
            try {
                await page.send('Page.addScriptToEvaluateOnNewDocument', { source: `try { localStorage.setItem('ov_theme', JSON.stringify({ id: '${theme}' })); } catch {}
                    if (${hold}) { const send = window.fetch; window.fetch = (input, init) => /\\/api\\/home\\/(hero|stats-live)/.test(String(input && input.url || input)) ? new Promise(() => {}) : send(input, init); }` });
                await ready();
                await page.goto(base + '/');
                await page.settle({ quietMs: 800, maxMs: 15000 });
                boards.push(await h.eventually(async () => {
                    const b = await page.evaluate(readBoard);
                    assert.ok(b && b.browser === !hold, `${width}px: the ${hold ? 'server' : 'browser'} board is on the page`);
                    return b;
                }, { timeout: 12000 }));
                assert.equal(await page.evaluate('document.documentElement.scrollWidth <= innerWidth'), true, `${width}px: no sideways scroll`);
            } finally {
                await page.close().catch(() => {});
                await context.dispose?.().catch(() => {});
            }
        }
        const [server, client] = boards;
        const words = (b) => ({ sections: b.sections, cells: b.cells.map(({ stat, label, pill, spark }) => ({ stat, label, pill, spark })) });
        assert.deepEqual(words(server), words(client), `${width}px: the server draws the browser's cells, labels and pills`);
        assert.ok(client.cells.some((c) => c.spark) && client.cells.some((c) => /^avg /.test(c.pill)) && client.cells.some((c) => /^\+?\d/.test(c.pill)),
            `${width}px: the fixture draws the viewers line, a 24-hour baseline and a week's gain`);
        const near = (a, b) => a.every((v, i) => Math.abs(v - b[i]) <= 1);
        assert.ok(near(server.size, client.size), `${width}px: the board keeps its size (${server.size} then ${client.size})`);
        server.cells.forEach((c, i) => assert.ok(near(c.at, client.cells[i].at), `${width}px: ${c.label} stays put (${c.at} then ${client.cells[i].at})`));
    }
}

async function run() {
    const temp = crawl.tempEnv('home-hero-first-paint');
    // Connect to Chromium before LIVE_DRILL installs the server's outbound guards.
    const browser = process.env.OV_SKIP_BROWSER === '1' || !h.findChrome() ? null
        : await h.launch({ args: ['--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'] });
    try {
        const keys = crawl.networkKeys(temp);
        const server = await crawl.boot(temp, keys.env);
        const db = require('../server/db/database');
        await db.setSetting('ai_enabled', 'true');
        // A day with viewers and a 24-hour baseline, so the stat board draws its viewers line and every kind of pill.
        db.getViewerTrend = async () => [3, 8, 14, 9, 21, 17].map((viewers, i) => ({ viewers, ai_viewers: i === 5 ? 2 : 0 }));
        db.getConcurrencyBaseline = async () => ({ liveAvg24h: 1.5, livePeak24h: 4, viewersAvg24h: 12.4, viewersPeak24h: 30 });
        const reads = require('../server/chat/chat-reads');
        const chat = require('../server/chat/chat-client');
        let counts = { messages: 103, chatters: 0 };
        chat.available = () => true;
        chat.readStats = async () => counts;
        const originalStats = db.getHomeStats;
        db.getHomeStats = async () => ({ ...await originalStats(), chatMessages: 103, weeklyActive: 0, prevWeeklyActive: 995 });
        const member = { Cookie: 'ov_token=' + keys.sign({ sub: '9021', id: 9021, username: 'fixed-fixture' }) };
        const getHero = async () => {
            const response = await server.request('GET', '/api/home/hero?chat=fresh', { timeoutMs: 15000 });
            assert.equal(response.status, 200);
            assert.equal(response.headers['cache-control'], 'no-store');
            return JSON.parse(response.text);
        };
        const getHome = async (headers) => {
            const response = await server.request('GET', '/', { headers, timeoutMs: 15000 });
            assert.equal(response.status, 200);
            const hero = response.text.match(/class="hero-tagline[\s\S]*?aria-label="Site stats"[^]*?(?=<\/div>\s*<\/div>\s*<div class="container">)/);
            assert.ok(hero, 'the home response includes the hero and stats');
            assert.equal(response.headers['cache-control'], 'no-store');
            return hero[0];
        };

        const stat = (html, name) => html.match(new RegExp(`data-stat="${name}"[^]*?<span class="hero-stat-num"(?: data-n="[0-9]+")?(?: style="[^"]*")?([^>]*)>([^<]*)</span>`))?.slice(1);
        const media = require('../server/media-client');
        const owner = (await db.run("INSERT INTO users (username, display_name, password_hash) VALUES ('moment-owner', 'Public credit', 'x') RETURNING id")).lastInsertRowid;
        await db.setState('home_hero_moments', JSON.stringify({ moments: [
            { vodId: 22, title: 'Workshop moment', thumbnail: 'https://img.example/frame.jpg', userId: owner, freshUntil: Date.now() + 3600_000 },
        ] }));
        let audience = 'public';
        const stream = (await db.run('INSERT INTO streams (user_id) VALUES (?) RETURNING id', [owner])).lastInsertRowid;
        await db.run("INSERT INTO stream_history (stream_id, vod_id, kind, at_sec, end_sec) VALUES (?, 22, 'part', 0, 10)", [stream]);
        media.getVod = async () => { throw new Error('unexpected detail read'); };
        media.rundownSourceAuthority = async (streamId, vodId) =>
            streamId === Number(stream) && vodId === 22 ? { exists: true, visibility: audience } : null;
        const getMoment = async (path) => {
            const response = await server.request('GET', path, { timeoutMs: 15000 });
            assert.equal(response.status, 200);
            return JSON.parse(response.text).moments[0];
        };
        for (const path of ['/api/home/hero', '/api/home/pulse']) {
            audience = 'public';
            assert.equal((await getMoment(path)).display_name, 'Public credit');
            audience = 'people';
            assert.equal(await getMoment(path), undefined, path + ' rechecks a warm moment: a people-only recording leaves');
        }

        await reads.siteStats();
        await getHome(); // Fill the HTML cache and confirm the home counts.
        await getHero(); // Fill the hero cache with the intentionally stale DB snapshot.
        const warm = await getHome();
        assert.deepEqual(stat(warm, 'chatMessages'), ['', '103']);
        assert.deepEqual(stat(warm, 'weeklyActive'), ['', '0']);
        assert.deepEqual(stat(await getHome(member), 'chatMessages'), ['', '103']);
        const getPulse = async () => {
            const response = await server.request('GET', '/api/home/stats-live?chat=fresh', { timeoutMs: 15000 });
            assert.equal(response.status, 200);
            return JSON.parse(response.text);
        };
        assert.equal((await getPulse()).chatMessages, 103);
        counts = null;
        reads._age(reads.CACHE_TTL_MS + 1);
        assert.equal(reads.siteStatsPeek().messages, 103, 'other callers still get last-good counts');
        const cold = await getHome();
        assert.match(cold, /id="hero-tagline-static">Go live from your browser/);
        assert.match(cold, /id="hero-tagline-generated" hidden/);
        assert.match(cold, /id="hero-quip"[^>]*>No investors/);
        assert.doesNotMatch(cold, /ovsk-bar/);
        assert.deepEqual(stat(cold, 'chatMessages'), [' aria-label="Unavailable"', '—'], 'cached guest HTML must not replay the old Message total');
        assert.deepEqual(stat(cold, 'weeklyActive'), [' aria-label="Unavailable"', '—']);
        assert.deepEqual(stat(await getHome(member), 'chatMessages'), [' aria-label="Unavailable"', '—']);
        for (const stats of [(await getHero()).stats, await getPulse()]) {
            assert.equal(stats.chatMessages, null);
            assert.equal(stats.weeklyActive, null);
            assert.deepEqual(stats.chatCountOutages, ['chatMessages', 'weeklyActive', 'prevWeeklyActive'], 'HTTP 200 must say Chat did not answer');
        }

        reads._reset();
        let finishRead;
        const heldRead = new Promise(resolve => { finishRead = resolve; });
        chat.readStats = async () => heldRead;
        const stalled = await Promise.all([getPulse(), getHero().then(data => data.stats)]);
        for (const stats of stalled) {
            assert.equal(stats.chatMessages, null);
            assert.deepEqual(stats.chatCountOutages, ['chatMessages', 'weeklyActive', 'prevWeeklyActive'], 'the Home deadline is an outage too');
        }
        finishRead({ messages: 0, chatters: 123 });
        assert.equal((await getPulse()).chatMessages, 0, 'a later pulse can confirm zero after the read settles');
        chat.readStats = async () => counts;

        const legacyPulse = await server.request('GET', '/api/home/stats-live');
        assert.equal(legacyPulse.headers['cache-control'], 'public, max-age=5');
        assert.equal(JSON.parse(legacyPulse.text).chatMessages, 103);
        assert.equal(Object.hasOwn(JSON.parse(legacyPulse.text), 'chatCountOutages'), false);
        const legacyHero = await server.request('GET', '/api/home/hero');
        assert.equal(JSON.parse(legacyHero.text).stats.chatMessages, 103);
        assert.equal(Object.hasOwn(JSON.parse(legacyHero.text).stats, 'chatCountOutages'), false);

        const pulse = await server.request('GET', '/api/home/stats-live?chat=fresh');
        assert.equal(pulse.headers['cache-control'], 'no-store');

        const batch = {
            audiences: ['radio & telescope makers'],
            quips: ['Makers & friends go live.', 'More stories & company.', 'More radio & telescopes.', 'More clouds & rain.'],
            activities: [' LIVE CODING ', 'Live coding', 'YouTube highlights', 'Extraordinary telescope engineering'],
        };
        for (const updated_at of [undefined, String(Date.now()), -1]) {
            await db.setState('home_hero_slogans', JSON.stringify({ ...batch, updated_at }));
            assert.match(await getHome(), /id="hero-tagline-generated" hidden/);
            assert.equal((await getHero()).slogans.state, 'unavailable');
        }

        batch.updated_at = Date.now() - 60_000;
        await db.setState('home_hero_slogans', JSON.stringify(batch));
        const ready = await getHome();
        assert.match(ready, new RegExp(`data-hero-revision="${batch.updated_at}"`));
        assert.match(ready, /id="hero-tagline-generated">/);
        assert.match(ready, /id="hero-rotate">radio &amp; telescope makers</);
        assert.match(ready, /id="hero-activity" data-compact>Extraordinary telescope engineering</,
            'first paint renders the selected long activity without dropping its compact styling');
        assert.deepEqual((await getHero()).slogans.activities, ['Live coding', 'Extraordinary telescope engineering'],
            'hydration receives both approved activities in order, without the duplicate or named product');
        assert.match(ready, /id="hero-quip"[^>]*>[^<]+&amp;[^<]+</);
        assert.match(ready, /id="hero-slogan-timer" data-next-at="[0-9]+"/);
        assert.match(ready, /<b data-clock>[0-9:]+<\/b>/);
        assert.match(ready, /class="hero-stat-strip hsd"><section class="hsd-now" aria-label="Right now"(?: data-quiet)?>/);
        assert.doesNotMatch(ready, /ovsk-bar/);
        const clock = html => html.match(/<b data-clock>([0-9:]+)<\/b>/)?.[1];
        await new Promise(resolve => setTimeout(resolve, 1100));
        assert.notEqual(clock(ready), clock(await getHome()), 'the cached home assembly renders a fresh clock');
        assert.equal((await getHero()).slogans.updated_at, batch.updated_at);

        await db.setSetting('ai_enabled', 'false');
        const disabled = await getHome();
        assert.match(disabled, /id="hero-quip"[^>]*>No investors/);
        assert.doesNotMatch(disabled, /data-hero-revision|data-clock/);
        assert.equal((await getHero()).slogans.state, 'disabled');

        reads._reset();
        counts = {};
        await getHome();
        assert.equal((await getHero()).stats.chatMessages, null, 'missing fields do not establish a zero');
        chat.readStats = async ({ since, until }) => until != null ? { chatters: null }
            : since != null ? { chatters: 0 } : null;
        reads._reset();
        for (const stats of [(await getHero()).stats, await getPulse()]) {
            assert.deepEqual([stats.chatMessages, stats.weeklyActive, stats.prevWeeklyActive], [null, 0, null]);
            assert.deepEqual(stats.chatCountOutages, ['chatMessages'], 'a healthy zero and a reachable unknown have separate outcomes');
        }
        chat.available = () => false;
        const disabledChat = await getPulse();
        assert.equal(disabledChat.weeklyActive, null);
        assert.deepEqual(disabledChat.chatCountOutages, [], 'a disabled Chat integration is unavailable');
        chat.available = () => true;
        reads._reset();
        counts = { messages: 0, chatters: 123 };
        chat.readStats = async () => counts;
        await getHome();
        for (const headers of [undefined, member]) {
            const recovered = await getHome(headers);
            assert.deepEqual(stat(recovered, 'chatMessages'), ['', '0']);
            assert.deepEqual(stat(recovered, 'weeklyActive'), ['', '123']);
            // app-home.js keeps these as the last confirmed counts when the first hero answer reports a Chat outage.
            // The icon is drawn in the first paint (document-response.js finishHtml), so the <i> holds its svg.
            for (const [key, n] of [['chatMessages', 0], ['weeklyActive', 123]]) {
                assert.match(recovered, new RegExp(`data-stat="${key}"><i [^>]*>(?:<svg [^>]*>[^]*?</svg>)?</i><div class="hero-stat-meta"><span class="hero-stat-num" data-n="${n}">`),
                    `the server-drawn board carries the confirmed ${key} count`);
            }
        }
        for (const stats of [(await getHero()).stats, await getPulse()]) {
            assert.equal(stats.chatMessages, 0);
            assert.equal(stats.weeklyActive, 123);
        }
        // Missing fields, a missing body, and refusal don't confirm an explicit null.
        for (const reply of [{ chatters: 4 }, null, new Error('refused')]) {
            reads._reset();
            chat.readStats = async ({ since, until }) => {
                if (until != null) return { chatters: null };
                if (since != null) return { chatters: 0 };
                if (reply instanceof Error) throw reply;
                return reply;
            };
            for (const stats of [(await getHero()).stats, await getPulse()]) {
                assert.deepEqual([stats.chatMessages, stats.weeklyActive, stats.prevWeeklyActive], [null, 0, null]);
                assert.deepEqual(stats.chatCountOutages, ['chatMessages'], 'missing Chat data never confirms null');
            }
            reads._age(reads.CACHE_TTL_MS + 1);
            chat.readStats = async () => ({ messages: 66, chatters: 9 });
            for (const stats of [(await getHero()).stats, await getPulse()]) {
                assert.deepEqual([stats.chatMessages, stats.weeklyActive, stats.prevWeeklyActive], [66, 9, 9]);
                assert.deepEqual(stats.chatCountOutages, []);
            }
        }
        // Resolve each window independently, even with the stale DB baseline above. All three
        // request paths must distinguish a verified zero from an unavailable window.
        for (const [messages, current, previous] of [
            [103, 12, 5], [121, 15, null], [121, null, 5], [null, null, null], [0, 17, 6], [0, 0, 0],
        ]) {
            reads._reset();
            chat.readStats = async ({ since, until }) => until != null ? { chatters: previous }
                : since != null ? { chatters: current } : { messages };
            const displayed = n => n == null ? [' aria-label="Unavailable"', '—'] : ['', String(n)];
            for (const headers of [undefined, member, undefined, member]) {
                const html = await getHome(headers);
                assert.deepEqual(stat(html, 'chatMessages'), displayed(messages));
                assert.deepEqual(stat(html, 'weeklyActive'), displayed(current));
            }
            for (const stats of [(await getHero()).stats, await getPulse()]) {
                assert.deepEqual([stats.chatMessages, stats.weeklyActive, stats.prevWeeklyActive], [messages, current, previous]);
                assert.deepEqual(stats.chatCountOutages, []);
            }
        }
        // A page that is rendered afresh (signed in, or the page cache ran out) can take longer than the board's wait. A
        // hero build that lands after the wait but before the page is sent draws the board; it used to be thrown away, so
        // the page's own stats drew a board without the viewers line or the 24-hour pills, and the browser's board then
        // grew under the reader. The wait is 0 here, and the build lands inside the page's live-streams read, a 1 ms timer
        // set after the wait's own: always after the deadline, always before the page is sent.
        {
            const pages = require('../server/seo/pages');
            const homeRoutes = require('../server/home/routes');
            const realHero = homeRoutes.heroPayload, realLive = db.getLiveStreams, wait = pages._homeBoardWait.ms;
            let land;
            const late = new Promise((resolve) => { land = resolve; });
            homeRoutes.heroPayload = () => late;
            db.getLiveStreams = async (...args) => {
                await new Promise((resolve) => setTimeout(resolve, 1));
                land({ at: Date.now(), timing: {}, payload: { stats: { anons: 4242, viewersNow: 5, viewerTrend: [{ viewers: 2 }, { viewers: 5 }], concurrency: { viewersAvg24h: 3 } } } });
                return realLive.apply(db, args);
            };
            pages._homeBoardWait.ms = 0;
            try {
                for (const headers of [undefined, member]) {
                    pages._clearCache();
                    const html = await getHome(headers);
                    assert.deepEqual(stat(html, 'anons'), ['', '4,242'], 'a build that lands while the page renders draws the board');
                    assert.match(html, /class="hero-stat hero-stat--spark"/);
                    assert.match(html, />avg 3<\/span>/);
                }
            } finally {
                homeRoutes.heroPayload = realHero;
                db.getLiveStreams = realLive;
                pages._homeBoardWait.ms = wait;
                pages._clearCache();
            }
        }
        if (browser) {
            // The two boards are drawn from data that holds still. The counts above changed under caches that keep an
            // answer 15 to 30 s (the home stats, the hero build, the Chat reads); on a slow machine one of them ran out
            // between the two loads, and the server's board showed the earlier Message count beside the browser's later
            // one. The board's data is fixed here, the kept hero build is dropped, and it is built again from that data.
            const quietNow = require('../server/home/quiet-now');
            const frozen = { ...await originalStats(), chatMessages: 103, weeklyActive: 12, prevWeeklyActive: 9 };
            db.getHomeStats = async () => frozen;
            chat.readStats = async ({ since, until }) => ({ messages: 103, chatters: until != null ? 9 : since != null ? 12 : 0 });
            reads._reset();
            quietNow._reset();
            require('../server/seo/pages')._clearCache();
            await require('../server/home/routes')._resetCaches();
            await getHero();
            await compareBoards(browser, server.base, () => quietNow.current());
        }
        console.log(`home-hero-first-paint: dated copy, fresh clock, withdrawals and independently verified Chat windows in HTML, hero and pulse${browser ?'; the server-drawn stat board is the browser board at 390 and 1280 px' : ''}`);
    } finally {
        await browser?.close().catch(() => {});
        temp.cleanup();
    }
}

run().then(() => process.exit(0), error => { console.error(error); process.exit(1); });
