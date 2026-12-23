'use strict';
// The Rundown's front page draws the day (GET /api/rundown/day/today): today's moments as a row in time order, and the
// day in short when the owner has the AI summary on. Rules this file holds: the section is part of the plain front
// page only, it is in the first draw (fetched beside the page's own data), it is built with DOM nodes (every word in
// it came from a stream), and nothing is drawn when there is nothing to show.
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const js = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'rundown.js'), 'utf8');
const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'css', 'features', 'rundown.css'), 'utf8');

const from = js.indexOf('async function _rdDayFetch()');
const to = js.indexOf('async function _rdBrowse(root, state) {');
assert.ok(from > 0 && to > from, 'the day section sits before the front page that uses it');
const day = js.slice(from, to);

assert.ok(day.includes("api('/rundown/day/today?limit=100')"), 'it reads the day endpoint');
assert.ok(!/innerHTML|insertAdjacentHTML|outerHTML/.test(day), 'the day section is built with DOM nodes, never markup strings');
assert.ok(day.includes("sum.status === 'ready'"), 'the day in short shows only when the summary is ready (off, too few takes: no card)');
assert.ok(day.includes('today: first.today || null') && day.includes("day.today && day.today.status === 'ready'"), 'the AI Today card comes from the day endpoint and shows only when it is ready');
assert.ok(day.includes('function _rdTodayCard(today)') && day.includes('_rdTodayCard(today)'), 'the Today card is drawn above the moments');
assert.ok(day.includes('_rdDayLink(h.url, \'\', h.line, false)') && day.includes('h.url'), 'each highlight is a link to its take');
assert.ok(day.includes('if (!day.items.length && !sentences.length && !today) return;'), 'nothing to show: nothing is drawn');
assert.ok(day.includes("'Written by AI from today\\u2019s takes."), 'the summary says who wrote it');
assert.ok(day.includes('rail.scrollLeft = rail.scrollWidth;'), 'the row opens at the newest moment');
assert.ok(/for \(let i = 0; next != null && i < 3; i\+\+\)/.test(day), 'a busy day is read in a bounded number of pages');

const browse = js.slice(to, js.indexOf('async function _rdRefresh()'));
assert.ok(browse.includes('const [d, day] = await Promise.all([api(\'/rundown/browse\' + _rdQuery(state)), plain ? _rdDayFetch() : null]);'), 'the day is fetched beside the page, so it is in the first draw');
assert.ok(/const plain = !state\.q && !state\.streamer\.length && !state\.topic/.test(browse), 'a search or a filter does not show the day');
assert.ok(browse.includes('<div id="rd-day-host"></div>') && browse.includes('_rdDayDraw(day);'));

for (const sel of ['.rd-day-rail', '.rd-day-it', '.rd-day-when', '.rd-day-topic', '.rd-day-take', '.rd-day-watch', '.rd-day-sum']) assert.ok(css.includes(`${sel} {`), `${sel} is styled`);
assert.ok(/\.rd-day-watch \{[^}]*min-height: 44px/.test(css), 'the way to the moment is a full touch target');
// Trending on a phone is ranked: the place, the topic, and what the place rests on.
const rails = js.slice(js.indexOf('function _rdRails(d) {'), js.indexOf('// ── The page the bar is on'));
assert.ok(rails.includes('<b class="rd-rank-n" aria-hidden="true">${i + 1}</b>') && rails.includes("${t.streamers} streamer") && rails.includes("${t.takes} take"), 'a ranked row says its place and what it rests on');
assert.ok(css.includes('.rd-rank {') && /\.rd-rank \{[^}]*min-height: 52px/.test(css), 'and is a full touch target');
console.log('rundown day on the front page: OK');

// ── warm-deletion-visibility: a take deleted after the front page was drawn (and cached) leaves it at once ──
// The server-rendered /rundown and GET /api/rundown/day/today, both warm, then the streamer deletes the take: neither
// the page cache (server/seo/pages.js) nor the Today card (server/rundown/today.js) nor a stored HTTP copy keeps it.
(async () => {
    const http = require('http');
    const express = require('express');
    const quiet = console.log;
    console.log = (...a) => { if (!/^\[/.test(String(a[0]))) quiet(...a); };
    console.warn = () => {};
    const db = require('../server/db/database');
    const authMod = require('../server/auth/auth');
    authMod.optionalAuth = (req, res, next) => next();
    const media = require('../server/media-client');
    media.request = async () => { throw new media.MediaApiError('stubbed', 0, null); };
    await db.initDb();
    await db.createUser({ username: 'warmgoose', email: 'warmgoose@x', password_hash: 'x', display_name: 'warmgoose', stream_key: 'warmgoose'.padEnd(32, '0') });
    const uid = Number((await db.get('SELECT id FROM users WHERE username = ?', ['warmgoose'])).id);
    await db.ensureChannel(uid);
    const sid = Number((await db.createStream({ user_id: uid, title: 'Warm', category: 'Just Chatting', protocol: 'rtmp' })).lastInsertRowid);
    const now = Date.now();
    const at = new Date(now - 60000).toISOString().replace('T', ' ').slice(0, 19);
    const add = async (text) => Number((await db.get(`INSERT INTO rundown_segments (stream_id, user_id, topic_id, start_sec, end_sec, title, what, take, score, quotes_json, vod_id, said_at, status)
        VALUES (?, ?, NULL, 10, 60, ?, ?, ?, 4, '[]', NULL, ?, 'live') RETURNING id`, [sid, uid, text, `${text}.`, text, at])).id);
    await add('A warm take that stays');
    const secret = await add('WARMSECRET fridge code');
    const today = require('../server/rundown/today');
    const card = await today.refresh(today.utcDay(now), { now, force: true, ai: async (_w, input) => ({
        headline: 'A warm day', summary: input.takes.map((t) => `${t.streamer} said ${t.take}.`).join(' '),
        highlights: input.takes.map((t) => ({ take_id: t.take_id, line: t.take })),
    }) });
    assert.match(JSON.stringify(card), /WARMSECRET/);
    // Thirty newer takes put the secret on /rundown?page=2: /rundown itself is never cached (no-store), its later pages
    // are (server/seo/pages.js), so that is where a warm copy could outlive the delete.
    const newer = new Date(now - 30000).toISOString().replace('T', ' ').slice(0, 19);
    for (let i = 0; i < 30; i++) await db.run(`INSERT INTO rundown_segments (stream_id, user_id, topic_id, start_sec, end_sec, title, what, take, score, quotes_json, vod_id, said_at, status)
        VALUES (?, ?, NULL, 10, 60, ?, 'Filler.', 'Filler', 4, '[]', NULL, ?, 'live')`, [sid, uid, `Filler take ${i}`, newer]);

    const app = express();
    app.use('/api/rundown', require('../server/rundown/routes'));
    require('../server/seo').register(app);
    const server = http.createServer(app).listen(0, '127.0.0.1');
    await new Promise((r) => server.once('listening', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    const get = async (p) => { const r = await fetch(base + p); return { cache: r.headers.get('cache-control') || '', body: await r.text() }; };
    const unstored = (cache, what) => assert.ok(/no-store|no-cache/.test(cache) && !/stale-while-revalidate/.test(cache) && !/max-age=[1-9]/.test(cache), `${what}: no copy may be served without asking again (${cache})`);
    try {
        for (let i = 0; i < 2; i++) {   // the second read is the warm one, from the page cache
            const page = await get('/rundown');
            assert.match(page.body, /WARMSECRET/, 'the take and its card are on the page before the delete');
            unstored(page.cache, '/rundown');
            const dayRes = await get('/api/rundown/day/today?limit=100');
            assert.match(dayRes.body, /WARMSECRET/);
            unstored(dayRes.cache, 'the day');
            const later = await get('/rundown?page=2');
            assert.match(later.body, /WARMSECRET/, 'the take is on the second page before the delete');
            unstored(later.cache, '/rundown?page=2');
        }
        await require('../server/rundown/delete').deleteTake(secret, { id: uid });
        assert.doesNotMatch((await get('/rundown')).body, /WARMSECRET/, 'the warm page forgets the deleted take at once');
        assert.doesNotMatch((await get('/rundown?page=2')).body, /WARMSECRET/, 'and so does the warm, cached second page');
        assert.doesNotMatch((await get('/api/rundown/day/today?limit=100')).body, /WARMSECRET/, 'and so does the day, its Today card included');
        // ── warm-withdrawal-visibility (review of 2ea7ca79, point 4): a takedown that is not a delete leaves the cached
        // second page at once too, not after the cache's five minutes.
        const hidden = await add('HIDESECRET moderated take');
        require('../server/seo/pages').invalidateRundown();   // the page cached after the delete predates this take
        for (let i = 0; i < 2; i++) assert.match((await get('/rundown?page=2')).body, /HIDESECRET/, 'the take is on the warm second page');
        await require('../server/rundown/read').hide('segment', hidden);
        assert.doesNotMatch((await get('/rundown?page=2')).body, /HIDESECRET/, 'a staff takedown leaves the warm, cached page at once');
        // Every other withdrawal empties the Rundown page cache the same way: an opt-out, a recording made private, an
        // episode's audience narrowed from My Rundown or from the Share sheet.
        const pages = require('../server/seo/pages');
        const realInvalidate = pages.invalidateRundown;
        let emptied = 0;
        pages.invalidateRundown = () => { emptied++; return realInvalidate(); };
        try {
            await require('../server/rundown/read').setOptOut(uid, true);
            assert.strictEqual(emptied, 1, 'an opt-out empties the page cache');
            await require('../server/rundown/read').setOptOut(uid, false);
            emptied = 0;
            await require('../server/rundown/visibility').noteVodChange(null, sid, 'private', []);
            assert.strictEqual(emptied, 1, 'a recording made private empties it');
            const sharing = require('../server/rundown/sharing');
            const { EventEmitter } = require('events');
            const res = (status) => Object.assign(new EventEmitter(), { statusCode: status });
            const ok = res(200), refused = res(403), read = res(200);
            assert.strictEqual(sharing.watchShareWrite({ method: 'PATCH', path: `/api/v1/rundown-episode/${sid}/share` }, ok), true);
            assert.strictEqual(sharing.watchShareWrite({ method: 'PATCH', path: `/api/v1/rundown-episode/${sid}/share` }, refused), true);
            assert.strictEqual(sharing.watchShareWrite({ method: 'GET', path: `/api/v1/rundown-episode/${sid}/share` }, read), false);
            assert.strictEqual(sharing.watchShareWrite({ method: 'PATCH', path: '/api/v1/agent-stream/x/share' }, res(200)), false);
            emptied = 0;
            refused.emit('finish');
            assert.strictEqual(emptied, 0, 'a refused Share sheet write changes nothing');
            ok.emit('finish');
            assert.strictEqual(emptied, 1, 'a Share sheet change to an episode empties it');
            assert.ok(fs.readFileSync(path.join(__dirname, '../server/index.js'), 'utf8').includes("require('./rundown/sharing').watchShareWrite(req, res);"), 'the Share sheet router is watched');
            const settings = fs.readFileSync(path.join(__dirname, '../server/rundown/sharing.js'), 'utf8');
            assert.match(settings.slice(settings.indexOf('async function applyAudience'), settings.indexOf('async function audienceOf')), /invalidatePages\(\)/, 'and so is My Rundown\'s apply-to-all');
        } finally { pages.invalidateRundown = realInvalidate; }
    } finally { server.close(); }
    quiet('rundown day front: a deleted take leaves the warm page and the day at once: OK');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
