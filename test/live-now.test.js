'use strict';
/**
 * Live now, here and elsewhere (server/live-now, GET /internal/live-now/:subject).
 *
 * Against fakes of Twitch (client-credentials token, GET /helix/streams), Kick (token, GET /public/v1/channels) and
 * YouTube (liveBroadcasts.list with the person's own link) that answer as their documentation says; no real site.
 *
 *  - A Network service token with live.live_now.read only, loopback only; a subject that is no usr_ is 400.
 *  - { openvibe, twitch, kick, youtube, since }: true/false as each site says, null for a site nobody linked and for
 *    one that cannot be told (Twitch down); since is when the earliest live one started.
 *  - The minute's check asks Twitch once for everyone asked about; a person asked again within a minute is no call;
 *    a person nobody asked about is never asked about.
 *  - With LIVE_NOW_EVENTS=1, a change seen by the minute's check is one live.live_now.changed event carrying only
 *    subject, openvibe, elsewhere and when; no change, or a site that cannot be told, is none. Off, nothing starts.
 *  - Kick is asked with broadcaster_user_id[]= (its array form); the bare name is refused.
 *  - A change the outbox did not take is told at the next check; with pushing off, nobody asked about is remembered.
 *  - No token is in an answer or a log line.
 *
 * Fails on main: there is no /internal/live-now.
 *   ov test test/live-now.test.js
 */
process.env.NODE_ENV = 'test';
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const express = require('express');
const { serviceAuth } = require('openvibe-contracts');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-live-now-'));
const keys = crypto.generateKeyPairSync('rsa', { modulusLength: 2048, publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
fs.writeFileSync(path.join(tmp, 'network.pem'), keys.publicKey);
process.env.OV_NETWORK_PUBLIC_KEY = path.join(tmp, 'network.pem');
process.env.OV_NETWORK_URL = 'https://openvibe.network';
delete process.env.LIVE_NOW_EVENTS;
const logged = [];
for (const k of ['log', 'warn', 'error', 'info']) console[k] = (...a) => { logged.push(a.map(String).join(' ')); };
const out = (...a) => process.stdout.write(`${a.join(' ')}\n`);

const now = () => Math.floor(Date.now() / 1000);
let jti = 0;
const token = (cap) => serviceAuth.signServiceToken({
    iss: 'https://openvibe.network', sub: 'svc:network', actor_type: 'service', aud: ['openvibe.live'], cap, iat: now(), exp: now() + 300, jti: `tok_test_${String(++jti).padStart(4, '0')}`,
}, keys.privateKey);

const S = (tail) => `usr_01JAB2C3D4E5F6G7H8J9K0${tail}`;
const ALEX = S('AAAA'), BO = S('BBBB'), CY = S('CCCC'), DEE = S('DDDD'), EVE = S('EEEE');
const TW_APP = 'tw-app-SECRET-1', KICK_APP = 'kick-app-SECRET-2', YT_USER = 'yt-user-SECRET-3';
const SECRETS = [TW_APP, KICK_APP, YT_USER, 'tw-secret', 'k-secret'];

// ── The fakes ──────────────────────────────────────────────────────────────────
const site = { twitchLive: { 'tw-a': '2027-01-01T08:00:00Z' }, twitchDown: false, kickLive: {}, ytLive: null };
const calls = [];
const realFetch = global.fetch;
const res = (body, status = 200) => ({ ok: status >= 200 && status < 300, status, statusText: String(status), text: async () => JSON.stringify(body) });
global.fetch = async (url, opts = {}) => {
    const u = new URL(String(url));
    if (u.hostname === '127.0.0.1') return realFetch(url, opts);
    const auth = String(opts.headers?.Authorization || '').replace(/^Bearer /, '');
    calls.push({ host: u.host, path: u.pathname, query: u.searchParams, method: String(opts.method || 'GET') });
    if (u.host === 'id.twitch.tv' && u.pathname === '/oauth2/token') {
        const f = new URLSearchParams(opts.body);
        assert.deepStrictEqual([f.get('client_id'), f.get('client_secret'), f.get('grant_type')], ['tw-client', 'tw-secret', 'client_credentials']);
        return res({ access_token: TW_APP, expires_in: 5000000, token_type: 'bearer' });
    }
    if (u.host === 'id.kick.com' && u.pathname === '/oauth/token') {
        assert.strictEqual(new URLSearchParams(opts.body).get('grant_type'), 'client_credentials');
        return res({ access_token: KICK_APP, expires_in: 7200, token_type: 'Bearer' });
    }
    if (u.host === 'api.twitch.tv' && u.pathname === '/helix/streams') {
        if (auth !== TW_APP || opts.headers['Client-Id'] !== 'tw-client') return res({ message: 'Invalid OAuth token' }, 401);
        if (site.twitchDown) return res({ message: 'Internal Server Error' }, 500);
        const ids = u.searchParams.getAll('user_id');
        assert(ids.length <= 100);
        return res({ data: ids.filter(id => site.twitchLive[id]).map(id => ({ id: `s-${id}`, user_id: id, type: 'live', title: 'secret title', started_at: site.twitchLive[id] })), pagination: {} });
    }
    if (u.host === 'api.kick.com' && u.pathname === '/public/v1/channels') {
        if (auth !== KICK_APP) return res({ message: 'Unauthorized' }, 401);
        // Kick's array parameters carry [] (as slug[]= in restream-manager.js); the bare name is not the list.
        if (u.searchParams.has('broadcaster_user_id')) return res({ message: 'Invalid request' }, 400);
        const ids = u.searchParams.getAll('broadcaster_user_id[]');
        assert(ids.length && ids.length <= 50);
        return res({ data: ids.map(id => ({ broadcaster_user_id: Number(id), slug: `k${id}`, stream: { is_live: !!site.kickLive[id], start_time: site.kickLive[id] || '0001-01-01T00:00:00Z', viewer_count: 0 } })) });
    }
    if (u.host === 'youtube.googleapis.com' && u.pathname === '/youtube/v3/liveBroadcasts') {
        if (auth !== YT_USER) return res({ error: { message: 'Invalid Credentials' } }, 401);
        assert.strictEqual(u.searchParams.get('broadcastStatus'), 'active');
        return res({ items: site.ytLive ? [{ id: 'b1', snippet: { title: 'secret title', actualStartTime: site.ytLive } }] : [] });
    }
    throw new Error(`unexpected fetch ${url}`);
};
const count = (host, p) => calls.filter(c => c.host === host && (!p || c.path === p)).length;

(async () => {
    const db = require('../server/db/database');
    await db.initDb();
    const raw = db.getDb();
    await db.setSetting('twitch_client_id', 'tw-client'); await db.setSetting('twitch_client_secret', 'tw-secret');
    await db.setSetting('kick_client_id', 'k-client'); await db.setSetting('kick_client_secret', 'k-secret');
    const person = async (id, name, subject) => {
        await raw.prepare(`INSERT INTO users (id, username, display_name, email, password_hash, role) OVERRIDING SYSTEM VALUE VALUES (?, ?, ?, ?, 'x', 'streamer')`).run(id, name, name, `${name}@x`);
        await raw.prepare("INSERT INTO linked_accounts (user_id, service, service_user_id, subject_id) VALUES (?, 'network', ?, ?)").run(id, `net-${id}`, subject);
    };
    const link = (uid, platform, pid, tok = null) => raw.prepare(`INSERT INTO platform_connections (user_id, platform, platform_user_id, platform_username, access_token, token_expires_at)
        VALUES (?, ?, ?, ?, ?, ?)`).run(uid, platform, pid, `${platform}-${uid}`, tok, tok ? Date.now() + 1e9 : null);
    await person(1, 'alex', ALEX); await person(2, 'bo', BO); await person(3, 'cy', CY); await person(4, 'dee', DEE); await person(5, 'eve', EVE);
    await link(1, 'twitch', 'tw-a'); await link(1, 'kick', '1001'); await link(1, 'youtube', 'UC-alex', YT_USER);
    await link(3, 'twitch', 'tw-c');
    await link(4, 'twitch', 'tw-d'); await link(4, 'kick', '4004');
    await raw.prepare("INSERT INTO streams (user_id, title, is_live, started_at) VALUES (5, 'on openvibe', 1, '2027-01-01 07:30:00')").run();

    const liveNow = require('../server/live-now');
    let clock = 1.8e12;
    liveNow._setClock(() => clock);
    const later = (ms = liveNow.TTL_MS + 1) => { clock += ms; };

    const app = express();
    app.use(express.json());
    app.use('/internal', require('../server/internal/routes'));
    const server = app.listen(0, '127.0.0.1');
    if (!server.listening) await new Promise((r) => server.once('listening', r));
    const origin = `http://127.0.0.1:${server.address().port}`;
    const good = { authorization: `Bearer ${token(['live.live_now.read'])}` };
    const get = async (subject, headers = good) => {
        const r = await fetch(`${origin}/internal/live-now/${subject}`, { headers });
        const text = await r.text();
        for (const s of SECRETS) assert(!text.includes(s), 'no token in an answer');
        return { status: r.status, body: JSON.parse(text) };
    };
    const shape = (b) => ({ openvibe: b.openvibe, twitch: b.twitch, kick: b.kick, youtube: b.youtube, since: b.since });

    let failures = 0;
    const check = async (name, fn) => {
        try { await fn(); out('  ✓', name); }
        catch (e) { failures++; out('  ✗', name, '\n     ', (e.stack || String(e)).split('\n').slice(0, 6).join('\n      ')); }
    };

    await check('a service token with live.live_now.read only, loopback only; a bad subject is 400', async () => {
        assert.strictEqual((await get(ALEX, {})).status, 401);
        assert.strictEqual((await get(ALEX, { authorization: `Bearer ${token(['live.channel_points.read'])}` })).status, 403);
        assert.strictEqual((await get(ALEX, { ...good, 'x-forwarded-for': '203.0.113.9' })).status, 403);
        assert.strictEqual((await get('alex')).status, 400);
        assert.strictEqual(calls.length, 0, 'nothing refused asks a site');
    });

    await check('each site answers for its own accounts; one app token each', async () => {
        const a = await get(ALEX);
        const c = await get(CY);
        assert.deepStrictEqual(shape(a.body), { openvibe: false, twitch: true, kick: false, youtube: false, since: '2027-01-01T08:00:00.000Z' });
        assert.deepStrictEqual(shape(c.body), { openvibe: false, twitch: false, kick: null, youtube: null, since: null });
        assert.deepStrictEqual(calls.filter(x => x.host === 'api.twitch.tv').map(x => x.query.getAll('user_id')), [['tw-a'], ['tw-c']]);
        assert.deepStrictEqual(calls.filter(x => x.host === 'api.kick.com').map(x => x.query.getAll('broadcaster_user_id[]')), [['1001']]);
        assert.strictEqual(count('youtube.googleapis.com'), 1);
        assert.strictEqual(count('id.twitch.tv') + count('id.kick.com'), 2, 'one app token each');
    });

    await check('nothing linked: all null, and no site is asked', async () => {
        const before = calls.length;
        assert.deepStrictEqual(shape((await get(BO)).body), { openvibe: false, twitch: null, kick: null, youtube: null, since: null });
        assert.strictEqual(calls.length, before);
    });

    await check('live on OpenVibe: openvibe true, since when the stream started', async () => {
        assert.deepStrictEqual(shape((await get(EVE)).body), { openvibe: true, twitch: null, kick: null, youtube: null, since: '2027-01-01T07:30:00.000Z' });
    });

    const events = require('../server/events/stream-events');
    await check('the minute\'s check: everyone asked about is one Twitch call; within a minute, no call', async () => {
        events.enqueue = async (env) => env;
        events.kick = () => {};
        process.env.LIVE_NOW_EVENTS = '1';   // the minute's check runs only with pushing on
        later();
        for (const s of [ALEX, BO, CY, EVE]) await get(s);
        const twitchBefore = count('api.twitch.tv');
        later();
        assert.strictEqual(await liveNow.watchOnce(), 4, 'alex, bo, cy and eve were asked about');
        const sentNow = calls.filter(x => x.host === 'api.twitch.tv').slice(twitchBefore);
        assert.deepStrictEqual(sentNow.map(x => x.query.getAll('user_id').sort()), [['tw-a', 'tw-c']]);
        const before = calls.length;
        site.kickLive['1001'] = '2027-01-01T07:45:00Z';
        assert.strictEqual((await get(ALEX)).body.kick, false, 'the kept answer');
        await liveNow.watchOnce();
        assert.strictEqual(calls.length, before, 'nothing asked twice within the minute');
        later();
        const a = (await get(ALEX)).body;
        assert.strictEqual(a.kick, true);
        assert.strictEqual(a.since, '2027-01-01T07:45:00.000Z', 'the earliest start');
        assert.strictEqual(count('id.twitch.tv'), 1, 'the app token is kept');
        delete process.env.LIVE_NOW_EVENTS;
    });

    await check('Twitch down: twitch null, the others still answer; YouTube live is true', async () => {
        later();
        site.twitchDown = true;
        site.ytLive = '2027-01-01T07:50:00Z';
        assert.deepStrictEqual(shape((await get(ALEX)).body), { openvibe: false, twitch: null, kick: true, youtube: true, since: '2027-01-01T07:45:00.000Z' });
        site.twitchDown = false;
    });

    await check('switched off, nothing starts and nothing is pushed', async () => {
        assert.strictEqual(liveNow.init(), false);
    });

    await check('switched off, the people asked about are not kept for a check that never runs', async () => {
        liveNow._reset();
        later();
        for (const s of [ALEX, BO, CY, EVE]) await get(s);
        process.env.LIVE_NOW_EVENTS = '1';
        assert.strictEqual(await liveNow.watchOnce(), 0, 'nobody was remembered while pushing was off');
        delete process.env.LIVE_NOW_EVENTS;
    });

    await check('pushed: a change is one event with subject, openvibe, elsewhere; no change or unknown is none', async () => {
        const sent = [];
        let kicks = 0;
        events.enqueue = async (env) => { sent.push(env); return env; };
        events.kick = () => { kicks++; };
        process.env.LIVE_NOW_EVENTS = '1';
        liveNow._reset();
        site.twitchDown = false;   // a check above that failed midway leaves nothing behind
        site.kickLive = {}; site.ytLive = null;
        later();
        assert.strictEqual((await get(ALEX)).body.twitch, true);
        assert.strictEqual(sent.length, 0, 'the first answer is the answer itself');
        assert.strictEqual(await liveNow.watchOnce(), 1);
        assert.strictEqual(sent.length, 0, 'within the minute the kept answer is checked, nothing changed');
        delete site.twitchLive['tw-a'];
        later();
        await liveNow.watchOnce();
        assert.strictEqual(sent.length, 1);
        assert.strictEqual(kicks, 1);
        const e = sent[0];
        assert.strictEqual(e.event_type, 'live.live_now.changed');
        assert.deepStrictEqual(e.subject, { type: 'user', id: ALEX });
        assert.strictEqual(e.visibility, 'internal');
        assert.deepStrictEqual(Object.keys(e.payload).sort(), ['changed_at', 'elsewhere', 'openvibe', 'subject']);
        assert.deepStrictEqual([e.payload.subject, e.payload.openvibe, e.payload.elsewhere], [ALEX, false, false]);
        later();
        await liveNow.watchOnce();
        site.twitchDown = true;
        later();
        await liveNow.watchOnce();
        assert.strictEqual(sent.length, 1, 'no change, and a site that cannot be told, push nothing');
        site.twitchDown = false;
        later(liveNow.WATCH_MS);
        const before = calls.length;
        assert.strictEqual(await liveNow.watchOnce(), 0, 'nobody asked for a while: forgotten');
        assert.strictEqual(calls.length, before);
        delete process.env.LIVE_NOW_EVENTS;
    });

    await check('a change the outbox did not take (it threw, or it is not wired) is told at the next check', async () => {
        const sent = [];
        let refuse = null;
        events.enqueue = async (env) => {
            if (refuse === 'throw') { refuse = null; throw new Error('outbox down'); }
            if (refuse === 'unwired') { refuse = null; return null; }
            sent.push(env); return env;
        };
        events.kick = () => {};
        process.env.LIVE_NOW_EVENTS = '1';
        liveNow._reset();
        site.twitchDown = false;   // a check above that failed midway leaves nothing behind
        site.twitchLive['tw-a'] = '2027-01-01T08:00:00Z';
        later();
        assert.strictEqual((await get(ALEX)).body.twitch, true);
        delete site.twitchLive['tw-a'];
        refuse = 'throw';
        later();
        await liveNow.watchOnce();
        assert.strictEqual(sent.length, 0, 'the outbox threw');
        later();
        await liveNow.watchOnce();
        assert.strictEqual(sent.length, 1, 'the same change, told at the next check');
        assert.deepStrictEqual([sent[0].payload.openvibe, sent[0].payload.elsewhere], [false, false]);
        site.twitchLive['tw-a'] = '2027-01-01T09:00:00Z';
        refuse = 'unwired';
        later();
        await liveNow.watchOnce();
        assert.strictEqual(sent.length, 1, 'the outbox was not wired');
        later();
        await liveNow.watchOnce();
        assert.strictEqual(sent.length, 2, 'told once it is');
        assert.strictEqual(sent[1].payload.elsewhere, true);
        later();
        await liveNow.watchOnce();
        assert.strictEqual(sent.length, 2, 'and only once');
        delete process.env.LIVE_NOW_EVENTS;
    });

    await check('a person nobody asked about is never asked about; no token in a log line', async () => {
        assert(!calls.some(c => c.query.getAll('user_id').includes('tw-d') || c.query.getAll('broadcaster_user_id[]').includes('4004')));
        for (const s of SECRETS) assert(!logged.some(l => l.includes(s)), `no ${s} in the log`);
        void DEE;
    });

    server.close();
    out(failures ? `\n${failures} failed` : '\nall passed');
    process.exit(failures ? 1 : 0);
})().catch((e) => { out(e.stack || String(e)); process.exit(1); });
