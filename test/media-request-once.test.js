/**
 * A media request is charged, played or refunded exactly once.
 *
 *  - A failure report (POST /api/media/queue/:id/fail, the stream-link failure path) fails and refunds a request only
 *    while it is queued or playing. A late report for one that played, was skipped or was removed keeps its status
 *    and gives nothing back. The channel owner can still fail a playing request, and the viewer gets their coins back.
 *  - Refund gives back only a charge that landed: an OpenCoins request the reconciler found never charged, one whose
 *    charge is still unanswered, and a channel-points request with no spend on record credit nothing. A request that
 *    was charged and skipped still refunds once, for the channel owner and for a channel mod.
 *
 *   npm test -- media-request-once   (its own migrated test database)
 */
'use strict';
const assert = require('assert');
const http = require('http');

process.env.NODE_ENV = 'test';
process.env.LIVE_DRILL = '1';
const quiet = console.log;
console.log = () => {};
console.warn = () => {};

const db = require('../server/db/database');
const auth = require('../server/auth/auth');
const principal = require('../server/net/network-principal');

// The fake OpenVibe.Network wallet: one effect per idempotency key.
const net = { balance: 100, keys: new Set(), calls: [] };
principal.headersFor = async () => ({ Authorization: 'Bearer test-service-token' });
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, opts = {}) => {
    if (!String(url).includes('/internal/coins/')) return realFetch(url, opts);
    const body = JSON.parse(opts.body || '{}');
    net.calls.push({ url: String(url), key: body.idempotency_key, amount: body.amount });
    const answer = (status, json) => new Response(JSON.stringify(json), { status, headers: { 'content-type': 'application/json' } });
    if (net.keys.has(body.idempotency_key)) return answer(200, { balance: net.balance, replayed: true });
    if (String(url).endsWith('/debit')) {
        if (net.balance < body.amount) return answer(409, { error: 'insufficient_funds' });
        net.balance -= body.amount;
    } else {
        net.balance += body.amount;
    }
    net.keys.add(body.idempotency_key);
    return answer(200, { balance: net.balance });
};

(async () => {
    assert.ok(globalThis.__ovLiveTestDb, 'use the isolated Live test database (npm test -- media-request-once)');
    await db.initDb();
    const raw = db.getDb();
    auth.requireAuth = (req, res, next) => {
        const id = Number(req.headers['x-test-user'] || 0);
        (id ? db.getUserById(id) : Promise.resolve(null)).then((u) => {
            if (!u) return res.status(401).json({ error: 'Authentication required' });
            req.user = u;
            next();
        }).catch(next);
    };

    await raw.prepare(`INSERT INTO users (id, username, display_name, email, password_hash, role) OVERRIDING SYSTEM VALUE VALUES
        (2, 'viewer', 'viewer', 'viewer@x', 'x', 'user'), (3, 'streamer', 'streamer', 'streamer@x', 'x', 'streamer'),
        (4, 'helper', 'helper', 'helper@x', 'x', 'user')`).run();
    await raw.prepare("INSERT INTO linked_accounts (user_id, service, service_user_id) VALUES (2, 'network', '202')").run();
    await db.ensureChannel(3);

    const mq = require('../server/media/media-queue');
    mq.broadcastQueueUpdate = () => {};
    mq.broadcastNowPlaying = () => {};
    mq.extractStreamUrlForRequest = async () => null;
    // helper (4) is a mod of the streamer's channel (Chat owns the mod list; this stands in for its answer).
    const channelId = (await db.getChannelByUserId(3)).id;
    const permissions = require('../server/auth/permissions');
    permissions.canModerateChannel = async (user, id) => !!user && Number(id) === Number(channelId) && user.id === 4;

    let n = 0;
    // A request whose OpenCoins charge landed (keyed by its id), as addRequest leaves it.
    const paidRequest = async (cost = 10, fields = {}) => {
        n++;
        const id = Number((await db.createMediaRequest({ streamer_id: 3, user_id: 2, username: 'viewer', input: `clip ${n}`, canonical_url: `https://media.example/once-${n}.mp4`,
            provider: 'video', title: `clip ${n}`, cost, queue_position: n, currency: 'opencoins', status: 'pending', ...fields })).lastInsertRowid);
        assert.ok(id > 0);
        net.keys.add(`live:media_req:${id}`);
        net.balance -= cost;
        return id;
    };
    const row = async (id) => db.getMediaRequestById(id);
    const settle = () => new Promise((resolve) => setTimeout(resolve, 50));   // the auto-refund runs after the answer

    const express = require('express');
    const app = express();
    app.use(express.json());
    app.use('/api/media', require('../server/media/routes'));
    const server = http.createServer(app).listen(0, '127.0.0.1');
    await new Promise((resolve) => server.once('listening', resolve));
    const post = (path, user, body = {}) => new Promise((resolve, reject) => {
        const req = http.request({ host: '127.0.0.1', port: server.address().port, path, method: 'POST',
            headers: { 'content-type': 'application/json', 'x-test-user': String(user) } }, (res) => {
            let text = '';
            res.on('data', (c) => { text += c; });
            res.on('end', () => { let json = null; try { json = JSON.parse(text); } catch { /* not json */ } resolve({ status: res.statusCode, json }); });
        });
        req.on('error', reject);
        req.end(JSON.stringify(body));
    });

    try {
        // ── A late failure report for a request that played: it stays played, nothing is refunded ──
        const played = await paidRequest(10);
        assert.strictEqual((await mq.startNext(3)).id, played);
        await mq.advance(3);
        assert.strictEqual((await row(played)).status, 'played');
        const endedAt = (await row(played)).ended_at;
        const before = net.balance;
        let r = await post(`/api/media/queue/${played}/fail`, 3, { error: 'late player error' });
        assert.strictEqual(r.status, 200, JSON.stringify(r.json));
        await settle();
        assert.strictEqual(r.json.request.status, 'played', 'the answer shows it as it is');
        assert.strictEqual((await row(played)).status, 'played', 'a played request keeps its label');
        assert.strictEqual((await row(played)).ended_at, endedAt, 'and its end time');
        assert.strictEqual((await row(played)).last_error, null);
        assert.strictEqual(Number((await row(played)).refunded), 0);
        assert.strictEqual(net.balance, before, 'and nothing is credited');

        // A skipped one, and one removed from the queue, the same (the stream-link failure path too).
        const skipped = await paidRequest(10);
        await mq.startNext(3);
        await mq.skip(3, skipped);
        const removed = await paidRequest(10);
        await mq.skip(3, removed);
        assert.deepStrictEqual([(await row(skipped)).status, (await row(removed)).status], ['skipped', 'removed']);
        const kept = net.balance;
        await mq.failRequest(skipped, 'late');
        await mq._failIfTerminal(removed, 'Video unavailable');
        await mq.failRequest(removed, 'late');
        await settle();
        assert.deepStrictEqual([(await row(skipped)).status, (await row(removed)).status], ['skipped', 'removed'], 'they keep their labels');
        assert.strictEqual(net.balance, kept, 'a late report refunds neither');

        // ── The owner fails a playing request: it is failed and the viewer gets the coins back, once ──
        const playing = await paidRequest(10);
        assert.strictEqual((await mq.startNext(3)).id, playing);
        const owed = net.balance;
        r = await post(`/api/media/queue/${playing}/fail`, 3, { error: 'player error' });
        assert.strictEqual(r.status, 200, JSON.stringify(r.json));
        await settle();
        assert.strictEqual((await row(playing)).status, 'failed');
        assert.strictEqual(Number((await row(playing)).refunded), 1);
        assert.strictEqual(net.balance, owed + 10, 'refunded');
        await post(`/api/media/queue/${playing}/fail`, 3, { error: 'again' });
        await settle();
        assert.strictEqual(net.balance, owed + 10, 'a second report gives nothing more');

        // A queued request that cannot play is failed and refunded by the stream-link path.
        const dead = await paidRequest(10);
        const owed2 = net.balance;
        assert.strictEqual(await mq._failIfTerminal(dead, 'ERROR: Video unavailable'), true);
        await settle();
        assert.strictEqual((await row(dead)).status, 'failed');
        assert.strictEqual(net.balance, owed2 + 10);

        // ── The reconciler finds a charge that never landed: a later Refund credits nothing ──
        n++;
        const never = Number((await db.createMediaRequest({ streamer_id: 3, user_id: 2, username: 'viewer', input: 'never', canonical_url: 'https://media.example/never.mp4',
            provider: 'video', title: 'never', cost: 1000, queue_position: 0, currency: 'opencoins', status: 'failed', charge_state: 'unknown' })).lastInsertRowid);
        const held = net.balance;   // below 1000: the re-charge is refused (409), so nothing was ever taken
        assert.ok(held < 1000);
        assert.strictEqual(await mq.reconcileCharges({ olderThanMs: -60_000 }), 1);
        assert.strictEqual((await row(never)).status, 'failed');
        assert.strictEqual(Number((await row(never)).refunded), 0);
        assert.strictEqual(net.balance, held);
        r = await post(`/api/media/queue/${never}/refund`, 3);
        assert.strictEqual(r.status, 200, JSON.stringify(r.json));
        assert.strictEqual(r.json.refunded, 0, 'nothing was taken, so nothing comes back');
        assert.strictEqual(net.balance, held, 'no coins are credited');
        assert.ok(!net.calls.some((c) => c.key === `live:media_refund:${never}`), 'the wallet is not asked to credit');
        assert.strictEqual(await mq.reconcileCharges({ olderThanMs: -60_000 }), 0, 'and the reconciler leaves it settled');

        // A charge still unanswered is the reconciler's to settle, not Refund's.
        const pendingCharge = Number((await db.createMediaRequest({ streamer_id: 3, user_id: 2, username: 'viewer', input: 'unknown', canonical_url: 'https://media.example/unknown.mp4',
            provider: 'video', title: 'unknown', cost: 5, queue_position: 0, currency: 'opencoins', status: 'failed', charge_state: 'unknown' })).lastInsertRowid);
        assert.strictEqual(await mq.refund(pendingCharge), 0);
        assert.ok(!net.calls.some((c) => c.key === `live:media_refund:${pendingCharge}`));

        // Channel points with no spend on record: nothing comes back.
        const points = Number((await db.createMediaRequest({ streamer_id: 3, user_id: 2, username: 'viewer', input: 'pts', canonical_url: 'https://media.example/pts.mp4',
            provider: 'video', title: 'pts', cost: 25, queue_position: 0, currency: 'points', status: 'failed', charge_state: 'unknown' })).lastInsertRowid);
        const pts = await db.getChannelPoints(2, 3);
        assert.strictEqual(await mq.refund(points), 0);
        assert.strictEqual(await db.getChannelPoints(2, 3), pts, 'no points are added');
        // Once the spend is on record (it did land), the refund gives it back.
        await db.addChannelPoints(2, 3, 25, 'test:seed-points', 'seed');
        assert.strictEqual(await db.deductChannelPoints(2, 3, 25, `live:media_req:${points}`, 'spend'), true);
        assert.strictEqual(await mq.refund(points), 25);
        assert.strictEqual(await db.getChannelPoints(2, 3), pts + 25);

        // ── A charged request that was skipped still refunds once: the owner, then a mod on another ──
        const charged = await paidRequest(10);
        await mq.startNext(3);
        await mq.skip(3, charged);
        const owed3 = net.balance;
        r = await post(`/api/media/queue/${charged}/refund`, 3);
        assert.strictEqual(r.json.refunded, 10, 'the channel owner refunds it');
        assert.strictEqual(net.balance, owed3 + 10);
        r = await post(`/api/media/queue/${charged}/refund`, 3);
        assert.strictEqual(r.json.refunded, 0, 'once');
        const forMod = await paidRequest(10);
        const owed4 = net.balance;
        r = await post(`/api/media/queue/${forMod}/refund`, 4);
        assert.strictEqual(r.status, 200, JSON.stringify(r.json));
        assert.strictEqual(r.json.refunded, 10, 'a channel mod refunds it');
        assert.strictEqual(net.balance, owed4 + 10);
        assert.strictEqual((await post(`/api/media/queue/${forMod}/fail`, 2)).status, 403, 'the viewer cannot report failures on the channel');

        // ── A debit that landed but got no answer, and the viewer unlinked before the reconciler ran ──
        // No wallet to ask is not "never charged": the row waits, and is refunded once the account is linked again.
        const lost = Number((await db.createMediaRequest({ streamer_id: 3, user_id: 2, username: 'viewer', input: 'lost', canonical_url: 'https://media.example/lost.mp4',
            provider: 'video', title: 'lost', cost: 10, queue_position: 0, currency: 'opencoins', status: 'failed', charge_state: 'unknown' })).lastInsertRowid);
        net.keys.add(`live:media_req:${lost}`);
        net.balance -= 10;
        const taken = net.balance;
        await raw.prepare("DELETE FROM linked_accounts WHERE user_id = 2 AND service = 'network'").run();
        await mq.reconcileCharges({ olderThanMs: -60_000 });
        assert.strictEqual((await row(lost)).charge_state, 'unknown', 'an unlinked wallet leaves the charge unsettled');
        assert.strictEqual(Number((await row(lost)).refunded), 0);
        await raw.prepare("INSERT INTO linked_accounts (user_id, service, service_user_id) VALUES (2, 'network', '202')").run();
        await mq.reconcileCharges({ olderThanMs: -60_000 });
        assert.deepStrictEqual([(await row(lost)).charge_state, Number((await row(lost)).refunded)], [null, 1], 'settled once the wallet answers');
        assert.strictEqual(net.balance, taken + 10, 'the coins taken come back (the other unanswered charge, charged and refunded, nets to nothing)');

        // ── Rows a release before 'never_charged' settled: charge_state NULL, refunded 0 ──
        // An OpenCoins charge that release found never taken carries its "could not be confirmed" error: Refund gives nothing.
        const oldNever = Number((await db.createMediaRequest({ streamer_id: 3, user_id: 2, username: 'viewer', input: 'old never', canonical_url: 'https://media.example/old-never.mp4',
            provider: 'video', title: 'old never', cost: 10, queue_position: 0, currency: 'opencoins', status: 'failed', charge_state: null })).lastInsertRowid);
        await db.updateMediaRequest(oldNever, { last_error: 'The OpenCoins charge could not be confirmed' });
        const flat = net.balance;
        r = await post(`/api/media/queue/${oldNever}/refund`, 3);
        assert.strictEqual(r.json.refunded, 0, 'a charge the old reconciler found never taken is not refunded');
        assert.strictEqual(net.balance, flat);
        assert.ok(!net.calls.some((c) => c.key === `live:media_refund:${oldNever}`));
        // A channel-points request paid before the keyed points log (09-23) has no log row, and was paid: it refunds.
        const oldPoints = Number((await db.createMediaRequest({ streamer_id: 3, user_id: 2, username: 'viewer', input: 'old pts', canonical_url: 'https://media.example/old-pts.mp4',
            provider: 'video', title: 'old pts', cost: 25, queue_position: 0, currency: 'points', status: 'skipped', charge_state: null })).lastInsertRowid);
        const pts2 = await db.getChannelPoints(2, 3);
        assert.strictEqual(await mq.refund(oldPoints), 25, 'an old paid points request still refunds');
        assert.strictEqual(await db.getChannelPoints(2, 3), pts2 + 25);
        assert.strictEqual(await mq.refund(oldPoints), 0, 'once');
    } finally {
        server.close();
    }
    quiet('media-request-once: ok');
    process.exit(0);
})().catch((err) => {
    quiet(err);
    process.exit(1);
});
