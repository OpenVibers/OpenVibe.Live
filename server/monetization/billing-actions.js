'use strict';
/**
 * Live's money actions, all on OpenVibe.Billing, the money ledger since the cutover of 2026-10-17 (ADR-012).
 *
 * Each function answers in the response shapes Live's routes and the SPA had before the cutover:
 *
 *   checkout (Buy Vibes)       → POST /intents {kind: purchase}           billing.intent.create
 *   PayPal return              → POST /intents/:id/capture                billing.intent.create
 *   donation / tip             → POST /transfers {kind: donation}         billing.transfer.create
 *   Vibes-paid media request   → POST /transfers {kind: paid_interaction} billing.transfer.create
 *   …and its refund            → POST /transfers/:id/refund               billing.transfer.create
 *   cashout request            → POST /cashouts                           billing.cashout.request
 *   recycle                    → POST /recycle                            billing.cashout.request
 *   subscribe (Vibes)          → POST /subscriptions {source: credit}     billing.subscription.manage
 *   subscribe (PowerChat/Stripe) → POST /intents {kind: subscription}     billing.intent.create
 *   cancel                     → POST /subscriptions/:id/cancel           billing.subscription.manage
 *   balance / history          → GET /balances/:s, /transactions          billing.balance.read
 *   subscriber perks, "subscribed?" → GET /entitlements/:s?streamer=      billing.entitlement.check
 *
 * Idempotency: every POST's key is derived once per Live action and kept in billing_actions
 * (live:<action>:<uuid>, or live:<action>:u<user>:c<client key> when the browser sent an
 * Idempotency-Key, or a natural key such as live:media_refund:<request id>). A retry of the same
 * action re-sends the same key and body, so Billing applies it at most once. billing_actions is a
 * request journal, not a balance: amounts in it are what Live asked for, never what anyone holds.
 */
const crypto = require('crypto');
const db = require('../db/database');
const config = require('../config');
const billing = require('./billing-client');
const { assertionFor } = require('../net/subject-assertion');
const money = require('../money/reasons');
const { BillingCallError, subjectFor, ref, api } = billing;

const base = () => config.baseUrl.replace(/\/+$/, '');

/** The key for one Live action. */
function actionKey(action, req) {
    const client = req && typeof req.get === 'function' ? req.get('Idempotency-Key') : null;
    if (client && /^[A-Za-z0-9._-]{8,100}$/.test(client) && req.user) return `live:${action}:u${req.user.id}:c${client}`;
    return `live:${action}:${crypto.randomUUID()}`;
}

function refOf(out) {
    if (!out) return null;
    const x = out.transaction || out.cashout || out.intent || out.subscription;
    return idOf(x);
}
/** An id as Billing writes them: a string that says something. */
function idOf(x) { return x && typeof x.id === 'string' && x.id.trim() ? x.id : null; }
// What each of these makes at Billing, by the path it is sent to. An answer without that id cannot be refunded, cancelled or
// found again, so it is no receipt: `{}`, `[]` and an empty body leave the action "unknown", and the same key brings the real one.
const MAKES = { '/transfers': 'transaction', '/recycle': 'transaction', '/cashouts': 'cashout', '/intents': 'intent', '/subscriptions': 'subscription' };

// The tries of each key on their way to Billing in this process (Live is one process, as onePerPair says), and whether
// Billing answered one of them. Two requests of one key at once (an API caller, a resent request): Billing stores a
// key's answer before it replies, so a twin it refused, or one that never reached it, says nothing about the other,
// which may charge. Such an outcome is not written over the pending row while the other is on its way, nor once
// Billing answered the other: that one writes what happened, and if it cannot, the row stays pending for the owner.
const _sending = new Map();   // idempotency key -> { tries, answered }

/**
 * Journal + call. Returns { out, replayed }. A key already done returns its stored answer without
 * calling Billing; a key already used with another body is refused; anything else is (re)sent.
 */
async function perform({ action, method = 'POST', path, body, key, liveUserId = null, liveRef = null, trace }) {
    // The person's own subject assertion (ADR-003, the 2026-11-06 amendment; plan H1): Billing checks
    // it against the person the money is for. Live mints it from the person's own token on the
    // request; without that token there is none, and the call travels the old way (the flag decides).
    const assertion = await assertionFor(trace, personOf(body));
    const d = db.getDb();
    const requestJson = JSON.stringify(body || {});
    const row = await d.prepare('SELECT * FROM billing_actions WHERE idempotency_key = ?').get(key);
    if (row) {
        if (row.request_json !== requestJson) throw new BillingCallError('refused', { status: 422, code: 'idempotency.key_reused', detail: 'that request id was already used for a different request' });
        if (row.status === 'done') return { out: JSON.parse(row.response_json || '{}'), replayed: true, actionId: row.id };
    } else {
        await d.prepare(`INSERT INTO billing_actions (action, idempotency_key, live_user_id, live_ref, method, path, request_json)
            VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`).run(action, key, liveUserId, liveRef, method, path, requestJson);
    }
    const id = (await d.prepare('SELECT id FROM billing_actions WHERE idempotency_key = ?').get(key)).id;
    // On its way to Billing: pending until Billing's answer is written down. A refused or failed try of the same key charged
    // nothing; this one may, so a restart while it waits, or a journal that cannot be written after it, leaves an action the
    // owner can resolve, never "charged nothing". Unknown stays unknown; done (a twin request of this key finished meanwhile) stays done.
    // Counted on its way before the row says so: a twin that ends meanwhile sees this one.
    const sending = _sending.get(key) || { tries: 0, answered: false };
    sending.tries++;
    _sending.set(key, sending);
    const leave = () => { if (--sending.tries === 0 && _sending.get(key) === sending) _sending.delete(key); };
    try {
        await d.prepare(`UPDATE billing_actions SET attempts = attempts + 1, status = CASE WHEN status IN ('unknown', 'done') THEN status ELSE 'pending' END,
            updated_at = ov_now() WHERE id = ?`).run(id);
    } catch (err) { leave(); throw err; }
    let answered = false;
    try {
        const out = await billing.request(method, path, { body, idempotencyKey: key, trace, assertion });
        answered = true;
        sending.answered = true;
        const made = method === 'POST' ? MAKES[path] : null;
        if (made && !idOf(out && out[made])) throw new BillingCallError('unknown', { status: 502, code: 'billing.receipt_unread', detail: `${path}: the answer names no ${made}` });
        await d.prepare(`UPDATE billing_actions SET status = 'done', http_status = 200, billing_ref = ?, response_json = ?, error = NULL, updated_at = ov_now() WHERE id = ?`)
            .run(refOf(out), JSON.stringify(out), id);
        return { out, replayed: !!out._replayed, actionId: id };
    } catch (err) {
        // A try that never reached Billing says nothing about an earlier one whose outcome is unknown, or one sent and never
        // answered (pending): that stays unknown. So is one Billing took and whose receipt could not be written here: it may
        // well have charged the person.
        const missed = answered || (row && ['unknown', 'pending'].includes(row.status)) ? 'unknown' : 'failed';
        const status = err instanceof BillingCallError ? ({ unknown: 'unknown', refused: 'refused' }[err.kind] || missed) : missed;
        const twin = ['refused', 'failed'].includes(status) && (sending.tries > 1 || sending.answered);
        if (twin) console.warn(`[Billing] ${action} ${key}: ${status}, but another request of this key is on its way or was answered; that one writes the outcome`);
        else try {
            await d.prepare("UPDATE billing_actions SET status = ?, http_status = ?, error = ?, updated_at = ov_now() WHERE id = ? AND status <> 'done'")
                .run(status, err.status || null, `${err.code || err.kind || 'error'}: ${String(err.detail || err.message).slice(0, 300)}`, id);
        } catch (journalErr) {
            // The journal cannot be written either: the row stays pending, as it was marked before the send.
            console.warn(`[Billing] ${action} ${key}: could not write its outcome (${journalErr.message}); left pending, resolve from /api/admin/money`);
        }
        if (status === 'unknown') console.warn(`[Billing] ${action} ${key}: outcome unknown (${err.detail || err.message}); resolve from /api/admin/money`);
        if (answered && !(err instanceof BillingCallError)) throw new BillingCallError('unknown', { status: 502, code: 'billing.receipt_unsaved', detail: 'the payment was taken but could not be written down here' });
        throw err;
    } finally {
        leave();
    }
}

// ── Errors → Live's usual { error } shapes ───────────────────
/**
 * msgs: { insufficient: string | (details) => string, insufficientStatus, self, unavailable }.
 * Returns { status, body } or null for errors that are not Billing's.
 */
function toLive(err, msgs = {}) {
    if (!(err instanceof BillingCallError)) return null;
    switch (err.kind) {
        case 'no_subject':
            return { status: 409, body: { error: err.detail, code: 'no_subject' } };
        case 'unavailable':
            return { status: 503, body: { error: msgs.unavailable || 'Billing is unavailable right now — nothing was charged. Please try again in a moment.', code: 'billing_unavailable', unavailable: true } };
        case 'unknown':
            return { status: 504, body: { error: 'Billing did not confirm this in time. Check your balance before trying again — it may have gone through.', code: 'billing_outcome_unknown' } };
        case 'misconfigured':
            return { status: 503, body: { error: 'Payments are unavailable right now (billing service configuration). Nothing was charged.', code: 'billing_misconfigured', unavailable: true } };
        default: break;
    }
    // Billing counts Vibes in "bits"; people read Vibes.
    const detail = String(err.detail || 'Request refused').replace(/\bbits\b/g, 'Vibes');
    switch (err.code) {
        case 'billing.insufficient_funds': {
            const m = typeof msgs.insufficient === 'function' ? msgs.insufficient(err.details || {}) : (msgs.insufficient || 'Insufficient Vibes');
            return { status: msgs.insufficientStatus || 400, body: { error: m, code: 'insufficient_funds' } };
        }
        case 'billing.self_dealing': return { status: 400, body: { error: msgs.self || 'You cannot send Vibes to yourself', code: 'self_dealing' } };
        // No payments by any method for now: a decision, with Billing's own words for the screen that asked.
        case 'billing.payments_closed': {
            const words = require('./payments').closedWords({ payments: { ...(err.details && err.details.payments), open: false } });
            return { status: 409, body: { error: detail, code: 'payments_closed', payments: { open: false, ...words } } };
        }
        case 'billing.frozen': return { status: 503, body: { error: 'Payments, donations and cashouts are paused for maintenance. Nothing was charged — please try again later.', code: 'billing_frozen' } };
        case 'billing.provider_disabled': return { status: 403, body: { error: 'Payments are not enabled', code: 'provider_disabled' } };
        case 'billing.provider_error': return { status: 502, body: { error: 'Payment provider error. Try again.', code: 'provider_error' } };
        case 'billing.invalid_subject': return { status: 409, body: { error: 'This account is not linked to an OpenVibe account yet — sign out and back in, then try again.', code: 'no_subject' } };
        case 'idempotency.key_reused': return { status: 409, body: { error: 'That request id was already used for a different request.', code: 'idempotency_key_reused' } };
        default: break;
    }
    if (/_not_found$/.test(String(err.code || ''))) return { status: 404, body: { error: detail, code: 'not_found' } };
    return { status: err.status === 409 ? 409 : 400, body: { error: detail.charAt(0).toUpperCase() + detail.slice(1), code: String(err.code || 'refused').replace(/^billing\./, '') } };
}

/** Route helper: answers a Billing failure; returns false for anything else (the caller handles it). */
function sendError(res, err, msgs) {
    const r = toLive(err, msgs);
    if (!r) return false;
    res.status(r.status).json(r.body);
    return true;
}

// ── Donations and paid interactions ──────────────────────────
function normalizeMessage(message, max) {
    if (message === undefined || message === null || message === '') return null;
    const t = String(message).trim();
    if (!t) return null;
    if (t.length > max) throw new Error(`Text must be ${max} characters or fewer`);
    return t;
}

const streamTarget = (streamId) => (streamId ? { service: 'live', type: 'stream', id: String(streamId) } : undefined);

/** The person a money body is about: the payer, the subscriber, the cash-out's owner. */
function personOf(body) {
    const b = body || {};
    for (const field of ['from', 'subject', 'subscriber', 'on_behalf_of']) {
        const v = b[field];
        const id = v && typeof v === 'object' ? v.id : v;
        if (typeof id === 'string' && /^usr_[0-9A-HJKMNP-TV-Z]{26}$/.test(id)) return id;
    }
    return null;
}

/** POST /api/funds/donate under Billing. Same result shape as vibes.donate() plus `balance`. */
async function donate(req, { toUserId, streamId, amount, message, goalId = null }) {
    const vibes = require('./vibes');
    const amt = vibes.normalizeBucks(amount);
    const msg = normalizeMessage(message, 300);
    const from = await subjectFor(req.user.id);
    const to = await subjectFor(toUserId, { role: 'recipient' });
    const body = { from: ref(from), to: ref(to), amount: amt, kind: 'donation', ...(streamTarget(streamId) ? { target: streamTarget(streamId) } : {}), ...(msg ? { message: msg } : {}), on_behalf_of: ref(from) };
    const { out, replayed } = await perform({ action: 'donation', path: '/transfers', body, key: actionKey('donation', req), liveUserId: req.user.id, liveRef: streamId ? `stream:${streamId}` : null, trace: req.headers });
    // The goal bar is a Live display counter (not money); a replayed request must not advance it twice.
    const goalResult = replayed ? null : await vibes.applyDonationToGoal(toUserId, amt, goalId);
    return {
        success: true, amount: amt, transactionId: out.transaction ? out.transaction.id : null,
        goal: goalResult ? goalResult.goal : null, goalReached: goalResult && goalResult.reached ? goalResult.goal : null,
        balance: out.balance && Number.isFinite(out.balance.credit) ? out.balance.credit : null, replayed,
    };
}

/**
 * Media request paid in Vibes: a paid interaction to the streamer. Returns { actionId, transactionId }.
 * Keyed by the request it pays for (`live:media_charge:<request id>`, ADR-012 rule 5), and linked
 * to it from the start, so a retried charge is replayed rather than taken twice.
 */
async function chargeMedia({ userId, streamerId, streamId, cost, label, requestId }) {
    if (!requestId) throw new Error('chargeMedia needs the media request id (its idempotency key)');
    const from = await subjectFor(userId);
    const to = await subjectFor(streamerId, { role: 'recipient' });
    const body = { from: ref(from), to: ref(to), amount: cost, kind: 'paid_interaction', ...(streamTarget(streamId) ? { target: streamTarget(streamId) } : {}), message: String(label || 'Media request').slice(0, 500), on_behalf_of: ref(from) };
    const { out, actionId } = await perform({ action: 'media_charge', path: '/transfers', body, key: `live:media_charge:${requestId}`, liveUserId: userId, liveRef: `media_request:${requestId}` });
    return { actionId, transactionId: out.transaction ? out.transaction.id : null };
}

/** Tie a media charge to the request it paid for, so a refund can find the Billing transfer. */
async function linkMediaCharge(actionId, requestId) {
    await db.getDb().prepare("UPDATE billing_actions SET live_ref = ?, updated_at = ov_now() WHERE id = ? AND action = 'media_charge'").run(`media_request:${requestId}`, actionId);
}

/** Refund a Vibes-paid media request through Billing. Resolves the refunded amount, or 0. */
async function refundMedia(request) {
    const charge = await db.getDb().prepare("SELECT * FROM billing_actions WHERE action = 'media_charge' AND live_ref = ? AND status = 'done' ORDER BY id DESC LIMIT 1").get(`media_request:${request.id}`);
    if (!charge || !charge.billing_ref) {
        console.warn(`[MediaQueue] refund of request ${request.id} skipped: no Billing charge on record for it`);
        return 0;
    }
    try {
        await perform({
            action: 'media_refund', path: `/transfers/${encodeURIComponent(charge.billing_ref)}/refund`,
            body: { amount: request.cost, reason: `Refund: ${String(request.title || 'media request').slice(0, 200)}` },
            key: `live:media_refund:${request.id}`, liveUserId: request.user_id, liveRef: `media_request:${request.id}`,
        });
        return request.cost;
    } catch (err) {
        console.warn(`[MediaQueue] Billing refund of request ${request.id} refused: ${err.code || err.kind || ''} ${err.detail || err.message}`);
        return 0;
    }
}

// ── Cashouts and recycling ───────────────────────────────────
async function requestCashout(req, { amount, paypalEmail }) {
    const vibes = require('./vibes');
    const amt = vibes.normalizeBucks(amount);
    const email = String(paypalEmail || '').trim();
    if (!email) throw new Error('PayPal email required');
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) throw new Error('Invalid PayPal email');
    const sid = await subjectFor(req.user.id);
    const body = { subject: ref(sid), amount: amt, payout_method: { type: 'paypal', address: email }, on_behalf_of: ref(sid) };
    const { out } = await perform({ action: 'cashout', path: '/cashouts', body, key: actionKey('cashout', req), liveUserId: req.user.id, trace: req.headers });
    const c = out.cashout || {};
    const holdMs = c.escrow_until ? Date.parse(c.escrow_until) - Date.now() : NaN;
    return {
        transaction_id: c.id, amount: c.amount_bits, usd_value: ((c.value_cents || 0) / 100).toFixed(2), status: 'escrow',
        hold_days: Number.isFinite(holdMs) ? Math.max(0, Math.round(holdMs / 86_400_000)) : config.openvibeBucks.escrowDays,
        escrow_until: c.escrow_until || null,
    };
}

async function recycle(req, amount) {
    const vibes = require('./vibes');
    const amt = vibes.normalizeBucks(amount);
    const sid = await subjectFor(req.user.id);
    const { out } = await perform({ action: 'recycle', path: '/recycle', body: { subject: ref(sid), amount: amt, on_behalf_of: ref(sid) }, key: actionKey('recycle', req), liveUserId: req.user.id, trace: req.headers });
    const b = out.balance || {};
    return { success: true, amount: amt, balance: b.credit, cashout_balance: b.payable };
}

// ── Reads ────────────────────────────────────────────────────
/** GET /api/funds/balance shape. Throws BillingCallError when Billing cannot answer. */
async function balance(liveUserId, trace) {
    const sid = await subjectFor(liveUserId);
    const b = await api.balance(sid, { trace, assertion: await assertionFor(trace, sid) });
    const per = Number(b.bits_per_usd) || 100;
    const usd = (n) => (Math.round(Number(n) || 0) / per).toFixed(2);
    return {
        balance: b.credit, usd_value: usd(b.credit),
        cashout_balance: b.payable, cashout_usd_value: usd(b.payable),
        pending_payouts: b.pending_payouts, authority: 'billing',
        // One currency (D13): Billing's scale, 2 at par from 2026-12-11, when 100 Vibes units read 1.00 Vibes.
        scale: Number(b.scale) === 2 ? 2 : 0,
    };
}

const LIVE_TYPE = { cashout_request: 'cashout', cashout_denied: 'refund', cashout_paid: 'cashout_paid' };
// Live's transaction type in the shared reason list (billing.money-reason@1).
const LIVE_REASON = { purchase: 'purchase:vibes', refund: 'refund', cashout_request: 'cashout_request', cashout_denied: 'cashout_denied', cashout_paid: 'cashout_paid', recycle: 'recycle', subscription: 'subscription', subscription_share: 'subscription_share' };
/** GET /api/funds/history rows in Live's transaction shape (the dashboard renders these). */
async function history(liveUserId, limit = 50, trace = null) {
    const sid = await subjectFor(liveUserId);
    const page = await api.transactions(sid, { limit: Math.min(200, Math.max(1, limit)) }, { trace, assertion: await assertionFor(trace, sid) });
    const txns = page.transactions || [];
    const people = await billing.liveUsersForSubjects(txns.flatMap((t) => [t.from_subject, t.to_subject]));
    return txns.map((t) => {
        const m = t.metadata || {};
        const mine = (t.entries || []).filter((e) => e.account && e.account.owner === sid && e.account.currency === 'vibes-bits');
        const amount = m.amount_bits ?? m.cost_bits ?? m.share_bits ?? m.bits ?? mine.reduce((a, e) => Math.max(a, Math.abs(e.amount)), 0);
        const from = people.get(t.from_subject);
        const to = people.get(t.to_subject);
        // The public words for this row (billing.money-reason@1), made here rather than in the browser.
        const key = t.type === 'donation' ? (t.from_subject === sid ? 'donation' : 'donation:received') : (LIVE_REASON[t.type] || t.type);
        const counterparty = t.from_subject === sid ? t.to_subject : t.to_subject === sid ? t.from_subject : null;
        const other = t.type === 'donation' && typeof counterparty === 'string' && billing.SUBJECT_RE.test(counterparty)
            ? people.get(counterparty) : null;
        const name = other && other.subject_id === counterparty && other.username ? `@${other.username}` : null;
        const d = money.describe(key, { site: 'live', subject: name ? { name, url: `https://openvibe.live/u/${encodeURIComponent(counterparty)}` } : null });
        return {
            id: t.id, type: LIVE_TYPE[t.type] || t.type, status: t.status, amount, created_at: t.created_at,
            message: m.message || null,
            label: d.text, subject: d.subject, reason_key: d.key,
            from_user_id: from ? from.id : (t.from_subject === sid ? liveUserId : null), to_user_id: to ? to.id : (t.to_subject === sid ? liveUserId : null),
            from_username: from ? from.username : null, from_display: from ? from.display_name : null,
            to_username: to ? to.username : null, to_display: to ? to.display_name : null,
        };
    });
}

// ── Checkout (Buy Vibes) ─────────────────────────────────────
const PROVIDER = { crypto: 'nowpayments' };

/**
 * The last step before a payment link leaves Live. Billing refuses a new intent while payments are closed, but a link can
 * outlive that answer: one built from an intent stored before the close (a repeated request), or while it closed. PowerChat
 * asks nobody before it takes the money, so Live asks Billing now, not its cache. Only a yes lets a link out: no answer, or
 * an answer that does not say, is the caller's billing_unavailable.
 */
async function assertPaymentsOpen() {
    const rates = await api.rates();
    const words = require('./payments').closedWords(rates);
    if (words && words.unknown) throw new BillingCallError('unavailable', { code: 'billing.payments_unknown', detail: 'Billing did not say that payments are open' });
    if (words) throw new BillingCallError('refused', { status: 409, code: 'billing.payments_closed', detail: words.message, details: { payments: rates.payments } });
}

async function checkout(req, { provider, bucks }) {
    const sid = await subjectFor(req.user.id);
    const pc = provider === 'powerchat' ? require('../integrations/powerchat-checkout') : null;
    if (pc && !await pc.isAvailable()) return { status: 400, body: { error: 'PowerChat purchases are not available right now' } };
    const body = {
        provider: PROVIDER[provider] || provider, kind: 'purchase', subject: ref(sid), bits: bucks,
        success_url: provider === 'paypal' ? `${base()}/api/payments/paypal/return` : `${base()}/?purchase=success`,
        cancel_url: `${base()}/?purchase=cancel`, on_behalf_of: ref(sid),
    };
    const { out } = await perform({ action: 'checkout', path: '/intents', body, key: actionKey('checkout', req), liveUserId: req.user.id, trace: req.headers });
    const intent = out.intent || {};
    const amountUsd = (intent.amount_cents || 0) / 100;
    if (pc) {
        const link = await pc.buildBillingPurchaseLink(intent);
        if (!link) return { status: 400, body: { error: 'PowerChat purchases are not available right now' } };
        await assertPaymentsOpen();
        return {
            status: 200,
            body: {
                url: link.url, powerchat: true, amountUsd, pinned: !!link.minted, expires_at: link.expiresAt || null,
                note: `Complete the $${amountUsd.toFixed(2)} tip on PowerChat — your Vibes are credited automatically once it confirms.`,
            },
        };
    }
    if (!out.checkout_url) return { status: 502, body: { error: 'Payment provider error. Try again.' } };
    await assertPaymentsOpen();
    return { status: 200, body: { url: out.checkout_url } };
}

/** PayPal sends the buyer back with ?token=<PayPal order id>: capture that intent through Billing. True: settled; false: not yet; null: no such order here. */
async function paypalReturn(token) {
    const row = await db.getDb().prepare(`SELECT * FROM billing_actions WHERE action IN ('checkout', 'subscribe_intent') AND status = 'done'
        AND (response_json::jsonb -> 'intent' ->> 'provider') = 'paypal' AND (response_json::jsonb -> 'intent' ->> 'provider_ref') = ? ORDER BY id DESC LIMIT 1`).get(String(token || ''));
    if (!row) return null;
    const intentId = JSON.parse(row.response_json).intent.id;
    const { out } = await perform({ action: 'paypal_capture', path: `/intents/${encodeURIComponent(intentId)}/capture`, body: {}, key: `live:paypal_capture:${intentId}`, liveUserId: row.live_user_id });
    return !!(out.intent && out.intent.status === 'settled');
}

// ── Subscriptions and entitlements ───────────────────────────
// VIP first (roadmap W10, proof flow 3): whether a member is subscribed to a creator, for showing it
// and for gates, is OpenVibe.VIP's entitlement answer (its projection of Billing's entitlements,
// through openvibe-sdk/vip with Live's service token, vip.entitlement.check). Billing's own answer
// stands in only when VIP cannot say (unknown, unreachable, no token), and a purchase decision
// (subscribe) always asks Billing. LIVE_VIP_ENTITLEMENTS=off asks Billing only.
let _vip = null;
function vipClient() {
    if (_vip) return _vip;
    const principal = require('../net/network-principal');
    const { createVipClient } = require('openvibe-sdk/vip');
    _vip = createVipClient({
        baseUrl: process.env.OV_VIP_INTERNAL_URL || 'http://127.0.0.1:4620',
        tokenClient: { authHeaders: async () => await principal.serviceHeaders('openvibe.vip'), invalidate: () => principal.invalidate('openvibe.vip') },
        timeoutMs: 2000,
    });
    return _vip;
}
async function entitlementOf(member, creator, trace = null) {
    if (process.env.LIVE_VIP_ENTITLEMENTS !== 'off') {
        const e = await vipClient().checkEntitlement({ subject: member, creator, product: 'live' });
        if (e && e.status !== 'unknown') return { active: !!e.active, via: 'vip' };
    }
    const e = await api.entitlement(member, creator, { trace, assertion: await assertionFor(trace, member) });
    return { active: !!(e && e.active), via: 'billing' };
}

function viewerOrNull(fn) { return fn().catch((e) => { if (e instanceof BillingCallError && e.kind === 'no_subject') return null; throw e; }); }

/**
 * The tier-1 price Billing will charge, confirmed before anything is bought. Without Billing's answer there is no
 * price to buy at (the site setting is only something to show); an archived tier 1 is not for sale (Billing refuses a
 * new membership of it); and a price the buyer was shown that is not Billing's any more is refused: a $12 channel is
 * never bought from a dialog that said $5.
 */
async function confirmedPrice(to, quotedCents) {
    const offer = tierOneOffer(await api.tiers(to).catch(() => null));
    if (!offer) return { refusal: { status: 503, body: { error: 'The price of this subscription could not be confirmed right now. Nothing was charged; try again in a moment.', price_unconfirmed: true } } };
    if (!offer.sold) return { refusal: { status: 409, body: { error: 'This channel does not sell memberships right now. Nothing was charged.', not_sold: true } } };
    const cents = offer.cents;
    if (quotedCents != null && Number(quotedCents) !== cents) return { refusal: priceChanged(cents) };
    return { cents };
}
function priceChanged(cents) {
    return { status: 409, body: { error: `This subscription costs $${(cents / 100).toFixed(2)}/month now. Nothing was charged; check the price and subscribe again.`, price_changed: true, price_cents: cents } };
}
const usd = (cents) => `$${(cents / 100).toFixed(2)}`;
/** What a price takes from a Vibes balance, in the balance's units, by the rate Billing debits with (rates.js bitsForValueCents); null when it does not say. */
async function unitsFor(cents) {
    const rates = await api.rates().catch(() => null);
    const per = Number(rates && rates.bits_per_usd);
    return per > 0 ? Math.max(0, Math.round((cents * per) / 100)) : null;
}
/**
 * The Vibes Billing's debit took, as its transaction says (metadata.cost_bits); null when the answer does not say.
 * Billing turns a price into Vibes at its rate of the moment it debits and does not hold that number to the one Live
 * sent (cost_bits), so a rate that changes after Live's last read of it takes another number; only Billing can refuse
 * that inside its debit. Live does not hide it: such an action is written down for the owner (/api/admin/money lists it
 * among those needing attention) and the buyer is told what was taken, never only "Subscribed!".
 */
function debitedUnits(out) {
    const n = out && out.transaction && out.transaction.metadata ? out.transaction.metadata.cost_bits : null;
    return Number.isSafeInteger(n) ? n : null;
}
const DEBIT_MISMATCH = 'billing.debit_mismatch';
async function debitMismatch(actionId, approved, taken) {
    const what = taken == null ? 'Billing’s answer does not say how many Vibes it took' : `Billing took ${taken} Vibes`;
    await db.getDb().prepare('UPDATE billing_actions SET error = ?, updated_at = ov_now() WHERE id = ?')
        .run(`${DEBIT_MISMATCH}: ${what}, not the ${approved} the buyer approved`, actionId);
    console.warn(`[Billing] subscribe action ${actionId}: ${what}, not the ${approved} approved; see /api/admin/money`);
    return {
        debit_mismatch: true, approved_units: approved, charged_units: taken,
        note: `Subscribed, but ${taken == null ? 'Billing did not say how many Vibes it took' : `Billing took ${taken} Vibes for it`}, not the ${approved} you were shown. The site owner has been told.`,
    };
}

/** The checkout Billing made asks another amount than the button the buyer pressed: no link, the new total named. */
function totalChanged(baseCents, totalCents) {
    const fee = totalCents - baseCents;
    return {
        status: 409,
        body: {
            error: `This subscription costs ${usd(totalCents)} this way now${fee > 0 ? ` (${usd(baseCents)} plus a ${usd(fee)} platform fee)` : ''}. Nothing was charged; check the price and subscribe again.`,
            price_changed: true, price_cents: baseCents, total_cents: totalCents,
        },
    };
}

/**
 * One subscribe at a time per buyer and channel. Two presses that each carry a key of their own (a double-click with no
 * Idempotency-Key, two tabs, an API caller) would both read "not subscribed" before either debit, and Billing, seeing two
 * keys, would charge twice and extend the paid period twice. The second waits for the first, then reads the membership
 * the first bought and is refused as already subscribed. The owner's replay of such a write (resolveAction) waits in the same
 * queue: it reads the membership and debits just as a press does. Live is one process (openvibe-live.service), so a map is
 * enough.
 */
const _subscribing = new Map();     // "<live user>:<live streamer>" -> the tail of that pair's queue
let _onSubscribeQueued = null;      // test hook: called when a subscribe waits for another of the same pair
async function onePerPair(pair, fn) {
    const before = _subscribing.get(pair);
    let done;
    const mine = new Promise((r) => { done = r; });
    const tail = (before || Promise.resolve()).then(() => mine);
    _subscribing.set(pair, tail);
    try {
        if (before) { if (_onSubscribeQueued) _onSubscribeQueued(pair); await before; }
        return await fn();
    } finally {
        done();
        if (_subscribing.get(pair) === tail) _subscribing.delete(pair);
    }
}

async function subscribe(req, opts) {
    return await onePerPair(`${req.user.id}:${opts.streamer.id}`, () => subscribeNow(req, opts));
}

async function subscribeNow(req, { streamer, provider, autoRenewRaw, quotedCents = null, quotedTotalCents = null, quotedUnits = null }) {
    const subscriber = await subjectFor(req.user.id);
    const to = await subjectFor(streamer.id, { role: 'recipient' });
    const ent = await api.entitlement(subscriber, to, { trace: req.headers, assertion: await assertionFor(req.headers, subscriber) });
    if (ent && ent.active) return { status: 409, body: { error: 'Already subscribed' } };
    const price = await confirmedPrice(to, quotedCents);
    if (price.refusal) return price.refusal;

    if (provider === 'bucks') {
        // The button said the price itself: Vibes add no fee.
        if (quotedTotalCents != null && Number(quotedTotalCents) !== price.cents) return totalChanged(price.cents, price.cents);
        // And it said how many Vibes that is: exactly those leave the balance, or none (the page may have worked them out
        // at the usual rate while Billing was not answering). Billing debits a price in cents at its rate of the moment it
        // debits, so the Vibes this press approves are confirmed now, even when the caller named none, and journalled with
        // the write (cost_bits): an owner's replay of it is refused once the rate takes another number (refuseSubscriptionReplay).
        const units = await unitsFor(price.cents);
        if (units == null) return { status: 503, body: { error: 'What this costs in Vibes could not be confirmed right now. Nothing was charged; try again in a moment.', price_unconfirmed: true } };
        if (quotedUnits != null && units !== Number(quotedUnits)) return { status: 409, body: { error: 'This subscription takes another number of Vibes now. Nothing was charged; check it and subscribe again.', price_changed: true, price_cents: price.cents, price_units: units } };
        // The debit is the confirmed price itself: Billing charges a body's price_cents as it stands (a body naming a
        // tier is priced again by Billing at the moment it debits, which a price change between the two reads, or an
        // owner's replay of this action much later, would turn into a charge nobody was shown). Without a tier Billing
        // keeps the pair's last tier, so a member whose last membership here was another tier is not sold one here.
        const lastTier = ent && ent.tier != null ? Number(ent.tier) : 1;
        if (lastTier !== 1) return { status: 409, body: { error: `Your membership of this channel is tier ${lastTier}; Live sells tier 1 only. Nothing was charged.`, tier_mismatch: true } };
        const autoRenew = autoRenewRaw === undefined ? true : !!autoRenewRaw;
        const body = { subscriber: ref(subscriber), streamer: ref(to), source: 'credit', price_cents: price.cents, cost_bits: units, auto_renew: autoRenew, on_behalf_of: ref(subscriber) };
        const { out, replayed, actionId } = await perform({ action: 'subscribe', path: '/subscriptions', body, key: actionKey('subscribe', req), liveUserId: req.user.id, liveRef: `streamer:${streamer.id}`, trace: req.headers });
        const sub = out.subscription || {};
        // A stored answer for this key is only a purchase if it debited. The owner may have closed the key without a
        // debit (reconcileSubscription: done, debited false); a buyer's retry of that key then bought nothing, and must
        // not be told "Subscribed!". Nor is a replayed purchase whose month has ended a membership now.
        if (replayed && (out.reconciled || out.debited === false)) {
            invalidateEntitlement(req.user.id, streamer.id);
            return { status: 409, body: { error: 'This subscription request was closed without a charge, so it bought nothing. Nothing was charged now; subscribe again to buy a month.', reconciled: true, debited: false } };
        }
        if (replayed && sub.current_period_end && !(Date.parse(sub.current_period_end) > Date.now())) {
            invalidateEntitlement(req.user.id, streamer.id);
            return { status: 409, body: { error: `This request was paid before, and the month it bought ended on ${String(sub.current_period_end).slice(0, 10)}. Nothing was charged now; subscribe again to buy a month.`, expired: true, current_period_end: sub.current_period_end } };
        }
        if (!replayed) {
            // Sub alert on the streamer's PowerChat overlay, keyed by the Billing transaction (the same id
            // Billing's settled event uses in billing-events.js, so a repeat of this alert is deduped). Not awaited:
            // PowerChat's retries (429 Retry-After waits) or an answer that never comes must hold neither the overlay
            // feed's alert nor the buyer's answer, whose Vibes are spent by now.
            const pc = require('../integrations/powerchat-platform');
            const txMeta = (out.transaction && out.transaction.metadata) || {};
            Promise.resolve().then(() => pc.forwardSubscription(streamer.id, {
                subscriberName: req.user.display_name || req.user.username || 'Someone',
                externalId: pc.billingExternalId(out.transaction ? out.transaction.id : sub.id), tier: String(txMeta.tier || sub.tier || 1),
                isResub: !!txMeta.renewal,
            })).catch(() => { /* non-critical */ });
            // The overlay alert feed: "X subscribed", keyed by the same Billing transaction.
            try {
                await require('../overlay/overlay-alerts').emit({
                    streamerId: streamer.id,
                    kind: 'sub',
                    who: { name: req.user.display_name || req.user.username || 'Someone', avatar: req.user.avatar_url || null },
                    amount: null,
                    text: null,
                    naturalKey: `sub:${out.transaction ? out.transaction.id : sub.id}`,
                });
            } catch { /* non-critical */ }
        }
        invalidateEntitlement(req.user.id, streamer.id);
        const taken = debitedUnits(out);
        const mismatch = taken === units ? null : await debitMismatch(actionId, units, taken);
        return { status: 200, body: { ok: true, subscription: { streamer: streamer.username, current_period_end: sub.current_period_end, auto_renew: !!sub.auto_renew }, ...mismatch } };
    }

    const viaPowerchat = provider === 'powerchat' || provider === 'powerchat_site';
    if (viaPowerchat) {
        const checkout = require('../integrations/powerchat-checkout');
        const routes = await checkout.subscribeRoutes(streamer.id);
        // The route is the one the buyer pressed: a streamer's own PowerChat that went away is never swapped for the
        // site's, which adds a fee nobody was shown.
        const wantSite = provider === 'powerchat_site';
        if (wantSite && !routes.site) return { status: 400, body: { error: 'PowerChat payments are not available right now' } };
        if (!wantSite && !routes.direct) {
            return { status: 409, body: { error: 'This channel’s own PowerChat is not connected right now. Nothing was charged; choose another way to subscribe.', route_unavailable: true } };
        }
        // What the buyer pays: the total the button showed, else the base plus Billing's site fee as Live shows it.
        let expectedTotal = quotedTotalCents != null ? Number(quotedTotalCents) : price.cents;
        if (quotedTotalCents == null && wantSite) {
            const pct = await require('./payments').billingSiteFeePct();
            if (pct == null) return { status: 503, body: { error: 'The platform fee of this subscription could not be confirmed right now. Nothing was charged; try again in a moment.', price_unconfirmed: true } };
            expectedTotal = price.cents + Math.round((price.cents * pct) / 100);
        }
        // A direct subscription is paid to the streamer's own PowerChat account, which Billing needs named.
        const account = wantSite ? null : await checkout.directAccount(streamer.id);
        if (!wantSite && !account) return { status: 400, body: { error: 'PowerChat payments are not available right now' } };
        const body = { provider: 'powerchat', kind: 'subscription', subject: ref(subscriber), streamer: ref(to), route: wantSite ? 'site' : 'direct', ...(account ? { receiving_account: account } : {}), auto_renew: !!autoRenewRaw, on_behalf_of: ref(subscriber) };
        const { out } = await perform({ action: 'subscribe_intent', path: '/intents', body, key: actionKey('subscribe_intent', req), liveUserId: req.user.id, liveRef: `streamer:${streamer.id}`, trace: req.headers });
        const intent = out.intent || {};
        // Billing priced the checkout itself: no link to pay unless it is the route pressed, at the tier price confirmed
        // and the full total shown (a fee that rose between the dialog and the checkout is a total nobody was shown).
        if (intent.route !== (wantSite ? 'site' : 'direct')) return { status: 409, body: { error: 'This way to pay changed. Nothing was charged; choose again.', route_unavailable: true } };
        if (!intentPriced(intent, price.cents)) return { status: 409, body: priceChanged(intentBase(intent) || price.cents).body };
        if (Number(intent.amount_cents) !== expectedTotal) return totalChanged(intentBase(intent) || price.cents, Number(intent.amount_cents) || 0);
        // A direct link goes only to the account Billing was told (a tip anywhere else grants nothing): a streamer who
        // reconnected another PowerChat account meanwhile gets no link from this checkout.
        const link = await checkout.buildBillingSubscribeLink(intent, streamer.id, { account });
        if (!link && !wantSite) return { status: 409, body: { error: 'This channel’s own PowerChat changed. Nothing was charged; choose again.', route_unavailable: true } };
        if (!link) return { status: 400, body: { error: 'PowerChat payments are not available right now' } };
        await assertPaymentsOpen();
        const totalUsd = (intent.amount_cents || 0) / 100;
        const feeUsd = (intent.fee_cents || 0) / 100;
        return {
            status: 200,
            body: {
                url: link.url, powerchat: true, route: link.mode, amountUsd: totalUsd, feeUsd, pinned: !!link.minted, expires_at: link.expiresAt || null,
                note: link.mode === 'direct'
                    ? `Tip $${totalUsd.toFixed(2)} on ${streamer.display_name || streamer.username}'s PowerChat — your subscription activates automatically once the tip confirms.`
                    : `Tip $${totalUsd.toFixed(2)} on OpenVibe's PowerChat (includes a $${feeUsd.toFixed(2)} platform fee) — your subscription activates automatically once the tip confirms.`,
            },
        };
    }

    if (provider === 'stripe') {
        const body = {
            provider, kind: 'subscription', subject: ref(subscriber), streamer: ref(to), auto_renew: true,
            success_url: `${base()}/u/${encodeURIComponent(to)}?sub=success`,
            cancel_url: `${base()}/u/${encodeURIComponent(to)}?sub=cancel`, on_behalf_of: ref(subscriber),
        };
        const { out } = await perform({ action: 'subscribe_intent', path: '/intents', body, key: actionKey('subscribe_intent', req), liveUserId: req.user.id, liveRef: `streamer:${streamer.id}`, trace: req.headers });
        // The card checkout is the confirmed price, the total its button showed: checked before the buyer is sent to it.
        if (!out.intent) return { status: 502, body: { error: 'Payment provider error. Try again.' } };
        if (!intentPriced(out.intent, price.cents)) return { status: 409, body: priceChanged(intentBase(out.intent) || price.cents).body };
        const cardTotal = quotedTotalCents != null ? Number(quotedTotalCents) : price.cents;
        if (Number(out.intent.amount_cents) !== cardTotal) return totalChanged(intentBase(out.intent) || price.cents, Number(out.intent.amount_cents) || 0);
        if (!out.checkout_url) return { status: 502, body: { error: 'Payment provider error. Try again.' } };
        await assertPaymentsOpen();
        return { status: 200, body: { url: out.checkout_url } };
    }
    return { status: 400, body: { error: 'Subscriptions support Stripe or Vibes' } };
}

function presentSub(s, people) {
    const st = people.get(s.streamer && s.streamer.id);
    return {
        id: s.id, streamer_id: st ? st.id : null, streamer_username: st ? st.username : null,
        streamer_display: st ? st.display_name : null, streamer_avatar: st ? st.avatar_url : null,
        tier: s.tier, provider: s.provider, status: s.status, auto_renew: s.auto_renew ? 1 : 0,
        cancel_at_period_end: s.cancel_at_period_end ? 1 : 0, price_cents: s.price_cents,
        current_period_end: s.current_period_end, started_at: s.created_at,
    };
}

async function mySubscriptions(liveUserId, trace = null) {
    const sid = await subjectFor(liveUserId);
    const out = await api.listSubscriptions({ subscriber: sid }, { trace, assertion: await assertionFor(trace, sid) });
    const subs = out.subscriptions || [];
    const people = await billing.liveUsersForSubjects(subs.map((s) => s.streamer && s.streamer.id));
    return subs.map((s) => presentSub(s, people));
}

/**
 * What Billing charges for Live's subscription (tier 1), as Billing's ops/tiers.js prices it: the creator's own tier-1
 * row when there is one (set on VIP), else the default. An archived row is not for sale: { sold: false }, never the
 * default. null when Billing did not answer.
 */
function tierOneOffer(t) {
    if (!t) return null;
    const one = (t.tiers || []).find((x) => Number(x.tier) === 1);
    if (one && one.status !== 'active') return { sold: false, cents: null };
    const cents = one ? Number(one.price_cents) : Number(t.default_price_cents);
    return cents > 0 ? { sold: true, cents } : null;
}
/** The tier price a subscription checkout was made at (Billing's metadata.tier_price_cents, else amount less fee). */
function intentBase(intent) {
    const m = (intent && intent.metadata) || {};
    const cents = Number(m.tier_price_cents) > 0 ? Number(m.tier_price_cents) : Number(intent && intent.amount_cents) - Number((intent && intent.fee_cents) || 0);
    return cents > 0 ? cents : null;
}
function intentPriced(intent, cents) { return intentBase(intent) === cents; }

/** { subscribed, subscriberCount, priceCents, notSold, memberPriceCents } for the channel page. */

async function channelState(streamer, viewer, trace = null) {
    const to = await viewerOrNull(() => subjectFor(streamer.id, { role: 'recipient' }));
    if (!to) return { subscribed: false, subscriberCount: 0 };
    const me = viewer ? await viewerOrNull(() => subjectFor(viewer.id)) : null;
    const [ent, list, tiers] = await Promise.all([
        me ? await entitlementOf(me, to, trace) : Promise.resolve(null),
        api.listSubscriptions({ streamer: to, status: 'active' }),
        api.tiers(to).catch(() => null),
    ]);
    const now = Date.now();
    const count = (list.subscriptions || []).filter((s) => !s.current_period_end || Date.parse(s.current_period_end) > now).length;
    const offer = tierOneOffer(tiers);
    // A member pays the price of their own membership (Billing renews at it), not the channel's tier price: that price
    // is theirs to see, and without it the channel's price is not what they pay.
    const subscribed = !!(ent && ent.active);
    const mine = subscribed ? (list.subscriptions || []).find((s) => s.subscriber && s.subscriber.id === me && Number(s.price_cents) > 0) : null;
    return {
        subscribed, subscriberCount: count, priceCents: offer && offer.sold ? offer.cents : null, ...(offer && !offer.sold ? { notSold: true } : {}),
        ...(mine ? { memberPriceCents: Number(mine.price_cents) } : {}),
    };
}

async function cancelSubscription(req, { id, streamerId }) {
    const sid = await subjectFor(req.user.id);
    const out = await api.listSubscriptions({ subscriber: sid }, { trace: req.headers, assertion: await assertionFor(req.headers, sid) });
    const subs = (out.subscriptions || []).filter((s) => s.subscriber && s.subscriber.id === sid);
    let sub = subs.find((s) => String(s.id) === String(id));
    if (!sub && streamerId) {
        const st = await viewerOrNull(() => subjectFor(streamerId, { role: 'recipient' }));
        sub = st ? subs.find((s) => s.streamer && s.streamer.id === st && s.status === 'active') : null;
    }
    if (!sub) return { status: 404, body: { error: 'Subscription not found' } };
    if (sub.status !== 'active' || sub.cancel_at_period_end) return { status: 200, body: { ok: true } };
    await perform({
        action: 'sub_cancel', path: `/subscriptions/${encodeURIComponent(sub.id)}/cancel`, body: { on_behalf_of: ref(sid) },
        key: `live:sub_cancel:${sub.id}:${sub.current_period_end || 'open'}`, liveUserId: req.user.id, trace: req.headers,
    });
    return { status: 200, body: { ok: true } };
}

// Subscriber perks (the sub badge sent to PowerChat's overlay, the AI's "subscriber" flag) are read
// synchronously on hot paths, so they come from a short-lived cache refreshed from Billing's
// entitlement check. The cache is a display aid, not authorization: an entry is trusted for 60 s,
// served stale at most 10 min while a refresh runs, and unknown means "not a subscriber".
const ENT_FRESH_MS = 60 * 1000;
const ENT_MAX_STALE_MS = 10 * 60 * 1000;
const _ent = new Map();       // "sub:streamer" -> { active, at }
const _entInflight = new Map();
function invalidateEntitlement(subscriberId, streamerId) { _ent.delete(`${subscriberId}:${streamerId}`); }
function refreshEntitlement(subscriberId, streamerId) {
    const k = `${subscriberId}:${streamerId}`;
    if (_entInflight.has(k)) return _entInflight.get(k);
    const p = (async () => {
        try {
            const [a, b] = await Promise.all([subjectFor(subscriberId), subjectFor(streamerId, { role: 'recipient' })]);
            const e = await entitlementOf(a, b);
            _ent.set(k, { active: !!(e && e.active), at: Date.now() });
        } catch (err) {
            if (err instanceof BillingCallError && err.kind === 'no_subject') _ent.set(k, { active: false, at: Date.now() });
        } finally { _entInflight.delete(k); }
        return _ent.has(k) ? _ent.get(k).active : false;
    })();
    _entInflight.set(k, p);
    return p;
}
function isSubscriberCached(subscriberId, streamerId) {
    if (!subscriberId || !streamerId) return false;
    const hit = _ent.get(`${subscriberId}:${streamerId}`);
    const age = hit ? Date.now() - hit.at : Infinity;
    if (age >= ENT_FRESH_MS) refreshEntitlement(subscriberId, streamerId).catch(() => {});
    return !!(hit && age < ENT_MAX_STALE_MS && hit.active);
}

// ── Operator view ────────────────────────────────────────────
async function adminStatus() {
    const d = db.getDb();
    const counts = Object.fromEntries((await d.prepare('SELECT status, COUNT(*) AS n FROM billing_actions GROUP BY status').all()).map((r) => [r.status, r.n]));
    const attention = await d.prepare(`SELECT id, action, idempotency_key, live_user_id, live_ref, status, error, attempts, created_at, updated_at FROM billing_actions WHERE status IN ('unknown', 'pending') OR (status = 'done' AND error LIKE '${DEBIT_MISMATCH}:%') ORDER BY id DESC LIMIT 50`).all();
    let reachable = null;
    try { reachable = (await api.ready()).ok; } catch { reachable = false; }
    let rates = null;
    try {
        const r = await api.rates();
        const pay = require('./payments');
        const live = {
            bits_per_usd: await pay._num('bucks_per_usd', 100), min_purchase_bits: await pay._num('bucks_min_purchase_bucks', 100),
            sub_price_cents: Math.round(await pay._num('sub_price_usd', 5) * 100), streamer_share_pct: await pay._num('sub_streamer_share_pct', 70),
            site_route_fee_pct: await pay._num('sub_site_route_fee_pct', 10), min_cashout_bits: config.openvibeBucks.minCashoutBucks, escrow_days: config.openvibeBucks.escrowDays,
        };
        const billingSide = {
            bits_per_usd: r.bits_per_usd, min_purchase_bits: r.min_purchase_bits, sub_price_cents: r.subscription && r.subscription.price_cents,
            streamer_share_pct: r.subscription && r.subscription.streamer_share_pct, site_route_fee_pct: r.subscription && r.subscription.site_route_fee_pct,
            min_cashout_bits: r.cashout && r.cashout.min_bits, escrow_days: r.cashout && r.cashout.escrow_days,
        };
        const drift = Object.keys(live).filter((k) => Number(live[k]) !== Number(billingSide[k])).map((k) => ({ rate: k, live: live[k], billing: billingSide[k] }));
        rates = { providers: r.providers || null, drift };
    } catch (err) { rates = { error: err.detail || err.message }; }
    return { internal_url: billing.baseUrl(), webhook_url: `${billing.publicUrl()}/webhooks/powerchat`, reachable, rates, actions: { counts, attention } };
}

/**
 * Whether a Vibes subscription write may be sent again, or why not. A write without its price (before Live sent the
 * confirmed price) would be priced by Billing at the moment of the replay: a debit nobody was shown. A priced one names
 * no tier (Billing would price a named tier again), so if it never reached Billing, the debit it makes now takes the
 * pair's tier as it is now and is not checked against the tier's status: Live checks both again first, as subscribe()
 * did when the buyer pressed the button. Tier 1 archived since, sold at another price since, or the pair's membership
 * at another tier: not replayed, and its outcome is read in Billing. Billing turns the price into Vibes at its rate of the
 * moment it debits, so a write is replayed only while that rate takes exactly the Vibes the buyer approved (its cost_bits).
 *
 * Nor is it replayed when the member holds this membership already, or it was paid or changed after the action was
 * made: subscribe() refused an active member, and a buyer's retry that went through carried a fresh key, so this key
 * either reached Billing with that purchase (nothing more to learn) or never did (sending it now debits a second
 * month nobody pressed for). Billing cannot be asked about a key without sending it, so the action is reconciled in
 * Live's journal, done with no debit, and the key can never debit again: { reconcile } names the membership.
 */
const journalTime = (t) => Date.parse(/[zZ]|[+-]\d\d:?\d\d$/.test(String(t)) ? String(t) : `${String(t).replace(' ', 'T')}Z`);
async function refuseSubscriptionReplay(body, key, row = {}) {
    const lookUp = 'Look it up in Billing by its idempotency key instead.';
    const cents = Number(body.price_cents);
    if (!(cents > 0)) {
        return { status: 409, body: { error: `This subscription was sent without the price the buyer was shown, so replaying it could charge another price. ${lookUp}`, unpriced: true, idempotency_key: key } };
    }
    const subscriber = body.subscriber && body.subscriber.id;
    const streamer = body.streamer && body.streamer.id;
    const pair = ((await api.listSubscriptions({ subscriber, streamer })).subscriptions || [])[0];
    const tier = pair && pair.tier != null ? Number(pair.tier) : 1;
    if (tier !== 1) {
        return { status: 409, body: { error: `Not replayed: this member’s membership of the channel is tier ${tier} now, and the replay would extend it at the tier-1 price. ${lookUp}`, replay_refused: true, tier_mismatch: true, idempotency_key: key } };
    }
    if (pair) {
        const now = Date.now();
        const active = !!(pair.current_period_end && Date.parse(pair.current_period_end) > now);
        const made = journalTime(row.created_at);
        const since = !!(pair.updated_at && Number.isFinite(made) && Date.parse(pair.updated_at) >= made);
        if (active || since) return { reconcile: { pair, why: active ? 'active' : 'changed_since' } };
    }
    const price = await confirmedPrice(streamer, cents);
    if (price.refusal) {
        const why = price.refusal.body.not_sold ? 'tier 1 of this channel is not sold now'
            : price.refusal.body.price_changed ? `tier 1 of this channel costs ${usd(price.refusal.body.price_cents)} now, not the ${usd(cents)} it was sent at`
                : 'Billing’s price for it could not be confirmed';
        return { status: price.refusal.status, body: { ...price.refusal.body, error: `Not replayed: ${why}. ${lookUp}`, replay_refused: true, idempotency_key: key } };
    }
    // The Vibes the buyer approved (cost_bits): Billing would debit the price at its rate now, which may take more of the
    // balance than the buyer was shown. A write without them, or a rate that takes another number now, is not replayed.
    const approved = body.cost_bits;
    if (!(Number.isSafeInteger(approved) && approved > 0)) {
        return { status: 409, body: { error: `Not replayed: this subscription was sent without the Vibes the buyer approved, so replaying it could take another number of Vibes. ${lookUp}`, replay_refused: true, unpriced: true, idempotency_key: key } };
    }
    const units = await unitsFor(cents);
    if (units == null) {
        return { status: 503, body: { error: `Not replayed: what ${usd(cents)} takes in Vibes now could not be confirmed. ${lookUp}`, replay_refused: true, price_unconfirmed: true, idempotency_key: key } };
    }
    if (units !== approved) {
        return { status: 409, body: { error: `Not replayed: ${usd(cents)} takes ${units} Vibes now, not the ${approved} the buyer approved. ${lookUp}`, replay_refused: true, price_changed: true, price_cents: cents, price_units: units, approved_units: approved, idempotency_key: key } };
    }
    return null;
}

/** Close a subscription action in the journal without sending it: done, no debit, the membership it found named. */
async function reconcileSubscription(row, { pair, why }) {
    const note = why === 'active'
        ? 'the member already holds this membership, so the action was closed without a debit'
        : 'the membership was paid or changed after this action was made, so the action was closed without a debit';
    const out = { reconciled: true, debited: false, reason: why, subscription: pair };
    await db.getDb().prepare(`UPDATE billing_actions SET status = 'done', billing_ref = ?, response_json = ?, error = NULL, updated_at = ov_now()
        WHERE id = ? AND status <> 'done'`).run(pair.id ? String(pair.id) : null, JSON.stringify(out), row.id);
    return {
        status: 200,
        body: {
            action: row.action, status: 'done', billing_ref: pair.id ? String(pair.id) : null, reconciled: true, debited: false, reason: why,
            paid_through: pair.current_period_end || null, idempotency_key: row.idempotency_key,
            note: `Not replayed: ${note}. Its key was never sent again; if it reached Billing before, Billing holds that one purchase.`,
        },
    };
}

/**
 * Owner: re-send an action whose outcome is unknown (same key, same body) to learn it. Only such a one: a refused or failed
 * action did nothing, the person was told so, and sending it again later (after a top-up, say) would charge them for a
 * press they were told had not worked.
 */
async function resolveAction(id) {
    const row = await db.getDb().prepare('SELECT action, live_user_id, live_ref FROM billing_actions WHERE id = ?').get(id);
    const streamer = row && row.action === 'subscribe' ? (/^streamer:(\d+)$/.exec(String(row.live_ref || '')) || [])[1] : null;
    return streamer ? await onePerPair(`${row.live_user_id}:${streamer}`, () => resolveNow(id)) : await resolveNow(id);
}

async function resolveNow(id) {
    const row = await db.getDb().prepare('SELECT * FROM billing_actions WHERE id = ?').get(id);   // as it is once its turn has come
    if (!row) return { status: 404, body: { error: 'No such action' } };
    if (row.status === 'done') return { status: 200, body: { action: row.action, status: 'done', billing_ref: row.billing_ref } };
    if (!['unknown', 'pending'].includes(row.status)) {
        return { status: 409, body: { error: `Not sent again: this action was ${row.status === 'refused' ? 'refused by Billing' : 'never carried out'} and charged nothing (${row.error || 'no reason kept'}).`, status: row.status, idempotency_key: row.idempotency_key } };
    }
    const body = JSON.parse(row.request_json);
    if (row.action === 'subscribe') {
        const refusal = await refuseSubscriptionReplay(body, row.idempotency_key, row);
        if (refusal && refusal.reconcile) return await reconcileSubscription(row, refusal.reconcile);
        if (refusal) return refusal;
    }
    const { out } = await perform({ action: row.action, method: row.method, path: row.path, body, key: row.idempotency_key, liveUserId: row.live_user_id, liveRef: row.live_ref });
    // A replayed Vibes subscription is held to the Vibes its buyer approved, as a press is (debitedUnits).
    const taken = row.action === 'subscribe' ? debitedUnits(out) : null;
    const mismatch = row.action === 'subscribe' && taken !== body.cost_bits ? await debitMismatch(row.id, body.cost_bits, taken) : null;
    return { status: 200, body: { action: row.action, status: 'done', billing_ref: refOf(out), ...mismatch } };
}

module.exports = {
    actionKey, perform, toLive, sendError,
    donate, chargeMedia, linkMediaCharge, refundMedia, requestCashout, recycle, balance, history,
    checkout, paypalReturn, subscribe, mySubscriptions, channelState, cancelSubscription,
    isSubscriberCached, refreshEntitlement, invalidateEntitlement, adminStatus, resolveAction,
    entitlementOf,
    _reset() { _ent.clear(); _entInflight.clear(); _vip = null; _sending.clear(); },
    _onSubscribeQueued(fn) { _onSubscribeQueued = fn || null; },
};
