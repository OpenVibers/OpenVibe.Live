/**
 * OpenVibe.Live — Payments & Subscriptions API  (mounted at /api/payments)
 *
 * OpenVibe.Billing is the money ledger (since the cutover of 2026-10-17). Every action here asks it
 * (billing-actions.js): buying Vibes (PayPal / Stripe / crypto / PowerChat checkouts),
 * subscribing to a channel (tier 1, at the creator's price), cancelling and reading subscriptions.
 * Live keeps no money record. money_writes_frozen (money-authority.js) still refuses new money
 * actions. The old provider webhooks answer 410 with Billing's address: providers deliver there.
 */
const express = require('express');
const db = require('../db/database');
const { requireAuth, optionalAuth } = require('../auth/auth');
const pay = require('./payments');
const openvibeBucks = require('./vibes');
const money = require('./money-authority');
const billingActions = require('./billing-actions');
const billingClient = require('./billing-client');

const BILLING_WEBHOOK = { stripe: 'stripe', paypal: 'paypal', crypto: 'nowpayments' };
const router = express.Router();

// ── Public config (which providers are live + pricing) ───────
router.get('/wallet-state', async (_req, res) => {
    try {
        const value = await db.getSetting('money_writes_frozen');
        return res.set('Cache-Control', 'no-store').json({ money_writes_frozen: value === true || value === 'true' || value === 1 || value === '1' });
    } catch { return res.status(503).json({ error: 'Money switch unavailable' }); }
});

router.get('/config', async (req, res) => {
    res.json(await pay.publicConfig());
});

// ── The Vibes scale (one currency, D13) ─────────────────────
// 2 at par (from 2026-12-11), when 100 units read 1.00 Vibes; 0 before. Billing decides (its public rates, vibes_scale);
// Live asks at most every five minutes and keeps the last answer when Billing is away (0 until it first answers).
// known: false while Billing has not answered since Live started. That 0 is a guess, so a page names no count by it
// (500 units would read "500 Vibes" beside a wallet's 5.00), and nothing keeps it: the page's next question gets the answer.
const vibesScale = require('./vibes-scale');
router.get('/vibes-scale', async (_req, res) => {
    const scale = await vibesScale.current();
    const known = vibesScale.known();
    res.set('Cache-Control', known ? 'public, max-age=300' : 'no-store').json({ scale, known });
});

// While Billing takes no payments (payments.js closed()), every request that would take money gets its words, not "that way
// to pay is off". Spending Vibes someone already has is not that. True: answered.
async function refusedWhileClosed(res) {
    const words = await pay.closed();
    if (!words) return false;
    if (words.unknown) { res.status(503).json({ error: `${words.title}. ${words.message}`, code: 'billing_unavailable', unavailable: true }); return true; }
    res.status(409).json({ error: words.message, code: 'payments_closed', payments: { open: false, ...words } });
    return true;
}

// ── Buy Vibes ───────────────────────────────────────────
router.post('/bucks/checkout', requireAuth, money.guardWrite, async (req, res) => {
    const provider = String(req.body.provider || '').toLowerCase();
    if (await refusedWhileClosed(res)) return;
    // PowerChat purchases run on their own enablement (powerchat_enabled + site tips
    // account) — the master payments switch only gates the card/PayPal/crypto rails.
    if (!await pay.isEnabled() && provider !== 'powerchat') return res.status(403).json({ error: 'Payments are not enabled' });
    let bucks;
    try { bucks = openvibeBucks.normalizeBucks(req.body.bucks); } catch (e) { return res.status(400).json({ error: e.message }); }
    const minBucks = await pay._num('bucks_min_purchase_bucks', 100);
    if (bucks < minBucks) return res.status(400).json({ error: `Minimum purchase is ${vibesScale.text(minBucks, await vibesScale.current())} Vibes` });
    if (bucks > 1_000_000) return res.status(400).json({ error: 'Amount too large' });
    if (!['stripe', 'paypal', 'crypto', 'powerchat'].includes(provider)) return res.status(400).json({ error: 'Unknown payment provider' });
    if (provider !== 'powerchat' && !(await pay.offered())[provider]) return res.status(403).json({ error: 'That way to pay is not available right now' });
    try {
        const r = await billingActions.checkout(req, { provider, bucks });
        return res.status(r.status).json(r.body);
    } catch (err) {
        if (billingActions.sendError(res, err)) return;
        console.error('[Payments] billing checkout error:', err.message);
        return res.status(502).json({ error: 'Payment provider error. Try again.' });
    }
});

// PayPal buyer returns here after approving: Billing's PayPal intents come back with ?token=<PayPal order id>,
// and Billing captures and settles. Three answers, never mixed up: settled, closed, and not confirmed (Billing did not
// answer, or PayPal has not finished); `error` only when there is no such order or Billing refused it.
router.get('/paypal/return', async (req, res) => {
    try {
        const settled = await billingActions.paypalReturn(req.query.token);
        return res.redirect(settled ? '/?purchase=success' : settled === null ? '/?purchase=error' : '/?purchase=unconfirmed');
    } catch (err) {
        console.error('[Payments] billing paypal return:', err.detail || err.message);
        return res.redirect(err.code === 'billing.payments_closed' ? '/?purchase=closed' : err.kind === 'refused' ? '/?purchase=error' : '/?purchase=unconfirmed');
    }
});

// ── Subscriptions ────────────────────────────────────────────
router.post('/subscribe', requireAuth, money.guardWrite, async (req, res) => {
    const provider = String(req.body.provider || '').toLowerCase();
    // PowerChat subs run on PowerChat's own enablement; the payments master switch only
    // gates the card/PayPal/Vibes-purchase rails.
    const viaPowerchat = provider === 'powerchat' || provider === 'powerchat_site';
    if (provider !== 'bucks' && await refusedWhileClosed(res)) return;
    if (!await pay.isEnabled() && !viaPowerchat && provider !== 'bucks') return res.status(403).json({ error: 'Payments are not enabled' });
    if (provider === 'stripe' && !(await pay.offered()).stripe) return res.status(403).json({ error: 'Card subscriptions are not available right now' });
    if (process.env.LIVE_NETWORK_HANDLES === '1' && !req.body.subject_id) {
        return res.status(409).json({ error: 'Reload this channel to confirm who you are subscribing to.' });
    }
    const streamer = await require('../auth/usernames').activeUser(req.body.streamer, req.body.subject_id);
    if (!streamer) return res.status(404).json({ error: 'Streamer not found' });
    if (streamer.id === req.user.id) return res.status(400).json({ error: 'You cannot subscribe to yourself' });
    try {
        // The price the buyer was shown (the dialog sends it); Billing's own tier-1 price is confirmed either way.
        const quoted = req.body.price_cents;
        if (quoted !== undefined && quoted !== null && !(Number.isSafeInteger(quoted) && quoted > 0)) return res.status(400).json({ error: 'price_cents must be a whole number of cents' });
        // The full amount on the button pressed (a site-routed PowerChat checkout adds Billing's fee to the price).
        const quotedTotal = req.body.total_cents;
        if (quotedTotal !== undefined && quotedTotal !== null && !(Number.isSafeInteger(quotedTotal) && quotedTotal > 0)) return res.status(400).json({ error: 'total_cents must be a whole number of cents' });
        // The Vibes on the button (units of the balance), when it is paid from one.
        const quotedUnits = req.body.price_units;
        if (quotedUnits !== undefined && quotedUnits !== null && !(Number.isSafeInteger(quotedUnits) && quotedUnits > 0)) return res.status(400).json({ error: 'price_units must be a whole number of units' });
        const r = await billingActions.subscribe(req, { streamer, provider, autoRenewRaw: req.body.auto_renew, quotedCents: quoted ?? null, quotedTotalCents: quotedTotal ?? null, quotedUnits: quotedUnits ?? null });
        return res.status(r.status).json(r.body);
    } catch (err) {
        if (billingActions.sendError(res, err, { insufficientStatus: 402, insufficient: (d) => `Not enough Vibes${d.required ? ` (need ${d.required})` : ''}`, self: 'You cannot subscribe to yourself' })) return;
        console.error('[Payments] billing subscribe error:', err.message);
        return res.status(502).json({ error: 'Payment provider error. Try again.' });
    }
});

// My subscriptions
router.get('/subscriptions/mine', requireAuth, async (req, res) => {
    try { return res.json({ subscriptions: await billingActions.mySubscriptions(req.user.id, req.headers) }); }
    catch (err) {
        if (billingActions.sendError(res, err, { unavailable: 'Subscriptions unavailable right now — the billing service is not answering.' })) return;
        return res.status(503).json({ error: 'Subscriptions unavailable right now', unavailable: true });
    }
});

// The channel's memberships on OpenVibe.VIP (tiers) and other ways to support it (OpenVibe.Tips): public, the same
// for everyone, cached a minute (elsewhere.js).
router.get('/channel/:username/elsewhere', async (req, res) => {
    const out = await require('./elsewhere').forChannel(req.params.username);
    res.set('Cache-Control', 'public, max-age=60').json(out);
});

// Am I subscribed to this channel? + subscriber count + what Billing charges for tier 1 (the creator's price on VIP,
// else Billing's default; the site setting only while Billing does not answer, and then priceConfirmed is false:
// the dialog shows it but offers no way to buy, since Billing charges its own price; notSold: tier 1 is archived).
router.get('/channel/:username', optionalAuth, async (req, res) => {
    res.set('Cache-Control', 'private, no-store');
    const streamer = await require('../auth/usernames').activeUser(req.params.username);
    if (!streamer) return res.status(404).json({ error: 'Not found' });
    let subscribed = false, subscriberCount = null, billingUnavailable = false, billingPriceCents = null, notSold = false, memberPriceCents = null;
    try { ({ subscribed, subscriberCount, priceCents: billingPriceCents, notSold = false, memberPriceCents = null } = await billingActions.channelState(streamer, req.user || null, req.headers)); }
    catch { billingUnavailable = true; }
    const priceUsd = billingPriceCents ? billingPriceCents / 100 : await pay._num('sub_price_usd', 5);
    let powerchat = { direct: false, site: false };
    try { if (!await pay.closed()) powerchat = await require('../integrations/powerchat-checkout').subscribeRoutes(streamer.id); } catch { /* */ }
    // The site-route fee is Billing's (it adds it to the checkout), rounded as Billing rounds it. Without Billing's
    // answer the total is not known: the site route is not offered, and the site's own setting is only shown.
    const billingFeePct = await pay.billingSiteFeePct();
    const feeConfirmed = billingFeePct != null;
    if (!feeConfirmed) powerchat = { ...powerchat, site: false };
    const feePct = feeConfirmed ? billingFeePct : await pay._num('sub_site_route_fee_pct', 10);
    const siteFeeCents = Math.round(Math.round(priceUsd * 100) * feePct / 100);
    res.json({
        subject_id: await require('../auth/identity-sync').subjectOf(streamer.id),
        subscribed, subscriberCount, priceUsd, priceConfirmed: !!billingPriceCents, priceCents: billingPriceCents || null,
        ...(notSold ? { notSold: true } : {}), ...(billingUnavailable ? { unavailable: true } : {}),
        // The member's own price (what Billing renews them at), when the viewer is one.
        ...(subscribed && memberPriceCents ? { memberPriceCents } : {}),
        powerchat: { ...powerchat, feePct, feeConfirmed, siteFeeUsd: siteFeeCents / 100, siteTotalUsd: (Math.round(priceUsd * 100) + siteFeeCents) / 100 },
    });
});

// Cancel a subscription (at the period end; Billing cancels at the provider too).
router.post('/subscriptions/:id/cancel', requireAuth, money.guardWrite, async (req, res) => {
    try {
        const r = await billingActions.cancelSubscription(req, { id: req.params.id, streamerId: parseInt(req.body.streamerId, 10) || null });
        return res.status(r.status).json(r.body);
    } catch (err) {
        if (billingActions.sendError(res, err)) return;
        return res.status(502).json({ error: 'Could not cancel right now. Try again.' });
    }
});

// ── Provider webhooks: received by OpenVibe.Billing ──────────
// A provider dashboard still pointing here learns where to deliver; Live credits nothing.
for (const provider of ['stripe', 'paypal', 'crypto']) {
    router.all(`/webhook/${provider}`, (req, res) => res.status(410).json({
        error: 'Payment webhooks are received by OpenVibe.Billing now.',
        webhook_url: `${billingClient.publicUrl()}/webhooks/${BILLING_WEBHOOK[provider]}`,
    }));
}

module.exports = router;
