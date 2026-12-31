/**
 * An OpenCoins media refund counts only when the wallet made it.
 *
 * The real wallet client talks to a fake OpenVibe.Network (one effect per idempotency key).
 *  - Network down, a refusal, or an account no longer linked: POST /api/media/queue/:id/refund
 *    answers refunded 0 and the row keeps refunded = 0; the auto-refund on failure does the same.
 *  - Once the wallet answers, Refund credits the coins once and marks the row; a later Refund is 0.
 *  - Two Refunds at once credit once and only one reports the amount.
 *  - The reconciler does not mark a request refunded when the refund found no linked wallet.
 *  - A failed request's text says "Refunded." only once the coins are back, and failRequest waits for the refund:
 *    wallet down, nothing paid → no "Refunded."; the owner's /fail with the wallet up → "Refunded." in its answer.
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
    app.use(express.json({ limit: '1mb' }));
    app.use('/api/media', require('../server/media/routes'));
    const server = http.createServer(app).listen(0, '127.0.0.1');
    await new Promise((resolve) => server.once('listening', resolve));
    const refund = (id, action = 'refund', body = {}) => new Promise((resolve, reject) => {
        const req = http.request({ host: '127.0.0.1', port: server.address().port, path: `/api/media/queue/${id}/${action}`, method: 'POST',
            headers: { 'content-type': 'application/json', 'x-test-user': '3' } }, (res) => {
            let text = '';
            res.on('data', (c) => { text += c; });
            res.on('end', () => { let json = null; try { json = JSON.parse(text); } catch { /* not json */ } resolve({ status: res.statusCode, json }); });
        });
        req.on('error', reject);
        req.end(JSON.stringify(body));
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
        const failedC = await mq.failRequest(c, 'That video is private. Refunded.');
        assert.strictEqual(failedC.status, 'failed');
        assert.ok(net.calls.some((x) => x.key === `live:media_refund:${c}`), 'failRequest waited for the refund it tried');
        assert.strictEqual(failedC.last_error, 'That video is private.', 'no coins came back, so the text does not say Refunded');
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

        // ── "Refunded." is said when the money is back ────────────────────────────────
        // The channel owner reports a playing request failed, the wallet answers: the answer already has the refund.
        const f = await paidRequest(4);
        await db.updateMediaRequest(f, { status: 'playing' });
        assert.strictEqual((await row(f)).status, 'playing');
        r = await refund(f, 'fail', { error: 'The media could not be loaded' });
        assert.strictEqual(r.status, 200, JSON.stringify(r.json));
        assert.strictEqual(r.json.request.status, 'failed');
        assert.strictEqual(Number(r.json.request.refunded), 1, 'the refund is done before the answer');
        // The answer says it failed; the reason with "Refunded." is kept on the row (answers carry no last_error).
        assert.strictEqual(r.json.request.failed, true);
        assert.strictEqual(r.json.request.last_error, undefined);
        assert.strictEqual((await row(f)).last_error, 'The media could not be loaded Refunded.');
        assert.strictEqual(net.balance, 54);
        // A late second report changes nothing and refunds nothing more.
        r = await refund(f, 'fail', { error: 'again' });
        assert.strictEqual(r.status, 200, JSON.stringify(r.json));
        assert.strictEqual((await row(f)).last_error, 'The media could not be loaded Refunded.');
        assert.strictEqual(net.balance, 54);

        // A server-side failure that cannot play (the extraction path) with the wallet up.
        const g = await paidRequest(6);
        assert.strictEqual(await mq._failIfTerminal(g, 'ERROR: Private video'), true);
        assert.strictEqual((await row(g)).last_error, 'That video is private. Refunded.');
        assert.strictEqual(net.balance, 60);

        // A free request has nothing to give back: no "Refunded.".
        const h = await paidRequest(0);
        await mq._failIfTerminal(h, 'ERROR: Private video');
        assert.strictEqual((await row(h)).status, 'failed');
        assert.strictEqual((await row(h)).last_error, 'That video is private.');

        // Refunded by the streamer while still queued, then failed: the money is back, so it says so (and credits once).
        const k = await paidRequest(2);
        r = await refund(k);
        assert.strictEqual(r.json.refunded, 2);
        await mq.failRequest(k, 'Playback failed');
        assert.strictEqual((await row(k)).last_error, 'Playback failed Refunded.');
        assert.strictEqual(net.balance, 62);

        // ── The caller's text is cleaned in linear time ───────────────────────────────
        // A channel manager's /fail body can carry a long run of spaces; a backtracking suffix pattern took seconds
        // on it (quadratic) and held the event loop for every viewer. 60 000 spaces took ~4 s that way; now ~1 ms.
        const m = await paidRequest(1);
        const spaces = ' '.repeat(60_000);
        let startedAt = Date.now();
        r = await refund(m, 'fail', { error: `${spaces}x${spaces}` });
        const tookMs = Date.now() - startedAt;
        assert.strictEqual(r.status, 200, JSON.stringify(r.json));
        assert.ok(tookMs < 1500, `a long whitespace run is cleaned in linear time (took ${tookMs} ms)`);
        assert.strictEqual((await row(m)).last_error, `${spaces}x Refunded.`);
        assert.strictEqual(net.balance, 63);
        // The fixed-length suffix check still drops a claimed "Refunded." with whitespace round it, any case.
        const p = await paidRequest(1);
        net.mode = 'down';
        startedAt = Date.now();
        const failedN = await mq.failRequest(p, `That video is private.${spaces}rEfUnDeD.${spaces}`);
        assert.ok(Date.now() - startedAt < 1500, 'the suffix check stays linear');
        assert.strictEqual(failedN.last_error, 'That video is private.', 'a claimed "Refunded." never stays when no coins came back');
        net.mode = 'ok';
    } finally {
        server.close();
    }
    quiet('media-refund-wallet: ok');
    process.exit(0);
})().catch((err) => {
    quiet(err);
    process.exit(1);
});
