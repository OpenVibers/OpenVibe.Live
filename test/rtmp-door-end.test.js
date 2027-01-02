'use strict';

// Live ends a stream at the door too (OpenRestream docs/rtmp-door.md, section 3): OpenRestream holds OBS, so Live asks
// it to close OBS's side, or it would push again 500 ms later. Against a stand-in OpenRestream (and Network's token
// endpoint):
//   - POST /internal/rtmp-door/<stream_ref>/end with Live's service token (audience openvibe.openre, openre.session.end),
//     only for a stream a door name was given for; 404 is "not in the door", the switch off calls nothing;
//   - at most 2 s: a stand-in that does not answer, or none at all, is given up on, and nothing throws;
//   - two ends of one stream at once are one request;
//   - a renewed key (a slot's or the account's) ends its door stream and its names; a ban or a deleted account ends
//     every door stream of the person; a banned address those OBS sends from;
//   - dead air keeps the stream marked ending until OpenRestream closed OBS, then closes the push;
//   - soon() starts once the transaction commits, and never after a rollback.

const assert = require('assert');
const http = require('http');
const crypto = require('crypto');

process.env.NODE_ENV = 'test';
process.env.LIVE_RTMP_DOOR = '1';
process.env.OV_OAUTH_CLIENT_ID = 'live';
process.env.OV_OAUTH_CLIENT_SECRET = 'door-end-test-secret';
delete process.env.OPENRE_URL;
const logs = [];
const quiet = console.log;
console.log = (...a) => logs.push(a.join(' '));
console.warn = (...a) => logs.push(a.join(' '));
console.error = (...a) => logs.push(a.join(' '));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// The stand-in: Network's token endpoint and OpenRestream's end route on one loopback server.
const seen = { tokens: [], ends: [] };
const standIn = { delayMs: 0, status: 200 };
const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', async () => {
        if (req.method === 'POST' && req.url === '/oauth/token') {
            seen.tokens.push(Object.fromEntries(new URLSearchParams(body)));
            res.writeHead(200, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ access_token: 'tok_live_door_end', token_type: 'Bearer', expires_in: 300, scope: 'openre.session.end' }));
        }
        const m = /^\/internal\/rtmp-door\/([^/]+)\/end$/.exec(req.url);
        if (req.method === 'POST' && m) {
            seen.ends.push({ ref: decodeURIComponent(m[1]), auth: req.headers.authorization, at: Date.now() });
            if (standIn.delayMs) await sleep(standIn.delayMs);
            if (res.destroyed) return undefined;
            res.writeHead(standIn.status, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ ended: standIn.status === 200 ? 1 : 0 }));
        }
        res.writeHead(404);
        return res.end();
    });
});

(async () => {
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    process.env.OV_NETWORK_INTERNAL_URL = base;
    process.env.LIVE_RTMP_DOOR_OPENRE_URL = base;

    const db = require('../server/db/database');
    await db.initDb();
    const door = require('../server/streaming/rtmp-door');
    try {
        const SLOT_KEY = 'doorend' + crypto.randomBytes(8).toString('hex');
        const ACCOUNT_KEY = 'acctend' + crypto.randomBytes(8).toString('hex');
        const uid = Number((await db.createUser({ username: 'doorend', display_name: 'Door End', stream_key: ACCOUNT_KEY })).lastInsertRowid);
        const slotId = Number((await db.createManagedStream({ user_id: uid, slug: 'doorend', title: 'Door end', protocol: 'rtmp', stream_key: SLOT_KEY })).lastInsertRowid);
        const OBS = '203.0.113.40';
        const SLOT_REF = `live:managed_stream:${slotId}`;
        const USER_REF = `live:user:${uid}`;
        const nameOf = (answer) => /\/live\/([A-Za-z0-9_-]+)$/.exec(answer.body.live_url)[1];
        const given = async (key, streamId) => {
            const yes = await door.ask({ key, address: OBS });
            assert.strictEqual(yes.status, 200, JSON.stringify(yes.body));
            const name = nameOf(yes);
            await door.carry(door.take(name, '127.0.0.1'), streamId);
            return name;
        };
        const kept = async (name) => !!(await db.get('SELECT 1 AS x FROM rtmp_door_names WHERE name_hash = ?',
            [crypto.createHash('sha256').update(name).digest('hex')]));

        // ── End now: the stream the name carried ─────────
        const slotName = await given(SLOT_KEY, 4242);
        assert.deepStrictEqual(await door.endStream({ id: 4242 }, 'ended'), ['ended']);
        assert.deepStrictEqual(seen.ends.map((e) => [e.ref, e.auth]), [[SLOT_REF, 'Bearer tok_live_door_end']], "the slot's stream_ref, Live's token");
        assert.strictEqual(seen.tokens.length, 1);
        assert.deepStrictEqual({ ...seen.tokens[0], client_secret: undefined }, { grant_type: 'client_credentials', client_id: 'live',
            client_secret: undefined, audience: 'openvibe.openre', scope: 'openre.session.end' }, 'the token asks for openre.session.end');
        assert.ok(door.take(slotName, '127.0.0.1'), 'an end keeps the name: it is good 15 minutes after its stream');

        assert.deepStrictEqual(await door.endStream({ id: 999 }, 'ended'), [], 'a stream that did not come through the door');
        assert.strictEqual(seen.ends.length, 1, 'nothing is asked for it');

        standIn.status = 404;
        assert.deepStrictEqual(await door.endStream({ id: 4242 }), ['none'], '404: not in the door');
        standIn.status = 200;

        process.env.LIVE_RTMP_DOOR = '';
        assert.deepStrictEqual(await door.endStream({ id: 4242 }), ['off'], 'the switch off');
        process.env.LIVE_RTMP_DOOR = '1';
        assert.strictEqual(seen.ends.length, 2, 'the switch off calls nothing');

        // ── At most 2 s, and never a throw ─────────
        standIn.delayMs = 6000;
        let t0 = Date.now();
        assert.deepStrictEqual(await door.endStream({ id: 4242 }), ['failed'], 'no answer is given up on');
        const waited = Date.now() - t0;
        assert.ok(waited >= 1900 && waited < 2600, `waited ${waited} ms`);
        standIn.delayMs = 0;
        process.env.LIVE_RTMP_DOOR_OPENRE_URL = 'http://127.0.0.1:9';   // nothing listens
        assert.deepStrictEqual(await door.endStream({ id: 4242 }), ['failed'], 'OpenRestream away');
        process.env.LIVE_RTMP_DOOR_OPENRE_URL = base;

        // ── Two ends at once: one request ─────────
        standIn.delayMs = 200;
        let before = seen.ends.length;
        assert.deepStrictEqual(await Promise.all([door.endRef(SLOT_REF, 'a'), door.endRef(SLOT_REF, 'b')]), ['ended', 'ended']);
        assert.strictEqual(seen.ends.length - before, 1);
        standIn.delayMs = 0;

        // ── A renewed key ─────────
        const accountName = await given(ACCOUNT_KEY, 4343);
        before = seen.ends.length;
        assert.deepStrictEqual(await door.renewed({ userId: uid }), ['ended']);
        assert.deepStrictEqual(seen.ends.slice(before).map((e) => e.ref), [USER_REF], "the account key's stream_ref");
        assert.strictEqual(door.take(accountName, '127.0.0.1'), null, 'the old key has no name any more');
        assert.strictEqual(await kept(accountName), false, 'nor in the database');
        assert.ok(door.take(slotName, '127.0.0.1'), "the slot's name is another key's");
        before = seen.ends.length;
        assert.deepStrictEqual(await door.renewed({ slotId }), ['ended']);
        assert.deepStrictEqual(seen.ends.slice(before).map((e) => e.ref), [SLOT_REF]);
        assert.strictEqual(door.take(slotName, '127.0.0.1'), null);
        assert.strictEqual(await kept(slotName), false);
        assert.deepStrictEqual(await door.renewed({ slotId }), [], 'renewed again: nothing left to end');

        // ── A ban, a deleted account, a banned address ─────────
        const a = await given(SLOT_KEY, 5001);
        const b = await given(ACCOUNT_KEY, 5002);
        before = seen.ends.length;
        assert.deepStrictEqual(await door.endForAddress('::ffff:' + OBS), ['ended', 'ended'], 'every door stream from that address');
        assert.deepStrictEqual(seen.ends.slice(before).map((e) => e.ref).sort(), [SLOT_REF, USER_REF].sort());
        assert.deepStrictEqual(await door.endForAddress('198.51.100.1'), []);
        before = seen.ends.length;
        assert.deepStrictEqual(await door.endForUser(uid, 'ban'), ['ended', 'ended'], 'every door stream of the person');
        assert.deepStrictEqual(seen.ends.slice(before).map((e) => e.ref).sort(), [SLOT_REF, USER_REF].sort());
        assert.ok(!door.take(a, '127.0.0.1') && !door.take(b, '127.0.0.1'), 'and their names are gone');

        // ── Dead air: marked ending until OpenRestream closed OBS ─────────
        const rtmp = require('../server/streaming/rtmp-server');
        const stopped = [];
        rtmp.nms = { getSession: (id) => ({ stop: () => stopped.push({ id, at: Date.now() }) }) };
        const entry = door.take(await given(SLOT_KEY, 6001), '127.0.0.1');
        rtmp.activeStreams.set(SLOT_KEY, { streamId: 6001, userId: uid, sessionId: 'door-session', door: entry });
        standIn.delayMs = 300;
        before = seen.ends.length;
        const ending = rtmp.beginEnding(6001);
        const closing = ending.close();
        assert.ok(rtmp.endingStreams.has(6001) && stopped.length === 0, 'not closed before OpenRestream was asked');
        await closing;
        assert.deepStrictEqual(seen.ends.slice(before).map((e) => e.ref), [SLOT_REF]);
        assert.deepStrictEqual(stopped.map((s) => s.id), ['door-session'], 'then the push is closed');
        assert.ok(stopped[0].at >= seen.ends[seen.ends.length - 1].at + 250, 'after the answer');
        assert.ok(!rtmp.endingStreams.has(6001), 'and unmarked');
        // Not through the door: closed at once, nothing asked.
        rtmp.activeStreams.set('plainobs1234', { streamId: 6002, userId: uid, sessionId: 'plain-session' });
        before = seen.ends.length;
        assert.strictEqual(rtmp.beginEnding(6002).close(), undefined);
        assert.deepStrictEqual(stopped.map((s) => s.id), ['door-session', 'plain-session']);
        assert.strictEqual(seen.ends.length, before);
        rtmp.activeStreams.clear();
        standIn.delayMs = 0;

        // ── soon(): after the commit, never after a rollback ─────────
        const n7001 = await given(SLOT_KEY, 7001);
        before = seen.ends.length;
        await db.tx(async () => {
            door.soon((d) => d.endStream({ id: 7001 }));
            await sleep(100);
            assert.strictEqual(seen.ends.length, before, 'not while the transaction is open');
        });
        for (let i = 0; i < 40 && seen.ends.length === before; i++) await sleep(25);
        assert.strictEqual(seen.ends.length - before, 1, 'once it committed');
        before = seen.ends.length;
        await db.tx(async () => {
            door.soon((d) => d.endForUser(uid));
            throw new Error('rolled back');
        }).catch(() => {});
        await sleep(300);
        assert.strictEqual(seen.ends.length, before, 'a rollback ends nothing');
        assert.ok(door.take(n7001, '127.0.0.1'), 'and forgets no name');
        door.soon(() => { throw new Error('a throw in soon() stays there'); });
        await sleep(50);

        assert.ok(!logs.some((l) => l.includes(SLOT_KEY) || l.includes(ACCOUNT_KEY) || l.includes(slotName)), 'no key or name in a log');
        console.log = quiet;
        console.log('rtmp-door-end: ok');
    } finally {
        server.closeAllConnections?.();
        server.close();
    }
    process.exit(0);
})().catch((e) => { console.log = quiet; console.log(logs.slice(-40).join('\n')); console.error = quiet; quiet(e); process.exit(1); });
