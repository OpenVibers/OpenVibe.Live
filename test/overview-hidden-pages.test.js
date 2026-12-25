'use strict';
/**
 * A streamer who set their AI overview to hide (channels.ai_overview_pref 'hide', or hide_ai_overview) gets none on the
 * server-rendered channel page (server/seo/pages.js, its description, its AI overview section) and none in the name-card
 * popover (GET /api/chat-ai/user/:id), as on the browser's channel page. Both read hiddenStreams.overviewShown.
 * 12-24 audit: only the browser's page followed the switch. Checked against the real routes on PGlite:
 *   - an allowed overview shows on both; either switch takes it off both;
 *   - the switch flipped while the read waits on Media still counts;
 *   - a failed read of the switch withholds the overview (never "shown");
 *   - the page kept a minute drops its copy when the streamer saves the switch (PUT /channel and PUT …/about), and a page
 *     read just before the switch was saved is not kept after it.
 *
 *   node --import ./test/helpers/pg-preload.mjs test/overview-hidden-pages.test.js
 */
const assert = require('assert');
const http = require('http');
const express = require('express');

process.env.NODE_ENV = 'test';
console.warn = () => {};
const quiet = console.log;
console.log = (...a) => { if (!/^\[/.test(String(a[0]))) quiet(...a); };

const db = require('../server/db/database');
const auth = require('../server/auth/auth');
const signIn = async (req) => { const id = Number(req.headers['x-test-user'] || 0); const u = id ? await db.getUserById(id) : null; if (u) req.user = u; return u; };
auth.requireAuth = (req, res, next) => { signIn(req).then((u) => u ? next() : res.status(401).json({ error: 'Authentication required' }), next); };
auth.optionalAuth = (req, res, next) => { signIn(req).then(() => next(), next); };

(async () => {
    await db.initDb();
    const names = ['ann', 'bob', 'cat', 'dan', 'eve', 'fay'];
    const uid = {}, sid = {};
    for (const [i, name] of names.entries()) {
        await db.createUser({ username: name, email: `${name}@x`, password_hash: 'x', display_name: name, stream_key: name.padEnd(32, '0') });
        uid[name] = (await db.get('SELECT id FROM users WHERE username = ?', [name])).id;
        await db.ensureChannel(uid[name]);
        const channel = await db.getChannelByUserId(uid[name]);
        sid[name] = Number((await db.createStream({ user_id: uid[name], channel_id: channel.id, title: `${name} show`, protocol: 'rtmp' })).lastInsertRowid);
        await db.endStream(sid[name]);
        await db.run(`INSERT INTO streamer_overviews (user_id, overview, overview_short, model, sources, generated_at)
            VALUES (?, ?, ?, 'x', '{"public_pastes":true,"without":[]}', ov_now())`,
            [uid[name], `${name} streams late-night Rust raids, crew ${i}.`, `Rust raids with crew ${i}.`]);
    }
    await db.updateChannel(uid.bob, { ai_overview_pref: 'hide' });
    await db.updateChannel(uid.cat, { hide_ai_overview: 1 });

    // OpenVibe.Media: every recording public. `slow` holds the visibility check, `slowList` the channel's video list.
    const media = require('../server/media-client');
    let slow = null, slowList = null;
    media.listVods = async (q = {}) => {
        const name = names.find((n) => uid[n] === Number(q.user_id));
        if (!name) return { vods: [], total: 0 };
        if (q.order === 'newest') { if (slowList && slowList.name === name) await slowList.wait(); return { vods: [], total: 0 }; }
        if (slow && slow.name === name) await slow.wait();
        return { vods: [{ id: 900 + names.indexOf(name), user_id: uid[name], stream_id: sid[name], visibility: 'public', is_public: true, status: 'ready', duration_seconds: 60 }], total: 1 };
    };
    media.listClips = async () => ({ clips: [], total: 0 });
    const lookups = require('../server/media-proxy/lookups');
    lookups.userPastes = async () => ({ pastes: [], total: 0 });
    lookups.publicVodsForStreams = async () => new Map();
    lookups.publicPartsForStreams = async () => new Map();
    require('../server/social/network-follows').followerCount = async () => 0;
    require('../server/social/links').channelSocialLinks = async () => ({ links: [] });
    require('../server/chat/insight-client').getUser = async () => null;
    const hidden = require('../server/media-proxy/hidden-streams');
    const pages = require('../server/seo/pages');

    const app = express();
    app.use(express.json());
    app.use('/api/streams', require('../server/streaming/routes'));
    app.use('/api/chat-ai', require('../server/ai/chat-ai-routes'));
    app.use(pages.middleware);
    const server = await new Promise((r) => { const s = http.createServer(app).listen(0, '127.0.0.1', () => r(s)); });
    const base = `http://127.0.0.1:${server.address().port}`;
    const page = async (name, { keep = false } = {}) => {
        if (!keep) { hidden._reset(); pages._clearCache(); }
        const res = await fetch(`${base}/@${name}`);
        assert.strictEqual(res.status, 200, `/@${name}`);
        return await res.text();
    };
    const card = async (name) => {
        hidden._reset();
        const res = await fetch(`${base}/api/chat-ai/user/${uid[name]}`);
        assert.strictEqual(res.status, 200);
        return await res.json();
    };
    const save = async (name, path, body) => {
        const res = await fetch(`${base}/api/streams/${path}`, { method: 'PUT', headers: { 'Content-Type': 'application/json', 'x-test-user': String(uid[name]) }, body: JSON.stringify(body) });
        assert.strictEqual(res.status, 200, `PUT ${path}: ${await res.clone().text()}`);
    };
    const shown = (html, name, why) => assert.ok(html.includes('<h2>AI overview</h2>') && html.includes(`${name} streams late-night Rust raids`), why);
    const gone = (html, why) => { assert.ok(!html.includes('<h2>AI overview</h2>'), why); assert.ok(!html.includes('Rust raids'), `${why}: no word of it, the description too`); };
    const holdUntil = async (gate) => { let release; gate.wait = () => new Promise((r) => { release = r; }); while (!release) await new Promise((r) => setTimeout(r, 10)); return release; };
    try {
        // Shown when allowed, on the page and on the card.
        shown(await page('ann'), 'ann', 'an allowed overview is on the channel page');
        assert.ok((await card('ann')).streamer.overview.includes('crew 0'), 'and on the name card');

        // Either switch takes it off both.
        gone(await page('bob'), 'ai_overview_pref hide: no overview on the page');
        assert.strictEqual((await card('bob')).streamer, null, 'ai_overview_pref hide: none on the card');
        gone(await page('cat'), 'hide_ai_overview: no overview on the page');
        assert.strictEqual((await card('cat')).streamer, null, 'hide_ai_overview: none on the card');

        // Flipped while the read waits on Media: the answer follows the switch.
        slow = { name: 'dan' };
        hidden._reset(); pages._clearCache();
        const pendingPage = fetch(`${base}/@dan`).then((r) => r.text());
        const release = await holdUntil(slow);
        await db.updateChannel(uid.dan, { ai_overview_pref: 'hide' });
        release();
        gone(await pendingPage, 'hidden while the page waited');
        await db.updateChannel(uid.dan, { ai_overview_pref: 'auto' });
        hidden._reset();
        const pendingCard = fetch(`${base}/api/chat-ai/user/${uid.dan}`).then((r) => r.json());
        const release2 = await holdUntil(slow);
        await db.updateChannel(uid.dan, { hide_ai_overview: 1 });
        release2();
        assert.strictEqual((await pendingCard).streamer, null, 'hidden while the card waited');
        slow = null;

        // A read of the switch that fails is not "shown".
        const get = db.get;
        db.get = async (sql, ...rest) => { if (/ai_overview_pref/.test(sql)) throw new Error('connection reset'); return get.call(db, sql, ...rest); };
        try {
            gone(await page('ann'), 'switch unreadable: the page holds it back');
            assert.strictEqual((await card('ann')).streamer, null, 'switch unreadable: the card holds it back');
        } finally { db.get = get; }

        // The page is kept a minute; saving the switch drops the kept copy (dashboard PUT /channel).
        shown(await page('eve'), 'eve', 'eve before');
        shown(await page('eve', { keep: true }), 'eve', 'served from the kept copy');
        await save('eve', 'channel', { ai_overview_pref: 'hide', hide_ai_overview: 1 });
        gone(await page('eve', { keep: true }), 'saved in the dashboard: the kept page has none');
        // …and the About editor (PUT /channel/:username/about).
        shown(await page('ann'), 'ann', 'ann before');
        await save('ann', 'channel/ann/about', { ai_overview_pref: 'hide', hide_ai_overview: 1 });
        gone(await page('ann', { keep: true }), 'saved in About: the kept page has none');

        // A page read before the switch was saved (its video list still loading) is not kept after it.
        hidden._reset(); pages._clearCache();
        slowList = { name: 'fay' };
        const racing = fetch(`${base}/@fay`).then((r) => r.text());
        const release3 = await holdUntil(slowList);
        slowList = null;
        await save('fay', 'channel', { ai_overview_pref: 'hide', hide_ai_overview: 1 });
        release3();
        await racing;
        gone(await page('fay', { keep: true }), 'the raced page was not kept');

        console.log('overview hidden on page and card: all checks passed');
    } finally { server.close(); }
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
