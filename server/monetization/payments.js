/**
 * OpenVibe.Live — payment settings for the client: which ways to pay are shown, and the prices.
 *
 * OpenVibe.Billing runs every checkout, webhook, subscription and renewal since the cutover of 2026-10-17
 * (billing-actions.js); the provider adapters and their credentials live there. Live offers a way to pay when the
 * master switch `payments_enabled` and the provider's own switch (`stripe_enabled`, …; site_settings,
 * openvibe.network/admin → Payments) are on AND Billing reports the provider enabled (`GET /api/v1/rates`, which is
 * true only when Billing holds that provider's keys). Live keeps no provider keys. PowerChat has its own enablement.
 */
const db = require('../db/database');
const money = require('./money-authority');
const billing = require('./billing-client');

async function s(key) { return (await db.getSetting(key) || '').toString().trim(); }
async function b(key) { const v = await db.getSetting(key); return v === true || v === 'true' || v === 1 || v === '1'; }
async function n(key, dflt) { const v = parseFloat(await db.getSetting(key)); return Number.isFinite(v) ? v : dflt; }

async function isEnabled() { return await b('payments_enabled'); }

// Billing's provider availability, read at most once a minute. Unreachable Billing offers no card rail (a checkout
// would fail there anyway); the last answer is kept for up to 10 minutes so a short Billing restart hides nothing.
const PROVIDERS_FRESH_MS = 60_000;
const PROVIDERS_MAX_STALE_MS = 10 * 60_000;
// Live's provider names → Billing's adapters.
const BILLING_NAME = { paypal: 'paypal', stripe: 'stripe', crypto: 'nowpayments' };
let _providers = { at: 0, value: null, rates: null, pending: null };
// Billing's word on whether money is taken at all (the owner, 2026-12-22: not until OpenVibe is what it is meant to be):
// null only while Billing says `payments.open: true`, else the words every selling screen shows. The last word stands as
// long as the provider answer above; before the first one, and after it runs out, nobody can say, so nothing is sold.
const UNKNOWN = { title: 'We can’t check payments right now', message: 'Our billing isn’t answering, so nothing is for sale. Try again in a few minutes.', note: '', unknown: true };
let _closed = UNKNOWN;
let _bitsPerUsd = null;    // what a dollar costs in Vibes when a balance pays (Billing's rates)
let _subPriceUsd = null;   // a creator's membership when they set no price: Billing's own number
/** null when Billing says payments are open; { title, message, note } while they are closed; UNKNOWN when it does not say. */
function closedWords(rates) {
    const p = rates && rates.payments;
    if (p && p.open === true) return null;
    if (!p || p.open !== false) return UNKNOWN;
    const text = (v) => String(v || '').slice(0, 600);
    return { title: text(p.title) || 'Not for sale right now', message: text(p.message) || 'We are not taking payments right now.', note: text(p.note) };
}
async function billingRates() {
    const age = Date.now() - _providers.at;
    if (_providers.value && age < PROVIDERS_FRESH_MS) return _providers.rates;
    _providers.pending ||= billing.api.rates()
        .then((r) => { _providers = { at: Date.now(), value: (r && r.providers) || {}, rates: r || {}, pending: null }; _closed = closedWords(r); _subPriceUsd = Number(r && r.subscription && r.subscription.price_cents) / 100 || null; _bitsPerUsd = Number(r && r.bits_per_usd) || null; })
        .catch(() => { _providers.pending = null; _providers.failed = true; });
    await _providers.pending;
    if (_providers.value && Date.now() - _providers.at < PROVIDERS_MAX_STALE_MS) return _providers.rates;
    return null;
}
async function billingProviders() { const r = await billingRates(); return r ? (r.providers || {}) : {}; }

/** Billing's site-route fee on a subscription (the percent it adds to a site-routed PowerChat checkout), or null. */
async function billingSiteFeePct() {
    const r = await billingRates();
    const pct = r && r.subscription ? Number(r.subscription.site_route_fee_pct) : NaN;
    return Number.isFinite(pct) && pct >= 0 ? pct : null;
}

/** The closed words for a screen: null while things can be bought (Billing said so, within the times above). */
async function closed() {
    await billingProviders();
    if (!_providers.value || Date.now() - _providers.at >= PROVIDERS_MAX_STALE_MS) return UNKNOWN;
    return _closed || (_providers.failed ? UNKNOWN : null);   // an "open" Billing could not repeat just now is not a yes
}

/**
 * Whether OpenVibe is taking money at all, as one yes or no. True only while Billing itself says
 * payments.open is true; a Billing that does not answer is not a yes, so it counts as closed (the same rule the
 * selling screens use). Every board that would show a money figure asks this before it shows one.
 */
async function open() { return (await closed()) === null; }

/** Card, PayPal and crypto rails Live offers: master switch, the provider's switch, and Billing holds its keys. */
async function offered() {
    const out = Object.fromEntries(Object.keys(BILLING_NAME).map((p) => [p, false]));
    if (!await isEnabled()) return out;
    const on = await billingProviders();
    for (const p of Object.keys(out)) out[p] = await b(`${p}_enabled`) && on[BILLING_NAME[p]] === true;
    return out;
}

/** Public provider availability + pricing for the client. */
async function publicConfig() {
    const hb = require('./vibes');
    const closedNow = await closed();
    // PowerChat takes the money for Billing's intents, so it closes with everything else.
    const powerchatAvailable = !closedNow && await (async () => { try { return await require('../integrations/powerchat-checkout').isAvailable(); } catch { return false; } })();
    return {
        // "Something can be bought here": the card/PayPal master switch OR PowerChat.
        // (The old flag hid the subscribe modal entirely whenever the master switch was
        // off — even for streamers with PowerChat fully set up.)
        enabled: !closedNow && (await isEnabled() || powerchatAvailable),
        // Billing's own answer: { open: true }, or closed with the words to show in place of what sells (`unknown` when
        // Billing is not answering: not the same thing to tell a person as closed on purpose).
        payments: closedNow ? { open: false, ...closedNow } : { open: true },
        paymentsMaster: await isEnabled(),
        subSiteRouteFeePct: await n('sub_site_route_fee_pct', 10),
        // Bit-style: 100 bucks = $1 cashout. Buy packages carry a per-buck premium.
        cashoutBucksPerUsd: hb.CASHOUT_BUCKS_PER_USD,
        packages: hb.BUCKS_PACKAGES,
        minPurchaseBucks: await n('bucks_min_purchase_bucks', 100),
        subPriceUsd: _subPriceUsd || await n('sub_price_usd', 5),
        vibesPerUsd: _bitsPerUsd || await n('bucks_per_usd', 100),   // a membership paid from a balance costs price × this, rounded
        providers: {
            ...await offered(),
            // PowerChat tips as a money entry point. Deliberately INDEPENDENT of the
            // payments master switch — it has its own enablement (powerchat_enabled +
            // the site tips account), so Vibes can be bought via PowerChat even while
            // the card/PayPal rails are off. Lazy require: circular with this module.
            powerchat: powerchatAvailable,
        },
        // Who holds the money (OpenVibe.Billing) and whether money actions are paused.
        authority: money.authority(),
        moneyFrozen: await money.isFrozen(),
    };
}

module.exports = {
    isEnabled, publicConfig, offered, closed, open, closedWords, billingSiteFeePct,
    _resetProviders() { _providers = { at: 0, value: null, rates: null, pending: null }; _closed = UNKNOWN; },
    // settings accessors (for routes)
    _get: s, _bool: b, _num: n,
};
