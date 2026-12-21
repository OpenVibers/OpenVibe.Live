'use strict';

const assert = require('node:assert/strict');
const crawl = require('./security-crawl');

async function run() {
    const temp = crawl.tempEnv('home-hero-first-paint');
    try {
        const server = await crawl.boot(temp);
        const db = require('../server/db/database');
        const getHome = async () => {
            const response = await server.request('GET', '/', { timeoutMs: 15000 });
            assert.equal(response.status, 200);
            const hero = response.text.match(/class="hero-tagline[\s\S]*?aria-label="Site stats"[^]*?(?=<\/section>)/);
            assert.ok(hero, 'the home response includes the hero and stats');
            return hero[0];
        };

        const cold = await getHome();
        assert.match(cold, /id="hero-tagline-static">Go live from your browser/);
        assert.match(cold, /id="hero-tagline-generated" hidden/);
        assert.match(cold, /id="hero-quip">No investors/);
        assert.doesNotMatch(cold, /ovsk-bar/);

        await db.setState('home_hero_slogans', JSON.stringify({
            updated_at: Date.now() - 60_000,
            audiences: ['radio & telescope makers'],
            quips: ['Makers & friends go live.', 'More stories & company.', 'More radio & telescopes.', 'More clouds & rain.'],
        }));
        require('../server/seo/pages')._clearCache();
        const ready = await getHome();
        assert.match(ready, /id="hero-tagline-generated">/);
        assert.match(ready, /id="hero-rotate">radio &amp; telescope makers</);
        assert.match(ready, /id="hero-quip">[^<]+&amp;[^<]+</);
        assert.match(ready, /id="hero-slogan-timer" data-next-at="[0-9]+"/);
        assert.match(ready, /<b data-clock>[0-9:]+<\/b>/);
        assert.match(ready, /class="hero-stat-strip"/);
        assert.doesNotMatch(ready, /ovsk-bar/);
        console.log('home-hero-first-paint: authored fallback, escaped generated copy, countdown and real stats');
    } finally {
        temp.cleanup();
    }
}

run().then(() => process.exit(0), error => { console.error(error); process.exit(1); });
