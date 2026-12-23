'use strict';
/**
 * Restream places by the order people first restream (the owner's decision of 2026-12-07; migrations/0048,
 * server/streaming/restream-places.js): every destination free for the first 10, then 5, 3 and 2; the rank is taken
 * when a person adds their first destination, never by looking; a slot past its places is refused with the reason;
 * what a slot had on launch day is kept until 2027-03-08. Places bought through Billing (its restream places plan)
 * count in the limit; the 402 and Go live show Billing's quote with a button that buys exactly that offer.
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
    const call = (method, p, user, body, extra = {}) => new Promise((resolve, reject) => {
        const data = body ? JSON.stringify(body) : null;
        const req = http.request({ port: server.address().port, path: p, method, headers: { 'content-type': 'application/json', 'x-test-user': String(user), ...extra } }, (res) => {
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
    assert.doesNotMatch(r.json.error, /coming/, 'no "coming": the offer is Billing\'s');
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

    // Places bought through Billing (kind 'restream_places', scope = the places) count in the limit and say so.
    const real = { request: client.request, quote: client.api.restreamPlaces, rates: client.api.rates };
    assert.strictEqual(typeof client.api.restreamPlaces, 'function', 'billing-client.api.restreamPlaces exists');
    const SUBJ = 'usr_01JAB2C3D4E5F6G7H8J9K0PXCS';
    identity.subjectOf = async () => SUBJ;
    client._reset();
    client.api.rates = async () => ({ vibes_scale: 2 });
    require('../server/monetization/vibes-scale')._state.at = 0;
    let held = [];
    client.api.entitlements = async () => ({ entitlements: held });
    held = [{ kind: 'restream_places', scope: '10', active: true, expires_at: '2027-01-21T00:00:00.000Z' }];
    places._memberCache.clear();
    const paid = await places.allowanceOf(users[1]);
    assert.strictEqual(paid.limit, 10, 'bought places raise the limit');
    assert.strictEqual(paid.bought_places, 10);
    assert.match(places.say(paid), /^You bought every destination until 2027-01-21\. You were the/);

    // Not bought: the 402 carries Billing's quote (its price, never Live's) and the offer to send back.
    const OFFER = { places: 10, price_cents: 500, cost_bits: 500, per: 'month' };
    let quote = { available: true, places: 10, offer: OFFER, plan: null };
    client.api.restreamPlaces = async (subject) => { assert.strictEqual(subject, SUBJ); return quote; };
    held = [];
    places._memberCache.clear();
    r = await add(users[1], slotB, 4);
    assert.strictEqual(r.status, 402);
    assert.match(r.json.error, /This stream already sends to 3\. Get every destination for 5\.00 Vibes a month\.$/);
    assert.deepStrictEqual(r.json.places.more.offer, OFFER);
    r = await call('GET', '/api/restream/places', users[1]);
    assert.strictEqual(r.json.more.available, true);
    assert.strictEqual(r.json.more.price_text, '5.00 Vibes a month');
    quote = { available: false, reason: 'not offered yet', places: 10, plan: null };
    r = await add(users[1], slotB, 4);
    assert.match(r.json.error, /More places are not on sale yet; a membership includes 5\.$/, 'off at Billing: nothing to buy');
    assert.strictEqual(r.json.places.more.available, false);
    quote = { available: true, places: 10, offer: OFFER, plan: null };

    // Buying sends Billing exactly the offer the person saw, for that person, with the browser's key; then it counts.
    const sent = [];
    client.request = async (method, path, o) => { sent.push({ method, path, ...o }); held = [{ kind: 'restream_places', scope: '10', active: true, expires_at: '2027-01-21T00:00:00.000Z' }]; return { plan: { places: 10, active: true } }; };
    r = await call('POST', '/api/restream/places/buy', users[1], { offer: { ...OFFER, cost_bits: '1' } });
    assert.strictEqual(r.status, 400, 'an offer that is not the quote\'s is refused');
    assert.strictEqual(sent.length, 0, 'and never reaches Billing');
    r = await call('POST', '/api/restream/places/buy', users[1], { offer: OFFER }, { 'idempotency-key': 'places-test-key-1' });
    assert.strictEqual(r.status, 200, JSON.stringify(r.json));
    assert.deepStrictEqual(sent.map((x) => [x.method, x.path]), [['POST', '/restream-places']]);
    assert.deepStrictEqual(sent[0].body, { subject: { type: 'user', id: SUBJ }, offer: OFFER, site: 'live' });
    assert.strictEqual(sent[0].idempotencyKey, `live:restream_places:u${users[1]}:cplaces-test-key-1`);
    assert.strictEqual(r.json.limit, 10, 'the bought places count at once');
    assert.ok((await add(users[1], slotB, 4)).status < 300, 'the fourth place is now allowed');

    // The bought plan shows when it renews, with a way to stop it.
    quote = { available: true, offer: OFFER, plan: { places: 10, active: true, auto_renew: true, period_end: '2027-01-21T00:00:00.000Z' } };
    r = await call('GET', '/api/restream/places', users[1]);
    assert.deepStrictEqual([r.json.more.can_stop, r.json.more.text], [true, 'Your places renew on 2027-01-21.']);
    r = await call('POST', '/api/restream/places/stop', users[1], {}, { 'idempotency-key': 'places-test-stop-1' });
    assert.strictEqual(r.status, 200);
    assert.deepStrictEqual([sent[1].path, sent[1].body], ['/restream-places/cancel', { subject: { type: 'user', id: SUBJ } }]);

    // The plan ran out (no plan in Billing's quote): buying is open again.
    quote = { available: true, places: 10, offer: OFFER, plan: null };
    // Not enough Vibes: 402, said plainly, nothing more.
    client.request = async () => { throw new client.BillingCallError('refused', { status: 409, code: 'billing.insufficient_funds', detail: 'insufficient' }); };
    r = await call('POST', '/api/restream/places/buy', users[1], { offer: OFFER }, { 'idempotency-key': 'places-test-key-2' });
    assert.deepStrictEqual([r.status, r.json.error], [402, 'Not enough Vibes for more places. Nothing was charged.']);

    // Billing charged, then Live could not build its summary: the purchase still answers that it went through, never
    // "nothing was charged" (a retry would only replay it).
    client.request = async (method, path, o) => { sent.push({ method, path, ...o }); return { plan: { places: 10, active: true, auto_renew: true } }; };
    const realAllowance = places.allowanceOf;
    places.allowanceOf = async () => { places.allowanceOf = realAllowance; throw new Error('database went away'); };
    r = await call('POST', '/api/restream/places/buy', users[1], { offer: OFFER }, { 'idempotency-key': 'places-test-key-3' });
    places.allowanceOf = realAllowance;
    assert.strictEqual(r.status, 200, `charged, so it went through: ${JSON.stringify(r.json)}`);
    assert.deepStrictEqual([r.json.ok, r.json.plan.places], [true, 10]);
    assert.doesNotMatch(r.json.text, /nothing was charged/i);
    // A failure Live cannot place (its journal, after Billing answered) never claims nothing was charged either.
    const actions = require('../server/monetization/billing-actions');
    const realPerform = actions.perform;
    actions.perform = async () => { throw new Error('journal update failed'); };
    r = await call('POST', '/api/restream/places/buy', users[1], { offer: OFFER }, { 'idempotency-key': 'places-test-key-4' });
    actions.perform = realPerform;
    assert.strictEqual(r.status, 500);
    assert.doesNotMatch(r.json.error, /nothing was charged/i, 'an unknown failure may have come after the charge');

    // Billing unreadable for a moment: no bought places then (the limit fails closed), but not for a whole minute after.
    places._memberCache.clear();
    const t0 = Date.now();
    client.api.entitlements = async () => { throw new client.BillingCallError('unavailable', { status: 503 }); };
    assert.strictEqual((await places.allowanceOf(users[1], t0)).limit, 2, 'unreadable: the rank\'s places');
    client.api.entitlements = async () => ({ entitlements: held });
    assert.strictEqual((await places.allowanceOf(users[1], t0 + 10_000)).limit, 10, 'Billing back: the bought places count again within seconds');

    // The places count for the subject Billing charged: a person Live has no single network link for is resolved
    // through Network for the purchase, and so for the limit.
    const SUBJ2 = 'usr_01JAB2C3D4E5F6G7H8J9K0NETW';
    const principal = require('../server/net/network-principal');
    const realHeaders = principal.serviceHeaders, realFetch = global.fetch;
    principal.serviceHeaders = async () => ({});
    global.fetch = async (url, init) => {
        if (String(url).endsWith('/internal/identity/resolve-batch')) {
            const ids = JSON.parse(init.body).ids;
            return { ok: true, json: async () => ({ results: Object.fromEntries(ids.map((id) => [id, { subject: { type: 'user', id: SUBJ2 } }])) }) };
        }
        return await realFetch(url, init);
    };
    identity.subjectOf = async () => null;
    client._reset(); places._memberCache.clear();
    client.api.entitlements = async (s) => ({ entitlements: s === SUBJ2 ? [{ kind: 'restream_places', scope: '10', active: true, expires_at: '2027-01-21T00:00:00.000Z' }] : [] });
    client.api.restreamPlaces = async () => quote;
    sent.length = 0;
    r = await call('POST', '/api/restream/places/buy', users[1], { offer: OFFER }, { 'idempotency-key': 'places-test-key-5' });
    assert.strictEqual(sent[0].body.subject.id, SUBJ2, 'Billing charged the subject Network named');
    assert.strictEqual(r.json.limit, 10, 'and that subject\'s places count');
    assert.strictEqual((await places.allowanceOf(users[1])).bought_places, 10);
    principal.serviceHeaders = realHeaders; global.fetch = realFetch;

    // A Billing that charges like its restream places plan (ops/restream-places.js join): each new key charges once, a key
    // it has seen answers its receipt, and a purchase while a plan runs sells another month on top.
    const U4 = 504;
    await raw.prepare(`INSERT INTO users (id, username, display_name, email, password_hash, role) OVERRIDING SYSTEM VALUE VALUES (?, ?, ?, ?, 'x', 'streamer')`).run(U4, `rs${U4}`, `rs${U4}`, `rs${U4}@x`);
    await db.run('INSERT INTO restream_places (user_id, rank, places) VALUES (?, ?, ?)', [U4, 5001, 2]);
    const SUBJ4 = 'usr_01JAB2C3D4E5F6G7H8J9K0FRTH';
    identity.subjectOf = async () => SUBJ4;
    client._reset(); places._memberCache.clear();
    const bill = { charges: 0, plan: null, keys: new Map() };
    const held4 = async () => ({ entitlements: bill.plan ? [{ kind: 'restream_places', scope: '10', active: true, expires_at: bill.plan.period_end }] : [] });
    client.api.entitlements = held4;
    client.api.restreamPlaces = async () => ({ available: true, offer: OFFER, plan: bill.plan });
    const billing4 = async (method, path, o) => {
        assert.strictEqual(path, '/restream-places');
        if (bill.keys.has(o.idempotencyKey)) return bill.keys.get(o.idempotencyKey);
        bill.charges += 1;
        bill.plan = { places: 10, active: true, auto_renew: true, period_end: bill.plan ? '2027-02-20T00:00:00.000Z' : '2027-01-21T00:00:00.000Z' };
        const out = { plan: { ...bill.plan } };
        bill.keys.set(o.idempotencyKey, out);
        return out;
    };
    client.request = billing4;
    const buyAs = (key) => call('POST', '/api/restream/places/buy', U4, { offer: OFFER }, { 'idempotency-key': key });

    // A tab that still shows the offer after the person bought it elsewhere (or a second click): refused, no second month.
    r = await buyAs('places-tab-a-1');
    assert.deepStrictEqual([r.status, bill.charges], [200, 1]);
    r = await buyAs('places-tab-b-1');
    assert.deepStrictEqual([r.status, r.json.code, bill.charges], [409, 'restream_places.already_bought', 1], 'no second charge while the plan runs');
    assert.match(r.json.error, /until 2027-01-21\. Nothing was charged\.$/);
    r = await buyAs('places-tab-a-1');
    assert.deepStrictEqual([r.status, bill.charges, r.json.plan.period_end], [200, 1, '2027-01-21T00:00:00.000Z'], 'the same purchase again is its receipt');

    // Two purchases at once with two keys (two tabs): one charge, the other refused. The first charge is held until the
    // second purchase has either asked Billing whether a plan runs (it would hear "no") or is waiting for the first.
    bill.plan = null; bill.charges = 0; places._memberCache.clear();
    const realBuy = places.buy, realQuote = client.api.restreamPlaces;
    let firstTail, secondIn, secondAsked;
    const secondEntered = new Promise((res) => { secondIn = res; });
    const secondQuoted = new Promise((res) => { secondAsked = res; });
    let entries = 0, quotes = 0;
    places.buy = (...args) => {
        const out = realBuy(...args);
        entries += 1;
        if (entries === 1) firstTail = places._buying.get(U4); else secondIn();
        return out;
    };
    client.api.restreamPlaces = async (...args) => { quotes += 1; if (quotes === 2) secondAsked(); return await realQuote(...args); };
    client.request = async (method, path, o) => {
        if (bill.charges === 0) {
            await secondEntered;
            if (places._buying.get(U4) === firstTail) await secondQuoted;
        }
        return await billing4(method, path, o);
    };
    const both = await Promise.all([buyAs('places-once-a'), buyAs('places-once-b')]);
    places.buy = realBuy; client.api.restreamPlaces = realQuote; client.request = billing4;
    assert.deepStrictEqual([both.map((x) => x.status).sort(), bill.charges], [[200, 409], 1], 'two at once charge once');

    // Billing charged and its answer was lost: the paid places count at once (not after a minute of the old answer), and
    // the retry of that purchase gets its receipt, never "nothing was charged" and never a second charge.
    bill.plan = null; bill.charges = 0; places._memberCache.clear();
    assert.strictEqual((await places.allowanceOf(U4)).limit, 2, 'before: the rank\'s places, held for a minute');
    client.request = async (method, path, o) => { await billing4(method, path, o); throw new client.BillingCallError('unknown', { detail: 'timed out' }); };
    r = await buyAs('places-lost-1');
    assert.strictEqual(r.status, 504);
    assert.strictEqual((await places.allowanceOf(U4)).limit, 10, 'charged without an answer: the places count now');
    client.request = billing4;
    r = await buyAs('places-lost-1');
    assert.deepStrictEqual([r.status, bill.charges, r.json.limit], [200, 1, 10], 'the retry is the receipt');

    // A read of the places that began before a purchase and ends after it is not kept for a minute.
    bill.plan = null; bill.charges = 0; places._memberCache.clear();
    let entered, release;
    const inside = new Promise((res) => { entered = res; });
    const gate = new Promise((res) => { release = res; });
    client.api.entitlements = async () => {
        client.api.entitlements = held4;
        const before = await held4();
        entered();
        await gate;
        return before;
    };
    const early = places.allowanceOf(U4);
    await inside;
    r = await buyAs('places-race-1');
    assert.deepStrictEqual([r.status, r.json.limit], [200, 10]);
    release();
    assert.strictEqual((await early).limit, 2, 'that read saw no places');
    assert.strictEqual((await places.allowanceOf(U4)).limit, 10, 'and its old answer was not kept');

    // Billing cannot say whether a plan runs: no purchase on a guess, and it says nothing was charged.
    bill.plan = null; bill.charges = 0;
    client.api.restreamPlaces = async () => { throw new client.BillingCallError('unavailable', { status: 503, detail: 'GET /restream-places: 503' }); };
    r = await buyAs('places-unread-1');
    assert.deepStrictEqual([r.status, r.json.code, bill.charges], [503, 'billing_unavailable', 0], 'an unreadable plan is not "no plan"');
    client.api.restreamPlaces = realQuote;

    Object.assign(client, { request: real.request });
    client.api.restreamPlaces = real.quote; client.api.rates = real.rates;
    client.api.entitlements = realEnt; identity.subjectOf = realSubj; places._memberCache.clear(); client._reset();

    // The Go live page says it, above the destinations (text only, never markup).
    const ws = require('fs').readFileSync(require('path').join(__dirname, '..', 'public', 'js', 'broadcast-workspace.js'), 'utf8');
    assert.ok(ws.includes("api('/restream/places')"), 'the page reads the places');
    assert.ok(/function _wsShowRestreamPlaces[\s\S]{0,400}line\.textContent = p\.text;/.test(ws), 'and shows the sentence as text');
    assert.ok(/say\.textContent = more\.text;/.test(ws), 'Billing\'s quote as text');
    assert.ok(/async function _wsBuyRestreamPlaces[\s\S]{0,300}await _wsConfirmAction\(/.test(ws), 'buying asks first, with the price');
    assert.ok(ws.includes("'/restream/places/buy', { offer: more.offer }"), 'and sends back the offer it showed');

    server.close();
    quiet('restream-places: all checks passed');
    process.exit(0);
})().catch((err) => {
    console.error = quiet;
    quiet(err);
    try { server && server.close(); } catch { /* */ }
    process.exit(1);
});
