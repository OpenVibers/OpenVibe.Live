'use strict';
// Follow the actual saved batch through Live's mounted API and home renderer, then use
// the same served script as a browser-global module. Chrome checks layout separately.
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { parseHTML } = require('linkedom');
const express = require('express');
const { once } = require('node:events');
const path = require('node:path');

(async () => {
    const db = require('../server/db/database');
    await db.initDb();
    // Same home handlers, without starting unrelated streaming workers.
    const media = require('../server/media-client');
    media.request = async () => null;
    media.listVods = async () => ({ vods: [] });
    media.listClips = async () => ({ clips: [] });
    require('../server/chat/chat-reads').homeCounts = async () => null;
    const app = express();
    app.use('/api/home', require('../server/home/routes'));
    app.use('/js', express.static(path.join(__dirname, '../public/js')));
    app.use(require('../server/seo/pages').middleware);
    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const base = 'http://127.0.0.1:' + server.address().port;
    try {
        const storedCopy = require('../server/ai/hero-copy');
        const nodeCopy = require('../public/js/home-hero-copy');
        const window = {};
        const script = await fetch(base + '/js/home-hero-copy.js');
        assert.equal(script.status, 200);
        vm.runInNewContext(await script.text(), { window });
        const browserCopy = window.OVHomeHeroCopy;
        await db.setSetting('ai_enabled', 'true');
        const make = () => ({ updated_at: Date.now(), audiences: ['Cedar radio makers', 'Tower lookouts', 'River map readers', 'Wooden boat builders'], quips: [] });
        const oldPool = '電'.repeat(31);
        const length32 = '木'.repeat(32);
        const length60 = '望'.repeat(60);
        const length61 = '星'.repeat(61);
        const unicode = "De\u0301couvrir maker’s notes";
        const uncomposed = 'कला की बातें';
        const ascii = "Maker's garden notes";
        const mix = [oldPool, length32, length60, length61, unicode, uncomposed, ascii, 'Maker’s garden notes',
            'Radio repair', 'Drawing robots', 'Garden planning', 'Racing toys', 'Making maps', 'Flying kites', 'Painting scenery', 'Free access', 'YouTube watching'];
        const expected = [oldPool, length32, length60, 'Découvrir maker’s notes', uncomposed, ascii,
            'Radio repair', 'Drawing robots', 'Garden planning', 'Racing toys', 'Making maps', 'Flying kites', 'Painting scenery'];
        // An existing persisted pool did not go through this browser contract at write time.
        await db.setState('home_hero_slogans', JSON.stringify({ ...make(), activities: mix }));
        const api = async () => {
            const r = await fetch(base + '/api/home/hero');
            assert.equal(r.status, 200);
            return (await r.json()).slogans;
        };
        const served = await api();
        assert.deepEqual(served.activities, expected, 'stored activities, both kinds of marks and apostrophes, bounds, moderation, and order');
        assert.deepEqual(storedCopy.cleanActivities(mix), expected);
        assert.deepEqual(Array.from(browserCopy.parse(served).activities), expected);
        const firstPaint = async () => {
            const r = await fetch(base + '/');
            assert.equal(r.status, 200);
            const { document } = parseHTML(await r.text());
            return {
                text: document.querySelector('#hero-activity').textContent,
                compact: document.querySelector('#hero-activity').hasAttribute('data-compact'),
                audience: document.querySelector('#hero-rotate').textContent,
            };
        };
        for (const [input, expectedText, compact] of [
            [oldPool, oldPool, false], [length32, length32, true], [length60, length60, true], [length61, 'Live streaming', false],
            [unicode, 'Découvrir maker’s notes', false], [uncomposed, uncomposed, false], [ascii, ascii, false],
        ]) {
            const next = make();
            await db.setState('home_hero_slogans', JSON.stringify({ ...next, activities: [input] }));
            const paint = await firstPaint();
            const unlocked = await api();
            const browserBatch = browserCopy.parse(unlocked);
            assert.equal(paint.text, expectedText);
            assert.equal(paint.compact, compact);
            assert.equal(browserCopy.activity(browserBatch.activities, paint.audience), paint.text, 'same revision matches actual first paint');
            assert.equal(browserCopy.activity(browserBatch.activities, unlocked.audiences[0]), expectedText, 'refresh matches the API');
            assert.equal(nodeCopy.compactActivity(expectedText), compact);
        }
        await db.setSetting('ai_enabled', 'false');
        assert.equal((await api()).state, 'disabled');
        assert.equal((await firstPaint()).text, 'Live streaming');
        console.log('hero activity: mounted saved pool, 7 first-paint and browser-parser cases, and disabled fallback passed');
    } finally {
        server.closeAllConnections();
        await new Promise((resolve) => server.close(resolve));
    }
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
