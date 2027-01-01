'use strict';
// Everybody plays (server/polls/routes.js): the poll OpenRestream counts from every chat, as Live shows and runs it.
// Off unless LIVE_POLLS=1, and for each slot until its streamer switches it on; the streamer starts and ends it in their
// own name while live (2 to 5 answers, 1, 2 or 5 minutes); anybody who may see the stream reads it, a minute after its
// end too, and never a name; a signed-in person votes as themselves, an API token does not (anons: everybody-plays-anons).
// OpenRestream is faked.
const assert = require('assert');
const http = require('http');

process.env.NODE_ENV = 'test';
process.env.OPENRE_URL = 'http://127.0.0.1:9';
process.env.OV_OAUTH_CLIENT_SECRET = 'test-secret';
delete process.env.LIVE_POLLS;
console.log = () => {};
console.warn = () => {};
console.error = () => {};

const db = require('../server/db/database');
const auth = require('../server/auth/auth');
const who = async (req) => (req.headers['x-test-user'] ? db.getUserById(Number(req.headers['x-test-user'])) : null);
auth.requireAuth = async (req, res, next) => {
    req.user = await who(req);
    if (!req.user) return res.status(401).json({ error: 'Authentication required' });
    if (req.headers['x-test-token']) req.authSource = 'api_token';
    next();
};
auth.optionalAuth = async (req, _res, next) => { req.user = await who(req); if (req.user && req.headers['x-test-token']) req.authSource = 'api_token'; next(); };
const client = require('../server/openre/openre-client');
const polls = require('../server/polls/routes');

const STREAMER = 'usr_01J0000000000000000000000S';
const VIEWER = 'usr_01J0000000000000000000000V';
const POLL = 'pol_01J00000000000000000000001';
let clock = Date.parse('2027-01-01T12:00:00Z');
polls.settings.now = () => clock;

let server;
(async () => {
    await db.initDb();
    const d = db.getDb();
    await d.prepare("INSERT INTO users (id, username, display_name, password_hash, role) OVERRIDING SYSTEM VALUE VALUES (801, 'asker', 'Asker', 'x', 'streamer'), (802, 'voter', 'Voter', 'x', 'user')").run();
    await d.prepare("INSERT INTO linked_accounts (user_id, service, service_user_id, subject_id) VALUES (801, 'network', '81', ?), (802, 'network', '82', ?)").run(STREAMER, VIEWER);
    await db.ensureChannel(801);
    const chan = await db.getChannelByUserId(801);
    const slotId = Number((await db.createManagedStream({ user_id: 801, channel_id: chan.id, title: 'Studio', slug: 'studio', protocol: 'webrtc', streaming_method: 'browser', stream_key: 'k801' })).lastInsertRowid);

    const asked = [];
    let there = null;   // OpenRestream's poll, as its server/polls.js view() answers it
    let refuse = null;
    client.streamForSlot = async (id) => (Number(id) === slotId ? { id: 'std_asker' } : null);
    client.request = async (method, path, opts = {}) => {
        asked.push({ method, path, subject: opts.subject, body: opts.body });
        if (refuse) throw refuse;
        if (method === 'GET' && path === '/api/v1/streams/std_asker/polls/current') return { poll: there };
        if (method === 'POST' && path === '/api/v1/streams/std_asker/polls') {
            there = { id: POLL, stream_id: 'std_asker', question: opts.body.question, state: 'open', options: opts.body.options.map((label, i) => ({ n: i + 1, label, votes: 0 })),
                total: 0, by_platform: {}, voters: ['twitch:123'], ends_at: new Date(clock + opts.body.seconds * 1000).toISOString(), ended_at: null };
            return { poll: there };
        }
        if (method === 'POST' && path === `/api/v1/polls/${POLL}/votes`) { there.options[opts.body.choice - 1].votes++; there.total++; return { counted: true, poll: there }; }
        if (method === 'POST' && path === `/api/v1/polls/${POLL}/end`) { Object.assign(there, { state: 'ended', ended_at: new Date(clock).toISOString() }); return { poll: there }; }
        throw Object.assign(new Error('not found'), { status: 404, code: 'openre.not_found' });
    };

    const express = require('express');
    const app = express();
    app.use(express.json());
    app.use('/api/polls', polls.router);
    app.use('/api/streams', require('../server/streaming/routes'));
    server = http.createServer(app).listen(0);
    await new Promise((r) => server.once('listening', r));
    const call = async (method, path, { user, body, token } = {}) => {
        const r = await fetch(`http://127.0.0.1:${server.address().port}/api${path}`, { method,
            headers: { 'content-type': 'application/json', ...(user ? { 'x-test-user': String(user) } : {}), ...(token ? { 'x-test-token': '1' } : {}) },
            body: body && method !== 'GET' ? JSON.stringify(body) : undefined });
        return { status: r.status, body: await r.json().catch(() => null) };
    };
    const start = (body, user = 801) => call('POST', `/polls/slot/${slotId}`, { user, body });
    const good = { question: 'Which map next?', options: ['Left', 'Right'], seconds: 60 };

    // ── Off on this server: every route is 404, Go live does not offer the switch, nothing is asked ───
    const sid = Number((await db.run("INSERT INTO streams (user_id, managed_stream_id, title, protocol, is_live) VALUES (801, ?, 'on air', 'webrtc', 1) RETURNING id", [slotId])).lastInsertRowid);
    for (const [m, p] of [['GET', `/polls/stream/${sid}`], ['POST', `/polls/slot/${slotId}`], ['POST', `/polls/${POLL}/votes`]]) {
        assert.strictEqual((await call(m, p, { user: 801, body: good })).status, 404, `${m} ${p}: off`);
    }
    assert.strictEqual((await call('GET', '/streams/managed', { user: 801 })).body.everybody_plays_offered, false, 'not offered while off');
    assert.strictEqual(asked.length, 0, 'nothing asked of OpenRestream while off');

    // ── On here; the slot still off until its streamer switches it on ─────────────────────────────
    process.env.LIVE_POLLS = '1';
    assert.strictEqual((await call('GET', '/streams/managed', { user: 801 })).body.everybody_plays_offered, true);
    assert.deepStrictEqual((await call('GET', `/polls/stream/${sid}`)).body, { on: false, poll: null }, 'the slot is off to begin with');
    let r = await start(good);
    assert.deepStrictEqual([r.status, r.body.error], [409, 'Switch on "Ask everybody" for this stream first (Go live, Stream settings).']);
    assert.strictEqual(asked.length, 0);
    assert.strictEqual((await call('PUT', `/streams/managed/${slotId}`, { user: 801, body: { everybody_plays: true } })).status, 200, 'the streamer switches it on');
    assert.strictEqual((await db.get('SELECT everybody_plays FROM managed_streams WHERE id = ?', [slotId])).everybody_plays, true);
    clock += 2000;   // the last read is shared for 1.5 s
    assert.deepStrictEqual((await call('GET', `/polls/stream/${sid}`)).body, { on: true, poll: null });

    // ── Starting: the streamer only, checked before it is sent, in their name ─────────────────────
    polls._reset();
    asked.length = 0;
    for (const [body, words] of [
        [{ ...good, options: ['A', 'B', 'C', 'D', 'E', 'F'] }, 'Give 2 to 5 answers of at most 40 characters each.'],
        [{ ...good, options: ['Only one', ' '] }, 'Give 2 to 5 answers of at most 40 characters each.'],
        [{ ...good, options: ['Same', 'same'] }, 'Two answers are the same.'],
        [{ ...good, seconds: 30 }, 'Choose 1, 2 or 5 minutes.'],
        [{ ...good, question: ' ' }, 'Write a question of at most 200 characters.'],
    ]) {
        r = await start(body);
        assert.deepStrictEqual([r.status, r.body.error], [400, words]);
    }
    assert.strictEqual(asked.length, 0, 'a wrong poll is not sent');
    assert.strictEqual((await start(good, 802)).status, 404, 'somebody else\'s slot');
    assert.strictEqual((await call('POST', `/polls/slot/${slotId}`, { user: 801, body: good, token: true })).status, 403, 'not by an API token');
    await db.run('UPDATE streams SET is_live = 0 WHERE id = ?', [sid]);
    assert.deepStrictEqual((await start(good)).body, { error: 'Go live first.' });
    await db.run('UPDATE streams SET is_live = 1 WHERE id = ?', [sid]);
    r = await start({ question: '  Which   map next? ', options: ['Left', 'Right', ''], seconds: 120 });
    assert.strictEqual(r.status, 201);
    assert.deepStrictEqual(asked.pop(), { method: 'POST', path: '/api/v1/streams/std_asker/polls', subject: STREAMER,
        body: { question: 'Which map next?', options: ['Left', 'Right'], seconds: 120 } }, 'sent in the streamer\'s name');
    assert.deepStrictEqual(r.body.poll, { id: POLL, question: 'Which map next?', state: 'open', options: [{ n: 1, label: 'Left', votes: 0 }, { n: 2, label: 'Right', votes: 0 }],
        total: 0, ends_at: '2027-01-01T12:02:02.000Z', ended_at: null, anon_votes: false });
    refuse = Object.assign(new Error('running'), { status: 409, code: 'openre.poll_running' });
    assert.deepStrictEqual((await start(good)).body, { error: 'A poll is running: end it first.' }, 'one running poll a stream');
    refuse = null;

    // ── Reading: anybody who may see the stream, the counts only, one read for many viewers ───────
    asked.length = 0;
    r = await call('GET', `/polls/stream/${sid}`);
    assert.deepStrictEqual(Object.keys(r.body.poll), ['id', 'question', 'state', 'options', 'total', 'ends_at', 'ended_at', 'anon_votes'], 'no names, no platforms');
    await call('GET', `/polls/stream/${sid}`, { user: 802 });
    assert.strictEqual(asked.length, 1, 'viewers within 1.5 s share one read');
    assert.strictEqual(asked[0].subject, undefined, 'read as Live');

    // ── Voting: a signed-in person as themselves; a token is refused ──────────────────────────────
    asked.length = 0;
    assert.strictEqual((await call('POST', `/polls/${POLL}/votes`, { user: 802, body: { choice: 1, stream: sid }, token: true })).status, 403, 'not by an API token');
    assert.strictEqual((await call('POST', `/polls/${POLL}/votes`, { user: 802, body: { choice: 0, stream: sid } })).status, 400);
    assert.strictEqual((await call('POST', '/polls/pol_../votes', { user: 802, body: { choice: 1, stream: sid } })).status, 404, 'only a poll id goes into the path');
    assert.strictEqual((await call('POST', `/polls/${POLL}/votes`, { user: 802, body: { choice: 1 } })).status, 404, 'the stream it runs on is named');
    assert.strictEqual(asked.length, 0);
    r = await call('POST', `/polls/${POLL}/votes`, { user: 802, body: { choice: 2, stream: sid } });
    assert.deepStrictEqual([r.status, r.body.counted, r.body.poll.total, r.body.poll.options[1].votes], [200, true, 1, 1]);
    assert.deepStrictEqual(asked.pop(), { method: 'POST', path: `/api/v1/polls/${POLL}/votes`, subject: undefined, body: { choice: 2, voter: VIEWER } }, 'Live names the voter; no subject header');

    // ── Ending: the streamer now; the result stays a minute, then the page shows nothing ──────────
    assert.strictEqual((await call('POST', `/polls/slot/${slotId}/end`, { user: 802 })).status, 404, 'not by a viewer');
    r = await call('POST', `/polls/slot/${slotId}/end`, { user: 801 });
    assert.deepStrictEqual([r.body.poll.state, r.body.poll.ended_at], ['ended', '2027-01-01T12:00:02.000Z']);
    assert.deepStrictEqual(asked.pop(), { method: 'POST', path: `/api/v1/polls/${POLL}/end`, subject: STREAMER, body: {} });
    refuse = Object.assign(new Error('ended'), { status: 409, code: 'openre.poll_ended' });
    assert.deepStrictEqual((await call('POST', `/polls/${POLL}/votes`, { user: 802, body: { choice: 1, stream: sid } })).body, { error: 'This poll has ended.' });
    refuse = null;
    clock += 30 * 1000;
    assert.strictEqual((await call('GET', `/polls/stream/${sid}`)).body.poll.state, 'ended', 'the result, 30 s later');
    clock += 31 * 1000;
    assert.deepStrictEqual((await call('GET', `/polls/stream/${sid}`)).body, { on: true, poll: null }, 'gone after a minute');

    // ── An unlisted slot's poll opens only where its stream does; OpenRestream away is plain words ─
    await db.run('UPDATE managed_streams SET unlisted = true WHERE id = ?', [slotId]);
    clock += 2000;
    assert.strictEqual((await call('GET', `/polls/stream/${sid}`)).status, 404, 'the number alone opens nothing');
    assert.strictEqual((await call('GET', `/polls/stream/${sid}?slot=studio`)).status, 200);
    await db.run('UPDATE managed_streams SET unlisted = false WHERE id = ?', [slotId]);
    refuse = Object.assign(new Error('away'), { status: 0 });
    clock += 2000;
    assert.deepStrictEqual((await call('GET', `/polls/stream/${sid}`)).body, { error: 'Polls cannot be reached right now. Try again in a moment.' });

    server.close();
    process.stdout.write('everybody-plays: ok\n');
    process.exit(0);
})().catch((err) => { process.stderr.write(`${err.stack}\n`); if (server) server.close(); process.exit(1); });
