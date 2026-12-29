'use strict';
/**
 * OpenVibe.Billing is the ledger (since the cutover of 2026-10-17; ADR-012): every Live money action goes to
 * OpenVibe.Billing with Live's service token (audience openvibe.billing), the one capability that
 * route needs, a deterministic Idempotency-Key and canonical subjects. Live's own money columns
 * and tables (users.openvibe_bucks_*, transactions, payment_orders, subscriptions) are gone since
 * migration 0016. A person with no subject cannot move money; Billing being down or slow fails
 * clearly; the provider and PowerChat webhooks on Live answer 410 with Billing's URL.
 *
 * Network and Billing are local stand-ins (test/billing-stub.js); sign-in is stubbed with an
 * x-test-user header like authorization.test.js. Everything after that is the production code.
 */
const assert = require('assert');
const http = require('http');
const { startNetwork, startBilling } = require('./billing-stub');

process.env.NODE_ENV = 'test';
process.env.OV_OAUTH_CLIENT_ID = 'live';
process.env.OV_OAUTH_CLIENT_SECRET = 'live-secret';
process.env.OV_BILLING_TIMEOUT_MS = '1500';
process.env.OV_BILLING_PUBLIC_URL = 'https://billing.openvibe.network';
const quiet = console.log;
console.log = (...a) => { if (!/^\[/.test(String(a[0]))) quiet(...a); };
console.warn = () => {};
console.error = () => {};

const SID = {
    ann: 'usr_01JAB2C3D4E5F6G7H8J9K0MNA1',
    bob: 'usr_01JAB2C3D4E5F6G7H8J9K0MNB2',
    dan: 'usr_01JAB2C3D4E5F6G7H8J9K0MND4',
};

let failures = 0;
async function check(name, fn) {
    try { await fn(); quiet('  ✓', name); }
    catch (e) { failures++; quiet('  ✗', name, '\n     ', (e.stack || String(e)).split('\n').slice(0, 9).join('\n      ')); }
}

(async () => {
    const network = await startNetwork();
    const billing = await startBilling({ network });
    process.env.OV_NETWORK_INTERNAL_URL = network.url;
    process.env.OV_BILLING_INTERNAL_URL = billing.url;
    network.legacy['5'] = SID.dan;          // dan: only Network's identity map knows him

    const db = require('../server/db/database');
    await db.initDb();
    const raw = db.getDb();
    const addUser = async (id, username, role, extra = {}) => await raw.prepare(
        `INSERT INTO users (id, username, display_name, email, password_hash, role, is_owner) OVERRIDING SYSTEM VALUE
         VALUES (?, ?, ?, ?, 'x', ?, ?)`).run(id, username, username, `${username}@x`, role, extra.is_owner ? 1 : 0);
    await addUser(1, 'owner', 'admin', { is_owner: 1 });
    await addUser(2, 'ann', 'user');
    await addUser(3, 'bob', 'streamer');
    await addUser(4, 'cat', 'user');                              // no subject anywhere
    await addUser(5, 'dan', 'user');
    await addUser(6, 'eve', 'streamer');                          // streamer with no subject
    await addUser(7, 'admin2', 'admin');                          // an admin who is not the owner
    const link = async (uid, sid) => await raw.prepare("INSERT INTO linked_accounts (user_id, service, service_user_id, subject_id) VALUES (?, 'network', ?, ?)").run(uid, String(100 + uid), sid);
    await link(2, SID.ann); await link(3, SID.bob);
    await db.ensureChannel(3);
    const streamB = Number((await db.createStream({ user_id: 3, channel_id: (await db.getChannelByUserId(3)).id, title: 'B', protocol: 'webrtc' })).lastInsertRowid);
    await db.setSetting('powerchat_enabled', 'true');
    await db.setSetting('powerchat_client_id', 'pca_test');
    await db.setSetting('powerchat_site_tip_username', 'sitepc');

    // What Live kept of its own ledger: nothing (migration 0016).
    const ledger = async () => ({
        tables: (await raw.prepare("SELECT table_name AS t FROM information_schema.tables WHERE table_schema = current_schema() AND table_name IN ('transactions', 'payment_orders', 'subscriptions') ORDER BY 1").all()).map((r) => r.t),
        columns: (await raw.prepare("SELECT column_name AS c FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'users' AND column_name LIKE 'openvibe\\_%' ORDER BY 1").all()).map((r) => r.c),
    });

    const auth = require('../server/auth/auth');
    const signIn = async (req) => { const id = Number(req.headers['x-test-user'] || 0); const u = id ? await db.getUserById(id) : null; if (u) req.user = u; return u; };
    auth.requireAuth = (req, res, next) => { signIn(req).then((u) => u ? next() : res.status(401).json({ error: 'Authentication required' })).catch(next); };
    auth.optionalAuth = (req, res, next) => { signIn(req).then(() => next()).catch(next); };

    const express = require('express');
    const app = express();
    app.use(express.json({ verify: (req, res, buf) => { req.rawBody = buf; } }));
    app.use((req, res, next) => { signIn(req).then(() => next()).catch(next); });
    app.use('/api/funds', require('../server/monetization/routes'));
    app.use('/api/payments', require('../server/monetization/payments-routes'));
    app.use('/api/admin', require('../server/admin/routes'));
    app.use('/api/powerchat', require('../server/integrations/powerchat-routes'));
    const server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const call = async (method, p, user, body, headers = {}) => {
        const res = await fetch(`http://127.0.0.1:${server.address().port}${p}`, {
            method, redirect: 'manual',
            headers: { 'content-type': 'application/json', ...(user ? { 'x-test-user': String(user) } : {}), ...headers },
            body: body ? JSON.stringify(body) : undefined,
        });
        const text = await res.text();
        let json = null; try { json = JSON.parse(text); } catch { /* */ }
        return { status: res.status, json, text, headers: res.headers };
    };
    // The last thing asked of Billing; its public rates are read before any payment link leaves Live.
    const lastCall = () => billing.calls.filter((c) => c.path !== '/rates').at(-1);
    const callsSince = (n) => billing.calls.slice(n);
    const billingActions = require('../server/monetization/billing-actions');

    billing.fund(SID.ann, 3000);

    await check('Billing is the authority, and the client config says so', async () => {
        const money = require('../server/monetization/money-authority');
        assert.strictEqual(money.authority(), 'billing');
        const cfg = await call('GET', '/api/payments/config');
        assert.strictEqual(cfg.json.authority, 'billing');
    });

    await check('donation → POST /transfers with billing.transfer.create, a live:donation key and subjects (never Live ids)', async () => {
        const n = billing.calls.length;
        const r = await call('POST', '/api/funds/donate', 2, { streamer_id: 3, stream_id: streamB, amount: 150, message: 'gg' });
        assert.strictEqual(r.status, 200, r.text);
        assert.deepStrictEqual({ success: r.json.success, amount: r.json.amount, balance: r.json.balance }, { success: true, amount: 150, balance: 2850 });
        const c = callsSince(n);
        assert.strictEqual(c.length, 1, 'one Billing call');
        assert.strictEqual(c[0].method, 'POST'); assert.strictEqual(c[0].path, '/transfers');
        assert.strictEqual(c[0].cap, 'billing.transfer.create');
        assert.strictEqual(c[0].principal, 'svc:live');
        assert.match(c[0].key, /^live:donation:[0-9a-f-]{36}$/);
        assert.deepStrictEqual(c[0].body.from, { type: 'user', id: SID.ann });
        assert.deepStrictEqual(c[0].body.to, { type: 'user', id: SID.bob });
        assert.deepStrictEqual(c[0].body.target, { service: 'live', type: 'stream', id: String(streamB) });
        assert.strictEqual(c[0].body.amount, 150); assert.strictEqual(c[0].body.kind, 'donation');
        assert.ok(!JSON.stringify(c[0].body).includes('"user_id"'), 'no Live user id reaches Billing');
        assert.ok(c[0].traceparent, 'trace context propagated');
        assert.strictEqual(billing.payable[SID.bob], 150);
        const row = await raw.prepare("SELECT * FROM billing_actions WHERE idempotency_key = ?").get(c[0].key);
        assert.strictEqual(row.status, 'done'); assert.match(row.billing_ref, /^txn_/);
        // The channel's tip history keeps counting after the cutover (leaderboard, recap, home stats), named after
        // Billing's transaction; Live's ledger stays untouched.
        assert.deepStrictEqual(await raw.prepare('SELECT to_user_id, from_user_id, stream_id, amount, source FROM channel_tips WHERE ref = ?').get(`billing-txn:${row.billing_ref}`),
            { to_user_id: 3, from_user_id: 2, stream_id: streamB, amount: 150, source: 'vibes' });
        // The chat celebration is OpenVibe.Chat's now: Live sends it the line through the delivery
        // seam and keeps no copy (test/tips-delivery.test.js covers the payload).
    });

    await check('a browser retry with the same Idempotency-Key is one donation', async () => {
        const n = billing.calls.length;
        const a = await call('POST', '/api/funds/donate', 2, { streamer_id: 3, amount: 10 }, { 'Idempotency-Key': 'click-7f3a9c21' });
        const b = await call('POST', '/api/funds/donate', 2, { streamer_id: 3, amount: 10 }, { 'Idempotency-Key': 'click-7f3a9c21' });
        assert.strictEqual(a.status, 200, a.text); assert.strictEqual(b.status, 200, b.text);
        assert.strictEqual(callsSince(n).length, 1, 'second answered from the journal');
        assert.strictEqual(callsSince(n)[0].key, 'live:donation:u2:cclick-7f3a9c21');
        assert.strictEqual(billing.payable[SID.bob], 160);
        const c = await call('POST', '/api/funds/donate', 2, { streamer_id: 3, amount: 11 }, { 'Idempotency-Key': 'click-7f3a9c21' });
        assert.strictEqual(c.status, 409, 'same key, different donation: refused');
    });

    await check('Billing refusals map to Live\'s error shapes', async () => {
        const r = await call('POST', '/api/funds/donate', 2, { streamer_id: 3, amount: 999999 });
        assert.strictEqual(r.status, 400); assert.strictEqual(r.json.error, 'Insufficient Vibes');
        const self = await call('POST', '/api/funds/donate', 2, { streamer_id: 2, amount: 5 });
        assert.strictEqual(self.status, 400); assert.strictEqual(self.json.error, 'You cannot donate to yourself');
    });

    await check('no subject, no money: the integer id is never used instead', async () => {
        const n = billing.calls.length;
        let r = await call('POST', '/api/funds/donate', 4, { streamer_id: 3, amount: 5 });
        assert.strictEqual(r.status, 409, r.text); assert.strictEqual(r.json.code, 'no_subject');
        r = await call('POST', '/api/funds/donate', 2, { streamer_id: 6, amount: 5 });
        assert.strictEqual(r.status, 409, r.text); assert.match(r.json.error, /streamer/);
        r = await call('GET', '/api/funds/balance', 4);
        assert.strictEqual(r.status, 409);
        assert.strictEqual(callsSince(n).length, 0, 'Billing never asked');
        // dan has no token-noted subject but Network's identity map knows him: canonical, allowed.
        r = await call('GET', '/api/funds/balance', 5);
        assert.strictEqual(r.status, 200, r.text);
        assert.strictEqual(lastCall().path, `/balances/${SID.dan}`);
    });

    await check('balance and history read Billing (balance.read), in Live\'s shapes', async () => {
        const r = await call('GET', '/api/funds/balance', 3);
        assert.strictEqual(r.status, 200, r.text);
        assert.strictEqual(lastCall().cap, 'billing.balance.read');
        assert.deepStrictEqual({ b: r.json.balance, c: r.json.cashout_balance, cu: r.json.cashout_usd_value }, { b: 0, c: 160, cu: '1.60' });
        const h = await call('GET', '/api/funds/history', 2);
        assert.strictEqual(h.status, 200, h.text);
        const d = h.json.transactions.find((t) => t.type === 'donation');
        assert.strictEqual(d.from_user_id, 2); assert.strictEqual(d.to_username, 'bob');
        assert.strictEqual(d.label, 'for a tip to @bob', 'the reason is a sentence, not a type');
        assert.strictEqual(d.subject.url, `https://openvibe.live/u/${SID.bob}`, 'and links to the creator by subject');
        const incoming = await call('GET', '/api/funds/history', 3);
        const tip = incoming.json.transactions.find((t) => t.type === 'donation');
        assert.strictEqual(tip.subject.url, `https://openvibe.live/u/${SID.ann}`, 'incoming links use the donor subject');
    });

    await check('cashout request → POST /cashouts (cashout.request); approving/denying is not Live\'s any more', async () => {
        billing.payable[SID.bob] = 1000;
        const r = await call('POST', '/api/funds/cashout', 3, { amount: 600, paypal_email: 'bob@example.com' });
        assert.strictEqual(r.status, 200, r.text);
        const c = lastCall();
        assert.strictEqual(c.path, '/cashouts'); assert.strictEqual(c.cap, 'billing.cashout.request');
        assert.match(c.key, /^live:cashout:/);
        assert.deepStrictEqual(c.body.payout_method, { type: 'paypal', address: 'bob@example.com' });
        assert.deepStrictEqual(c.body.subject, { type: 'user', id: SID.bob });
        assert.strictEqual(r.json.status, 'escrow'); assert.strictEqual(r.json.amount, 600); assert.strictEqual(r.json.usd_value, '6.00'); assert.match(r.json.transaction_id, /^co_/);
        const small = await call('POST', '/api/funds/cashout', 3, { amount: 100, paypal_email: 'bob@example.com' });
        assert.strictEqual(small.status, 400); assert.match(small.json.error, /minimum cashout is 500 Vibes/i);
        const n = billing.calls.length;
        assert.strictEqual((await call('POST', '/api/funds/cashout/1/approve', 1)).status, 409);
        assert.strictEqual((await call('POST', '/api/funds/cashout/1/deny', 1)).status, 409);
        assert.strictEqual((await call('GET', '/api/funds/cashouts/pending', 1)).status, 409);
        assert.strictEqual(callsSince(n).length, 0);
    });

    await check('recycle → POST /recycle (cashout.request)', async () => {
        const r = await call('POST', '/api/funds/recycle', 3, { amount: 100 });
        assert.strictEqual(r.status, 200, r.text);
        assert.strictEqual(lastCall().path, '/recycle'); assert.strictEqual(lastCall().cap, 'billing.cashout.request');
        assert.match(lastCall().key, /^live:recycle:/);
        assert.deepStrictEqual({ b: r.json.balance, c: r.json.cashout_balance }, { b: 100, c: 300 });
    });

    await check('subscribe with Vibes → entitlement check, the confirmed tier-1 price, then POST /subscriptions (subscription.manage)', async () => {
        const n = billing.calls.length;
        const r = await call('POST', '/api/payments/subscribe', 2, { streamer: 'bob', provider: 'bucks' });
        assert.strictEqual(r.status, 200, r.text);
        const c = callsSince(n);
        assert.deepStrictEqual(c.map((x) => [x.method, x.path.replace(/\?.*/, ''), x.cap]), [
            ['GET', `/entitlements/${SID.ann}`, 'billing.entitlement.check'],
            ['GET', `/tiers/${SID.bob}`, 'billing.intent.create'],
            ['GET', '/rates', null],
            ['POST', '/subscriptions', 'billing.subscription.manage'],
        ]);
        assert.strictEqual(c[3].body.source, 'credit'); assert.deepStrictEqual(c[3].body.streamer, { type: 'user', id: SID.bob });
        assert.strictEqual(c[3].body.price_cents, 500, 'the confirmed tier-1 price is the debit'); assert.ok(!('tier' in c[3].body), 'no tier for Billing to price again');
        assert.strictEqual(c[3].body.cost_bits, 500, 'the Vibes Billing\'s rate makes of it, confirmed at the press, go with the write');
        assert.match(c[3].key, /^live:subscribe:/);
        assert.ok(r.json.subscription.current_period_end);
        const again = await call('POST', '/api/payments/subscribe', 2, { streamer: 'bob', provider: 'bucks' });
        assert.strictEqual(again.status, 409); assert.strictEqual(again.json.error, 'Already subscribed');
        const poor = await call('POST', '/api/payments/subscribe', 5, { streamer: 'bob', provider: 'bucks' });
        assert.strictEqual(poor.status, 402); assert.match(poor.json.error, /Not enough Vibes \(need 500\)/);
    });

    await check('channel state, my subscriptions and cancel go through Billing', async () => {
        const ch = await call('GET', '/api/payments/channel/bob', 2);
        assert.strictEqual(ch.status, 200, ch.text);
        assert.strictEqual(ch.json.subscribed, true); assert.strictEqual(ch.json.subscriberCount, 1);
        assert.strictEqual(ch.json.priceUsd, 5, 'Billing\'s default tier-1 price');
        billing.state.tierOne = 300;
        const priced = await call('GET', '/api/payments/channel/bob', 2);
        assert.strictEqual(priced.json.priceUsd, 3, 'the creator\'s own tier-1 price (set on VIP), which Billing charges');
        assert.strictEqual(priced.json.powerchat.siteTotalUsd, 3.3);
        billing.state.tierOne = 0;
        const mine = await call('GET', '/api/payments/subscriptions/mine', 2);
        assert.strictEqual(mine.json.subscriptions[0].streamer_username, 'bob');
        const sub = billing.subs[0];
        // Someone else cannot cancel ann's subscription by id.
        const n = billing.calls.length;
        const other = await call('POST', `/api/payments/subscriptions/${sub.id}/cancel`, 5, {});
        assert.strictEqual(other.status, 404);
        assert.ok(!callsSince(n).some((x) => x.method === 'POST'), 'nothing cancelled');
        const r = await call('POST', `/api/payments/subscriptions/${sub.id}/cancel`, 2, {});
        assert.strictEqual(r.status, 200, r.text);
        assert.strictEqual(lastCall().path, `/subscriptions/${sub.id}/cancel`);
        assert.strictEqual(lastCall().cap, 'billing.subscription.manage');
        assert.strictEqual(lastCall().key, `live:sub_cancel:${sub.id}:${sub.current_period_end}`);
        assert.strictEqual(sub.cancel_at_period_end, true);
    });

    await check('subscriber perks follow Billing\'s entitlement (cached, refreshed)', async () => {
        billingActions._reset();
        assert.strictEqual(await db.isActiveSubscriber(2, 3), false, 'unknown until checked');
        assert.strictEqual(await billingActions.refreshEntitlement(2, 3), true);
        assert.strictEqual(await db.isActiveSubscriber(2, 3), true);
        assert.strictEqual(lastCall().cap, 'billing.entitlement.check');
        assert.strictEqual(await db.isActiveSubscriber(4, 3), false);
    });

    await check('VIP first: VIP\'s entitlement answer decides the perk; Billing stands in only when VIP cannot say', async () => {
        const http = require('http');
        let vipMode = 'inactive';
        const vipCalls = [];
        const vip = http.createServer((req, res) => {
            let b = ''; req.on('data', (c) => { b += c; }); req.on('end', () => {
                vipCalls.push({ path: req.url, auth: req.headers.authorization || null, body: JSON.parse(b || '{}') });
                if (vipMode === 'down') { res.writeHead(503, { 'content-type': 'application/json' }); return res.end('{}'); }
                res.writeHead(200, { 'content-type': 'application/json' });
                res.end(JSON.stringify({ status: vipMode, active: vipMode === 'active' }));
            });
        });
        await new Promise((r) => vip.listen(0, '127.0.0.1', r));
        process.env.OV_VIP_INTERNAL_URL = `http://127.0.0.1:${vip.address().port}`;
        try {
            billingActions._reset();
            assert.strictEqual(await billingActions.refreshEntitlement(2, 3), false, 'VIP says inactive although Billing\'s stub says active');
            assert.strictEqual(vipCalls[0].path, '/api/v1/entitlements/check');
            assert.deepStrictEqual(vipCalls[0].body, { subject: SID.ann, creator: vipCalls[0].body.creator, product: 'live' });
            assert.ok(/^Bearer /.test(vipCalls[0].auth), 'Live\'s service token for openvibe.vip');
            assert.ok(network.tokens.some((t) => t.aud === 'openvibe.vip'));
            vipMode = 'down';
            billingActions._reset();
            assert.strictEqual(await billingActions.refreshEntitlement(2, 3), true, 'VIP unavailable: Billing\'s answer stands in');
            process.env.LIVE_VIP_ENTITLEMENTS = 'off';
            billingActions._reset();
            const before = vipCalls.length;
            assert.strictEqual(await billingActions.refreshEntitlement(2, 3), true);
            assert.strictEqual(vipCalls.length, before, 'switched off: VIP is not asked');
        } finally {
            delete process.env.LIVE_VIP_ENTITLEMENTS; delete process.env.OV_VIP_INTERNAL_URL;
            billingActions._reset();
            await new Promise((r) => vip.close(r));
        }
    });

    await check('Buy Vibes via PowerChat → POST /intents (intent.create); the link carries Billing\'s checkout ref', async () => {
        const n = billing.calls.length;
        const r = await call('POST', '/api/payments/bucks/checkout', 2, { provider: 'powerchat', bucks: 500 });
        assert.strictEqual(r.status, 200, r.text);
        // Billing's public rates may be read for the item name's amount (vibes-scale, 12-11): one intent is the one write.
        const c = callsSince(n).filter((x) => !/\/rates$/.test(String(x.path)));
        assert.strictEqual(c.length, 1); assert.strictEqual(c[0].path, '/intents'); assert.strictEqual(c[0].cap, 'billing.intent.create');
        assert.deepStrictEqual({ kind: c[0].body.kind, bits: c[0].body.bits, provider: c[0].body.provider, subject: c[0].body.subject }, { kind: 'purchase', bits: 500, provider: 'powerchat', subject: { type: 'user', id: SID.ann } });
        const intent = billing.intents[billing.intents.length - 1];
        const u = new URL(r.json.url);
        assert.strictEqual(u.searchParams.get('app_ref'), `pcorder:${intent.id}`, 'PowerChat echoes Billing\'s ref to Billing');
        assert.strictEqual(u.searchParams.get('app_amount_cents'), String(intent.amount_cents), 'pinned to the price Billing computed');
        assert.strictEqual(r.json.amountUsd, intent.amount_cents / 100);
    });

    await check('subscribe via the site PowerChat → subscription intent with route site', async () => {
        const r = await call('POST', '/api/payments/subscribe', 5, { streamer: 'bob', provider: 'powerchat_site' });
        assert.strictEqual(r.status, 200, r.text);
        const c = lastCall();
        assert.strictEqual(c.path, '/intents'); assert.strictEqual(c.body.kind, 'subscription'); assert.strictEqual(c.body.route, 'site');
        assert.deepStrictEqual(c.body.subject, { type: 'user', id: SID.dan });
        const intent = billing.intents[billing.intents.length - 1];
        assert.strictEqual(new URL(r.json.url).searchParams.get('app_ref'), `pcsub:${intent.id}`);
        assert.strictEqual(r.json.feeUsd, 0.5);
    });

    await check('card rails stay behind Live\'s payments_enabled switch; when on, Stripe checkout is a Billing intent', async () => {
        const n = billing.calls.length;
        let r = await call('POST', '/api/payments/bucks/checkout', 2, { provider: 'stripe', bucks: 500 });
        assert.strictEqual(r.status, 403); assert.strictEqual(callsSince(n).length, 0);
        await db.setSetting('payments_enabled', 'true');
        // The provider's own switch is off: not offered, and Billing is not asked.
        r = await call('POST', '/api/payments/bucks/checkout', 2, { provider: 'stripe', bucks: 500 });
        assert.strictEqual(r.status, 403, r.text);
        assert.ok(!callsSince(n).some((c) => c.path === '/intents'), 'no intent for a rail that is off');
        await db.setSetting('stripe_enabled', 'true'); await db.setSetting('crypto_enabled', 'true');
        r = await call('POST', '/api/payments/bucks/checkout', 2, { provider: 'stripe', bucks: 500 });
        assert.strictEqual(r.status, 200, r.text);
        assert.match(r.json.url, /^https:\/\/checkout\.test\/pi_/);
        r = await call('POST', '/api/payments/subscribe', 5, { streamer: 'bob', provider: 'stripe' });
        assert.strictEqual(r.status, 200, r.text);
        const sub = lastCall().body;
        assert.strictEqual(sub.streamer.id, SID.bob);
        for (const intent of ['success', 'cancel']) {
            const url = new URL(sub[intent + '_url']);
            assert.strictEqual(url.pathname + url.search, `/u/${SID.bob}?sub=${intent}`);
        }
        r = await call('POST', '/api/payments/bucks/checkout', 2, { provider: 'crypto', bucks: 500 });
        assert.strictEqual(lastCall().body.provider, 'nowpayments');
        await db.setSetting('payments_enabled', 'false');
    });

    await check('payments closed at Billing: no payment link leaves Live, by any provider, and every refusal carries its words', async () => {
        const pay = require('../server/monetization/payments');
        const WORDS = { title: 'We are not taking your money yet', message: 'It is not where we want it to be.', note: 'No one has bought any Vibes yet, so nothing changes for you.' };
        await db.setSetting('payments_enabled', 'true');
        pay._resetProviders();
        let cfg = (await call('GET', '/api/payments/config')).json;
        assert.deepStrictEqual([cfg.enabled, cfg.payments, cfg.providers.powerchat], [true, { open: true }, true]);
        // Made while open: each request's answer is stored under its key, so a repeat never asks Billing for a new intent.
        const asks = [
            ['/api/payments/bucks/checkout', { provider: 'powerchat', bucks: 500 }], ['/api/payments/bucks/checkout', { provider: 'stripe', bucks: 500 }],
            ['/api/payments/subscribe', { streamer: 'bob', provider: 'powerchat_site' }], ['/api/payments/subscribe', { streamer: 'bob', provider: 'stripe' }],
        ];
        const send = async (i, tag) => await call('POST', asks[i][0], 5, asks[i][1], { 'Idempotency-Key': `paused-${tag}-${i}` });
        for (const i of asks.keys()) assert.match(String((await send(i, 'before')).json.url), /^https:/, `open: ${JSON.stringify(asks[i])}`);
        const refused = (r) => {
            assert.strictEqual(r.status, 409, r.text);
            assert.strictEqual(r.json.code, 'payments_closed'); assert.ok(!('url' in r.json), 'no link');
            assert.deepStrictEqual(r.json.payments, { open: false, ...WORDS });
        };
        // Billing closes while Live's own minute-old answer still says open: a repeat gets no link, a new request no intent.
        billing.state.payments = { open: false, ...WORDS };
        const intents = billing.intents.length;
        for (const i of asks.keys()) { refused(await send(i, 'before')); refused(await send(i, 'after')); }
        assert.strictEqual(billing.intents.length, intents);
        // The answer is read again: the screens are told, no way to pay is offered, and Billing is not even asked.
        pay._resetProviders();
        cfg = (await call('GET', '/api/payments/config')).json;
        assert.deepStrictEqual([cfg.enabled, cfg.payments, cfg.providers.powerchat], [false, { open: false, ...WORDS }, false]);
        const channel = (await call('GET', '/api/payments/channel/bob', 5)).json;
        assert.deepStrictEqual([channel.powerchat.direct, channel.powerchat.site], [false, false]);
        const n = billing.calls.length;
        for (const i of asks.keys()) refused(await send(i, 'told'));
        assert.ok(!callsSince(n).some((c) => c.path === '/intents'));
        // Vibes someone already has still subscribe.
        billing.fund(SID.dan, 1000);
        const own = await call('POST', '/api/payments/subscribe', 5, { streamer: 'bob', provider: 'bucks' });
        assert.ok(own.status === 200 || own.json.error === 'Already subscribed', own.text);
        // Open again, then Billing away: a stored answer is no link while nobody can say that payments are open.
        delete billing.state.payments;
        pay._resetProviders();
        assert.match(String((await send(0, 'before')).json.url), /app_ref=pcorder/);
        billing.state.fail500 = true;
        const away = await send(0, 'before');
        assert.strictEqual(away.status, 503, away.text); assert.ok(!('url' in away.json));
        billing.state.fail500 = false;
        // A minute-old "open" that Billing could not repeat is not a yes; "closed" keeps its words through the same trouble.
        const { api } = require('../server/monetization/billing-client'), rates = api.rates, now = Date.now;
        for (const [payments, want] of [[undefined, { open: false, unknown: true }], [{ open: false, ...WORDS }, { open: false, unknown: undefined }]]) {
            if (payments) billing.state.payments = payments; else delete billing.state.payments;
            pay._resetProviders();
            assert.strictEqual((await pay.publicConfig()).payments.open, !payments);
            try {
                api.rates = async () => { throw new Error('away'); };
                Date.now = () => now() + 61_000;
                const got = await pay.publicConfig();
                assert.deepStrictEqual([{ open: got.payments.open, unknown: got.payments.unknown }, got.enabled, got.providers.powerchat], [want, false, false]);
                if (payments) assert.strictEqual(got.payments.title, WORDS.title);
            } finally { api.rates = rates; Date.now = now; }
        }
        delete billing.state.payments;
        pay._resetProviders();
        // A Billing that answers without saying so is not a yes: no link, nothing sold, and the screens say they do not know.
        billing.state.payments = null;
        assert.strictEqual((await send(0, 'before')).status, 503);
        pay._resetProviders();
        cfg = (await call('GET', '/api/payments/config')).json;
        assert.deepStrictEqual([cfg.enabled, cfg.payments.open, cfg.payments.unknown, cfg.providers.powerchat], [false, false, true, false]);
        const unsaid = await send(1, 'unsaid');
        assert.deepStrictEqual([unsaid.status, unsaid.json.code, 'url' in unsaid.json], [503, 'billing_unavailable', false]);
        delete billing.state.payments;
        // The rate a balance pays at is Billing's.
        billing.state.bitsPerUsd = 137; pay._resetProviders();
        assert.strictEqual((await call('GET', '/api/payments/config')).json.vibesPerUsd, 137);
        delete billing.state.bitsPerUsd;
        // Back from PayPal: settled, closed, not confirmed and refused are four different answers.
        const actions = require('../server/monetization/billing-actions');
        const { BillingCallError } = require('../server/monetization/billing-client');
        const real = actions.paypalReturn;
        const fails = (kind, extra = {}) => async () => { throw new BillingCallError(kind, { detail: 'x', ...extra }); };
        const outcomes = [[async () => true, 'success'], [async () => false, 'unconfirmed'], [async () => null, 'error'],
            [fails('refused', { status: 409, code: 'billing.payments_closed' }), 'closed'], [fails('refused', { status: 422, code: 'billing.other' }), 'error'],
            [fails('unknown'), 'unconfirmed'], [fails('unavailable'), 'unconfirmed']];
        try {
            for (const [answer, word] of outcomes) {
                actions.paypalReturn = answer;
                const r = await call('GET', '/api/payments/paypal/return?token=T1');
                assert.strictEqual(r.headers.get('location'), `/?purchase=${word}`);
            }
        } finally { actions.paypalReturn = real; }
        pay._resetProviders();
        await db.setSetting('payments_enabled', 'false');
    });

    await check('Live offers a card rail only when Billing reports the provider enabled (Billing holds the keys, Live none)', async () => {
        const pay = require('../server/monetization/payments');
        await db.setSetting('payments_enabled', 'true');
        pay._resetProviders();
        let cfg = (await call('GET', '/api/payments/config')).json;
        assert.deepStrictEqual(cfg.providers, { paypal: false, stripe: true, crypto: true, powerchat: cfg.providers.powerchat });
        assert.ok(!('ccbill' in cfg.providers), 'CCBill is gone, and so is its key (12-05; the n-1 client no longer reads it)');
        assert.ok(!('stripePublishableKey' in cfg), 'no provider key leaves Live');
        // Billing has no Stripe keys: the button goes, and a checkout or card subscription is refused before Billing.
        billing.state.providers = { powerchat: true, nowpayments: true };
        pay._resetProviders();
        cfg = (await call('GET', '/api/payments/config')).json;
        assert.strictEqual(cfg.providers.stripe, false);
        assert.strictEqual(cfg.providers.crypto, true);
        const n = billing.calls.length;
        let r = await call('POST', '/api/payments/bucks/checkout', 2, { provider: 'stripe', bucks: 500 });
        assert.strictEqual(r.status, 403, r.text);
        r = await call('POST', '/api/payments/subscribe', 2, { streamer: 'bob', provider: 'stripe' });
        assert.strictEqual(r.status, 403, r.text);
        assert.ok(!callsSince(n).some((c) => c.path === '/intents' || c.path === '/subscriptions'), 'Billing is not asked to charge');
        // Billing unreachable with nothing cached: no card rail is offered.
        billing.state.fail500 = true;
        pay._resetProviders();
        cfg = (await call('GET', '/api/payments/config')).json;
        assert.deepStrictEqual([cfg.providers.stripe, cfg.providers.crypto], [false, false]);
        billing.state.fail500 = false;
        delete billing.state.providers;
        pay._resetProviders();
        await db.setSetting('payments_enabled', 'false');
    });

    await check('no provider credential is read by Live, and migration 0013 removes them from site_settings', async () => {
        const fs = require('fs'); const path = require('path');
        const sql = fs.readFileSync(path.join(__dirname, '..', 'migrations', '0013_provider_keys_are_billings.sql'), 'utf8');
        const keys = [...sql.matchAll(/'((?:paypal|stripe|ccbill|crypto)_[a-z_]+)'/g)].map((m) => m[1]);
        assert.strictEqual(keys.length, 15);
        const files = [];
        (function walk(d) { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) walk(p); else if (p.endsWith('.js')) files.push(p); } })(path.join(__dirname, '..', 'server'));
        const readers = files.flatMap((f) => { const src = fs.readFileSync(f, 'utf8'); return keys.filter((k) => src.includes(`'${k}'`)).map((k) => `${path.basename(f)}: ${k}`); });
        assert.deepStrictEqual(readers, []);
        for (const k of keys) assert.strictEqual(await db.getSetting(k), null, `${k} is gone`);
    });

    await check('a Vibes media request is a paid interaction keyed by its request; its refund reverses that exact transfer', async () => {
        const mediaQueue = require('../server/media/media-queue');
        const reqId = Number((await db.run("INSERT INTO media_requests (streamer_id, stream_id, user_id, username, input, canonical_url, provider, title, duration_seconds, cost, queue_position, currency) VALUES (3, ?, 2, 'ann', 'x', 'https://x.test/a', 'youtube', 'song', 60, 40, 1, 'vibes') RETURNING id", [streamB])).lastInsertRowid);
        const charge = await mediaQueue.charge({ currency: 'vibes', cost: 40, userId: 2, streamerId: 3, streamId: streamB, label: 'Media request: song', requestId: reqId });
        const c = lastCall();
        assert.strictEqual(c.path, '/transfers'); assert.strictEqual(c.body.kind, 'paid_interaction');
        assert.strictEqual(c.key, `live:media_charge:${reqId}`, 'the charge is keyed by the request it pays for (ADR-012 rule 5)');
        // A retried charge for the same request is a replay: Billing is not asked to move money again.
        const before = billing.calls.length;
        const again = await mediaQueue.charge({ currency: 'vibes', cost: 40, userId: 2, streamerId: 3, streamId: streamB, label: 'Media request: song', requestId: reqId });
        assert.strictEqual(billing.calls.length, before, 'a retried charge does not reach Billing twice');
        assert.strictEqual(again.transactionId, charge.transactionId);
        billingActions.linkMediaCharge(charge.actionId, reqId);
        const refunded = await mediaQueue.refund(reqId);
        assert.strictEqual(refunded, 40);
        const r = lastCall();
        assert.strictEqual(r.path, `/transfers/${charge.transactionId}/refund`); assert.strictEqual(r.cap, 'billing.transfer.create');
        assert.strictEqual(r.key, `live:media_refund:${reqId}`);
        assert.strictEqual((await db.getMediaRequestById(reqId)).refunded, 1);
        assert.strictEqual(await mediaQueue.refund(reqId), 0, 'a second refund is a no-op');
        await assert.rejects(mediaQueue.charge({ currency: 'vibes', cost: 999999, userId: 2, streamerId: 3, streamId: streamB, label: 'x', requestId: reqId + 1000 }), /Not enough Vibes — this costs (999,999|9,999\.99)\./);
    });

    await check('webhooks moved: PowerChat and card webhooks on Live answer 410 with Billing\'s URL', async () => {
        const pc = await call('POST', '/api/powerchat/webhook', null, { type: 'donation.completed', data: { appExternalRef: 'pcorder:1', amountUsdCents: 500 } });
        assert.strictEqual(pc.status, 410);
        assert.strictEqual(pc.json.webhook_url, 'https://billing.openvibe.network/webhooks/powerchat');
        for (const [p, name] of [['stripe', 'stripe'], ['paypal', 'paypal'], ['crypto', 'nowpayments']]) {
            const r = await call('POST', `/api/payments/webhook/${p}`, null, {});
            assert.strictEqual(r.status, 410, p); assert.strictEqual(r.json.webhook_url, `https://billing.openvibe.network/webhooks/${name}`);
        }
        // CCBill is gone (12-05): no route answers for it, and no checkout names it.
        assert.strictEqual((await call('POST', '/api/payments/webhook/ccbill', null, {})).status, 404, 'ccbill webhook gone');
    });

    await check('a missing Network grant fails clearly (misconfigured), nothing moves', async () => {
        const saved = network.grants['openvibe.billing'];
        network.grants['openvibe.billing'] = saved.filter((g) => g !== 'billing.transfer.create');
        require('../server/net/network-principal').invalidate('openvibe.billing');
        const r = await call('POST', '/api/funds/donate', 2, { streamer_id: 3, amount: 5 });
        assert.strictEqual(r.status, 503, r.text); assert.strictEqual(r.json.code, 'billing_misconfigured');
        network.grants['openvibe.billing'] = saved;
        require('../server/net/network-principal').invalidate('openvibe.billing');
    });

    await check('Billing slow: the outcome is "unknown", journaled, and an owner can resolve it with the same key', async () => {
        billing.state.delayMs = 2500;
        const r = await call('POST', '/api/funds/donate', 2, { streamer_id: 3, amount: 7 });
        billing.state.delayMs = 0;
        assert.strictEqual(r.status, 504, r.text); assert.strictEqual(r.json.code, 'billing_outcome_unknown');
        const row = await raw.prepare("SELECT * FROM billing_actions WHERE action = 'donation' ORDER BY id DESC LIMIT 1").get();
        assert.strictEqual(row.status, 'unknown');
        await new Promise((res) => setTimeout(res, 1200));        // the slow request lands on the stub
        const payableBefore = billing.payable[SID.bob];
        const st = await call('GET', '/api/admin/money', 1);
        assert.ok(st.json.billing.actions.attention.some((a) => a.id === row.id));
        assert.strictEqual((await call('POST', `/api/admin/money/actions/${row.id}/resolve`, 7)).status, 403, 'owner only');
        const res = await call('POST', `/api/admin/money/actions/${row.id}/resolve`, 1);
        assert.strictEqual(res.status, 200, res.text); assert.strictEqual(res.json.status, 'done');
        assert.strictEqual(lastCall().key, row.idempotency_key); assert.strictEqual(lastCall().replayed, true, 'Billing replayed; no second effect');
        assert.strictEqual(billing.payable[SID.bob], payableBefore);
    });

    await check('Billing took it but its receipt did not arrive whole: never "done" without one; the same key brings it', async () => {
        for (const how of ['cut', 'garbled', 'empty', 'object', 'list', 'nameless', 'odd']) {
            const before = billing.payable[SID.bob];
            billing.state.receipt = how;
            const r = await call('POST', '/api/funds/donate', 2, { streamer_id: 3, amount: 6 });
            assert.deepStrictEqual([r.status, r.json.code, billing.state.receipt], [504, 'billing_outcome_unknown', null], `${how}: ${r.text}`);
            const taken = billing.payable[SID.bob];
            assert.notStrictEqual(taken, before, `${how}: Billing did move it`);
            const last = () => raw.prepare("SELECT * FROM billing_actions WHERE action = 'donation' ORDER BY id DESC LIMIT 1").get();
            const row = await last();
            assert.deepStrictEqual([row.status, row.billing_ref], ['unknown', null], how);
            const res = await call('POST', `/api/admin/money/actions/${row.id}/resolve`, 1);
            assert.deepStrictEqual([res.status, res.json.status, lastCall().replayed], [200, 'done', true], `${how}: ${res.text}`);
            assert.ok((await last()).billing_ref, `${how}: the transaction is on record now, so a refund finds it`);
            assert.strictEqual(billing.payable[SID.bob], taken, `${how}: taken once`);
        }
        // A media request paid that way: it stays open to be settled, and then its refund finds the charge.
        const actions = require('../server/monetization/billing-actions');
        const had = billing.credit[SID.ann];
        billing.state.receipt = 'object';
        await assert.rejects(actions.chargeMedia({ userId: 2, streamerId: 3, streamId: null, cost: 4, label: 'a song', requestId: 987654 }), (e) => e.kind === 'unknown');
        assert.strictEqual(billing.credit[SID.ann], had - 4, 'Billing took it');
        const charge = await raw.prepare("SELECT * FROM billing_actions WHERE action = 'media_charge' ORDER BY id DESC LIMIT 1").get();
        assert.strictEqual(charge.status, 'unknown', 'never "done" without the transaction');
        assert.strictEqual((await call('POST', `/api/admin/money/actions/${charge.id}/resolve`, 1)).json.status, 'done');
        assert.strictEqual(await actions.refundMedia({ id: 987654, user_id: 2, cost: 4, title: 'a song' }), 4);
        assert.strictEqual(billing.credit[SID.ann], had, 'the viewer has it back');
    });

    await check('Billing down: money actions fail clearly and balances read "unavailable" (no fallback)', async () => {
        await billing.close();
        let r = await call('POST', '/api/funds/donate', 2, { streamer_id: 3, amount: 5 });
        assert.strictEqual(r.status, 503, r.text); assert.strictEqual(r.json.code, 'billing_unavailable'); assert.match(r.json.error, /nothing was charged/);
        r = await call('GET', '/api/funds/balance', 2);
        assert.strictEqual(r.status, 503); assert.strictEqual(r.json.unavailable, true);
        assert.ok(!('balance' in r.json), 'never the legacy column');
        r = await call('POST', '/api/funds/cashout', 3, { amount: 600, paypal_email: 'bob@example.com' });
        assert.strictEqual(r.status, 503);
        r = await call('GET', '/api/payments/channel/bob', 2);
        assert.strictEqual(r.status, 200); assert.strictEqual(r.json.unavailable, true);
        const st = await call('GET', '/api/admin/money', 7);
        assert.strictEqual(st.json.authority, "billing"); assert.strictEqual(st.json.billing.reachable, false, JSON.stringify(st.json));
    });

    await check('Live has no way left to write its old money columns and tables', async () => {
        for (const fn of ['addVibes', 'deductVibes', 'addVibesCashout', 'deductVibesCashout', 'createPaymentOrder', 'updatePaymentOrder', 'upsertSubscription', 'setSubscriptionStatus', 'createTransaction']) {
            assert.strictEqual(db[fn], undefined, `database.js still has ${fn}`);
        }
    });

    await check('legacy balances are not shown as live (admin stats, admin user list)', async () => {
        const s = await call('GET', '/api/admin/stats', 1);
        assert.strictEqual(s.json.openvibeBucks.totalCirculating, null);
        const u = await call('GET', '/api/admin/users', 1);
        assert.ok(u.json.users.every((x) => x.openvibe_bucks_balance === null));
    });

    await check('after everything: Live has no money columns or tables of its own to write', async () => {
        assert.deepStrictEqual(await ledger(), { tables: [], columns: [] });
    });

    server.close();
    await network.close();
    quiet(failures ? `\n${failures} failed` : '\nall passed');
    process.exit(failures ? 1 : 0);
})().catch((e) => { quiet(e); process.exit(1); });
