'use strict';
// The Go live panel's Restreams part, for a person on OpenRestream: "Post when I go live" (GET/PUT /api/restream/live-post,
// POST /live-post/nostr) asks OpenRestream's /api/v1/live-post in the person's name and answers nothing while it is off
// there, away, or the person's restreams run on Live; it passes on only what the page needs, never a token, and says a
// refusal in plain words. A place without a key: a Twitch, Kick or YouTube place may be saved with no key only while that
// account is connected there with the video right; anybody else is asked for the key, as before.
const assert = require('assert');
const http = require('http');

process.env.NODE_ENV = 'test';
process.env.OPENRE_URL = 'http://127.0.0.1:9';
process.env.OV_OAUTH_CLIENT_SECRET = 'test-secret';
process.env.LIVE_RESTREAM_BY = 'person';
const quiet = console.log;
console.log = () => {};
console.warn = () => {};
console.error = () => {};

const db = require('../server/db/database');
const auth = require('../server/auth/auth');
auth.requireAuth = async (req, res, next) => {
    const u = await db.getUserById(Number(req.headers['x-test-user'] || 0));
    if (!u) return res.status(401).json({ error: 'Authentication required' });
    req.user = u;
    if (req.headers['x-test-token']) req.authSource = 'api_token';
    next();
};
const fake = require('./helpers/openre-destinations-fake');
const client = require('../server/openre/openre-client');

let server;
(async () => {
    await db.initDb();
    const ore = fake.install();
    const { userId, slotId } = await fake.person();   // Live has their YouTube connected (platform-oauth.js)
    await db.run("UPDATE users SET restream_by = 'openre' WHERE id = ?", [userId]);
    await ore.move(slotId);

    const asked = [];
    const there = {};   // 'METHOD path' → a body, or an error to throw
    client.request = async (method, path, opts = {}) => {
        asked.push({ method, path, subject: opts.subject, body: opts.body });
        const a = there[`${method} ${path}`];
        if (a instanceof Error) throw a;
        if (a === undefined) throw Object.assign(new Error('not found'), { status: 404, code: 'openre.not_found' });
        return typeof a === 'function' ? a(opts.body) : a;
    };
    const problem = (status, code, message) => Object.assign(new Error(message || code), { status, code });

    const express = require('express');
    const app = express();
    app.use(express.json());
    app.use('/api/restream', require('../server/streaming/restream-routes'));
    server = http.createServer(app).listen(0);
    await new Promise((r) => server.once('listening', r));
    const call = async (method, path, body, headers = {}) => {
        const r = await fetch(`http://127.0.0.1:${server.address().port}/api/restream${path}`, { method,
            headers: { 'content-type': 'application/json', 'x-test-user': String(userId), ...headers }, body: body ? JSON.stringify(body) : undefined });
        return { status: r.status, body: await r.json().catch(() => null), cache: r.headers.get('cache-control') };
    };

    // ── Off there (OPENRE_LIVE_POST: its router is not mounted, 404), and away: no row ─────────────
    let r = await call('GET', '/live-post');
    assert.deepStrictEqual([r.status, r.body], [200, { live_post: null }], 'off there: nothing to draw');
    assert.deepStrictEqual(asked.pop(), { method: 'GET', path: '/api/v1/live-post', subject: fake.SUBJECT, body: undefined }, 'asked in the person\'s name');
    assert.match(r.cache, /no-store/);
    there['GET /api/v1/live-post'] = problem(0, null);
    r = await call('GET', '/live-post');
    assert.deepStrictEqual([r.status, r.body], [200, { live_post: null }], 'away: nothing, and the tab is not broken');

    // ── On: the three places as OpenRestream #697 answers them, and only what the page needs ───────
    const places = {
        mastodon: { place: 'mastodon', state: 'connected', server: 'mastodon.social', handle: '@moved@mastodon.social', name: 'Moved', on: false, words: null,
            end_words: null, at_end: 'edit', message: null, at_end_choices: ['edit', 'delete', 'keep', 'explode'], secret: 'never-this', access_token: 'never-this',
            connect: { url: 'https://openre.stream/live-post/mastodon/connect', asks: 'server' } },
        bluesky: { place: 'bluesky', state: 'not_connected', on: false, at_end: 'delete', at_end_choices: ['delete', 'keep'],
            connect: { url: 'https://openre.stream/live-post/bluesky/connect?x=1', asks: 'handle' } },
        nostr: { place: 'nostr', state: 'not_connected', on: false, at_end: 'edit', at_end_choices: ['edit', 'delete'],
            connect: { bunker: 'https://openre.stream/api/v1/live-post/nostr' } },
    };
    there['GET /api/v1/live-post'] = () => ({ places: Object.values(places), recent: [
        { session_id: 'ses_1', place: 'mastodon', state: 'posted', url: 'https://mastodon.social/@moved/1', message: null, at: '2027-01-01T10:00:00.000Z' },
        { session_id: 'ses_0', place: 'mastodon', state: 'skipped', url: 'javascript:alert(1)', message: 'Only public streams are posted.', at: '2026-12-31T10:00:00.000Z' },
    ] });
    r = await call('GET', '/live-post');
    assert.deepStrictEqual(r.body.live_post.places, [
        { place: 'mastodon', name: 'Mastodon', state: 'connected', handle: '@moved@mastodon.social', on: false, words: null, at_end: 'edit',
            at_end_choices: ['edit', 'delete', 'keep'], message: null, connect: { url: 'https://openre.stream/live-post/mastodon/connect', asks: 'server' },
            last: { state: 'posted', url: 'https://mastodon.social/@moved/1', message: null, at: '2027-01-01T10:00:00.000Z' } },
        { place: 'bluesky', name: 'Bluesky', state: 'not_connected', handle: null, on: false, words: null, at_end: 'delete', at_end_choices: ['delete', 'keep'],
            message: null, connect: { url: 'https://openre.stream/live-post/bluesky/connect', asks: 'handle' }, last: null },
        { place: 'nostr', name: 'Nostr', state: 'not_connected', handle: null, on: false, words: null, at_end: 'edit', at_end_choices: ['edit', 'delete'],
            message: null, connect: { bunker: true }, last: null },
    ], 'each place: connected or not, its end choices, where to connect; never a token');
    assert.ok(!JSON.stringify(r.body).includes('never-this'));

    // ── The switch: OpenRestream is told, then read again ──────────────────────────────────────────
    there['PUT /api/v1/live-post/mastodon'] = (b) => { Object.assign(places.mastodon, b); return places.mastodon; };
    asked.length = 0;
    r = await call('PUT', '/live-post/mastodon', { on: true, words: 'Live now!', at_end: 'delete', end_words: 'never sent', extra: 1 });
    assert.strictEqual(r.status, 200);
    assert.deepStrictEqual(asked.map((a) => [a.method, a.path, a.subject, a.body]), [
        ['PUT', '/api/v1/live-post/mastodon', fake.SUBJECT, { on: true, words: 'Live now!', at_end: 'delete' }],
        ['GET', '/api/v1/live-post', fake.SUBJECT, undefined],
    ], 'only the switch, the words and the end go there');
    assert.deepStrictEqual([r.body.live_post.places[0].on, r.body.live_post.places[0].words, r.body.live_post.places[0].at_end], [true, 'Live now!', 'delete']);

    // Taken there, but the read after it fails: the change stands, so never "Nothing changed" (the page keeps the switch).
    const readPlaces = there['GET /api/v1/live-post'];
    there['GET /api/v1/live-post'] = problem(0, null);
    asked.length = 0;
    r = await call('PUT', '/live-post/mastodon', { on: false });
    assert.deepStrictEqual([r.status, r.body], [200, { live_post: null, saved: true }], 'saved there, not read again');
    assert.deepStrictEqual(asked.map((a) => [a.method, a.path]), [['PUT', '/api/v1/live-post/mastodon'], ['GET', '/api/v1/live-post']]);
    assert.strictEqual(places.mastodon.on, false, 'the change landed there');
    there['PUT /api/v1/live-post/mastodon'] = problem(503, 'x');
    r = await call('PUT', '/live-post/mastodon', { on: true });
    assert.deepStrictEqual([r.status, r.body.code], [502, 'live_post.away'], 'the write itself refused: that one did not change');
    assert.match(r.body.error, /Nothing changed/);
    there['PUT /api/v1/live-post/mastodon'] = (b) => { Object.assign(places.mastodon, b); return places.mastodon; };
    await call('PUT', '/live-post/mastodon', { on: true });
    there['GET /api/v1/live-post'] = readPlaces;

    // Refused here before OpenRestream is asked: no switch, too many words, an end that is not one, no such place.
    asked.length = 0;
    for (const [path, body, status] of [['/live-post/mastodon', { words: 'x' }, 400], ['/live-post/mastodon', { on: true, words: 'x'.repeat(251) }, 400],
        ['/live-post/mastodon', { on: true, at_end: 'explode' }, 400], ['/live-post/twitter', { on: true }, 404]]) {
        r = await call('PUT', path, body);
        assert.strictEqual(r.status, status, `${path} ${JSON.stringify(body).slice(0, 40)}`);
        assert.ok(typeof r.body.error === 'string' && r.body.error.length < 80, 'in plain words');
    }
    assert.strictEqual(asked.length, 0, 'OpenRestream was not asked');

    // Not connected there: said in plain words, not OpenRestream's codes.
    there['PUT /api/v1/live-post/bluesky'] = problem(409, 'openre.not_connected', 'connect this place first');
    r = await call('PUT', '/live-post/bluesky', { on: true });
    assert.deepStrictEqual([r.status, r.body], [409, { error: 'Connect it first, then switch it on.', code: 'live_post.not_connected' }]);
    there['PUT /api/v1/live-post/bluesky'] = problem(503, 'x');
    r = await call('PUT', '/live-post/bluesky', { on: true });
    assert.strictEqual(r.status, 502);
    assert.match(r.body.error, /Nothing changed/);

    // ── Nostr: a bunker:// address goes there; anything else is refused here ───────────────────────
    asked.length = 0;
    r = await call('POST', '/live-post/nostr', { bunker: 'https://example.test' });
    assert.deepStrictEqual([r.status, r.body.error, asked.length], [400, 'Paste the bunker:// address from your Nostr signer.', 0]);
    there['POST /api/v1/live-post/nostr'] = problem(400, 'openre.not_connected', 'Your signer did not answer with the right secret.');
    r = await call('POST', '/live-post/nostr', { bunker: 'bunker://ab12?relay=wss://relay.example&secret=s' });
    assert.deepStrictEqual([r.status, r.body.error], [409, 'Your signer did not answer with the right secret.'], 'the signer\'s refusal, in its words');
    there['POST /api/v1/live-post/nostr'] = (b) => { Object.assign(places.nostr, { state: 'connected', handle: 'npub1abc…wxyz' }); return { ...places.nostr, bunker: b.bunker }; };
    r = await call('POST', '/live-post/nostr', { bunker: ' bunker://ab12?relay=wss://relay.example&secret=s ' });
    assert.strictEqual(r.status, 200);
    assert.deepStrictEqual(asked.filter((a) => a.method === 'POST').pop().body, { bunker: 'bunker://ab12?relay=wss://relay.example&secret=s' });
    assert.deepStrictEqual([r.body.live_post.places[2].state, r.body.live_post.places[2].on], ['connected', false], 'connected, and still off');
    assert.ok(!JSON.stringify(r.body).includes('secret=s'), 'the address is never answered back');

    // ── Disconnect: OpenRestream forgets the place in the person's name, then the places again ─────
    there['DELETE /api/v1/live-post/nostr'] = () => { Object.assign(places.nostr, { state: 'not_connected', handle: null }); return { place: 'nostr', removed: true }; };
    asked.length = 0;
    r = await call('DELETE', '/live-post/nostr');
    assert.deepStrictEqual(asked.map((a) => [a.method, a.path, a.subject]), [['DELETE', '/api/v1/live-post/nostr', fake.SUBJECT], ['GET', '/api/v1/live-post', fake.SUBJECT]]);
    assert.deepStrictEqual([r.status, r.body.live_post.places[2].state], [200, 'not_connected']);
    there['DELETE /api/v1/live-post/nostr'] = problem(503, 'x');
    r = await call('DELETE', '/live-post/nostr');
    assert.strictEqual(r.status, 502);
    assert.match(r.body.error, /Nothing changed/);
    asked.length = 0;
    r = await call('DELETE', '/live-post/myspace');
    assert.deepStrictEqual([r.status, asked.length], [404, 0], 'no such place: OpenRestream is not asked');
    r = await call('DELETE', '/live-post/mastodon', null, { 'x-test-token': '1' });
    assert.deepStrictEqual([r.status, asked.length], [403, 0], 'an API token disconnects nothing');
    asked.length = 0;
    r = await call('DELETE', '/live-post/mastodon', null, { 'x-ov-expected-account': String(userId + 1) });
    assert.deepStrictEqual([r.status, r.body.code, asked.length], [409, 'account_changed', 0], 'pressed as another account: nothing disconnected');

    // ── An API token: nothing to read, nothing to change ──────────────────────────────────────────
    asked.length = 0;
    r = await call('GET', '/live-post', null, { 'x-test-token': '1' });
    assert.deepStrictEqual(r.body, { live_post: null });
    r = await call('PUT', '/live-post/mastodon', { on: false }, { 'x-test-token': '1' });
    assert.strictEqual(r.status, 403);
    assert.strictEqual(asked.length, 0);

    // ── A place without a key ─────────────────────────────────────────────────────────────────────
    const accounts = [
        { platform: 'twitch', state: 'connected', login: 'moved', can: ['chat', 'video'], connect_url: 'https://openre.stream/accounts/twitch/connect' },
        { platform: 'kick', state: 'connected', login: 'moved', can: ['chat'], connect_url: 'https://openre.stream/accounts/kick/connect' },
        { platform: 'youtube', state: 'not_connected', can: [], connect_url: 'https://openre.stream/accounts/youtube/connect' },   // Live has it: from 'live'
    ];
    there['GET /api/v1/accounts'] = { accounts };
    const add = (platform, more = {}) => call('POST', '/destinations', { platform, managed_stream_id: slotId, ...more });
    const before = ore.dests.size;
    r = await add('twitch', { name: 'Second Twitch' });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    assert.deepStrictEqual([r.body.destination.has_key, r.body.destination.stream_key], [false, ''], 'saved with no key');
    const made = ore.calls.filter((c) => c.add).pop();
    assert.ok(!('stream_key' in made.body), 'no typed key at OpenRestream: its account keys fill it at go-live');
    assert.strictEqual(ore.dests.size, before + 1);
    const live = await db.get('SELECT stream_key FROM restream_destinations WHERE id = ?', [r.body.destination.id]);
    assert.ok(!live || !live.stream_key, 'no key kept on Live\'s side either');

    // Start (and Retry) of it during a stream, before OpenRestream's first fill: it goes to OpenRestream, which fills the
    // key from the account; with the account needing connecting again it is refused in plain words, and nothing starts.
    const feed = require('../server/openre/live-feed');
    feed.start = async () => 'fed';
    const chan = await db.getChannelByUserId(userId);
    const streamId = Number((await db.createStream({ user_id: userId, channel_id: chan.id, managed_stream_id: slotId, title: 'On', protocol: 'webrtc' })).lastInsertRowid);
    await db.run('UPDATE streams SET is_live = 1 WHERE id = ?', [streamId]);
    const keyless = r.body.destination.id;
    const there1 = [...ore.dests.values()].find((d) => d.name === 'Second Twitch').id;
    let go = await call('POST', `/destinations/${keyless}/start`, { streamId });
    assert.deepStrictEqual([go.status, go.body.ok, go.body.status], [200, true, 'starting'], JSON.stringify(go.body));
    assert.ok(ore.calls.some((c) => c.start === there1), 'started at OpenRestream, which fills its key');
    there['GET /api/v1/accounts'] = { accounts: [{ ...accounts[0], state: 'connect_again', can: [] }, ...accounts.slice(1)] };
    const starts = ore.calls.filter((c) => c.start).length;
    go = await call('POST', `/destinations/${keyless}/start`, { streamId });
    assert.deepStrictEqual([go.status, go.body.code], [400, 'restream.key_needed'], 'no key, and no account to give one');
    assert.match(go.body.error, /^Paste the stream key\. Or connect your Twitch account/);
    assert.strictEqual(ore.calls.filter((c) => c.start).length, starts, 'nothing started');
    // Its place can still be renamed and turned off without its key (the edit form's empty key keeps it so).
    const renamed = await call('PUT', `/destinations/${keyless}`, { name: 'Twitch two', enabled: false });
    assert.deepStrictEqual([renamed.status, renamed.body.destination.name, renamed.body.destination.enabled, renamed.body.destination.has_key], [200, 'Twitch two', 0, false]);
    await db.run('UPDATE streams SET is_live = 0 WHERE id = ?', [streamId]);
    there['GET /api/v1/accounts'] = { accounts };

    for (const [platform, why] of [['kick', 'connected, but not for video'], ['youtube', 'connected on Live only']]) {
        r = await add(platform);
        assert.deepStrictEqual([r.status, r.body.code], [400, 'restream.key_needed'], why);
        assert.match(r.body.error, new RegExp(`^Paste the stream key\\. Or connect your ${platform === 'kick' ? 'Kick' : 'YouTube'} account`));
    }
    r = await add('custom', { server_url: 'rtmp://ingest.example.test/live' });
    assert.deepStrictEqual([r.status, r.body.error], [400, 'Stream key is required'], 'any other place needs its key');
    there['GET /api/v1/accounts'] = problem(404, 'openre.not_found');
    r = await add('twitch');
    assert.deepStrictEqual([r.status, r.body.code], [400, 'restream.key_needed'], 'accounts off there: not connected');
    there['GET /api/v1/accounts'] = problem(0, null);
    r = await add('twitch');
    assert.deepStrictEqual([r.status, r.body.code], [400, 'restream.key_needed'], 'away: not connected');
    there['GET /api/v1/accounts'] = { accounts };
    r = await add('twitch', { stream_key: '  live_typed_5678 ' });
    assert.deepStrictEqual([r.status, r.body.destination.stream_key], [200, '****5678'], 'a typed key is still taken');

    // ── A person on Live: nothing changes, and OpenRestream is not asked ──────────────────────────
    await db.run("UPDATE users SET restream_by = 'live' WHERE id = ?", [userId]);
    asked.length = 0;
    r = await call('GET', '/live-post');
    assert.deepStrictEqual(r.body, { live_post: null });
    r = await add('twitch');
    assert.deepStrictEqual([r.status, r.body], [400, { error: 'Stream key is required' }], 'as before');
    r = await call('PUT', '/live-post/mastodon', { on: true });
    assert.strictEqual(r.status, 404);
    assert.strictEqual(asked.length, 0, 'OpenRestream was not asked');

    quiet('openre-live-post: ok');
    server.close();
    process.exit(0);
})().catch((err) => { console.error = quiet; console.error(err); if (server) server.close(); process.exit(1); });
