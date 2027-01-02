'use strict';
// Everybody plays, for everybody (server/polls/routes.js): an anon votes as "anon:<opaque>" (an HMAC over the poll and the
// address Express reads behind Cloudflare and nginx, never a header of its own choosing), one connection one vote, and two
// polls cannot be tied together; nobody banned here or by address votes; 20 votes a minute an address. The stream's chat
// is told once when a poll starts and once with its result, the same line from every process. The OBS overlay reads the
// channel's poll by name, and the streamer's own read carries the overlay's address. Nothing while LIVE_POLLS is off.
// An anon is offered the buttons only once OpenRestream counts anons (its poll says `anons`). A line Chat did not take is
// sent again on a later read, and a result read only after the page stopped showing it is still told, once.
// OpenRestream and Chat are faked.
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
auth.requireAuth = async (req, res, next) => { req.user = await who(req); if (!req.user) return res.status(401).json({ error: 'Authentication required' }); next(); };
auth.optionalAuth = async (req, _res, next) => { req.user = await who(req); next(); };
const client = require('../server/openre/openre-client');
const delivery = require('../server/chat/chat-delivery');
const polls = require('../server/polls/routes');

const POLL = 'pol_01J00000000000000000000003';
const NEXT = 'pol_01J00000000000000000000004';
const THIRD = 'pol_01J00000000000000000000005';
const FOURTH = 'pol_01J00000000000000000000006';
let clock = Date.parse('2027-01-01T12:00:00Z');
polls.settings.now = () => clock;

let server;
(async () => {
    await db.initDb();
    const d = db.getDb();
    await d.prepare("INSERT INTO users (id, username, display_name, password_hash, role) OVERRIDING SYSTEM VALUE VALUES (821, 'mapper', 'Mapper', 'x', 'streamer'), (822, 'banned', 'Banned', 'x', 'user')").run();
    await d.prepare("INSERT INTO linked_accounts (user_id, service, service_user_id, subject_id) VALUES (821, 'network', '821', 'usr_01J000000000000000000000MP'), (822, 'network', '822', 'usr_01J000000000000000000000BN')").run();
    await db.ensureChannel(821);
    const chan = await db.getChannelByUserId(821);
    const slotId = Number((await db.createManagedStream({ user_id: 821, channel_id: chan.id, title: 'Maps', slug: 'maps', protocol: 'webrtc', streaming_method: 'browser', stream_key: 'k821' })).lastInsertRowid);
    await db.run('UPDATE managed_streams SET everybody_plays = true WHERE id = ?', [slotId]);
    const sid = Number((await db.run("INSERT INTO streams (user_id, managed_stream_id, title, protocol, is_live) VALUES (821, ?, 'maps', 'webrtc', 1) RETURNING id", [slotId])).lastInsertRowid);

    const asked = [];
    let there = null;
    let refuse = null;
    const lines = [];   // every line Live sent Chat, one an attempt
    let chatAway = false;   // Chat answers 5xx until chat-client gives up: { ok: false, terminal: false }
    delivery.messageOutcome = async (body) => { lines.push(body); return chatAway ? { ok: false, status: 0, id: null, terminal: false } : { ok: true, status: 200, id: lines.length, terminal: false }; };
    delivery.message = async () => { throw new Error('the poll lines go through messageOutcome'); };
    let anonsCounted = false;   // OpenRestream with anon votes: its poll says how many of the total are anons
    const view = () => (there && anonsCounted ? { ...there, anons: 0 } : there);
    const ids = [POLL, NEXT, THIRD, FOURTH];
    client.streamForSlot = async () => ({ id: 'std_mapper' });
    client.request = async (method, path, opts = {}) => {
        asked.push({ method, path, body: opts.body, subject: opts.subject });
        if (method === 'GET' && path === '/api/v1/streams/std_mapper/polls/current') return { poll: view() };
        if (method === 'POST' && path === '/api/v1/streams/std_mapper/polls') {
            there = { id: ids.shift(), question: opts.body.question, state: 'open', options: opts.body.options.map((label, i) => ({ n: i + 1, label, votes: 0 })),
                total: 0, ends_at: new Date(clock + 60000).toISOString(), ended_at: null };
            return { poll: there };
        }
        if (method === 'POST' && /^\/api\/v1\/polls\/pol_\w+\/votes$/.test(path)) {
            if (refuse) throw refuse;
            there.options[opts.body.choice - 1].votes++; there.total++;
            return { counted: true, poll: view() };
        }
        if (method === 'POST' && path === `/api/v1/polls/${there && there.id}/end`) { Object.assign(there, { state: 'ended', ended_at: new Date(clock).toISOString() }); return { poll: view() }; }
        throw Object.assign(new Error('not found'), { status: 404, code: 'openre.not_found' });
    };

    const express = require('express');
    const app = express();
    app.set('trust proxy', 2);   // as server/index.js: Cloudflare → nginx → Node
    app.use(express.json());
    app.use('/api/polls', polls.router);
    server = http.createServer(app).listen(0, '127.0.0.1');
    await new Promise((r) => server.once('listening', r));
    // from: the visitor's address as nginx hands it on (X-Forwarded-For: <Cloudflare's view>, <Cloudflare's edge>).
    const call = async (method, path, { user, body, from, headers = {} } = {}) => {
        const r = await fetch(`http://127.0.0.1:${server.address().port}/api${path}`, { method,
            headers: { 'content-type': 'application/json', ...(user ? { 'x-test-user': String(user) } : {}), ...(from ? { 'x-forwarded-for': `${from}, 198.51.100.1` } : {}), ...headers },
            body: body && method !== 'GET' ? JSON.stringify(body) : undefined });
        return { status: r.status, body: await r.json().catch(() => null) };
    };
    const fresh = () => { clock += 2000; };   // past the shared 1.5 s read
    const vote = (choice, opts = {}) => call('POST', `/polls/${there.id}/votes`, { body: { choice, stream: sid }, ...opts });
    const voters = () => asked.filter((a) => /\/votes$/.test(a.path)).map((a) => a.body.voter);

    // ── Off: nothing answers, nothing is asked ───────────────────────────────────────────────────
    assert.strictEqual((await call('GET', '/polls/channel/mapper')).status, 404, 'the overlay\'s read is off too');
    assert.strictEqual((await call('POST', `/polls/${POLL}/votes`, { body: { choice: 1, stream: sid }, from: '203.0.113.7' })).status, 404);
    assert.strictEqual(asked.length, 0, 'nothing asked while LIVE_POLLS is off');
    process.env.LIVE_POLLS = '1';

    // ── Starting tells the chat once ─────────────────────────────────────────────────────────────
    let r = await call('POST', `/polls/slot/${slotId}`, { user: 821, body: { question: 'Which map next?', options: ['Dust', 'Inferno'], seconds: 60 } });
    assert.strictEqual(r.status, 201);
    assert.deepStrictEqual(lines, [{ stream_id: sid, channel_user_id: 821, user_id: null, username: 'Ask everybody', message: '📊 Which map next? Type 1 for Dust, 2 for Inferno',
        message_type: 'system', metadata: { kind: 'poll', poll_id: POLL, state: 'open' }, key: `poll:${POLL}:start` }], 'the start line, in the stream\'s chat');

    // ── Anons are offered the buttons only once OpenRestream counts them ─────────────────────────
    fresh();
    assert.strictEqual((await call('GET', `/polls/stream/${sid}`)).body.poll.anon_votes, false, 'an OpenRestream without anon votes: not offered');
    refuse = Object.assign(new Error('voter'), { status: 400, code: 'openre.voter_missing' });
    assert.deepStrictEqual((await vote(1, { from: '203.0.113.6' })).body, { error: 'Sign in to vote here for now.' }, 'one that tries anyway is told in plain words');
    refuse = null;
    anonsCounted = true;
    fresh();
    assert.strictEqual((await call('GET', `/polls/stream/${sid}`)).body.poll.anon_votes, true, 'one that counts anons: offered');

    // ── An anon votes: one connection, one opaque voter, never the address ──────────────────────
    fresh();
    asked.length = 0;
    r = await vote(1, { from: '203.0.113.7' });
    assert.deepStrictEqual([r.status, r.body.counted, r.body.poll.total], [200, true, 1], 'an anon counts');
    assert.strictEqual(asked[asked.length - 1].subject, undefined, 'sent as Live');
    await vote(2, { from: '203.0.113.7' });
    await vote(2, { from: '203.0.113.7', headers: { 'cf-connecting-ip': '192.0.2.50' } });
    await vote(1, { from: '203.0.113.8' });
    const [a1, a2, a3, b1] = voters();
    assert.match(a1, /^anon:[A-Za-z0-9_-]{43}$/, 'what OpenRestream takes: anon: and 1 to 64 of A-Za-z0-9_-');
    assert.ok(a1 === a2 && a2 === a3, 'the same connection is the same voter; a header it sends itself changes nothing');
    assert.notStrictEqual(b1, a1, 'another address is another voter');
    for (const v of voters()) assert.ok(!/203|113|192\.0|MjAz/.test(v), 'nothing about the address leaves Live');
    assert.strictEqual((await call('POST', `/polls/${NEXT}/votes`, { body: { choice: 1, stream: sid }, from: '203.0.113.9' })).status, 404, 'only the poll the stream runs now');
    assert.strictEqual((await call('POST', `/polls/${POLL}/votes`, { body: { choice: 1, stream: sid + 1 }, from: '203.0.113.9' })).status, 404, 'on a stream that is live');

    // ── Banned by address (here or site-wide) or by account: no vote, nothing sent ──────────────
    asked.length = 0;
    await db.run("INSERT INTO bans (stream_id, ip_address, reason) VALUES (?, '203.0.113.20', 'spam')", [sid]);
    await db.run("INSERT INTO bans (stream_id, ip_address, reason) VALUES (NULL, '203.0.113.21', 'spam')");
    await db.run("INSERT INTO bans (stream_id, user_id, reason) VALUES (?, 822, 'rude')", [sid]);
    db.invalidateIpBanCache();
    for (const [opts, why] of [[{ from: '203.0.113.20' }, 'banned from this channel by address'], [{ from: '::ffff:203.0.113.21' }, 'banned site-wide by address'],
        [{ from: '203.0.113.22', user: 822 }, 'banned from this channel by account']]) {
        r = await vote(1, opts);
        assert.deepStrictEqual([r.status, r.body.error], [403, 'You cannot vote here.'], why);
    }
    assert.strictEqual(voters().length, 0, 'a banned vote is not sent');

    // ── 20 a minute an address; OpenRestream's own limit on anons in plain words ─────────────────
    for (let i = 0; i < 20; i++) assert.strictEqual((await vote(1 + (i % 2), { from: '203.0.113.30' })).status, 200);
    r = await vote(1, { from: '203.0.113.30' });
    assert.deepStrictEqual([r.status, r.body.error], [429, 'Too many votes from here. Wait a minute.']);
    assert.strictEqual((await vote(1, { from: '203.0.113.31' })).status, 200, 'another address still votes');
    refuse = Object.assign(new Error('full'), { status: 429, code: 'openre.poll_anons_full' });
    assert.deepStrictEqual((await vote(1, { from: '203.0.113.32' })).body, { error: 'This poll is full for people without an account. Sign in to vote.' });
    refuse = null;

    // ── The overlay reads the channel's poll; the streamer's read carries its address ───────────
    fresh();
    r = await call('GET', '/polls/channel/mapper');
    assert.deepStrictEqual([r.status, r.body.on, r.body.poll.id, r.body.overlay], [200, true, POLL, undefined]);
    assert.strictEqual((await call('GET', '/polls/channel/mapper?slot=maps')).body.poll.id, POLL);
    assert.deepStrictEqual((await call('GET', '/polls/channel/mapper?slot=other')).body, { on: false, poll: null });
    assert.strictEqual((await call('GET', '/polls/channel/nobody')).status, 404);
    assert.strictEqual((await call('GET', `/polls/stream/${sid}`, { user: 821 })).body.overlay, '/obs/poll/mapper/maps', 'Copy in the studio');
    assert.strictEqual((await call('GET', `/polls/stream/${sid}`)).body.overlay, undefined, 'only for the streamer');
    await db.run('UPDATE managed_streams SET unlisted = true WHERE id = ?', [slotId]);
    fresh();
    assert.deepStrictEqual((await call('GET', '/polls/channel/mapper')).body, { on: false, poll: null }, 'an unlisted slot only by its name');
    assert.strictEqual((await call('GET', '/polls/channel/mapper?slot=maps')).body.poll.id, POLL);
    assert.strictEqual((await call('POST', `/polls/${POLL}/votes`, { body: { choice: 1, stream: sid }, from: '203.0.113.40' })).status, 404, 'nor a vote by its number alone');
    assert.strictEqual((await call('POST', `/polls/${POLL}/votes?slot=maps`, { body: { choice: 1, stream: sid }, from: '203.0.113.40' })).status, 200);
    await db.run('UPDATE managed_streams SET unlisted = false WHERE id = ?', [slotId]);

    // ── The end (OpenRestream's clock): the result line once, the same from a second process ────
    Object.assign(there, { state: 'ended', ended_at: new Date(clock).toISOString() });
    lines.length = 0;
    for (let i = 0; i < 3; i++) { fresh(); await call('GET', `/polls/stream/${sid}`); await call('GET', '/polls/channel/mapper'); }
    const total = there.total;
    const dust = there.options[0].votes;
    assert.ok(dust > there.options[1].votes);
    const result = { stream_id: sid, channel_user_id: 821, user_id: null, username: 'Ask everybody', message: `📊 Which map next? Dust wins with ${dust} of ${total} votes.`,
        message_type: 'system', metadata: { kind: 'poll', poll_id: POLL, state: 'ended' }, key: `poll:${POLL}:result` };
    assert.deepStrictEqual(lines, [result], 'one result line, however many read the end');
    assert.strictEqual((await vote(1, { from: '203.0.113.50' })).status, 409, 'no vote after the end');
    polls._forget();   // a second process has told nobody yet
    fresh();
    await call('GET', '/polls/channel/mapper');
    assert.deepStrictEqual(lines, [result, result], 'the same line under the same key: Chat keeps it once');

    // ── The streamer ends the next poll: its result once, and a new poll gets new anon voters ────
    polls._reset();
    lines.length = 0;
    asked.length = 0;
    await call('POST', `/polls/slot/${slotId}`, { user: 821, body: { question: 'Which side?', options: ['Left', 'Right', 'Middle'], seconds: 60 } });
    assert.strictEqual(lines[0].message, '📊 Which side? Type 1 for Left, 2 for Right, 3 for Middle');
    fresh();
    await vote(3, { from: '203.0.113.7' });
    assert.notStrictEqual(voters().pop(), a1, 'two polls cannot be tied together');
    await call('POST', `/polls/slot/${slotId}/end`, { user: 821 });
    fresh();
    await call('GET', `/polls/stream/${sid}`);
    assert.deepStrictEqual(lines.map((l) => [l.key, l.message]), [[`poll:${NEXT}:start`, '📊 Which side? Type 1 for Left, 2 for Right, 3 for Middle'],
        [`poll:${NEXT}:result`, '📊 Which side? Middle wins with 1 of 1 vote.']]);

    // ── Chat away: the start line is sent again on a later read, once Chat takes it no more ──────
    polls._reset();
    lines.length = 0;
    chatAway = true;
    assert.strictEqual((await call('POST', `/polls/slot/${slotId}`, { user: 821, body: { question: 'Which car?', options: ['Red', 'Blue'], seconds: 120 } })).body.poll.id, THIRD);
    assert.deepStrictEqual(lines.map((l) => l.key), [`poll:${THIRD}:start`], 'tried at the start');
    fresh();
    await call('GET', `/polls/stream/${sid}`);
    assert.strictEqual(lines.length, 1, 'not again on every read while Chat is away');
    chatAway = false;
    clock += 31000;
    await call('GET', `/polls/stream/${sid}`);
    assert.deepStrictEqual(lines.map((l) => l.key), [`poll:${THIRD}:start`, `poll:${THIRD}:start`], 'sent again on a read half a minute later');
    assert.deepStrictEqual(lines[1], lines[0], 'the same key and body: Chat keeps it once');
    clock += 31000;
    await call('GET', `/polls/stream/${sid}`);
    assert.strictEqual(lines.length, 2, 'once Chat took it, not again');

    // ── A result read only after the page stopped showing it: told all the same, once ──────────
    await vote(2, { from: '203.0.113.60' });
    Object.assign(there, { state: 'ended', ended_at: new Date(clock).toISOString() });
    clock += 90000;   // nobody read it in its minute under the player
    lines.length = 0;
    chatAway = true;
    r = await call('GET', `/polls/stream/${sid}`);
    assert.deepStrictEqual([r.status, r.body.poll], [200, null], 'the page no longer shows it');
    assert.deepStrictEqual(lines.map((l) => [l.key, l.message]), [[`poll:${THIRD}:result`, '📊 Which car? Blue wins with 1 of 1 vote.']], 'its result is told');
    chatAway = false;
    clock += 31000;
    await call('GET', `/polls/stream/${sid}`);
    clock += 31000;
    await call('GET', `/polls/stream/${sid}`);
    assert.deepStrictEqual(lines.map((l) => l.key), [`poll:${THIRD}:result`, `poll:${THIRD}:result`], 'sent again once after Chat was away, then no more');

    // ── An old poll's result is not told on a read long after its end ───────────────────────────
    await call('POST', `/polls/slot/${slotId}`, { user: 821, body: { question: 'Which song?', options: ['Slow', 'Fast'], seconds: 60 } });
    Object.assign(there, { state: 'ended', ended_at: new Date(clock).toISOString() });
    lines.length = 0;
    clock += 11 * 60 * 1000;
    await call('GET', `/polls/stream/${sid}`);
    assert.deepStrictEqual(lines, [], 'ten minutes after its end, a result is old news');

    server.close();
    process.stdout.write('everybody-plays-anons: ok\n');
    process.exit(0);
})().catch((err) => { process.stderr.write(`${err.stack}\n`); if (server) server.close(); process.exit(1); });
