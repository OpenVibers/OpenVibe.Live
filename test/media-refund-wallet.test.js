/**
 * An OpenCoins media refund counts only when the wallet made it.
 *
 * The real wallet client talks to a fake OpenVibe.Network (one effect per idempotency key).
 *  - Network down, a refusal, or an account no longer linked: POST /api/media/queue/:id/refund
 *    answers refunded 0 and the row keeps refunded = 0; the auto-refund on failure does the same.
 *  - Once the wallet answers, Refund credits the coins once and marks the row; a later Refund is 0.
 *  - Two Refunds at once credit once and only one reports the amount.
 *  - The reconciler does not mark a request refunded when the refund found no linked wallet.
 *
 *   npm test -- media-refund-wallet   (its own migrated test database)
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

// The fake OpenVibe.Network wallet.
const net = { mode: 'ok', balance: 0, keys: new Set(), calls: [], delayMs: 0 };
principal.headersFor = async () => ({ Authorization: 'Bearer test-service-token' });
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, opts = {}) => {
    if (!String(url).includes('/internal/coins/')) return realFetch(url, opts);
    const body = JSON.parse(opts.body || '{}');
    net.calls.push({ url: String(url), key: body.idempotency_key, amount: body.amount });
    if (net.delayMs) await new Promise((resolve) => setTimeout(resolve, net.delayMs));
    if (net.mode === 'down') throw new Error('connect ECONNREFUSED');
    const answer = (status, json) => new Response(JSON.stringify(json), { status, headers: { 'content-type': 'application/json' } });
    if (net.mode === 'refuse') return answer(503, { error: 'wallet_unavailable' });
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
    assert.ok(globalThis.__ovLiveTestDb, 'use the isolated Live test database (npm test -- media-refund-wallet)');
    await db.initDb();
    const raw = db.getDb();
    const signIn = async (req) => {
        const id = Number(req.headers['x-test-user'] || 0);
        const u = id ? await db.getUserById(id) : null;
        if (u) req.user = u;
        return u;
    };
    auth.requireAuth = (req, res, next) => { signIn(req).then((u) => (u ? next() : res.status(401).json({ error: 'Authentication required' }))).catch(next); };

    await raw.prepare(`INSERT INTO users (id, username, display_name, email, password_hash, role) OVERRIDING SYSTEM VALUE VALUES
        (2, 'viewer', 'viewer', 'viewer@x', 'x', 'user'), (3, 'streamer', 'streamer', 'streamer@x', 'x', 'streamer')`).run();
    await raw.prepare("INSERT INTO linked_accounts (user_id, service, service_user_id) VALUES (2, 'network', '202')").run();
    await db.ensureChannel(3);

    const mq = require('../server/media/media-queue');
    mq.broadcastQueueUpdate = () => {};
    let n = 0;
    const paidRequest = async (cost = 25) => {
        n++;
        const id = Number((await db.createMediaRequest({ streamer_id: 3, user_id: 2, username: 'viewer', input: `clip ${n}`, canonical_url: `https://media.example/${n}.mp4`,
            provider: 'video', title: `clip ${n}`, cost, queue_position: n, currency: 'opencoins', status: 'pending' })).lastInsertRowid);
        assert.ok(id > 0);
        return id;
    };
    const row = async (id) => db.getMediaRequestById(id);

    const express = require('express');
    const app = express();
    app.use(express.json());
    app.use('/api/media', require('../server/media/routes'));
    const server = http.createServer(app).listen(0, '127.0.0.1');
    await new Promise((resolve) => server.once('listening', resolve));
    const refund = (id) => new Promise((resolve, reject) => {
        const req = http.request({ host: '127.0.0.1', port: server.address().port, path: `/api/media/queue/${id}/refund`, method: 'POST',
            headers: { 'content-type': 'application/json', 'x-test-user': '3' } }, (res) => {
            let text = '';
            res.on('data', (c) => { text += c; });
            res.on('end', () => { let json = null; try { json = JSON.parse(text); } catch { /* not json */ } resolve({ status: res.statusCode, json }); });
        });
        req.on('error', reject);
        req.end('{}');
    });

    try {
        // ── The wallet is down: nothing is refunded and nothing is marked ─────────────
        const a = await paidRequest(25);
        net.mode = 'down';
        let r = await refund(a);
        assert.strictEqual(r.status, 200, JSON.stringify(r.json));
        assert.strictEqual(r.json.refunded, 0, 'no coins came back, so the answer is 0');
        assert.strictEqual(Number((await row(a)).refunded), 0, 'the row stays unrefunded');
        assert.ok(net.calls.some((c) => c.key === `live:media_refund:${a}`), 'the credit was tried');

        // The wallet refuses: the same.
        net.mode = 'refuse';
        r = await refund(a);
        assert.strictEqual(r.json.refunded, 0);
        assert.strictEqual(Number((await row(a)).refunded), 0);

        // The wallet answers again: Refund credits once and marks the row.
        net.mode = 'ok';
        r = await refund(a);
        assert.strictEqual(r.json.refunded, 25, 'the coins come back');
        assert.strictEqual(Number(r.json.request.refunded), 1);
        assert.strictEqual(net.balance, 25);
        r = await refund(a);
        assert.strictEqual(r.json.refunded, 0, 'a later Refund is 0');
        assert.strictEqual(net.balance, 25, 'and credits nothing more');

        // ── The account is no longer linked (credit answers null) ─────────────────────
        const b = await paidRequest(10);
        await raw.prepare("DELETE FROM linked_accounts WHERE user_id = 2 AND service = 'network'").run();
        r = await refund(b);
        assert.strictEqual(r.json.refunded, 0, 'an unlinked wallet is not a refund');
        assert.strictEqual(Number((await row(b)).refunded), 0);
        await raw.prepare("INSERT INTO linked_accounts (user_id, service, service_user_id) VALUES (2, 'network', '202')").run();
        r = await refund(b);
        assert.strictEqual(r.json.refunded, 10);
        assert.strictEqual(net.balance, 35);

        // ── The auto-refund on a failed request, with the wallet down ─────────────────
        const c = await paidRequest(5);
        net.mode = 'down';
        await mq.failRequest(c, 'yt-dlp failed');
        await new Promise((resolve) => setTimeout(resolve, 50));
        assert.strictEqual((await row(c)).status, 'failed');
        assert.strictEqual(Number((await row(c)).refunded), 0, 'a failed auto-refund leaves Refund open');
        net.mode = 'ok';
        r = await refund(c);
        assert.strictEqual(r.json.refunded, 5);
        assert.strictEqual(net.balance, 40);

        // ── Two Refunds at once: one credit, one answer with the amount ───────────────
        const d = await paidRequest(7);
        net.delayMs = 100;   // a slow wallet: both Refunds read the row before either credit answers
        const both = await Promise.all([refund(d), refund(d)]);
        net.delayMs = 0;
        assert.strictEqual(net.calls.filter((x) => x.key === `live:media_refund:${d}`).length, 2, 'both Refunds reached the wallet');
        assert.deepStrictEqual(both.map((x) => x.json.refunded).sort((x, y) => x - y), [0, 7], 'only one Refund reports the coins');
        assert.strictEqual(net.balance, 47, 'credited once');
        assert.strictEqual(Number((await row(d)).refunded), 1);

        // ── The reconciler: a refund with no linked wallet waits for the next run ─────
        const e = await paidRequest(3);
        net.keys.add(`live:media_req:${e}`);   // the charge did land (the re-charge is a replay)
        await db.updateMediaRequest(e, { charge_state: 'unknown', status: 'failed' });
        const wallet = require('../server/monetization/wallet-client');
        const realCredit = wallet.credit;
        wallet.credit = async () => null;   // the account was unlinked between the re-charge and the refund
        assert.strictEqual(await mq.reconcileCharges({ olderThanMs: -60_000 }), 0, 'not settled');
        assert.strictEqual(Number((await row(e)).refunded), 0);
        assert.strictEqual((await row(e)).charge_state, 'unknown', 'it waits for the next run');
        wallet.credit = realCredit;
        assert.strictEqual(await mq.reconcileCharges({ olderThanMs: -60_000 }), 1);
        assert.strictEqual(Number((await row(e)).refunded), 1);
        assert.strictEqual(net.balance, 50, 'the coins came back once');
    } finally {
        server.close();
    }
    quiet('media-refund-wallet: ok');
    process.exit(0);
})().catch((err) => {
    quiet(err);
    process.exit(1);
});
