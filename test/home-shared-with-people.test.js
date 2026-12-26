/**
 * A recording shared with named people only stays off the home page (server/home/routes.js, lookups.isPublic). Media's
 * public list still returns it: visibility 'public', share.v1 audience 'people'. Asked as a stranger over HTTP:
 *   - Discover's clips row (GET /api/home/discover) leaves out such a clip, and one that is unlisted;
 *   - the hero collage (GET /api/home/hero) leaves out such a clip and such a VOD;
 *   - a clip or VOD with audience 'public', or with no audience (made before share.v1), is still shown.
 *
 *   node --import ./test/helpers/pg-preload.mjs test/home-shared-with-people.test.js
 */
'use strict';
const assert = require('assert');
const http = require('http');

process.env.NODE_ENV = 'test';
const quiet = console.log;
console.log = (...a) => { if (!/^\[/.test(String(a[0]))) quiet(...a); };
console.warn = () => {};
console.error = () => {};

const db = require('../server/db/database');
db.getViewerTrend = async () => [];
db.getConcurrencyBaseline = async () => null;
const lookups = require('../server/media-proxy/lookups');
lookups.withArchiveStats = async (s) => s;
require('../server/monetization/wallet-client').networkCoinStats = async () => null;
require('../server/monetization/billing-stats').counts = async () => null;
require('../server/recap/recap').listRecentRecaps = async () => [];
require('../server/home/star-job').loadPick = async () => null;
require('../server/pastes-client').listPastes = async () => ({ pastes: [] });

const now = new Date().toISOString().replace('T', ' ').slice(0, 19);
const row = (id, word, extra) => ({ id, title: `${word} ${id}`, status: 'ready', user_id: 7, channel_user_id: 7, username: 'fern', created_at: now, view_count: 100 - id, ...extra });
const CLIPS = [
    row(1, 'OPEN', { visibility: 'public', is_public: true, audience: 'public' }),
    row(2, 'SECRET', { visibility: 'public', is_public: true, audience: 'people' }),
    row(3, 'OPEN', { visibility: 'public', is_public: true }),                        // from before share.v1
    row(4, 'SECRET', { visibility: 'unlisted', is_public: false }),
    row(5, 'SECRET', { visibility: 'public', is_public: true, audience: 'link' }),
];
const VODS = [
    row(11, 'OPEN', { visibility: 'public', is_public: true, audience: 'public' }),
    row(12, 'SECRET', { visibility: 'public', is_public: true, audience: 'people' }),
    row(13, 'OPEN', { visibility: 'public', is_public: true }),
];
const media = require('../server/media-client');
media.listClips = async () => ({ clips: CLIPS.map((c) => ({ ...c })), total: CLIPS.length });
media.listVods = async () => ({ vods: VODS.map((v) => ({ ...v })), total: VODS.length });

const express = require('express');
const app = express();
app.use('/api/home', require('../server/home/routes'));

(async () => {
    await db.initDb();
    const server = await new Promise((ok) => { const s = http.createServer(app).listen(0, '127.0.0.1', () => ok(s)); });
    const get = async (p) => { const r = await fetch(`http://127.0.0.1:${server.address().port}${p}`); return { status: r.status, text: await r.text() }; };
    try {
        const discover = await get('/api/home/discover');
        assert.strictEqual(discover.status, 200, discover.text);
        assert.deepStrictEqual(JSON.parse(discover.text).clips.map((c) => c.id), [1, 3], 'Discover: only clips everyone may watch');
        assert.ok(!discover.text.includes('SECRET'), 'Discover names a clip shared with named people');

        const hero = await get('/api/home/hero');
        assert.strictEqual(hero.status, 200, hero.text);
        const items = JSON.parse(hero.text).media.filter((m) => m.kind === 'clip' || m.kind === 'vod');
        assert.deepStrictEqual(items.map((m) => m.title).sort(), ['OPEN 1', 'OPEN 11', 'OPEN 13', 'OPEN 3'], 'hero collage: only recordings everyone may watch');
        assert.ok(!hero.text.includes('SECRET'), 'the hero names a recording shared with named people');
        console.log('home-shared-with-people: ok');
    } finally {
        server.close();
    }
    process.exit(0);
})().catch((err) => { console.log(err); process.exit(1); });
