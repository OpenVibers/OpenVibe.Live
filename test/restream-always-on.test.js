'use strict';
// Always on in the Restream tab (server/openre/always-on.js): /api/restream/always-on passes GET and PUT on to
// OpenRestream's /api/v1/streams/:id/always-on for the person's own slot, in their name, only while LIVE_RERUNS is 1 and
// only for a slot OpenRestream takes in. Its list is drawn as it comes, an unknown field left out, each recording with
// its picture from Media; every refusal is in plain words; another person's slot and an API token are never passed on.
const assert = require('assert');
const http = require('http');

process.env.NODE_ENV = 'test';
process.env.OPENRE_URL = 'http://127.0.0.1:9';
process.env.OV_OAUTH_CLIENT_SECRET = 'test-secret';
delete process.env.LIVE_RERUNS;
const logged = [];
for (const k of ['log', 'warn', 'error', 'info']) console[k] = (...a) => { logged.push(a.map(String).join(' ')); };

const db = require('../server/db/database');
const auth = require('../server/auth/auth');
auth.requireAuth = async (req, res, next) => {
    req.user = await db.getUserById(Number(req.headers['x-test-user'] || 0));
    if (!req.user) return res.status(401).json({ error: 'Authentication required' });
    if (req.headers['x-test-token']) req.authSource = 'api_token';
    next();
};
const client = require('../server/openre/openre-client');
const media = require('../server/media-client');
const SUBJECT = 'usr_01J0000000000000000000000A';

let server;
(async () => {
    await db.initDb();
    const d = db.getDb();
    const slotOf = async (id, name) => {
        await d.prepare(`INSERT INTO users (id, username, display_name, password_hash, role) OVERRIDING SYSTEM VALUE VALUES (${id}, '${name}', '${name}', 'x', 'streamer')`).run();
        await db.ensureChannel(id);
        return Number((await db.createManagedStream({ user_id: id, channel_id: (await db.getChannelByUserId(id)).id, title: 'Studio', slug: `s${id}`,
            protocol: 'rtmp', streaming_method: 'obs', stream_key: `slotkey${id}` })).lastInsertRowid);
    };
    const slot = await slotOf(931, 'looper');
    const theirs = await slotOf(932, 'other');
    await d.prepare(`INSERT INTO linked_accounts (user_id, service, service_user_id, subject_id) VALUES (931, 'network', '931', '${SUBJECT}')`).run();
    await d.prepare("UPDATE managed_streams SET openre_stream_id = 'str_loop' WHERE id = ?").run(slot);

    const asked = [];
    let there = null;   // the answer, or an error to throw
    client.request = async (method, p, opts = {}) => {
        asked.push({ method, path: p, subject: opts.subject, body: opts.body });
        if (there instanceof Error) throw there;
        return typeof there === 'function' ? there(opts.body) : there;
    };
    const problem = (status, code, detail) => Object.assign(new Error(detail), { status, code, body: { code, detail } });
    let mediaAsked = [];
    media.listVods = async (q) => { mediaAsked.push(q); return { vods: [{ id: 71, thumbnail_url: 'https://openvibe.media/t/vod-71.jpg' }, { id: 72, thumbnail_url: null }] }; };

    const express = require('express');
    const app = express();
    app.use(express.json());
    app.use('/api/restream', require('../server/streaming/restream-routes'));
    server = http.createServer(app).listen(0);
    await new Promise((r) => server.once('listening', r));
    const call = async (method, p, body, headers = {}) => {
        const r = await fetch(`http://127.0.0.1:${server.address().port}/api/restream${p}`, { method,
            headers: { 'content-type': 'application/json', 'x-test-user': '931', ...headers }, body: body ? JSON.stringify(body) : undefined });
        return { status: r.status, body: await r.json().catch(() => null), cache: r.headers.get('cache-control') };
    };
    const get = `/always-on?managed_stream_id=${slot}`;
    const path = '/api/v1/streams/str_loop/always-on';

    // ── LIVE_RERUNS off: nothing to draw, nothing saved, OpenRestream never asked ───────────────────
    let r = await call('GET', get);
    assert.deepStrictEqual([r.status, r.body], [200, { always_on: null }], 'off: no card');
    r = await call('PUT', '/always-on', { managed_stream_id: slot, on: true });
    assert.deepStrictEqual([r.status, r.body.error], [404, 'Always on is not on here right now.'], 'off: nothing is switched on');
    assert.strictEqual(asked.length, 0, 'off: OpenRestream is never asked');

    process.env.LIVE_RERUNS = '1';
    // ── A slot Live takes in itself: its reruns are not shown on Live, so no card ─────────────────
    r = await call('GET', get);
    assert.deepStrictEqual(r.body, { always_on: null }, 'a slot on Live\'s own ingest: no card');
    assert.strictEqual(asked.length, 0);
    await d.prepare("UPDATE managed_streams SET ingest_authority = 'openre' WHERE id = ?").run(slot);

    // ── On: OpenRestream's answer, asked in the person's name; unknown fields are left out ─────────
    there = {
        stream_id: 'str_loop',
        always_on: { on: false, recordings: [], hours: [], time_zone: 'UTC', updated_at: null, later_field: 'x' },
        recordings: [
            { id: 'rec_1', recorded_at: '2026-12-20T18:00:00.000Z', duration_seconds: 5400, media: { app: 'live', vod_id: 71 }, title: 'Rerun · recorded 20 December 2026 · Studio',
                offered: true, why_not: null, views: 12, copied: true, storage_path: '/srv/never-this' },
            { id: 'rec_2', recorded_at: '2026-12-10T18:00:00.000Z', duration_seconds: null, media: { app: 'live', vod_id: 99 }, title: '', offered: false, why_not: 'It is kept only in cold storage (Backblaze), which reruns never read.' },
            { id: 'vod_live_3', recorded_at: '2026-12-01T10:00:00.000Z', source: 'live', thumbnail_url: 'https://openvibe.media/t/vod-3.jpg' },
            { id: '../../etc', title: 'a bad id' }, null,
        ],
        places: [{ place: 'openvibe-live', name: 'OpenVibe.Live', reruns: true, why: 'OpenVibe.Live shows it with a Rerun mark and the day it was recorded.' },
            { place: 'twitch', destination_id: 'dst_1', name: 'Twitch', reruns: false, why: 'Twitch does not allow reruns that look live.' }],
        now: { plays: false, why: 'Always on is off.', next: null },
        playing: null,
    };
    r = await call('GET', get);
    assert.strictEqual(r.status, 200);
    assert.match(r.cache, /no-store/);
    assert.deepStrictEqual(asked.pop(), { method: 'GET', path, subject: SUBJECT, body: undefined }, 'asked for the slot\'s stream, in the person\'s name');
    assert.deepStrictEqual(mediaAsked, [{ user_id: 931, include_private: 1, limit: 100 }], 'pictures: one read of the person\'s own recordings');
    assert.deepStrictEqual(r.body.always_on, {
        on: false, recordings: [], hours: [], time_zone: 'UTC',
        choices: [
            { id: 'rec_1', title: 'Rerun · recorded 20 December 2026 · Studio', recorded_at: '2026-12-20T18:00:00.000Z', duration_seconds: 5400, picture: 'https://openvibe.media/t/vod-71.jpg', offered: true, why_not: null },
            { id: 'rec_2', title: null, recorded_at: '2026-12-10T18:00:00.000Z', duration_seconds: null, picture: null, offered: false, why_not: 'It is kept only in cold storage (Backblaze), which reruns never read.' },
            { id: 'vod_live_3', title: null, recorded_at: '2026-12-01T10:00:00.000Z', duration_seconds: null, picture: 'https://openvibe.media/t/vod-3.jpg', offered: null, why_not: null },
        ],
        places: [{ name: 'OpenVibe.Live', reruns: true, why: 'OpenVibe.Live shows it with a Rerun mark and the day it was recorded.' },
            { name: 'Twitch', reruns: false, why: 'Twitch does not allow reruns that look live.' }],
        now: { plays: false, why: 'Always on is off.' },
        playing: false,
    }, 'whatever list it gives is drawn, with only the fields the card knows');
    assert.ok(!JSON.stringify(r.body).includes('never-this'), 'a field the card does not know never reaches the page');

    // Off there (OPENRE_ALWAYS_ON not on): no card. Another person's slot and an API token: never passed on.
    there = problem(404, 'openre.always_on_off', 'always on is not switched on here');
    assert.deepStrictEqual((await call('GET', get)).body, { always_on: null }, 'off at OpenRestream: no card');
    asked.length = 0;
    r = await call('GET', `/always-on?managed_stream_id=${theirs}`);
    assert.deepStrictEqual([r.status, r.body.error], [403, 'That is not your stream.']);
    r = await call('PUT', '/always-on', { managed_stream_id: theirs, on: true });
    assert.strictEqual(r.status, 403, 'not their slot: nothing is changed');
    r = await call('PUT', '/always-on', { managed_stream_id: slot, on: true }, { 'x-test-token': '1' });
    assert.deepStrictEqual([r.status, r.body.error], [403, 'Change this on the Go live page while signed in.'], 'never with an API token');
    assert.strictEqual(asked.length, 0, 'none of these asked OpenRestream');

    // ── PUT: the plan as the person chose it; refusals in plain words ───────────────────────────
    const plan = { on: true, recordings: ['rec_1', 'vod_live_3'], hours: [{ days: [6, 7], from: '18:00', to: '23:00' }], time_zone: 'Europe/Berlin' };
    there = (b) => ({ ...JSON.parse(JSON.stringify(there0)), always_on: { ...b, updated_at: '2027-01-02T10:00:00.000Z' }, now: { plays: true, why: 'Up next: “Studio” on one place.' } });
    const there0 = { recordings: [], places: [] };
    r = await call('PUT', '/always-on', { managed_stream_id: slot, ...plan, extra: 'dropped' });
    assert.strictEqual(r.status, 200);
    assert.deepStrictEqual(asked.pop(), { method: 'PUT', path, subject: SUBJECT, body: plan }, 'passed on as chosen, nothing else');
    assert.deepStrictEqual([r.body.always_on.on, r.body.always_on.recordings, r.body.always_on.now], [true, ['rec_1', 'vod_live_3'], { plays: true, why: 'Up next: “Studio” on one place.' }]);

    const refusals = [
        [problem(400, 'openre.invalid_field', 'recordings: rec_9 is not a finished recording of this stream'), 400, 'One of those recordings cannot be played any more. Choose again.'],
        [problem(400, 'openre.invalid_field', 'hours: from and to are two different times, as 18:00'), 400, 'Check the hours: each needs a day, and a start and an end that are not the same.'],
        [problem(409, 'openre.record_only', 'a record-only stream never goes out, so it has no reruns'), 409, 'This stream only records and never goes out, so it has no reruns.'],
        [problem(404, 'openre.always_on_off', 'always on is not switched on here'), 404, 'Always on is not on here right now.'],
        [problem(404, 'openre.stream_not_found', 'no such stream'), 404, 'This stream is not on OpenRe.Stream any more. Reload the page.'],
        [problem(0, null, 'connect ECONNREFUSED'), 502, 'Always on did not answer, so it is not known whether that was saved. Reload the page to see what is saved.'],
    ];
    for (const [err, status, words] of refusals) {
        there = err;
        r = await call('PUT', '/always-on', { managed_stream_id: slot, ...plan });
        assert.deepStrictEqual([r.status, r.body.error], [status, words], `${err.code}: ${err.message}`);
    }
    // A refusal is said as it came: OpenRestream wrote nothing, so the plan is not read again.
    asked.length = 0;
    there = problem(400, 'openre.invalid_field', 'hours: from and to are two different times, as 18:00');
    r = await call('PUT', '/always-on', { managed_stream_id: slot, ...plan });
    assert.deepStrictEqual([r.status, asked.map((a) => a.method)], [400, ['PUT']], 'pre-write refusal: not read again, stays refused');

    // ── lost-reply: the PUT is written but its answer never comes back. The plan is read back before anything is said ──
    let stored = { on: false, recordings: [], hours: [], time_zone: 'UTC', updated_at: null };
    const answer = () => ({ recordings: [], places: [], always_on: { ...stored }, now: stored.on ? { plays: true, why: 'Up next: “Studio” on one place.' } : { plays: false, why: 'Always on is off.' } });
    let lose = 'after';   // 'after': written, reply lost; 'before': never reached; 'all': the read back is lost too
    there = null;
    const realRequest = client.request;
    client.request = async (method, p, opts = {}) => {
        asked.push({ method, path: p, subject: opts.subject, body: opts.body });
        if (method === 'PUT') {
            // OpenRestream sorts each hour's days, as checkPlan does.
            if (lose !== 'before') stored = { ...opts.body, hours: opts.body.hours.map((h) => ({ ...h, days: [...h.days].sort((x, y) => x - y) })), updated_at: 1 };
            throw problem(0, null, 'The operation was aborted due to timeout');
        }
        if (lose === 'all') throw problem(0, null, 'connect ECONNREFUSED');
        return answer();
    };
    asked.length = 0;
    const lost = { on: true, recordings: ['rec_1'], hours: [{ days: [7, 1], from: '18:00', to: '19:00' }], time_zone: 'Europe/Berlin' };
    r = await call('PUT', '/always-on', { managed_stream_id: slot, ...lost });
    assert.deepStrictEqual(asked.map((a) => [a.method, a.subject]), [['PUT', SUBJECT], ['GET', SUBJECT]], 'lost-reply: read back in the person\'s name');
    assert.strictEqual(r.status, 200, 'lost-reply: the plan is stored, so the answer is the stored plan');
    assert.deepStrictEqual([r.body.always_on.on, r.body.always_on.recordings, r.body.always_on.time_zone, r.body.always_on.now.plays], [true, ['rec_1'], 'Europe/Berlin', true],
        'lost-reply: the card is told it is on, never "off" and "Nothing changed"');
    lose = 'before';
    r = await call('PUT', '/always-on', { managed_stream_id: slot, ...lost, on: false });
    assert.deepStrictEqual([r.status, r.body.error, r.body.code], [502, 'Always on could not be reached right now. Nothing changed. Try again soon.', 'always_on.away'],
        'never reached: read back, another plan is there, so nothing changed');
    assert.strictEqual(stored.on, true);
    lose = 'all';
    r = await call('PUT', '/always-on', { managed_stream_id: slot, ...lost, on: false });
    assert.deepStrictEqual([r.status, r.body.code], [502, 'always_on.unknown'], 'no answer to the read back either: not known, never "Nothing changed"');
    assert.doesNotMatch(r.body.error, /Nothing changed/);
    client.request = realRequest;

    asked.length = 0;
    for (const bad of [{ on: 'yes' }, { on: true, hours: [{ days: [], from: '18:00', to: '20:00' }] }, { on: true, recordings: Array.from({ length: 51 }, (_, i) => `rec_${i}`) }]) {
        r = await call('PUT', '/always-on', { managed_stream_id: slot, ...bad });
        assert.strictEqual(r.status, 400, JSON.stringify(bad));
        assert.ok(/^[A-Z][^{}]+\.$/.test(r.body.error), `plain words: ${r.body.error}`);
    }
    assert.strictEqual(asked.length, 0, 'a plan that cannot be right is not passed on');
    assert.ok(!logged.some((l) => l.includes(SUBJECT)), 'no subject in the log');

    console.log = console.info = process.stdout.write.bind(process.stdout);
    console.log('restream-always-on: off by LIVE_RERUNS and for slots Live takes in; GET/PUT passed on in the person\'s name for their own slot only; unknown fields left out; pictures from Media; every refusal in plain words\n');
    server.close();
    process.exit(0);
})().catch((e) => { process.stderr.write(`${e.stack || e}\n`); if (server) server.close(); process.exit(1); });
