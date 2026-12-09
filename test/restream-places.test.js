'use strict';
/**
 * Restream places by the order people first restream (the owner's decision of 2026-12-07; migrations/0048,
 * server/streaming/restream-places.js): every destination free for the first 10, then 5, 3 and 2; the rank is taken
 * when a person adds their first destination, never by looking; a slot past its places is refused with the reason;
 * what a slot had on launch day is kept until 2027-03-08.
 *
 *   node test/restream-places.test.js
 */
process.env.NODE_ENV = 'test';
const assert = require('assert');
const http = require('http');
const quiet = console.log;
console.log = () => {};
console.warn = () => {};

const db = require('../server/db/database');
const auth = require('../server/auth/auth');
const signIn = async (req) => {
    const id = Number(req.headers['x-test-user'] || 0);
    const u = id ? await db.getUserById(id) : null;
    if (u) { req.user = u; req.authSource = 'network'; }
    return u;
};
auth.requireAuth = async (req, res, next) => ((await signIn(req)) ? next() : res.status(401).json({ error: 'Authentication required' }));
auth.optionalAuth = async (req, res, next) => { await signIn(req); next(); };
const places = require('../server/streaming/restream-places');

let server;
(async () => {
    await db.initDb();
    const raw = db.getDb();
    const users = [];
    for (const id of [501, 502, 503]) {
        await raw.prepare(`INSERT INTO users (id, username, display_name, email, password_hash, role) OVERRIDING SYSTEM VALUE VALUES (?, ?, ?, ?, 'x', 'streamer')`).run(id, `rs${id}`, `rs${id}`, `rs${id}@x`);
        await db.ensureChannel(id);
        users.push(id);
    }
    const slotOf = async (userId) => {
        const chan = await db.getChannelByUserId(userId);
        return Number((await db.createManagedStream({ user_id: userId, channel_id: chan.id, slug: `s${userId}`, title: 't', stream_key: `key-rs-${userId}` })).lastInsertRowid);
    };

    const express = require('express');
    const app = express();
    app.use(express.json());
    app.use('/api/restream', require('../server/streaming/restream-routes'));
    server = http.createServer(app).listen(0);
    const call = (method, p, user, body) => new Promise((resolve, reject) => {
        const data = body ? JSON.stringify(body) : null;
        const req = http.request({ port: server.address().port, path: p, method, headers: { 'content-type': 'application/json', 'x-test-user': String(user) } }, (res) => {
            let text = '';
            res.on('data', (c) => { text += c; });
            res.on('end', () => { let json = null; try { json = JSON.parse(text); } catch { /* */ } resolve({ status: res.statusCode, json }); });
        });
        req.on('error', reject);
        if (data) req.write(data);
        req.end();
    });
    const add = (user, slot, n) => call('POST', '/api/restream/destinations', user, { platform: 'custom', name: `d${n}`, server_url: 'rtmp://ingest.example/live', stream_key: `sk-${user}-${n}`, managed_stream_id: slot });

    // The tiers.
    assert.deepStrictEqual([1, 10, 11, 110, 111, 610, 611, 5000].map(places.placesForRank), [0, 0, 5, 5, 3, 3, 2, 2]);

    // Looking never takes a rank.
    const taken = Number((await db.get('SELECT COALESCE(MAX(rank), 0) AS n FROM restream_places')).n);
    let r = await call('GET', '/api/restream/places', users[0]);
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.json.preview, true);
    assert.strictEqual(r.json.rank, taken + 1);
    assert.match(r.json.text, /^Restream now and you are the \d+(st|nd|rd|th):/);
    assert.strictEqual(Number((await db.get('SELECT COUNT(*) AS n FROM restream_places WHERE user_id = ?', [users[0]])).n), 0, 'no row from looking');

    // The first destination takes the rank; an early rank sends to every destination (up to Live's 10 a slot).
    const slotA = await slotOf(users[0]);
    r = await add(users[0], slotA, 1);
    assert.ok(r.status < 300, JSON.stringify(r.json));
    r = await call('GET', '/api/restream/places', users[0]);
    assert.strictEqual(r.json.rank, taken + 1);
    assert.ok(!r.json.preview);
    if (taken + 1 <= 10) {
        assert.strictEqual(r.json.free_for_all, true);
        assert.match(r.json.text, /every destination is free/);
    }

    // A late rank (pushed past 610 here) has two places: the third is refused with the reason, and nothing is stored.
    await db.run('INSERT INTO restream_places (user_id, rank, places) VALUES (?, ?, ?)', [999001, 2000, 2]);
    const slotB = await slotOf(users[1]);
    assert.ok((await add(users[1], slotB, 1)).status < 300);
    assert.ok((await add(users[1], slotB, 2)).status < 300);
    r = await add(users[1], slotB, 3);
    assert.strictEqual(r.status, 402, 'the third place is past this rank\'s two');
    assert.strictEqual(r.json.code, 'restream.places');
    assert.match(r.json.error, /person to restream: 2 places free\. This stream already sends to 2\./);
    assert.match(r.json.error, /\$5 a month/);
    assert.strictEqual(Number((await db.get('SELECT COUNT(*) AS n FROM restream_destinations WHERE user_id = ?', [users[1]])).n), 2);

    // Launch-day grace: a slot that had 4 keeps 4 until the date, then the rank's places apply.
    await db.run('INSERT INTO restream_places (user_id, rank, places, grace_count, grace_until) VALUES (?, ?, ?, ?, ?)', [users[2], 3000, 2, 4, '2027-03-08T00:00:00.000Z']);
    const row = await db.get('SELECT * FROM restream_places WHERE user_id = ?', [users[2]]);
    assert.strictEqual(places.limitOf(row, Date.parse('2026-12-09T00:00:00Z')), 4, 'kept until the date');
    assert.strictEqual(places.limitOf(row, Date.parse('2027-03-09T00:00:00Z')), 2, 'then the rank\'s places');
    assert.match(places.say(await places.allowanceOf(users[2], Date.parse('2026-12-09T00:00:00Z'))), /You keep the 4 you had until 2027-03-08\./);

    // A membership (12-08): Plus gives 5 places past a late rank's 2; the real client has the call it uses.
    const client = require('../server/monetization/billing-client');
    assert.strictEqual(typeof client.api.entitlements, 'function', 'billing-client.api.entitlements exists');
    const identity = require('../server/auth/identity-sync');
    const realEnt = client.api.entitlements, realSubj = identity.subjectOf;
    client.api.entitlements = async () => ({ entitlements: [{ kind: 'membership', scope: 'plus', active: true }] });
    identity.subjectOf = async () => 'usr_01JAB2C3D4E5F6G7H8J9K0MEMB';
    places._memberCache.clear();
    const member = await places.allowanceOf(users[1]);
    assert.strictEqual(member.membership, 'plus');
    assert.strictEqual(member.limit, 5, 'a Plus member sends to 5 places');
    assert.match(places.say(member), /^Plus member: 5 places\./);
    assert.ok((await add(users[1], slotB, 3)).status < 300, 'the third place is now allowed');
    client.api.entitlements = realEnt; identity.subjectOf = realSubj; places._memberCache.clear();

    // The Go live page says it, above the destinations (text only, never markup).
    const ws = require('fs').readFileSync(require('path').join(__dirname, '..', 'public', 'js', 'broadcast-workspace.js'), 'utf8');
    assert.ok(ws.includes("api('/restream/places')"), 'the page reads the places');
    assert.ok(/function _wsShowRestreamPlaces[\s\S]{0,400}line\.textContent = p\.text;/.test(ws), 'and shows the sentence as text');

    server.close();
    quiet('restream-places: all checks passed');
    process.exit(0);
})().catch((err) => {
    console.error = quiet;
    quiet(err);
    try { server && server.close(); } catch { /* */ }
    process.exit(1);
});
