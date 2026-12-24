'use strict';

const assert = require('node:assert/strict');
const crawl = require('./security-crawl');

async function run() {
    const temp = crawl.tempEnv('home-hero-first-paint');
    try {
        const keys = crawl.networkKeys(temp);
        const server = await crawl.boot(temp, keys.env);
        const db = require('../server/db/database');
        await db.setSetting('ai_enabled', 'true');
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

        const stat = (html, name) => html.match(new RegExp(`data-stat="${name}"[^]*?<span class="hero-stat-num"(?: data-n="[0-9]+")?([^>]*)>([^<]*)</span>`))?.slice(1);
        const media = require('../server/media-client');
        const owner = (await db.run("INSERT INTO users (username, display_name, password_hash) VALUES ('moment-owner', 'Public credit', 'x') RETURNING id")).lastInsertRowid;
        await db.setState('home_hero_moments', JSON.stringify({ moments: [
            { vodId: 22, title: 'Workshop moment', thumbnail: 'https://img.example/frame.jpg', userId: owner },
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
            assert.equal((await getMoment(path)).display_name, null, path + ' rechecks a warm credit');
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
        assert.match(ready, /class="hero-stat-strip"/);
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
        console.log('home-hero-first-paint: dated copy, fresh clock, withdrawals and independently verified Chat windows in HTML, hero and pulse');
    } finally {
        temp.cleanup();
    }
}

run().then(() => process.exit(0), error => { console.error(error); process.exit(1); });
