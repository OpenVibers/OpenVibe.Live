'use strict';
// Who came from where (server/analytics/where-from.js, migration 0111):
//   - a slot's switch is off to begin with, and nothing is counted until the streamer turns it on in Go live;
//   - on, each minute keeps how many watch on each place, a place without a number as null (never a guess);
//   - the streamer's page: one plain sentence, each place's average and peak, the title changes as moments, and
//     the last 30 days side by side by title, category and hour; another streamer's stream answers 404.
//   node test/where-from.test.js
const assert = require('assert');
const http = require('http');
process.env.NODE_ENV = 'test';
console.log = () => {};
console.warn = () => {};

(async () => {
    const db = require('../server/db/database');
    await db.initDb();
    const raw = db.getDb();
    const auth = require('../server/auth/auth');
    const signIn = async (req) => { const u = await db.getUserById(Number(req.headers['x-test-user'] || 0)); if (u) req.user = u; return u; };
    auth.requireAuth = async (req, res, next) => ((await signIn(req)) ? next() : res.status(401).json({ error: 'Authentication required' }));
    auth.optionalAuth = async (req, res, next) => { await signIn(req); next(); };

    // The platforms' counts, faked: Kick 12 then 20, Twitch 5 then 6, YouTube live without a number.
    let reading = { sockets: 3, ext: { breakdown: [{ platform: 'twitch', count: 5 }, { platform: 'kick', count: 12 }, { platform: 'youtube', count: null }] } };
    require('../server/streaming/viewer-totals').liveCounts = async () => reading;
    const whereFrom = require('../server/analytics/where-from');

    const UID = 5811, OTHER = 5812;
    for (const [id, name] of [[UID, 'wfstreamer'], [OTHER, 'wfother']]) {
        await raw.prepare(`INSERT INTO users (id, username, display_name, email, password_hash, role) OVERRIDING SYSTEM VALUE VALUES (${id}, '${name}', '${name}', '${name}@x', 'x', 'streamer')`).run();
    }
    const channel = await db.ensureChannel(UID);
    const slot = Number((await db.createManagedStream({ user_id: UID, channel_id: channel.id, title: 'Speedrun', protocol: 'webrtc', stream_key: 'w'.repeat(32) })).lastInsertRowid
        || (await db.get('SELECT id FROM managed_streams WHERE user_id = ?', [UID])).id);
    const stream = (await db.get(`INSERT INTO streams (user_id, channel_id, managed_stream_id, title, category, is_live, started_at, viewer_count)
        VALUES (?, ?, ?, 'Speedrun', 'Games', 1, ov_now(), 2) RETURNING id`, [UID, channel.id, slot])).id;

    const express = require('express');
    const app = express();
    app.use(express.json());
    app.use('/api/streams', require('../server/streaming/routes'));
    app.use('/api/analytics', require('../server/streaming/analytics-routes'));
    const server = http.createServer(app).listen(0, '127.0.0.1');
    await new Promise((r) => server.once('listening', r));
    const base = `http://127.0.0.1:${server.address().port}/api`;
    const call = (method, path, user, body) => fetch(base + path, { method, headers: { 'content-type': 'application/json', ...(user ? { 'x-test-user': String(user) } : {}) }, body: body ? JSON.stringify(body) : undefined })
        .then(async (r) => ({ status: r.status, body: await r.json() }));
    const hourStart = Math.floor(Date.now() / 3600_000) * 3600_000 - 2 * 3600_000;   // two hours ago, on the hour
    const at = (m) => new Date(hourStart + m * 60_000);
    const localHour = `${String((new Date(hourStart).getUTCHours() + 1) % 24).padStart(2, '0')}:00`;   // Etc/GMT-1: UTC+1
    try {
        // Off to begin with: a minute passes and nothing is kept.
        assert.strictEqual((await db.get('SELECT where_from FROM managed_streams WHERE id = ?', [slot])).where_from, false);
        assert.strictEqual(await whereFrom.tick(at(0)), 0, 'nothing is counted while the switch is off');

        // The Go live save turns it on.
        const saved = await call('PUT', `/streams/managed/${slot}`, UID, { where_from: true });
        assert.strictEqual(saved.status, 200, JSON.stringify(saved.body));
        assert.strictEqual((await db.get('SELECT where_from FROM managed_streams WHERE id = ?', [slot])).where_from, true);

        assert.strictEqual(await whereFrom.tick(at(1)), 1);
        assert.strictEqual(await whereFrom.tick(at(1)), 1, 'the same minute twice');
        reading = { sockets: 1, ext: { breakdown: [{ platform: 'twitch', count: 6 }, { platform: 'kick', count: 20 }, { platform: 'youtube', count: null }] } };
        await db.run("UPDATE streams SET title = 'Boss fight' WHERE id = ?", [stream]);
        await whereFrom.tick(at(2));
        const rows = await db.all('SELECT minute, title, counts FROM stream_where_minutes WHERE stream_id = ? ORDER BY minute', [stream]);
        assert.strictEqual(rows.length, 2, 'one row a minute');
        const first = typeof rows[0].counts === 'string' ? JSON.parse(rows[0].counts) : rows[0].counts;
        assert.deepStrictEqual(first, { openvibe: 3, twitch: 5, kick: 12, youtube: null }, 'people on OpenVibe, each platform as it counts, no number kept as null');

        // Only the streamer reads it.
        assert.strictEqual((await call('GET', '/analytics/where-from', null)).status, 401);
        assert.strictEqual((await call('GET', `/analytics/where-from?stream=${stream}`, OTHER)).status, 404, 'another streamer\'s stream is not there');
        const empty = await call('GET', '/analytics/where-from', OTHER);
        assert.strictEqual(empty.body.stream, null, 'a streamer with nothing counted gets nothing');

        const r = await call('GET', '/analytics/where-from?tz=Etc%2FGMT-1', UID);
        assert.strictEqual(r.status, 200, JSON.stringify(r.body));
        assert.strictEqual(r.body.stream.id, Number(stream));
        assert.strictEqual(r.body.sentence, 'Kick brought the most people: 16 at a time on average, 20 at most. That is 3 times as many as on Twitch. YouTube gave no number.');
        const kick = r.body.places.find((p) => p.place === 'kick');
        assert.deepStrictEqual([kick.average, kick.peak, kick.unknown], [16, 20, 0]);
        const yt = r.body.places.find((p) => p.place === 'youtube');
        assert.deepStrictEqual([yt.average, yt.peak, yt.unknown], [null, null, 2], 'no number is shown as none, never 0');
        assert.deepStrictEqual(r.body.moments.map((m) => [m.kind, m.text]), [['title', 'Speedrun'], ['category', 'Games'], ['title', 'Boss fight']]);
        assert.deepStrictEqual(r.body.side.title.map((g) => g.key).sort(), ['Boss fight', 'Speedrun']);
        assert.deepStrictEqual(r.body.side.hour.map((g) => g.key), [localHour], 'by hour on the streamer\'s own clock');
        assert.deepStrictEqual(r.body.side.title.find((g) => g.key === 'Boss fight').average, { openvibe: 2, twitch: 6, kick: 20 }, 'OpenVibe: the larger of the stored count and the open players');
        assert.ok(!JSON.stringify(r.body).includes('wfstreamer'), 'counts only, nobody named');

        // The hour as the clock stood that day: 1:30 in Los Angeles twice on the night it is set back, whatever the offset is today.
        const row = (minute) => ({ minute, title: 'T', category: 'C', counts: { openvibe: 1 } });
        const night = ['2027-11-07 07:30', '2027-11-07 08:30', '2027-11-07 09:30', '2027-11-07 10:30'].map(row), by = (tz) => Object.fromEntries(require('../server/analytics/where-from').sideBySide(night, tz).hour.map((g) => [g.key, g.minutes]));
        assert.deepStrictEqual(by('America/Los_Angeles'), { '00:00': 1, '01:00': 2, '02:00': 1 });
        assert.deepStrictEqual(by('Asia/Kolkata'), { '13:00': 1, '14:00': 1, '15:00': 1, '16:00': 1 }, 'a zone with half an hour');
        for (const bad of ['', 'Nowhere/Land', 'x'.repeat(200), undefined]) assert.deepStrictEqual(Object.keys(by(bad)).sort(), ['07:00', '08:00', '09:00', '10:00'], 'no such zone: UTC');

        // The sentence's other forms.
        assert.strictEqual(whereFrom.sentence(whereFrom.places([{ counts: { twitch: null } }])), 'Nobody was counted yet. Twitch gave no number.');
        assert.strictEqual(whereFrom.sentence(whereFrom.places([{ counts: { twitch: 4, kick: 3 } }])), 'Twitch brought the most people: 4 at a time on average, 4 at most. Kick came next with 3.');
        console.error('where-from: ok');
    } finally {
        server.close();
    }
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
