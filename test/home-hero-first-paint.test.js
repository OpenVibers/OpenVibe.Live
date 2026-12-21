'use strict';

const assert = require('node:assert/strict');
const crawl = require('./security-crawl');

async function run() {
    const temp = crawl.tempEnv('home-hero-first-paint');
    try {
        const server = await crawl.boot(temp);
        const db = require('../server/db/database');
        await db.setSetting('ai_enabled', 'true');
        let chatMessages = null;
        const originalStats = db.getHomeStats;
        db.getHomeStats = async () => ({ ...await originalStats(), chatMessages, weeklyActive: null });
        const getHero = async () => {
            const response = await server.request('GET', '/api/home/hero', { timeoutMs: 15000 });
            assert.equal(response.status, 200);
            assert.equal(response.headers['cache-control'], 'no-store');
            return JSON.parse(response.text).slogans;
        };
        const getHome = async () => {
            const response = await server.request('GET', '/', { timeoutMs: 15000 });
            assert.equal(response.status, 200);
            const hero = response.text.match(/class="hero-tagline[\s\S]*?aria-label="Site stats"[^]*?(?=<\/div>\s*<\/div>\s*<div class="container">)/);
            assert.ok(hero, 'the home response includes the hero and stats');
            assert.equal(response.headers['cache-control'], 'no-store');
            return hero[0];
        };

        const cold = await getHome();
        assert.match(cold, /id="hero-tagline-static">Go live from your browser/);
        assert.match(cold, /id="hero-tagline-generated" hidden/);
        assert.match(cold, /id="hero-quip"[^>]*>No investors/);
        assert.doesNotMatch(cold, /ovsk-bar/);
        const stat = (html, name) => html.match(new RegExp(`data-stat="${name}"[^]*?<span class="hero-stat-num"([^>]*)>([^<]*)</span>`))?.slice(1);
        assert.deepEqual(stat(cold, 'chatMessages'), [' aria-label="Unavailable"', '—']);
        assert.deepEqual(stat(cold, 'weeklyActive'), [' aria-label="Unavailable"', '—']);

        const batch = {
            audiences: ['radio & telescope makers'],
            quips: ['Makers & friends go live.', 'More stories & company.', 'More radio & telescopes.', 'More clouds & rain.'],
        };
        for (const updated_at of [undefined, String(Date.now()), -1]) {
            await db.setState('home_hero_slogans', JSON.stringify({ ...batch, updated_at }));
            assert.match(await getHome(), /id="hero-tagline-generated" hidden/);
            assert.equal((await getHero()).state, 'unavailable');
        }

        batch.updated_at = Date.now() - 60_000;
        await db.setState('home_hero_slogans', JSON.stringify(batch));
        const ready = await getHome();
        assert.match(ready, new RegExp(`data-hero-revision="${batch.updated_at}"`));
        assert.match(ready, /id="hero-tagline-generated">/);
        assert.match(ready, /id="hero-rotate">radio &amp; telescope makers</);
        assert.match(ready, /id="hero-quip"[^>]*>[^<]+&amp;[^<]+</);
        assert.match(ready, /id="hero-slogan-timer" data-next-at="[0-9]+"/);
        assert.match(ready, /<b data-clock>[0-9:]+<\/b>/);
        assert.match(ready, /class="hero-stat-strip"/);
        assert.doesNotMatch(ready, /ovsk-bar/);
        const clock = html => html.match(/<b data-clock>([0-9:]+)<\/b>/)?.[1];
        await new Promise(resolve => setTimeout(resolve, 1100));
        assert.notEqual(clock(ready), clock(await getHome()), 'the cached home assembly renders a fresh clock');
        assert.equal((await getHero()).updated_at, batch.updated_at);

        await db.setSetting('ai_enabled', 'false');
        const disabled = await getHome();
        assert.match(disabled, /id="hero-quip"[^>]*>No investors/);
        assert.doesNotMatch(disabled, /data-hero-revision|data-clock/);
        assert.equal((await getHero()).state, 'disabled');

        for (const count of [0, 123]) {
            chatMessages = count;
            require('../server/seo/pages')._clearCache();
            assert.deepEqual(stat(await getHome(), 'chatMessages'), ['', String(count)]);
        }
        console.log('home-hero-first-paint: validates dated copy, refreshes the clock and respects withdrawals and unknown Chat counts');
    } finally {
        temp.cleanup();
    }
}

run().then(() => process.exit(0), error => { console.error(error); process.exit(1); });
