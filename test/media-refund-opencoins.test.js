/**
 * An OpenCoins media refund is marked done only when the Network wallet confirmed the credit.
 *
 * The streamer's Refund (POST /api/media/queue/:id/refund) and the automatic refund of a failed
 * request (POST /api/media/queue/:id/fail → failRequest) both go through mediaQueue.refund().
 * While the wallet is unreachable, answers 5xx, or the viewer has no linked Network account
 * (credit() returns null), the answer is refunded 0 and the row keeps refunded = 0, so pressing
 * Refund again once the wallet works gives the coins back. The credit is keyed
 * live:media_refund:<id>, so a retry, or two presses at once, credit the viewer once.
 *
 *   node test/media-refund-opencoins.test.js
 */
'use strict';
const assert = require('assert');
const http = require('http');

process.env.NODE_ENV = 'test';
const quiet = console.log;
console.log = () => {};
console.warn = () => {};

const db = require('../server/db/database');
(async () => {
    await db.initDb();
    const raw = db.getDb();

    // Stub sign-in before the media router captures requireAuth.
    const auth = require('../server/auth/auth');
    const signIn = async (req) => {
        const id = Number(req.headers['x-test-user'] || 0);
        const u = id ? await db.getUserById(id) : null;
        if (u) req.user = u;
        return u;
    };
    auth.requireAuth = (req, res, next) => { signIn(req).then((u) => u ? next() : res.status(401).json({ error: 'Authentication required' })).catch(next); };

    const addUser = async (id, name) => await raw.prepare(`INSERT INTO users (id, username, display_name, email, password_hash, role) OVERRIDING SYSTEM VALUE VALUES (?, ?, ?, ?, 'x', 'streamer') ON CONFLICT DO NOTHING`).run(id, name, name, `${name}@x`);
    await addUser(2, 'viewer');
    await addUser(3, 'streamer');

    // The Network wallet: one effect per idempotency key, and a switch for how it fails.
    const wallet = require('../server/monetization/wallet-client');
    const ledger = { balance: 0, keys: new Set(), calls: [], mode: 'ok' };
    wallet.credit = async (userId, amount, reason, key) => {
        ledger.calls.push({ userId, amount, key });
        await new Promise((r) => setImmediate(r));   // an answer that takes a moment, like a real call
        if (ledger.mode === 'down') { const e = new Error('Network wallet unreachable: timeout'); e.status = 0; throw e; }
        if (ledger.mode === '5xx') { const e = new Error('wallet 503'); e.status = 503; throw e; }
        if (ledger.mode === 'unlinked') return null;
        if (!ledger.keys.has(key)) { ledger.keys.add(key); ledger.balance += amount; }
        return { balance: ledger.balance };
    };

    const mq = require('../server/media/media-queue');
    mq.broadcastQueueUpdate = () => {};
    let lastRefund = null;
    const realRefund = mq.refund.bind(mq);
    mq.refund = (id) => (lastRefund = realRefund(id));   // so the test can wait for failRequest's background refund

    const express = require('express');
    const app = express();
    app.use(express.json());
    app.use('/api/media', require('../server/media/routes'));
    const server = http.createServer(app).listen(0);
    const call = (method, p, user, body) => new Promise((resolve, reject) => {
        const req = http.request({ port: server.address().port, path: p, method, headers: { 'content-type': 'application/json', 'x-test-user': String(user) } }, (res) => {
            let text = '';
            res.on('data', (c) => { text += c; });
            res.on('end', () => { let json = null; try { json = JSON.parse(text); } catch { /* */ } resolve({ status: res.statusCode, json, text }); });
        });
        req.on('error', reject);
        req.end(body ? JSON.stringify(body) : undefined);
    });

    const newRequest = async (status = 'pending') => Number((await raw.prepare(`INSERT INTO media_requests (streamer_id, user_id, username, title, cost, currency, status, provider, input, canonical_url)
        VALUES (3, 2, 'viewer', 'a song', 40, 'opencoins', ?, 'video', 'https://x', 'https://x') RETURNING id`).run(status)).lastInsertRowid);
    const refundedFlag = async (id) => Number((await db.getMediaRequestById(id)).refunded || 0);

    // 1. The streamer presses Refund while the wallet fails in each way: nothing is marked done.
    const id = await newRequest();
    for (const mode of ['down', '5xx', 'unlinked']) {
        ledger.mode = mode;
        const r = await call('POST', `/api/media/queue/${id}/refund`, 3);
        assert.strictEqual(r.status, 200, r.text);
        assert.strictEqual(r.json.refunded, 0, `wallet ${mode}: the answer says nothing was refunded`);
        await new Promise((r2) => setTimeout(r2, 20));
        assert.strictEqual(await refundedFlag(id), 0, `wallet ${mode}: the row keeps refunded = 0`);
    }
    assert.strictEqual(ledger.balance, 0, 'no coins were credited');
    assert.ok(ledger.calls.every((c) => c.key === `live:media_refund:${id}` && c.amount === 40), 'every try uses the request\'s refund key');

    // 2. The wallet works again: the same press credits the viewer once and marks it refunded.
    ledger.mode = 'ok';
    let r = await call('POST', `/api/media/queue/${id}/refund`, 3);
    assert.strictEqual(r.json.refunded, 40, r.text);
    assert.strictEqual(await refundedFlag(id), 1);
    assert.strictEqual(r.json.request.refunded, 1, 'the answer carries the refunded row');
    assert.strictEqual(ledger.balance, 40);
    r = await call('POST', `/api/media/queue/${id}/refund`, 3);
    assert.strictEqual(r.json.refunded, 0, 'a second press refunds nothing');
    assert.strictEqual(ledger.balance, 40, 'and credits nothing more');

    // 3. Two presses at once: the refund key credits the viewer once.
    const twice = await newRequest();
    await Promise.all([call('POST', `/api/media/queue/${twice}/refund`, 3), call('POST', `/api/media/queue/${twice}/refund`, 3)]);
    assert.strictEqual(ledger.balance, 80, 'two presses at once credit 40 once');
    assert.strictEqual(await refundedFlag(twice), 1);

    // 4. Playback fails while the wallet is down: the automatic refund is not marked done either,
    //    and Refund gives the coins back once the wallet answers.
    const failed = await newRequest('playing');
    ledger.mode = 'down';
    r = await call('POST', `/api/media/queue/${failed}/fail`, 3, { error: 'Playback failed' });
    assert.strictEqual(r.status, 200, r.text);
    assert.strictEqual(await lastRefund, 0, 'the automatic refund reports nothing refunded');
    await new Promise((r2) => setTimeout(r2, 20));
    assert.strictEqual((await db.getMediaRequestById(failed)).status, 'failed');
    assert.strictEqual(await refundedFlag(failed), 0, 'a failed automatic refund leaves refunded = 0');
    assert.strictEqual(ledger.balance, 80);
    ledger.mode = 'ok';
    r = await call('POST', `/api/media/queue/${failed}/refund`, 3);
    assert.strictEqual(r.json.refunded, 40, r.text);
    assert.strictEqual(await refundedFlag(failed), 1);
    assert.strictEqual(ledger.balance, 120);

    // 5. Someone who does not run the channel still cannot refund.
    const other = await newRequest();
    r = await call('POST', `/api/media/queue/${other}/refund`, 2);
    assert.strictEqual(r.status, 403, r.text);
    assert.strictEqual(await refundedFlag(other), 0);

    server.close();
    quiet('media-refund-opencoins: ok');
    process.exit(0);
})().catch((err) => { quiet(err); process.exit(1); });
