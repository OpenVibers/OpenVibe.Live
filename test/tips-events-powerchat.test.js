'use strict';
/**
 * A tip paid on OpenVibe.Tips reaches the creator's PowerChat overlay (server/tips/tips-events.js → powerchat-platform
 * forwardTip), only with LIVE_POWERCHAT_TIPS=1. The real tips.interaction.ready apply, the real PowerChat client and a
 * stubbed PowerChat upstream (global fetch):
 *   - off by default: nothing reaches PowerChat;
 *   - on: one POST /tips with externalId tips:<interaction id>, its Vibes amount, its public name and settle time;
 *     a redelivery, a second event for the same tip, or two at once send it once;
 *   - a hidden amount: a tip alert with no amount in it, never retried on a 5xx;
 *   - a tip paid on PowerChat is not sent back;
 *   - Tips' view is read again right before the send: hidden, reversed or amount hidden since, or a failed read,
 *     sends nothing; nor does a supporter gone anonymous (or renamed) since, or a changed amount: the earlier
 *     public name never leaves.
 *
 *   node --import ./test/helpers/pg-preload.mjs test/tips-events-powerchat.test.js
 */
const assert = require('assert');
const crypto = require('crypto');

process.env.NODE_ENV = 'test';
delete process.env.LIVE_POWERCHAT_TIPS;
const quiet = console.log;
console.log = () => {};
console.warn = () => {};

const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const ulid = () => Array.from(crypto.randomBytes(26), (b) => CROCKFORD[b % 32]).join('');
const SID = { bob: 'usr_01JAB2C3D4E5F6G7H8J9K0MNB2', ann: 'usr_01JAB2C3D4E5F6G7H8J9K0MNA1' };

(async () => {
    const db = require('../server/db/database');
    await db.initDb();
    const raw = db.getDb();
    await raw.prepare(`INSERT INTO users (id, username, display_name, email, password_hash, role) OVERRIDING SYSTEM VALUE
        VALUES (2, 'ann', 'Ann', 'ann@x', 'x', 'user'), (3, 'bob', 'Bob', 'bob@x', 'x', 'streamer')`).run();
    await raw.prepare("INSERT INTO linked_accounts (user_id, service, service_user_id, subject_id) VALUES (2, 'network', '102', ?), (3, 'network', '103', ?)").run(SID.ann, SID.bob);
    await db.setSetting('powerchat_enabled', 'true');
    await db.setSetting('powerchat_base_url', 'https://pc.example');
    await raw.prepare(`INSERT INTO powerchat_connections (user_id, powerchat_username, access_token, refresh_token, token_expires_at, scope)
        VALUES (3, 'bobpc', 'tok', 'ref', ?, 'profile:read tips:write alerts:trigger')`).run(Date.now() + 3600e3);
    const delivery = require('../server/chat/chat-delivery');
    delivery.event = async () => {};
    delivery.message = async () => 1;

    // PowerChat upstream.
    const sent = [];
    let answer = 200;
    globalThis.fetch = async (url, init) => {
        sent.push({ url: String(url), body: init && init.body ? JSON.parse(init.body) : null });
        const status = answer;
        return { ok: status < 400, status, headers: { get: () => null }, json: async () => (status < 400 ? { data: { ok: true } } : { error: { message: 'boom' } }) };
    };

    const { apply } = require('../server/tips/tips-events');
    const tips = new Map();
    const read = async (id) => { const v = tips.get(id); if (typeof v === 'function') return v(); return v || null; };
    const ready = (interaction_id) => ({
        event_id: `evt_${ulid()}`, event_type: 'tips.interaction.ready', source: 'tips', version: 1,
        payload: { interaction_id, creator: { type: 'user', id: SID.bob }, supporter: null, supporter_name: 'x', kind: 'tip', amount: 1, currency: 'vibes-bits', settlement: 'billing', payment_state: 'settled', delivery_state: 'queued', billing_txn_id: null, test: false },
    });
    const AT = '2026-12-24T18:00:00.000Z';
    const view = (over = {}, pub = {}) => ({
        origin: 'tips', settlement: 'billing', currency: 'vibes-bits', test: false, erased_at: null,
        supporter: { type: 'user', id: SID.ann }, supporter_name: 'Ann', privacy: { anonymous: false, hide_amount: false, private_message: false },
        payment: { state: 'settled' },
        public: { amount: 300, amount_hidden: false, supporter_name: 'Ann', hidden: false, at: AT, ...pub }, ...over,
    });
    const fresh = (v) => { const id = `tint_${ulid()}`; tips.set(id, v); return id; };

    // Off by default: the tip is recorded, nothing goes to PowerChat.
    const t0 = fresh(view());
    assert.strictEqual(await apply(ready(t0), { read }), 'applied');
    assert.strictEqual(sent.length, 0, 'switch off: nothing reaches PowerChat');

    process.env.LIVE_POWERCHAT_TIPS = '1';

    // On: one Vibes tip with its Tips id, its amount, its public name and when it settled.
    const t1 = fresh(view());
    const e1 = ready(t1);
    assert.strictEqual(await apply(e1, { read }), 'applied');
    assert.strictEqual(sent.length, 1, 'one PowerChat call');
    assert.strictEqual(sent[0].url, 'https://pc.example/api/dev/v1/streamers/bobpc/tips');
    assert.strictEqual(sent[0].body.externalId, `tips:${t1}`);
    assert.strictEqual(sent[0].body.amount, 300);
    assert.strictEqual(sent[0].body.currency, 'openvibe_vibes');
    assert.strictEqual(sent[0].body.tipperName, 'Ann');
    assert.strictEqual(sent[0].body.occurredAt, AT);

    // Twice: the same event again, another event for the same tip, and two at once for a new tip.
    assert.strictEqual(await apply(e1, { read }), 'duplicate');
    await apply(ready(t1), { read });
    assert.strictEqual(sent.length, 1, 'a repeat of the same tip sends nothing');
    const t1b = fresh(view());
    await Promise.all([apply(ready(t1b), { read }), apply(ready(t1b), { read })]);
    assert.strictEqual(sent.filter((s) => s.body.externalId === `tips:${t1b}`).length, 1, 'two at once: sent once');

    // The supporter hid the amount: a tip alert with no amount anywhere in it.
    sent.length = 0;
    const t2 = fresh(view({ privacy: { anonymous: true, hide_amount: true, private_message: false }, supporter: null },
        { amount: null, amount_hidden: true, supporter_name: 'Anonymous' }));
    assert.strictEqual(await apply(ready(t2), { read }), 'applied');
    assert.strictEqual(sent.length, 1);
    assert.strictEqual(sent[0].url, 'https://pc.example/api/dev/v1/streamers/bobpc/alerts/custom');
    assert.deepStrictEqual(sent[0].body, { actorName: 'Anonymous', message: 'sent a tip' });
    assert.ok(!/300|amount/i.test(JSON.stringify(sent[0].body)), 'no amount leaves');

    // A 5xx on that alert (it has no idempotency key) is not replayed into a second alert.
    sent.length = 0;
    answer = 503;
    const t2b = fresh(view({}, { amount: null, amount_hidden: true }));
    assert.strictEqual(await apply(ready(t2b), { read }), 'applied');
    assert.strictEqual(sent.length, 1, 'one try only');
    answer = 200;

    // Paid on PowerChat (Billing → Tips): not sent back.
    sent.length = 0;
    const t3 = fresh(view({ origin: 'billing-external', settlement: 'external', supporter: null }, { supporter_name: 'pcfan' }));
    assert.strictEqual(await apply(ready(t3), { read }), 'applied');
    assert.strictEqual(sent.length, 0, 'a PowerChat tip is not sent back to PowerChat');

    // Changed while it waited: the first read shows it, the read right before the send does not.
    const then = (first, second) => { let n = 0; return () => (n++ === 0 ? first : (typeof second === 'function' ? second() : second)); };
    const t4 = `tint_${ulid()}`;
    tips.set(t4, then(view(), view({}, { hidden: true })));
    assert.strictEqual(await apply(ready(t4), { read }), 'applied');
    const t5 = `tint_${ulid()}`;
    tips.set(t5, then(view(), view({ payment: { state: 'reversed' } })));
    await apply(ready(t5), { read });
    const t6 = `tint_${ulid()}`;
    tips.set(t6, then(view(), view({}, { amount: null, amount_hidden: true })));
    await apply(ready(t6), { read });
    const t7 = `tint_${ulid()}`;
    tips.set(t7, then(view(), () => { throw new Error('Tips answered 503'); }));
    await apply(ready(t7), { read });
    assert.strictEqual(sent.length, 0, 'hidden, reversed, amount hidden since, or a failed re-read: nothing sent');

    // anonymised-before-delivery: the supporter goes Anonymous after the first read; the earlier public name never
    // leaves, neither on a Vibes tip nor on an amount-hidden alert, nor when Tips still shows the old name with the
    // anonymous flag set. A changed amount is not sent either.
    const anon = view({ privacy: { anonymous: true, hide_amount: false, private_message: false }, supporter: null }, { supporter_name: 'Anonymous' });
    const t8 = `tint_${ulid()}`;
    tips.set(t8, then(view(), anon));
    assert.strictEqual(await apply(ready(t8), { read }), 'applied');
    const t9 = `tint_${ulid()}`;
    const hiddenAmt = { amount: null, amount_hidden: true };
    tips.set(t9, then(view({}, hiddenAmt), view({ privacy: { anonymous: true, hide_amount: true, private_message: false }, supporter: null }, { ...hiddenAmt, supporter_name: 'Anonymous' })));
    await apply(ready(t9), { read });
    const t10 = `tint_${ulid()}`;
    tips.set(t10, then(view(), view({ privacy: { anonymous: true, hide_amount: false, private_message: false } })));
    await apply(ready(t10), { read });
    const t11 = `tint_${ulid()}`;
    tips.set(t11, then(view(), view({}, { supporter_name: 'Ann B' })));
    await apply(ready(t11), { read });
    const t12 = `tint_${ulid()}`;
    tips.set(t12, then(view(), view({}, { amount: 200 })));
    await apply(ready(t12), { read });
    assert.ok(!sent.some((s) => /Ann/.test(JSON.stringify(s.body))), 'the earlier public name never reaches PowerChat');
    assert.strictEqual(sent.length, 0, 'anonymised, renamed or a changed amount since the first read: withheld');

    // Still the same public identity on the re-read: it goes as before.
    const t13 = `tint_${ulid()}`;
    tips.set(t13, then(view(), view()));
    await apply(ready(t13), { read });
    assert.strictEqual(sent.length, 1, 'unchanged since the first read: sent');
    assert.strictEqual(sent[0].body.tipperName, 'Ann');

    quiet('tips events → PowerChat: all checks passed');
    process.exit(0);
})().catch((err) => { quiet(err); process.exit(1); });
