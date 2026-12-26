'use strict';
/**
 * Billing's settlements told to people once Billing is the ledger (server/monetization/billing-events.js, items 2 and
 * 5 of OpenVibe.Billing's cutover list): "Vibes credited", "Subscribed!" with the PowerChat sub alert, the channel's
 * celebration for a site-routed PowerChat tip, and the subscription notices Live's renewal sweeper used to send. In
 * `live` mode Live sends those itself, so the events are acknowledged and left alone; a redelivery sends nothing twice.
 *
 *   node --import ./test/helpers/pg-preload.mjs test/billing-events.test.js
 */
const assert = require('assert');
const crypto = require('crypto');

process.env.NODE_ENV = 'test';
process.env.LIVE_EVENTS_SECRET = crypto.randomBytes(32).toString('hex');
const quiet = console.log;
console.log = () => {};
console.warn = () => {};

const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const ulid = () => Array.from(crypto.randomBytes(26), (b) => CROCKFORD[b % 32]).join('');
const SID = { ann: 'usr_01JAB2C3D4E5F6G7H8J9K0MNA1', bob: 'usr_01JAB2C3D4E5F6G7H8J9K0MNB2' };

(async () => {
    const db = require('../server/db/database');
    await db.initDb();
    const raw = db.getDb();
    await raw.prepare(`INSERT INTO users (id, username, display_name, email, password_hash, role) OVERRIDING SYSTEM VALUE
        VALUES (2, 'ann', 'Ann', 'ann@x', 'x', 'user'), (3, 'bob', 'Bob', 'bob@x', 'x', 'streamer')`).run();
    await raw.prepare("INSERT INTO linked_accounts (user_id, service, service_user_id, subject_id) VALUES (2, 'network', '102', ?), (3, 'network', '103', ?)").run(SID.ann, SID.bob);

    const sent = [];
    require('../server/utils/notify').pushNotification = (n) => { sent.push(n); };
    const subAlerts = [];
    require('../server/integrations/powerchat-platform').forwardSubscription = async (streamerId, o) => { subAlerts.push([streamerId, o]); };
    const lines = [];
    const delivery = require('../server/chat/chat-delivery');
    delivery.message = async (m) => { lines.push(m); return 1; };
    delivery.event = async () => {};

    const express = require('express');
    const app = express();
    app.use(express.json({ verify: (req, res, buf) => { req.rawBody = buf; } }));
    const events = require('../server/monetization/billing-events');
    app.post('/internal/billing-events', events.handler);
    const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
    const { signDeliveryHeaders } = require('openvibe-sdk/events');
    const post = async (envelope, secret = process.env.LIVE_EVENTS_SECRET) => {
        const body = JSON.stringify({ event: envelope });
        const res = await fetch(`http://127.0.0.1:${server.address().port}/internal/billing-events`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...signDeliveryHeaders(body, secret) }, body });
        return res.status;
    };
    const envelope = (type, payload, extra = {}) => ({
        event_id: `evt_${ulid()}`, event_type: type, version: 1, source: 'billing', actor: { type: 'service', id: 'billing' },
        timestamp: new Date().toISOString(), priority: 'important', visibility: 'internal', subject: { type: 'transaction', id: 'txn_x' }, payload, ...extra,
    });
    const settled = (type, extra = {}) => envelope('billing.transaction.settled', {
        transaction_id: `txn_${ulid()}`, type, test: false, from_subject: null, to_subject: SID.ann, provider: 'powerchat', metadata: {}, ...extra,
    });
    const entitlement = (reason, extra = {}) => envelope('billing.entitlement.changed', {
        subject: { type: 'user', id: SID.ann }, streamer: { type: 'user', id: SID.bob }, kind: 'channel_subscription', active: false, expires_at: null,
        subscription: { id: `sub_${ulid()}`, status: 'expired', auto_renew: 1, cancel_at_period_end: 0, provider: null }, reason, ...extra,
    });

    const purchase = settled('purchase', { metadata: { bits: 500, paid_cents: 500 } });
    assert.strictEqual(await post(purchase, 'x'.repeat(64)), 401, 'a delivery signed with another secret is refused');
    assert.deepStrictEqual(sent, []);
    assert.strictEqual(await post(purchase), 204);
    assert.deepStrictEqual(sent.map((n) => [n.user_id, n.title, n.message]), [[2, 'Vibes credited 🎉', '500 Vibes were added to your balance ($5.00).']]);
    assert.strictEqual(await post(purchase), 204);
    assert.strictEqual(sent.length, 1, 'a redelivery sends nothing again');
    assert.strictEqual(await post(settled('purchase', { test: true, metadata: { bits: 100 } })), 204);
    assert.strictEqual(sent.length, 1, 'a test purchase notifies nobody');
    assert.strictEqual(await events.apply({ ...settled('purchase', { metadata: { bits: 100 } }), source: 'live' }), 'ignored:source');

    // A subscription PowerChat paid: "Subscribed!" and the sub alert on Bob's PowerChat overlay; a renewal only the alert.
    sent.length = 0;
    const sub = settled('subscription', { from_subject: SID.ann, to_subject: SID.bob, metadata: { renewal: false, period_end: '2026-11-16T12:00:00Z' } });
    await post(sub);
    assert.deepStrictEqual(sent.map((n) => [n.user_id, n.title, n.message, n.url]), [[2, 'Subscribed! ⭐', 'Your subscription to Bob is active until 2026-11-16.', `/u/${SID.bob}`]]);
    assert.deepStrictEqual(subAlerts, [[3, { subscriberName: 'Ann', externalId: `billing:${sub.payload.transaction_id}`, isResub: false }]]);
    await post(settled('subscription', { from_subject: SID.ann, to_subject: SID.bob, metadata: { renewal: true } }));
    assert.strictEqual(sent.length, 1, 'a renewal is not announced to the subscriber');
    assert.strictEqual(subAlerts.length, 2);
    assert.strictEqual(subAlerts[1][1].isResub, true);
    await post(settled('subscription', { from_subject: SID.ann, to_subject: SID.bob, provider: null, metadata: { renewal: false } }));
    assert.strictEqual(sent.length, 1, 'a Vibes-paid subscription was bought on the page, which said so');
    assert.strictEqual(subAlerts.length, 2, 'and Live\'s subscribe route fired its alert');

    // A PowerChat tip paid to the site account for Bob: Bob's channel celebrates it and keeps it in its tip history.
    const tip = settled('donation', { from_subject: SID.ann, to_subject: SID.bob, metadata: { kind: 'tip', route: 'site', amount_bits: 300, donor_name: 'Ann' } });
    await post(tip);
    await post(tip);
    assert.strictEqual(lines.filter((l) => l.message_type === 'donation').length, 1, 'one chat line, however often it is delivered');
    assert.match(lines[0].message, /^Ann tipped 300 Vibes/);
    assert.deepStrictEqual(await raw.prepare('SELECT to_user_id, from_user_id, amount, source FROM channel_tips WHERE ref = ?').get(`powerchat:billing:${tip.payload.transaction_id}`),
        { to_user_id: 3, from_user_id: 2, amount: 300, source: 'powerchat' });
    await post(settled('donation', { from_subject: SID.ann, to_subject: SID.bob, provider: null, metadata: { amount_bits: 50 } }));
    assert.strictEqual(lines.length, 1, 'an on-site Vibes donation was celebrated by the donate route already');

    // Subscription notices, in the words Live's sweeper used.
    sent.length = 0;
    await post(entitlement('renewal_insufficient_credit'));
    await post(entitlement('expired', { subscription: { id: `sub_${ulid()}`, status: 'expired', auto_renew: 0, cancel_at_period_end: 1, provider: null } }));
    await post(entitlement('expired'));
    await post(entitlement('renewal_failed', { grace_until: '2026-10-20T00:00:00Z' }));
    await post(entitlement('granted', { active: true }));
    assert.deepStrictEqual(sent.map((n) => [n.user_id, n.title, n.message, n.url]), [
        [2, 'Subscription update', 'Bob: Your subscription could not auto-renew: not enough Vibes. Top up and resubscribe!', `/u/${SID.bob}`],
        [2, 'Subscription update', 'Bob: Your channel subscription has ended. Resubscribe any time!', `/u/${SID.bob}`],
        [2, 'Subscription update', 'Bob: A renewal payment failed; it is tried again until 2026-10-20. Your subscription is paused until it goes through.', `/u/${SID.bob}`],
    ], 'someone who cancelled is not told it ended, and a granted period needs no notice');

    // Every subscription Billing settles reaches the PowerChat overlay keyed by its Billing id, behind
    // LIVE_POWERCHAT_BILLING_SUBS (off by default: then only PowerChat-paid ones do, as above).
    subAlerts.length = 0;
    sent.length = 0;
    const stripeSub = () => settled('subscription', { from_subject: SID.ann, to_subject: SID.bob, provider: 'stripe', metadata: { renewal: false, tier: 2 } });
    const vibesRenewal = () => settled('subscription', { from_subject: SID.ann, to_subject: SID.bob, provider: null, metadata: { renewal: true, tier: 1 } });
    await post(stripeSub());
    await post(vibesRenewal());
    assert.strictEqual(subAlerts.length, 0, 'switch off: a Stripe subscription and a Vibes renewal stay off the PowerChat overlay');
    assert.strictEqual(sent.length, 1, 'switch off: the Stripe subscriber is still told');
    process.env.LIVE_POWERCHAT_BILLING_SUBS = '1';
    sent.length = 0;
    const paidByCard = stripeSub();
    await post(paidByCard);
    await post(paidByCard);
    assert.deepStrictEqual(subAlerts, [[3, { subscriberName: 'Ann', externalId: `billing:${paidByCard.payload.transaction_id}`, isResub: false, tier: '2' }]],
        'a Stripe subscription: one alert with its Billing id and tier, however often it is delivered');
    assert.strictEqual(sent.length, 1, 'and "Subscribed!" once');
    const renewed = vibesRenewal();
    await post(renewed);
    assert.deepStrictEqual(subAlerts[1], [3, { subscriberName: 'Ann', externalId: `billing:${renewed.payload.transaction_id}`, isResub: true, tier: '1' }], 'a Vibes renewal is a resub');
    assert.strictEqual(sent.length, 1, 'a renewal notifies nobody');
    // A first Vibes-paid period goes too, with the id the subscribe route uses, so PowerChat keeps one alert. The route
    // alone is not enough: when Billing's answer to it times out after Billing settled, the route sends nothing (it
    // threw, and the retry is a replay), and this event is the only one left.
    const firstVibes = settled('subscription', { from_subject: SID.ann, to_subject: SID.bob, provider: null, metadata: { renewal: false, tier: 1 } });
    await post(firstVibes);
    assert.deepStrictEqual(subAlerts[2], [3, { subscriberName: 'Ann', externalId: `billing:${firstVibes.payload.transaction_id}`, isResub: false, tier: '1' }],
        'switch on: a first Vibes-paid period reaches PowerChat even when the subscribe route could not send it');
    assert.strictEqual(sent.length, 1, 'and its subscriber, told on the page, is not told again');

    // A slow PowerChat holds nothing of Live's own: the overlay feed's "X subscribed" goes out while the PowerChat call
    // is still open (PowerChat's 429 Retry-After waits, or an answer that never comes, held it before), and the delivery
    // is answered too: Events sends one delivery at a time per subscription and gives up after 10 s, so a held answer
    // would hold every Billing notice behind it. (held: a watchdog that only fires when the answer never comes.)
    const held = (p, what) => {
        let timer;
        return Promise.race([p, new Promise((_, no) => { timer = setTimeout(() => no(new Error(`${what} waited for PowerChat`)), 3000); })])
            .finally(() => clearTimeout(timer));
    };
    const overlay = require('../server/overlay/overlay-alerts');
    const realEmit = overlay.emit;
    const fed = [];
    overlay.emit = async (a) => { fed.push(a.naturalKey); };
    const pcPlatform = require('../server/integrations/powerchat-platform');
    const realForward = pcPlatform.forwardSubscription;
    let release;
    let pcOpen;
    const pcCalled = new Promise((r) => { pcOpen = r; });
    pcPlatform.forwardSubscription = (streamerId, o) => { subAlerts.push([streamerId, o]); pcOpen(); return new Promise((r) => { release = r; }); };
    const slow = settled('subscription', { from_subject: SID.ann, to_subject: SID.bob, provider: 'stripe', metadata: { renewal: false, tier: 1 } });
    const applying = events.apply(slow);
    await pcCalled;
    await new Promise((r) => setImmediate(r));
    assert.deepStrictEqual(fed, [`sub:${slow.payload.transaction_id}`], 'the overlay alert does not wait for PowerChat');
    assert.strictEqual(await held(applying, 'the Billing event'), 'applied', 'the delivery is answered while PowerChat is still open');
    // A Vibes renewal (PowerChat only) is answered as well.
    const slowRenewal = settled('subscription', { from_subject: SID.ann, to_subject: SID.bob, provider: null, metadata: { renewal: true, tier: 1 } });
    assert.strictEqual(await held(events.apply(slowRenewal), 'a Vibes renewal'), 'applied');
    assert.strictEqual(subAlerts[subAlerts.length - 1][1].externalId, `billing:${slowRenewal.payload.transaction_id}`, 'and its alert was sent');
    release();
    pcPlatform.forwardSubscription = realForward;
    overlay.emit = realEmit;

    // The subscribe route keys its alert by the same Billing id, so the route and the settled event of one
    // transaction (a Vibes subscription bought again while past due is a renewal) are one alert on PowerChat.
    subAlerts.length = 0;
    require('../server/overlay/overlay-alerts').emit = async () => {};
    const billing = require('../server/monetization/billing-client');
    billing.subjectFor = async (id) => (id === 3 ? SID.bob : SID.ann);
    billing.request = async () => ({ transaction: { id: 'txn_01JAB2C3D4E5F6G7H8J9K0MNC3', metadata: { renewal: true, tier: 1, cost_bits: 500 } }, subscription: { id: 'sub_1', current_period_end: null } });
    billing.api.entitlement = async () => null;
    billing.api.tiers = async () => ({ tiers: [], default_price_cents: 500 });   // main's rule: the price is confirmed before a purchase
    billing.api.rates = async () => ({ bits_per_usd: 100 });                     // and the Vibes it takes
    const viaRoute = await require('../server/monetization/billing-actions').subscribe({ user: await db.getUserById(2), headers: {} }, { streamer: await db.getUserById(3), provider: 'bucks' });
    assert.strictEqual(viaRoute.status, 200, JSON.stringify(viaRoute.body));
    await post(settled('subscription', { transaction_id: 'txn_01JAB2C3D4E5F6G7H8J9K0MNC3', from_subject: SID.ann, to_subject: SID.bob, provider: null, metadata: { renewal: true, tier: 1 } }));
    assert.strictEqual(subAlerts.length, 2);
    assert.deepStrictEqual(subAlerts.map(([, o]) => o.externalId), ['billing:txn_01JAB2C3D4E5F6G7H8J9K0MNC3', 'billing:txn_01JAB2C3D4E5F6G7H8J9K0MNC3'], 'one PowerChat id for one Billing transaction');
    assert.deepStrictEqual(subAlerts[0][1], subAlerts[1][1], 'and the same alert');

    // The subscribe route's twin: a held PowerChat call holds neither the overlay feed's alert nor the buyer's answer
    // (the Vibes are spent by then; an answer that never comes reads as a failed purchase).
    const routeFed = [];
    require('../server/overlay/overlay-alerts').emit = async (a) => { routeFed.push(a.naturalKey); };
    pcPlatform.forwardSubscription = (streamerId, o) => { subAlerts.push([streamerId, o]); return new Promise(() => {}); };
    billing.request = async () => ({ transaction: { id: 'txn_01JAB2C3D4E5F6G7H8J9K0MND4', metadata: { renewal: false, tier: 1, cost_bits: 500 } }, subscription: { id: 'sub_2', current_period_end: null } });
    const routeReq = { user: await db.getUserById(2), headers: {} };
    const heldRoute = await held(require('../server/monetization/billing-actions').subscribe(routeReq, { streamer: await db.getUserById(3), provider: 'bucks' }), 'the subscribe route');
    assert.strictEqual(heldRoute.status, 200, JSON.stringify(heldRoute.body));
    assert.deepStrictEqual(routeFed, ['sub:txn_01JAB2C3D4E5F6G7H8J9K0MND4'], 'the overlay feed\'s alert went out');
    assert.strictEqual(subAlerts[subAlerts.length - 1][1].externalId, 'billing:txn_01JAB2C3D4E5F6G7H8J9K0MND4', 'and the PowerChat alert was sent');
    pcPlatform.forwardSubscription = realForward;
    delete process.env.LIVE_POWERCHAT_BILLING_SUBS;

    server.close();
    quiet('billing events: all checks passed');
    process.exit(0);
})().catch((err) => { quiet(err); process.exit(1); });
