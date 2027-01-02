'use strict';
// Who came from where, after a stream (server/openre/audience-recap.js, migration 0120, LIVE_AUDIENCE_RECAP):
//   - off, OpenRestream's openre.session.audience event is acknowledged and nothing is kept, and the card answers null;
//   - on, it is kept only for a session Live mirrored whose slot is served by the event's OpenRestream stream;
//   - the card: each place from the one that brought the most, its numbers in plain words, what it did not give said by
//     its name (never a 0), one sentence on top, and the link to OpenRestream's page for the days;
//   - one place alone gives no card; another streamer's stream answers 404; the rows go with the stream.
//   node test/audience-recap.test.js
const assert = require('assert');
const http = require('http');
process.env.NODE_ENV = 'test';
delete process.env.LIVE_AUDIENCE_RECAP;
process.env.OPENRE_PUBLIC_URL = 'https://openre.example/';
console.log = () => {};
console.warn = () => {};

const ULID = (c) => c.repeat(26);
const SES = `ses_${ULID('A')}`, SES2 = `ses_${ULID('B')}`, SES3 = `ses_${ULID('C')}`;
const STD = `std_${ULID('D')}`, OTHER_STD = `std_${ULID('E')}`;

// The event as OpenRestream #729 sends it (schema openre.session.audience.v1.json there).
const payload = (session, places, stream = STD) => ({
    session_id: session, stream_id: stream, owner: { type: 'user', id: `usr_${ULID('F')}` },
    live_at: '2027-01-01T20:00:00.000Z', ended_at: '2027-01-01T21:30:00.000Z', minutes: 90, places,
});
const PLACES = [
    { place: 'openvibe', name: 'OpenVibe', average: 8, peak: 14, minutes_watched: { value: 720, estimate: true, sampled_minutes: 90 }, chat: null,
        not_given: [{ what: 'chat', why: 'counted_by_openvibe_chat' }] },
    { place: 'kick', name: 'Kick', average: 16, peak: 20, minutes_watched: { value: 1440, estimate: true, sampled_minutes: 90 },
        chat: { lines: 35, people: 9, wrote_before: 4, paid: 2 }, not_given: [] },
    { place: 'youtube', name: 'YouTube', average: null, peak: null, minutes_watched: null,
        chat: { lines: 1, people: 1, wrote_before: 0 }, not_given: [{ what: 'viewers', why: 'no_sample' }] },
    { place: 'twitch', name: 'Twitch', average: 5, peak: 6, minutes_watched: { value: 450, estimate: true, sampled_minutes: 90 }, chat: null,
        not_given: [{ what: 'chat', why: 'not_connected' }] },
];
const event = (session, places, stream) => ({
    event_id: `evt_${session.slice(4)}`, event_type: 'openre.session.audience', version: 1, source: 'openre',
    subject: { type: 'ingest_session', id: session }, payload: payload(session, places, stream),
});

(async () => {
    const db = require('../server/db/database');
    await db.initDb();
    const raw = db.getDb();
    const auth = require('../server/auth/auth');
    const signIn = async (req) => { const u = await db.getUserById(Number(req.headers['x-test-user'] || 0)); if (u) req.user = u; return u; };
    auth.requireAuth = async (req, res, next) => ((await signIn(req)) ? next() : res.status(401).json({ error: 'Authentication required' }));
    auth.optionalAuth = async (req, res, next) => { await signIn(req); next(); };
    const mirror = require('../server/openre/mirror');

    const UID = 5911, OTHER = 5912;
    for (const [id, name] of [[UID, 'arstreamer'], [OTHER, 'arother']]) {
        await raw.prepare(`INSERT INTO users (id, username, display_name, email, password_hash, role) OVERRIDING SYSTEM VALUE VALUES (${id}, '${name}', '${name}', '${name}@x', 'x', 'streamer')`).run();
    }
    const channel = await db.ensureChannel(UID);
    await db.createManagedStream({ user_id: UID, channel_id: channel.id, title: 'Speedrun', protocol: 'rtmp', stream_key: 'r'.repeat(32) });
    const slot = (await db.get('SELECT id FROM managed_streams WHERE user_id = ?', [UID])).id;
    await db.run('UPDATE managed_streams SET openre_stream_id = ? WHERE id = ?', [STD, slot]);
    const newStream = async (title) => (await db.get(`INSERT INTO streams (user_id, channel_id, managed_stream_id, title, is_live, started_at, ended_at)
        VALUES (?, ?, ?, ?, 0, ov_now(), ov_now()) RETURNING id`, [UID, channel.id, slot, title])).id;
    const stream = await newStream('Speedrun night');
    const solo = await newStream('Only here');
    for (const [ses, sid] of [[SES, stream], [SES2, solo]]) {
        await db.run(`INSERT INTO openre_sessions (session_id, managed_stream_id, stream_id, state, revision) VALUES (?, ?, ?, 'ended', 3)`, [ses, slot, sid]);
    }

    const express = require('express');
    const app = express();
    app.use(express.json());
    app.use('/api/analytics', require('../server/streaming/analytics-routes'));
    const server = http.createServer(app).listen(0, '127.0.0.1');
    await new Promise((r) => server.once('listening', r));
    const base = `http://127.0.0.1:${server.address().port}/api`;
    const get = (path, user) => fetch(base + path, { headers: user ? { 'x-test-user': String(user) } : {} })
        .then(async (r) => ({ status: r.status, body: await r.json() }));
    const rows = async () => (await db.get('SELECT count(*)::int AS n FROM openre_session_audience')).n;
    try {
        // Off to begin with: the event is acknowledged, nothing is kept, and the card is null.
        assert.strictEqual((await mirror.apply(event(SES, PLACES))).outcome, 'ignored');
        assert.strictEqual(await rows(), 0, 'off: nothing kept');
        const offCard = await get(`/analytics/audience-recap?stream=${stream}`, UID);
        assert.deepStrictEqual([offCard.status, offCard.body], [200, { recap: null }]);

        process.env.LIVE_AUDIENCE_RECAP = '1';
        // A session Live never mirrored, and one whose slot is served by another OpenRestream stream, keep nothing.
        assert.strictEqual((await mirror.apply(event(SES3, PLACES))).outcome, 'not_mirrored');
        assert.strictEqual((await mirror.apply(event(SES, PLACES, OTHER_STD))).outcome, 'not_mirrored');
        assert.strictEqual(await rows(), 0);

        assert.strictEqual((await mirror.apply(event(SES, PLACES))).outcome, 'recorded');
        assert.strictEqual((await mirror.apply(event(SES, PLACES))).outcome, 'recorded', 'the same answer twice is one row');
        assert.strictEqual(await rows(), 1);
        const kept = await db.get('SELECT places FROM openre_session_audience WHERE session_id = ?', [SES]);
        const keptText = JSON.stringify(kept.places);
        assert.ok(!/usr_|estimate|not_given|why/.test(keptText), `only counts and the place's name are kept: ${keptText}`);

        // Only the streamer reads it.
        assert.strictEqual((await get(`/analytics/audience-recap?stream=${stream}`, null)).status, 401);
        assert.strictEqual((await get(`/analytics/audience-recap?stream=${stream}`, OTHER)).status, 404, 'another streamer\'s stream is not there');
        assert.strictEqual((await get('/analytics/audience-recap?stream=abc', UID)).status, 400);
        assert.deepStrictEqual((await get('/analytics/audience-recap', OTHER)).body, { recap: null }, 'a streamer with no card gets none');

        const r = await get(`/analytics/audience-recap?stream=${stream}`, UID);
        assert.strictEqual(r.status, 200, JSON.stringify(r.body));
        const card = r.body.recap;
        assert.strictEqual(card.stream_id, Number(stream));
        assert.strictEqual(card.title, 'Speedrun night');
        assert.strictEqual(card.days_url, `https://openre.example/streams/${STD}/audience`, 'the link to OpenRestream\'s page for the days');
        assert.strictEqual(card.top, 'Kick brought the most people: 16 watching on average.');
        assert.deepStrictEqual(card.places.map((p) => p.place), ['kick', 'openvibe', 'twitch', 'youtube'], 'the one that brought the most first, no number last');
        const by = Object.fromEntries(card.places.map((p) => [p.place, p]));
        assert.strictEqual(by.kick.text, '16 watching on average, 20 at most, about 1,440 minutes watched. 35 chat lines from 9 people, 4 of them wrote here in the 30 days before, 2 paid messages.');
        assert.deepStrictEqual(by.kick.missing, []);
        assert.strictEqual(by.kick.share, 100);
        assert.strictEqual(by.twitch.share, 31);
        // OpenVibe's chat is counted by OpenVibe.Chat: not said as missing.
        assert.strictEqual(by.openvibe.text, '8 watching on average, 14 at most, about 720 minutes watched.');
        assert.deepStrictEqual(by.openvibe.missing, []);
        assert.deepStrictEqual(by.twitch.missing, ['chat'], 'a platform without chat numbers is named');
        // YouTube gave no viewers: null, never 0, and said by its name.
        assert.deepStrictEqual([by.youtube.average, by.youtube.peak, by.youtube.minutes_watched, by.youtube.share], [null, null, null, null]);
        assert.deepStrictEqual(by.youtube.missing, ['viewers']);
        assert.strictEqual(by.youtube.text, '1 chat line from 1 person.');

        // Without ?stream= it is the newest stream with a card; one place alone gives none.
        assert.strictEqual((await get('/analytics/audience-recap', UID)).body.recap.stream_id, Number(stream));
        assert.strictEqual((await mirror.apply(event(SES2, [PLACES[0]]))).outcome, 'recorded');
        assert.deepStrictEqual((await get(`/analytics/audience-recap?stream=${solo}`, UID)).body, { recap: null }, 'one place: nothing to compare');

        // Switched off again, the kept card is not shown.
        delete process.env.LIVE_AUDIENCE_RECAP;
        assert.deepStrictEqual((await get(`/analytics/audience-recap?stream=${stream}`, UID)).body, { recap: null });

        // The rows go with the stream.
        await db.run('DELETE FROM openre_sessions WHERE stream_id = ?', [stream]);
        await db.run('DELETE FROM streams WHERE id = ?', [stream]);
        assert.strictEqual((await db.get('SELECT count(*)::int AS n FROM openre_session_audience WHERE session_id = ?', [SES])).n, 0);
        process.stdout.write('audience-recap: off keeps nothing; on, only a mirrored session of the slot\'s own stream; each place in plain words, missing numbers named; owner only\n');
    } finally {
        server.close();
    }
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
