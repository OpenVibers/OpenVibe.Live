/**
 * After-show reports and AI notes of a stream strangers may not watch tell nothing (recap.shownToEveryone, which asks
 * server/media-proxy/hidden-streams.js for every part of the broadcast). Live's own record of each recording still says
 * Everyone, as it does when Live never heard of the change: only Media knows. Asked as a stranger, over HTTP where there
 * is a route and through the page-head builder for the server-rendered pages:
 *   the channel's report list, one report and its "more", the Discover panel, the home digest's report link, AI Moments,
 *   the /recap/<id> page head and an AI note's /p/<slug> page head.
 *
 *   node --import ./test/helpers/pg-preload.mjs test/private-stream-recaps.test.js
 */
'use strict';
const assert = require('assert');
const http = require('http');

process.env.NODE_ENV = 'test';
process.env.OV_NETWORK_INTERNAL_URL = 'http://127.0.0.1:9';
const say = console.log;
console.log = (...a) => { if (!/^\[/.test(String(a[0]))) say(...a); };
console.warn = () => {};
console.error = () => {};

const db = require('../server/db/database');

(async () => {
    await db.initDb();
    require('../server/chat/chat-reads').windowStatsPeek = async () => ({ messages: 0 });
    require('../server/chat/chat-reads').windowStats = async () => ({ messages: 0 });
    require('../server/chat/chat-reads').streamStats = async () => ({ messages: 0, chatters: 0, sounds: 0 });
    require('../server/chat/chat-reads').topChatters = async () => [];
    require('../server/home/daily-quest').readDailyQuest = async () => null;
    await db.getDb().prepare(`INSERT INTO users (id, username, display_name, email, password_hash, role, created_at) OVERRIDING SYSTEM VALUE
        VALUES (81, 'fern', 'Fern', 'fern@x', 'x', 'streamer', '2025-01-01 00:00:00')`).run();
    await db.ensureChannel(81);
    const channel = await db.getChannelByUserId(81);
    const visibility = require('../server/rundown/visibility');
    let minutes = 0;
    const stream = async (title, vodId) => {
        const id = Number((await db.createStream({ user_id: 81, channel_id: channel.id, title, protocol: 'rtmp' })).lastInsertRowid);
        await db.endStream(id);
        await db.run("UPDATE streams SET started_at = datetime('now', '-3 hours'), duration_seconds = 3600 WHERE id = ?", [id]);
        if (vodId) await db.run("INSERT INTO stream_history (stream_id, kind, at_sec, end_sec, vod_id) VALUES (?, 'part', 0, 3600, ?)", [id, vodId]);
        await visibility.noteVodVisibility(id, 'public');   // what Live last heard: Everyone
        return id;
    };
    const report = async (id, word, vodId) => {
        const json = { stream: { id, title: `${word} stream`, duration_seconds: 3600, peak_viewers: 4, ended_at: '2026-12-20 10:00:00' },
            write: { headline: `${word} headline`, summary: `${word} summary`, grade: 'A' }, chat: { messages: 3 },
            vod: vodId ? { id: vodId, thumbnail_url: `/t/${vodId}.jpg` } : null, streamer: { id: 81, username: 'fern', display_name: 'Fern' } };
        minutes += 1;
        await db.run(`INSERT INTO stream_recaps (stream_id, user_id, json, ai, created_at) VALUES (?, 81, ?, 1, datetime('now', ?))`, [id, JSON.stringify(json), `-${minutes} minutes`]);
    };
    const ids = { open: await stream('Night', 91), never: await stream('Night'), closed: await stream('Night', 92), gone: await stream('Night', 93),
        early: await stream('Night'), first: await stream('Night', 94), last: await stream('Night', 95), own: await stream('Night', 96), extra: await stream('Night', 97) };
    await db.run('UPDATE streams SET broadcast_id = ? WHERE id = ?', [ids.first, ids.last]);   // one broadcast, two parts
    await visibility.noteVodVisibility(ids.own, 'private');   // the report's own audience: Only me
    // The newest report is a hidden one: lists and links fall back to the newest one strangers may read.
    for (const k of ['closed', 'gone', 'early', 'last', 'own', 'extra']) await report(ids[k], 'SECRET', { closed: 92, gone: 93, early: 90, last: 95, own: 96, extra: 97 }[k]);
    await report(ids.open, 'OPEN', 91); await report(ids.never, 'NEVER', null);

    // OpenVibe.Media, as the recordings are now: 92 private, 93 deleted, 90 private from before the history, 94 (the
    // first part) private, 95 public, and 98 a private part of the 'extra' stream Live's history never wrote down (97 is
    // public). The public lists and the one-recording reads never show a private one.
    const media = require('../server/media-client');
    const vod = (id, streamId, vis) => ({ id, user_id: 81, stream_id: streamId, visibility: vis, is_public: vis === 'public', status: 'ready', duration_seconds: 3600, title: vis === 'public' ? 'OPEN vod' : 'SECRET vod' });
    const VODS = [vod(91, ids.open, 'public'), vod(92, ids.closed, 'private'), vod(90, ids.early, 'private'), vod(94, ids.first, 'private'), vod(95, ids.last, 'public'), vod(96, ids.own, 'public'), vod(82, ids.closed, 'private'),
        vod(97, ids.extra, 'public'), vod(98, ids.extra, 'private')];
    let down = false, asked = 0;
    media.listVods = async (q = {}) => {
        if (q.include_private) { asked++; if (down) throw new media.MediaApiError('Media unreachable', 0); }
        const list = VODS.filter((v) => (q.include_private || v.is_public) && (!q.stream_id || v.stream_id === Number(q.stream_id)));
        return { vods: list.slice(Number(q.offset) || 0, (Number(q.offset) || 0) + (Number(q.limit) || 50)), total: list.length };
    };
    media.getVod = async (id) => { const v = VODS.find((x) => x.id === Number(id)); if (!v) throw new media.MediaApiError('Not found', 404); return { ...v }; };
    media.listClips = async () => ({ clips: [], total: 0 });

    // OpenVibe.Community: AI notes, one from each kind of stream.
    const pastes = require('../server/pastes-client');
    const note = (slug, word, streamId, vodLink = null) => ({ slug, origin: 'ai', type: 'screenshot', title: `${word} note`, content: 'x', visibility: 'public', stream_id: streamId,
        screenshot_url: `https://media.test/s/${slug}.jpg`, ai_summary: `${word} words`, metadata: JSON.stringify({ ai_moment: true, offset: 30, vod_link: vodLink }) });
    const NOTES = { 'n-open': note('n-open', 'OPEN', ids.open, '/vod/91?t=30'), 'n-closed': note('n-closed', 'SECRET', ids.closed), 'n-part': note('n-part', 'SECRET', ids.first),
        'n-link': note('n-link', 'SECRET', null, '/vod/82?t=5'), 'n-early': note('n-early', 'SECRET', ids.early), 'n-extra': note('n-extra', 'SECRET', ids.extra),
        'n-extra-vod': note('n-extra-vod', 'SECRET', ids.extra, '/vod/97?t=8') };
    pastes.getPaste = async (slug) => (NOTES[slug] ? { ...NOTES[slug] } : null);
    pastes.request = async (method, p, { query = {} } = {}) => (query.origin === 'ai' && !Number(query.offset)
        ? { pastes: Object.values(NOTES).map((n, i) => ({ ...n, id: i + 1, burn_after_read: false, views: 0, likes: 0, created_at: '2026-12-20 10:00:00' })), total: Object.keys(NOTES).length }
        : { pastes: [], total: 0 });
    pastes.listPastes = async () => ({ pastes: [] });

    const express = require('express');
    const app = express();
    // The streamer, signed in (x-as names the reader; no token, so optionalAuth keeps it).
    app.use((req, res, next) => { if (req.headers['x-as']) req.user = { id: Number(req.headers['x-as']) }; next(); });
    app.use('/api/recap', require('../server/recap/routes'));
    app.use('/api/home', require('../server/home/routes'));
    app.use('/api/vods', require('../server/media-proxy/vods'));
    const content = require('../server/content/routes');
    app.use('/api/content', content);
    const server = await new Promise((r) => { const s = http.createServer(app).listen(0, '127.0.0.1', () => r(s)); });
    const get = async (p) => { content._kept.clear(); const r = await fetch(`http://127.0.0.1:${server.address().port}${p}`); return { status: r.status, text: await r.text() }; };
    const seo = require('../server/seo/pages');
    const head = async (p) => { seo._clearCache(); return JSON.stringify(await seo._pageMeta(p)); };
    const hidden = require('../server/media-proxy/hidden-streams');
    let discover = 0;

    // Every address a stranger can reach; SECRET is in no answer.
    const walk = async () => {
        const out = {
            list: await get('/api/recap/channel/fern'), discover: await get(`/api/home/discover?channel=nobody${discover++}`),
            digest: await get('/api/home/digest'), moments: await get('/api/content/moments?limit=30'),
        };
        for (const k of Object.keys(ids)) {
            out[`report ${k}`] = await get(`/api/recap/${ids[k]}`);
            out[`head /recap/${k}`] = { status: 0, text: await head(`/recap/${ids[k]}`) };
        }
        for (const slug of Object.keys(NOTES)) out[`head /p/${slug}`] = { status: 0, text: await head(`/p/${slug}`) };
        return out;
    };
    const SECRET_STREAMS = ['closed', 'gone', 'early', 'last', 'own', 'extra'].map((k) => ids[k]);
    let seen = await walk();
    for (const [where, r] of Object.entries(seen)) {
        assert.ok(!r.text.includes('SECRET'), `${where} names a private stream`);
        for (const id of SECRET_STREAMS) assert.ok(!new RegExp(`"(stream_id|recap_stream_id)":${id}\\b|/recap/${id}\\b|recap:${id}\\b`).test(r.text), `${where} points at report ${id}`);
    }
    // ...and what everybody may see is still there.
    assert.deepStrictEqual(JSON.parse(seen.list.text).recaps.map((r) => r.stream_id), [ids.open, ids.never], 'the channel list: hidden ones do not use up the limit');
    assert.deepStrictEqual(JSON.parse(seen.discover.text).recaps.map((r) => r.stream_id), [ids.open, ids.never]);
    assert.strictEqual(JSON.parse(seen.digest.text).streamed.find((r) => r.username === 'fern').recap_stream_id, ids.open, 'the digest links the newest report strangers may read');
    assert.ok(seen.moments.text.includes(`recap:${ids.open}`), 'Moments keeps the open AI recap');
    assert.strictEqual(seen['report open'].status, 200);
    assert.deepStrictEqual(JSON.parse(seen['report open'].text).more.map((r) => r.stream_id), [ids.never]);
    for (const k of ['closed', 'gone', 'early', 'first', 'last', 'own', 'extra']) assert.strictEqual(seen[`report ${k}`].status, 404, k);
    for (const k of ['closed', 'gone', 'early', 'first', 'last', 'own', 'extra']) assert.strictEqual(seen[`head /recap/${k}`].text, 'null', `head /recap/${k}`);
    for (const slug of Object.keys(NOTES).filter((n) => n !== 'n-open')) assert.strictEqual(seen[`head /p/${slug}`].text, 'null', slug);
    assert.ok(seen.moments.text.includes('paste:n-open'), 'Moments keeps the open AI note');
    assert.ok(seen['head /recap/open'].text.includes('OPEN headline') && seen['head /recap/never'].text.includes('NEVER headline') && seen['head /p/n-open'].text.includes('OPEN note'));
    assert.ok(/"cacheTtlMs":60000/.test(seen['head /recap/open'].text), 'a page head is kept no longer than the answer it came from');

    // Two lists at once ask Media once; the answer is kept a minute.
    hidden._reset(); asked = 0;
    await Promise.all([get('/api/recap/channel/fern'), get('/api/recap/channel/fern'), get(`/api/recap/${ids.open}`)]);
    assert.strictEqual(asked, 1, 'one question for three readers');

    // The open one is made private in Media (Live heard nothing): gone from every list and head once the answer renews.
    VODS[0] = vod(91, ids.open, 'private');
    hidden._reset();
    seen = await walk();
    for (const [where, r] of Object.entries(seen)) assert.ok(!r.text.includes('OPEN headline') && !r.text.includes('OPEN note'), `${where} after going private`);
    VODS[0] = vod(91, ids.open, 'public');

    // Media silent and nothing kept: nothing is shown, not everything.
    down = true;
    hidden._reset();
    seen = await walk();
    assert.deepStrictEqual(JSON.parse(seen.list.text).recaps, []);
    assert.strictEqual(seen['report open'].status, 404);
    assert.strictEqual(seen['head /recap/never'].text, 'null');
    for (const [where, r] of Object.entries(seen)) assert.ok(!r.text.includes('SECRET'), `${where} with Media silent`);
    down = false;
    hidden._reset();
    assert.strictEqual((await get(`/api/recap/${ids.open}`)).status, 200, 'and back when Media answers');

    // The streamer reads their own report of a hidden stream Live still calls Everyone: never cached for others (point 2).
    const read = async (p, as) => { const r = await fetch(`http://127.0.0.1:${server.address().port}${p}`, { headers: as ? { 'x-as': String(as) } : {} }); return { status: r.status, cache: r.headers.get('cache-control'), text: await r.text() }; };
    const mine = await read(`/api/recap/${ids.closed}`, 81);
    assert.deepStrictEqual([mine.status, mine.cache, mine.text.includes('SECRET headline')], [200, 'private, no-store', true], 'the owner\'s copy stays private');
    const theirs = await read(`/api/recap/${ids.closed}`);
    assert.deepStrictEqual([theirs.status, theirs.cache, theirs.text.includes('SECRET')], [404, 'no-store', false], 'a stranger is told nothing, and nothing is kept');
    assert.strictEqual((await read(`/api/recap/${ids.open}`)).cache, 'public, max-age=120', 'a report everybody may read is still cached');
    // The streamer's own copy of it says `mine` and their Share sheet: never cached (review of a1b7ec59, C1).
    assert.strictEqual((await read(`/api/recap/${ids.open}`, 81)).cache, 'private, no-store', 'but not the streamer\'s own copy');

    // A recording's page carries the report's grade and headline: a public part of a broadcast with a private part, or of a
    // stream with a private recording Live never heard of, shows strangers none of it (review of 22208d40, point 2).
    for (const [vodId, as, want, cached] of [[95, null, null, 'public, max-age=60'], [95, 81, 'SECRET headline', 'private'], [95, null, null, 'public, max-age=60'],
        [97, null, null, 'public, max-age=60'], [97, 81, 'SECRET headline', 'private'], [91, null, 'OPEN headline', 'public, max-age=60']]) {
        const r = await read(`/api/vods/${vodId}/context`, as);
        assert.strictEqual(r.status, 200, `context ${vodId}`);
        const body = JSON.parse(r.text);
        assert.strictEqual(body.recap ? body.recap.headline : null, want, `context ${vodId} as ${as || 'a stranger'}`);
        if (!as) assert.ok(!r.text.includes('SECRET'), `context ${vodId}`);
        assert.ok(String(r.cache).startsWith(cached), `context ${vodId} as ${as || 'a stranger'}: ${r.cache}`);
    }

    // Channel chat is read by anybody: a hidden report is not announced there with its title and headline (point 7).
    const recap = require('../server/recap/recap');
    const told = [];
    // Chat takes each event, as its ingress answers ({ ok, status, data } with outcome: true); `chatSays` can change that.
    let chatSays = () => ({ ok: true, status: 200, data: { ok: true, id: 1 } });
    const delivery = require('../server/chat/chat-delivery');
    const realEvent = delivery.event;
    let asks = [];
    delivery.event = async (to, frame, opts) => { asks.push(opts); const out = chatSays(); if (out.ok) told.push(frame.message); return out; };
    const asBuilt = (id, word) => ({ stream: { id, title: `${word} stream` }, write: { grade: 'A', headline: `${word} headline` }, streamer: { id: 81 } });
    for (const k of ['closed', 'gone', 'early', 'last', 'own', 'extra']) assert.strictEqual(await recap.announce(asBuilt(ids[k], 'SECRET')), false, k);
    assert.strictEqual(await recap.announce(asBuilt(ids.open, 'OPEN')), true);
    assert.deepStrictEqual(told.length, 1);
    assert.ok(told[0].includes('OPEN headline') && !told.some((m) => m.includes('SECRET')), 'only the open report is told in chat');
    // One bounded try, the stable key: the job's next tick is the retry (review of 851d681d, point 2).
    assert.deepStrictEqual(asks, [{ key: `recap:${ids.open}`, outcome: true, once: true }], 'asked once, without chat-client\'s backoff');

    // Media silent when the job built the reports: chat is told once it answers, not never (review of 22208d40, point 4).
    await db.run('UPDATE stream_recaps SET announced_at = NULL');
    told.length = 0;
    down = true; hidden._reset();
    await recap.tick();
    assert.deepStrictEqual(told, [], 'nothing told while it cannot be checked');
    down = false; hidden._reset();
    await recap.tick();
    assert.deepStrictEqual(told.map((m) => /grade A: (\w+) headline/.exec(m)[1]).sort(), ['NEVER', 'OPEN'], 'told once Media answers; hidden ones never');
    await recap.tick();
    assert.strictEqual(told.length, 2, 'and told once');

    // Chat cannot take the event: the report is not marked told, and the next try tells it (review of 6f340e3e, point 5).
    const announcedAt = async (id) => (await db.get('SELECT announced_at FROM stream_recaps WHERE stream_id = ?', [id])).announced_at;
    await db.run('UPDATE stream_recaps SET announced_at = NULL WHERE stream_id = ?', [ids.open]);
    told.length = 0;
    chatSays = () => ({ ok: false, status: 503, data: null, terminal: false, reason: 'answered 503' });
    assert.strictEqual(await recap.announce(asBuilt(ids.open, 'OPEN')), false, 'Chat down: not told');
    assert.strictEqual(await announcedAt(ids.open), null, 'and not marked told');
    chatSays = () => ({ ok: false, status: 0, data: null, terminal: false, reason: 'no-url' });
    await recap.tick();
    assert.strictEqual(await announcedAt(ids.open), null, 'Chat unreachable at the next tick: still waiting');
    chatSays = () => ({ ok: true, status: 200, data: { ok: true, id: 2 } });
    await recap.tick();
    assert.ok(await announcedAt(ids.open), 'told once Chat takes it');
    assert.strictEqual(told.filter((m) => m.includes('OPEN headline')).length, 1);
    // Chat down: a tick makes one bounded call, not one 516-second backoff per report (review of 851d681d, point 2). The
    // real delivery path is taken: chat-client's single-attempt call, never its retrying one.
    const client = require('../server/chat/chat-client');
    const [realOutcome, realOnce] = [client.eventOutcome, client.eventOutcomeOnce];
    let backoffs = 0, singles = 0;
    client.eventOutcome = async () => { backoffs++; return { ok: false, status: 503, data: null, terminal: false, reason: 'answered 503' }; };
    client.eventOutcomeOnce = async () => { singles++; return { ok: false, status: 503, data: null, terminal: false, reason: 'answered 503' }; };
    delivery.event = realEvent;
    try {
        await db.run('UPDATE stream_recaps SET announced_at = NULL WHERE stream_id IN (?, ?)', [ids.open, ids.never]);
        hidden._reset();
        assert.strictEqual(await recap.announce(asBuilt(ids.open, 'OPEN')), false, 'Chat down: not told');
        assert.deepStrictEqual([backoffs, singles], [0, 1], 'one attempt, no backoff loop');
        singles = 0;
        await recap.tick();
        assert.deepStrictEqual([backoffs, singles], [0, 1], 'two reports waiting, Chat down: the tick asks Chat once and stops');
        assert.deepStrictEqual([await announcedAt(ids.open), await announcedAt(ids.never)], [null, null], 'both wait for the next tick');
    } finally { client.eventOutcome = realOutcome; client.eventOutcomeOnce = realOnce; }
    delivery.event = async (to, frame, opts) => { asks.push(opts); const out = chatSays(); if (out.ok) told.push(frame.message); return out; };
    asks = []; told.length = 0;
    await recap.tick();
    assert.ok(await announcedAt(ids.open) && await announcedAt(ids.never), 'Chat back: the next tick tells both');
    assert.ok(asks.every((o) => o.once === true) && asks.length === 2);
    await db.run('UPDATE stream_recaps SET announced_at = NULL WHERE stream_id = ?', [ids.open]);
    chatSays = () => ({ ok: false, status: 400, data: { ok: false, error: 'bad frame' }, terminal: true, reason: 'answered 400' });
    assert.strictEqual(await recap.announce(asBuilt(ids.open, 'OPEN')), false, 'a refusal is not a telling');
    assert.ok(await announcedAt(ids.open), 'but Chat will refuse it again, so the tries end');
    chatSays = () => ({ ok: true, status: 200, data: { ok: true, id: 3 } });

    // The other parts of a broadcast cannot be read: its public last part alone does not decide (review of d913a079,
    // point 2: the private first part went unchecked and the headline reached channel chat, the retry included).
    const realAll = db.all;
    const partsFail = (on) => { db.all = on ? async (sql, params) => { if (/FROM streams WHERE user_id = \? AND \(id = \? OR broadcast_id = \?\)/.test(sql)) throw new Error('db down'); return realAll(sql, params); } : realAll; };
    await db.run('UPDATE stream_recaps SET announced_at = NULL');
    told.length = 0; hidden._reset();
    partsFail(true);
    try {
        assert.strictEqual(await recap.shownToEveryone(ids.last), false, 'parts unknown: not shown');
        assert.strictEqual(await recap.announce(asBuilt(ids.last, 'SECRET')), false, 'nor announced');
        await recap.tick();
        assert.ok(!told.some((m) => m.includes('SECRET')), 'the retry tells nothing of it either');
        const stranger = await read(`/api/recap/${ids.last}`);
        assert.deepStrictEqual([stranger.status, stranger.text.includes('SECRET')], [404, false], 'the report is not read by a stranger');
        const ctx = await read('/api/vods/95/context');
        assert.ok(!ctx.text.includes('SECRET') && !JSON.parse(ctx.text).recap, 'nor on the public part\'s page');
        assert.strictEqual(await recap.buildRecap(ids.last), null, 'and no one-part report is written for the broadcast');
    } finally { partsFail(false); }
    assert.strictEqual(await recap.shownToEveryone(ids.open), true, 'back when the parts are read');

    // An Only me report, then the broadcast resumes with a public part: the old report is superseded and chat never hears
    // its headline, not before the resume, not while the parts cannot be read, not after (review of a56a9488, point 1).
    const solo = await stream('Night');
    await visibility.noteVodVisibility(solo, 'private');
    await report(solo, 'ONLYME', null);
    const onlyMe = () => told.filter((m) => m.includes('ONLYME'));
    told.length = 0; hidden._reset();
    await recap.tick();
    assert.deepStrictEqual(onlyMe(), [], 'an Only me report is not told');
    partsFail(true);
    try { await recap.tick(); } finally { partsFail(false); }
    assert.deepStrictEqual(onlyMe(), [], 'nor while the parts cannot be read');
    const resumed = Number((await db.createStream({ user_id: 81, channel_id: channel.id, title: 'Night', protocol: 'rtmp' })).lastInsertRowid);
    await db.run('UPDATE streams SET broadcast_id = ?, is_live = 1 WHERE id = ?', [solo, resumed]);
    await visibility.noteVodVisibility(resumed, 'public');
    hidden._reset();
    partsFail(true);
    try { await recap.tick(); } finally { partsFail(false); }
    hidden._reset();
    await recap.tick();
    await recap.tick();
    assert.deepStrictEqual(onlyMe(), [], 'the resumed public part does not publish the old report');
    assert.strictEqual(await recap.announce(asBuilt(solo, 'ONLYME')), false, 'a superseded report is never announced');
    assert.deepStrictEqual((await recap.unannounced()).map((r) => Number(r.stream_id)).filter((id) => id === solo), [], 'nor asked again');

    // Nor does a stranger read the superseded Only me report in the channel's list or a report's "more" (review of
    // 6f340e3e, point 2: each stored row answers for itself, and one the broadcast resumed past is not listed).
    hidden._reset();
    const after = { list: await get('/api/recap/channel/fern'), more: await get(`/api/recap/${ids.open}`), discover: await get(`/api/home/discover?channel=nobody${discover++}`),
        moments: await get('/api/content/moments?limit=30') };
    for (const [where, r] of Object.entries(after)) {
        assert.ok(!r.text.includes('ONLYME'), `${where} names the superseded Only me report`);
        assert.ok(!new RegExp(`"stream_id":${solo}\\b|/recap/${solo}\\b|recap:${solo}\\b`).test(r.text), `${where} points at the superseded report`);
    }
    assert.deepStrictEqual(JSON.parse(after.list.text).recaps.map((r) => r.stream_id), [ids.open, ids.never], 'the list keeps what strangers may read');
    assert.deepStrictEqual(JSON.parse(after.more.text).more.map((r) => r.stream_id), [ids.never], 'and so does "more"');
    assert.ok((await read('/api/recap/channel/fern?limit=12', 81)).text.includes('ONLYME headline'), 'the streamer still sees all of their reports');

    // The broadcast resumes with a public part between two reads of one announcement: the parts are read once, so the new
    // part's audience never approves the Only me report it was not written under (review of 6f340e3e, point 1).
    const racy = await stream('Night');
    await visibility.noteVodVisibility(racy, 'private');
    await report(racy, 'RACE', null);
    let resumesOnce = true;
    db.all = async (sql, params) => {
        const rows = await realAll(sql, params);
        if (resumesOnce && /FROM streams WHERE user_id = \? AND \(id = \? OR broadcast_id = \?\)/.test(sql) && Number(params[1]) === racy) {
            resumesOnce = false;
            const next = Number((await db.createStream({ user_id: 81, channel_id: channel.id, title: 'Night', protocol: 'rtmp' })).lastInsertRowid);
            await db.run('UPDATE streams SET broadcast_id = ?, is_live = 1 WHERE id = ?', [racy, next]);
            await visibility.noteVodVisibility(next, 'public');
        }
        return rows;
    };
    told.length = 0; hidden._reset();
    try { assert.strictEqual(await recap.announce(asBuilt(racy, 'RACE')), false, 'a resume mid-announcement does not approve the old report'); } finally { db.all = realAll; }
    assert.ok(!resumesOnce, 'the broadcast resumed during the announcement');
    assert.deepStrictEqual(told.filter((m) => m.includes('RACE')), [], 'chat never hears the Only me headline');
    assert.strictEqual(await announcedAt(racy), null);

    // Live's record says "Anyone with the link" and the recording says so too; then Media makes it Only me, or people-only,
    // or deletes it, before Live hears (review of bc0c792c, point 4): a link holder is told nothing, the streamer still reads it.
    const linked = await stream('Night', 99);
    await visibility.noteVodVisibility(linked, 'link');
    await report(linked, 'LINKED', 99);
    const linkedVod = vod(99, linked, 'link');
    VODS.push(linkedVod);
    hidden._reset();
    const holder = await read(`/api/recap/${linked}`);
    assert.deepStrictEqual([holder.status, holder.cache, holder.text.includes('LINKED headline')], [200, 'private, no-store', true], 'a link holder reads a link-shared report');
    for (const [what, change] of [['Only me', () => { linkedVod.visibility = 'private'; }], ['people', () => { linkedVod.visibility = 'people'; }],
        ['deleted', () => { VODS.splice(VODS.indexOf(linkedVod), 1); }]]) {
        linkedVod.visibility = 'link'; if (!VODS.includes(linkedVod)) VODS.push(linkedVod);
        hidden._reset();
        assert.strictEqual((await read(`/api/recap/${linked}`)).status, 200, `${what}: before`);
        // No reset of the kept answer: the "before" read is in it, and is under 60 s old (review of a8f6c8c1, point 5).
        change();
        const stale = await read(`/api/recap/${linked}`);
        assert.deepStrictEqual([stale.status, stale.cache, stale.text.includes('LINKED')], [404, 'no-store', false], `Media made it ${what}: a link holder is told nothing`);
        const own = await read(`/api/recap/${linked}`, 81);
        assert.deepStrictEqual([own.status, own.text.includes('LINKED headline')], [200, true], `${what}: the streamer still reads it`);
    }
    linkedVod.visibility = 'link'; if (!VODS.includes(linkedVod)) VODS.push(linkedVod);
    down = true; hidden._reset();
    assert.strictEqual((await read(`/api/recap/${linked}`)).status, 404, 'Media silent: a link holder is not let in');
    down = false; hidden._reset();
    assert.strictEqual((await read(`/api/recap/${linked}`)).status, 200, 'and is again when Media answers');

    server.close();
    say('private stream recaps: lists, reports, Discover, the digest, Moments and page heads tell nothing of a hidden stream');
    process.exit(0);
})().catch((err) => { say(err); process.exit(1); });
