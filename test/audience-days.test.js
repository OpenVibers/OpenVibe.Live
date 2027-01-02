'use strict';
// The last 30 days in the Where from tab (server/openre/audience-days.js, GET /api/analytics/audience-days,
// LIVE_AUDIENCE_RECAP), against a fake OpenRestream over HTTP (its Network token and GET /api/v1/streams/:id/audience):
//   - off, or the person with no subject, or a slot without an OpenRestream stream: { days: null } and nothing is asked;
//   - on: only the streamer's own slot is asked, in their name, with days=30 and their time zone; a bad zone is 400;
//   - the answer kept 60 s per slot and time zone; its switch off there (404 openre.audience_off) or no answer in 2 s:
//     { days: null }, the box stays hidden;
//   - the view: places from the one that brought the most, what a place did not give named, the week, what brought
//     most from 5 streams on, else how many streams are missing.
//   node test/audience-days.test.js
const assert = require('assert');
const http = require('http');
process.env.NODE_ENV = 'test';
delete process.env.LIVE_AUDIENCE_RECAP;
console.log = () => {};
console.warn = () => {};

const ULID = (c) => c.repeat(26);
const STD = `std_${ULID('D')}`, OTHER_STD = `std_${ULID('E')}`;
const SUBJECT = `usr_${ULID('F')}`;
const hours = (fill) => Array.from({ length: 7 }, (_, d) => Array.from({ length: 24 }, (__, h) => fill(d, h)));

// What OpenRestream #735 answers (server/audience-days.js there).
const answer = (over = {}) => ({ audience: {
    stream_id: STD, days: 30, time_zone: 'Europe/Berlin', from: '2026-12-02T00:00:00.000Z', to: '2027-01-01T00:00:00.000Z', streams: 3,
    places: [
        { place: 'openvibe', name: 'OpenVibe', streams: 3, sampled_minutes: 200, average: 6, peak: 11, minutes_watched: { value: 1200, estimate: true, sampled_minutes: 200 },
            chat: null, not_given: [{ what: 'chat', why: 'counted_by_openvibe_chat' }] },
        { place: 'kick', name: 'Kick', streams: 2, sampled_minutes: 120, average: 15, peak: 40, minutes_watched: { value: 1800, estimate: true, sampled_minutes: 120 },
            chat: { lines: 80, people: 20, wrote_before: 6, paid: 3 }, not_given: [{ what: 'viewers_in_part', why: 'destination_unknown', minutes: 12 }] },
        { place: 'youtube', name: 'YouTube', streams: 1, sampled_minutes: 0, average: null, peak: null, minutes_watched: null,
            chat: { lines: 4, people: 2, wrote_before: 0 }, not_given: [{ what: 'viewers', why: 'no_sample' }] },
    ],
    week: { first_day: 'monday', weekdays: ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'],
        hours: hours((d, h) => (d === 1 && h === 20 ? { average: 30, minutes: 60, streams: 2 } : d === 4 && h === 21 ? { average: 12, minutes: 40, streams: 1 } : null)) },
    brought: { given: false, streams: 3, needed: 5, missing: 2 },
    sessions: [],
    ...over,
} });

(async () => {
    const db = require('../server/db/database');
    await db.initDb();
    const raw = db.getDb();
    const auth = require('../server/auth/auth');
    auth.requireAuth = async (req, res, next) => {
        const u = await db.getUserById(Number(req.headers['x-test-user'] || 0));
        if (!u) return res.status(401).json({ error: 'Authentication required' });
        req.user = u;
        next();
    };

    // The fake OpenRestream (and Network's token door): every call is written down; `reply` says what it answers.
    const asked = [];
    let reply = () => [200, answer()];
    let slow = 0;
    const fake = http.createServer((req, res) => {
        const send = (status, body) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
        if (req.url === '/oauth/token') return send(200, { access_token: 'svc-live', token_type: 'Bearer', expires_in: 300 });
        asked.push({ url: req.url, subject: req.headers['x-ov-subject'], auth: req.headers.authorization });
        // Slow in the fake itself: the answer comes after Live stopped waiting.
        setTimeout(() => send(...reply(req)), slow);
    }).listen(0, '127.0.0.1');
    await new Promise((r) => fake.once('listening', r));
    process.env.OPENRE_URL = `http://127.0.0.1:${fake.address().port}`;
    process.env.OV_NETWORK_INTERNAL_URL = process.env.OPENRE_URL;
    process.env.OV_OAUTH_CLIENT_SECRET = 'test-secret';

    const UID = 5921, OTHER = 5922;
    for (const [id, name] of [[UID, 'adstreamer'], [OTHER, 'adother']]) {
        await raw.prepare(`INSERT INTO users (id, username, display_name, email, password_hash, role) OVERRIDING SYSTEM VALUE VALUES (${id}, '${name}', '${name}', '${name}@x', 'x', 'streamer')`).run();
    }
    const channel = await db.ensureChannel(UID);
    const slotOf = async (title, std) => {
        await db.createManagedStream({ user_id: UID, channel_id: channel.id, title, protocol: 'rtmp', stream_key: title.padEnd(32, 'k') });
        const id = (await db.get('SELECT id FROM managed_streams WHERE user_id = ? AND title = ?', [UID, title])).id;
        if (std) await db.run('UPDATE managed_streams SET openre_stream_id = ? WHERE id = ?', [std, id]);
        return id;
    };
    const slot = await slotOf('Restreamed', STD);
    const plain = await slotOf('Here only', null);
    const newStream = async (slotId) => (await db.get(`INSERT INTO streams (user_id, channel_id, managed_stream_id, title, is_live, started_at, ended_at)
        VALUES (?, ?, ?, 'x', 0, ov_now(), ov_now()) RETURNING id`, [UID, channel.id, slotId])).id;
    const stream = await newStream(slot);
    const here = await newStream(plain);

    const express = require('express');
    const app = express();
    app.use('/api/analytics', require('../server/streaming/analytics-routes'));
    const server = http.createServer(app).listen(0, '127.0.0.1');
    await new Promise((r) => server.once('listening', r));
    const base = `http://127.0.0.1:${server.address().port}/api/analytics/audience-days`;
    const get = (q, user = UID) => fetch(`${base}?${q}`, { headers: user ? { 'x-test-user': String(user) } : {} })
        .then(async (r) => ({ status: r.status, body: await r.json() }));
    const days = require('../server/openre/audience-days');
    let clock = 1_000_000;
    days._reset({ clock: () => clock });
    try {
        // Off to begin with: nothing is asked, the box stays hidden.
        assert.deepStrictEqual((await get(`stream=${stream}&tz=Europe/Berlin`)).body, { days: null });
        process.env.LIVE_AUDIENCE_RECAP = '1';
        // No subject yet (Network never named the person): nothing to ask in their name.
        assert.deepStrictEqual((await get(`stream=${stream}&tz=Europe/Berlin`)).body, { days: null });
        assert.strictEqual(asked.length, 0, 'nothing asked while off or without a subject');
        await raw.prepare("INSERT INTO linked_accounts (user_id, service, service_user_id, service_username, subject_id) VALUES (?, 'network', '5921', 'adstreamer', ?)").run(UID, SUBJECT);

        // Only the streamer, only their own stream, a time zone that is one.
        assert.strictEqual((await get(`stream=${stream}&tz=UTC`, null)).status, 401);
        assert.strictEqual((await get(`stream=${stream}&tz=UTC`, OTHER)).status, 404, 'another streamer\'s stream is not there');
        assert.strictEqual((await get('stream=abc&tz=UTC')).status, 400);
        assert.strictEqual((await get(`stream=${stream}&tz=Mars/Olympus`)).status, 400, 'a time zone that is not one');
        assert.strictEqual((await get(`stream=${stream}&tz=${'A'.repeat(65)}`)).status, 400);
        // A slot OpenRestream does not serve: nothing to ask.
        assert.deepStrictEqual((await get(`stream=${here}&tz=UTC`)).body, { days: null });
        assert.strictEqual(asked.length, 0);

        const r = await get(`stream=${stream}&tz=Europe/Berlin`);
        assert.strictEqual(r.status, 200, JSON.stringify(r.body));
        assert.strictEqual(asked.length, 1);
        assert.strictEqual(asked[0].url, `/api/v1/streams/${STD}/audience?days=30&tz=Europe%2FBerlin`, 'the slot\'s own stream, 30 days, the time zone');
        assert.strictEqual(asked[0].subject, SUBJECT, 'asked in the streamer\'s name');
        assert.strictEqual(asked[0].auth, 'Bearer svc-live', 'with the token Live already has');
        const v = r.body.days;
        assert.strictEqual(v.streams, 3);
        assert.strictEqual(v.time_zone, 'Europe/Berlin');
        assert.deepStrictEqual(v.places.map((p) => p.place), ['kick', 'openvibe', 'youtube'], 'the one that brought the most first, no number last');
        const by = Object.fromEntries(v.places.map((p) => [p.place, p]));
        assert.strictEqual(by.kick.text, '15 watching on average, 40 at most, about 1,800 minutes watched. 80 chat lines from 20 people, 6 of them had written there before, 3 paid messages.');
        assert.deepStrictEqual([by.kick.streams, by.kick.share, by.kick.part_minutes, by.kick.missing], [2, 100, 12, []]);
        assert.deepStrictEqual([by.openvibe.share, by.openvibe.missing], [40, []], 'OpenVibe\'s chat is not called missing');
        assert.deepStrictEqual([by.youtube.average, by.youtube.share, by.youtube.missing], [null, null, ['viewers']], 'no viewers: null and named, never 0');
        assert.ok(!('sampled' in by.kick) && !('not_given' in by.kick));
        assert.strictEqual(v.week.hours.length, 7);
        assert.ok(v.week.hours.every((row) => row.length === 24));
        assert.deepStrictEqual([v.week.hours[1][20], v.week.hours[4][21], v.week.hours[0][0], v.week.max, v.week.counted], [30, 12, null, 30, 2]);
        assert.strictEqual(v.week.best, 'Most watch on Tuesdays at 20:00: 30 on average.');
        assert.deepStrictEqual(v.brought, { given: false, streams: 3, missing: 2 }, 'fewer than 5 streams: how many are missing');
        assert.ok(!/openre\.stream|https?:/.test(JSON.stringify(v)), 'no link to openre.stream');

        // Kept 60 s per slot and time zone: the same ask is not sent again, another time zone is.
        await get(`stream=${stream}&tz=Europe/Berlin`);
        assert.strictEqual(asked.length, 1, 'kept for 60 s');
        await get(`stream=${stream}&tz=America/New_York`);
        assert.strictEqual(asked.length, 2, 'another time zone is asked');
        assert.match(asked[1].url, /tz=America%2FNew_York$/);
        // Without ?stream=, the newest stream on a slot OpenRestream serves (the same slot, so the same kept answer).
        assert.strictEqual((await get('tz=Europe/Berlin')).body.days.streams, 3);
        assert.strictEqual(asked.length, 2);

        // After 60 s it is asked again; from 5 streams on, what brought most.
        clock += days.KEEP_MS;
        reply = () => [200, answer({ streams: 6, brought: { given: true,
            titles: [{ title: 'Speedrun night', streams: 4, average: 21, minutes_watched: null }, { title: null, streams: 2, average: null, minutes_watched: null }],
            categories: [{ category: 'Retro', streams: 6, average: 18, minutes_watched: null }] } })];
        const again = (await get(`stream=${stream}&tz=Europe/Berlin`)).body.days;
        assert.strictEqual(asked.length, 3, 'asked again after 60 s');
        assert.deepStrictEqual(again.brought, { given: true,
            titles: [{ name: 'Speedrun night', streams: 4, average: 21 }, { name: 'No title', streams: 2, average: null }],
            categories: [{ name: 'Retro', streams: 6, average: 18 }] });

        // Its switch off there (404 openre.audience_off), or nothing counted yet: hidden, no error.
        clock += days.KEEP_MS;
        reply = () => [404, { type: 'about:blank', code: 'openre.audience_off', status: 404, detail: 'Who came from where is not switched on here.' }];
        assert.deepStrictEqual((await get(`stream=${stream}&tz=Europe/Berlin`)), { status: 200, body: { days: null } });
        clock += days.KEEP_MS;
        reply = () => [200, answer({ streams: 0, places: [] })];
        assert.deepStrictEqual((await get(`stream=${stream}&tz=Europe/Berlin`)).body, { days: null });
        // An answer about another stream never lands on this one.
        clock += days.KEEP_MS;
        reply = () => [200, answer({ stream_id: OTHER_STD })];
        assert.deepStrictEqual((await get(`stream=${stream}&tz=Europe/Berlin`)).body, { days: null });

        // No answer in 2 s: Live stops waiting and the box stays hidden.
        clock += days.KEEP_MS;
        reply = () => [200, answer()];
        slow = days.WAIT_MS + 800;
        const t0 = Date.now();
        assert.deepStrictEqual((await get(`stream=${stream}&tz=Europe/Berlin`)).body, { days: null });
        const waited = Date.now() - t0;
        assert.ok(waited < days.WAIT_MS + 600, `waited ${waited} ms, 2 s at most`);

        // Switched off again: nothing is asked.
        slow = 0;
        clock += days.KEEP_MS;
        delete process.env.LIVE_AUDIENCE_RECAP;
        const before = asked.length;
        assert.deepStrictEqual((await get(`stream=${stream}&tz=Europe/Berlin`)).body, { days: null });
        assert.strictEqual(asked.length, before);
        process.stdout.write('audience-days: own slot only, in the streamer\'s name, 30 days in their zone; kept 60 s; off, 404 or 2 s: hidden\n');
    } finally {
        server.close();
        fake.close();
    }
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
