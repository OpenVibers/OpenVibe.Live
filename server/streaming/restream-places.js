'use strict';
/**
 * Restream places by the order people first restream (migrations/0048_restream_places.sql; the owner's decision of
 * 2026-12-07): two places free, more through Billing's monthly plan (at Billing's price). The first 10 people to restream get every destination free, the
 * next 100 get 5, the next 500 get 3, then 2. Anyone who had more on launch day keeps them until 2027-03-08.
 *
 *   placesForRank(rank)         the free places a rank gives (0 = every destination)
 *   allowanceOf(userId)         { rank, places, limit, membership, bought_places, bought_until, grace_count, grace_until,
 *                               free_for_all } — the rank is taken the first time it is asked for (the first destination
 *                               a person adds)
 *   limitOf(row, nowMs)         how many destinations a slot may have now
 *   say(allowance)              the plain sentence the Go live page shows
 *   offerFor(userId, allowance) Billing's quote for more places, or the plan the person bought (null when none applies)
 *   buy(req, offer) / stop(req) buy the offer the person saw / stop its renewal, through Billing
 */
const db = require('../db/database');

// What Billing says a person holds (cached a minute a person; unreadable is neither, the rank's places still hold, and
// that is kept only a few seconds, so places someone paid for count again as soon as Billing answers):
// a membership's places (the owner's 12-07 §10: Plus restreams to 5, Pro to every destination), and the places a
// 'restream_places' plan bought (12-07 §9; Billing's restream places plan, scope = the places it brings).
// The person is the subject a purchase charges (billing-client subjectFor: their network link, else Network's map).
const MEMBER_PLACES = { plus: 5, pro: 10 };
const memberCache = new Map();
// Bumped by each purchase or stop: a read that began before one ends never stores its answer (it may predate the charge).
const memberWrites = new Map();
const forget = (userId) => { memberCache.delete(userId); memberWrites.set(userId, (memberWrites.get(userId) || 0) + 1); };
const HELD_MS = 60_000;
const UNREADABLE_MS = 5_000;
const chargedSubject = async (userId) => {
    try { return await require('../monetization/billing-client').subjectFor(userId); } catch (e) {
        if (e && e.kind === 'no_subject') return null;
        throw e;
    }
};
async function billingPlacesOf(userId, { billing = require('../monetization/billing-client').api, subjectOf = chargedSubject, nowMs = Date.now() } = {}) {
    const hit = memberCache.get(userId);
    if (hit && nowMs - hit.at < hit.ttl) return hit.value;
    const writes = memberWrites.get(userId) || 0;
    const value = { plan: null, bought: 0, bought_until: null };
    let ttl = HELD_MS;
    try {
        const subject = await subjectOf(userId);
        if (subject) {
            const out = await billing.entitlements(subject);
            for (const e of (out && out.entitlements) || []) {
                if (e.active === false) continue;
                if (e.kind === 'membership' && !value.plan) value.plan = String(e.scope);
                const n = Number.parseInt(e.scope, 10);
                if (e.kind === 'restream_places' && n > value.bought) { value.bought = n; value.bought_until = e.expires_at || e.ends_at || null; }
            }
        }
    } catch { value.plan = null; value.bought = 0; value.bought_until = null; ttl = UNREADABLE_MS; }
    if ((memberWrites.get(userId) || 0) === writes) memberCache.set(userId, { value, at: nowMs, ttl });
    return value;
}
const membershipOf = async (userId, opts) => (await billingPlacesOf(userId, opts)).plan;

const CAP = 10;                 // Live's limit of destinations a slot, whatever the places (restream-routes.js)
const TIERS = [[10, 0], [110, 5], [610, 3]];
const AFTER = 2;

function placesForRank(rank) {
    for (const [upTo, places] of TIERS) if (rank <= upTo) return places;
    return AFTER;
}

function limitOf(row, nowMs = Date.now()) {
    if (!row) return AFTER;
    const free = Number(row.places) === 0 ? CAP : Number(row.places);
    const graceOn = row.grace_until && Date.parse(row.grace_until) > nowMs;
    const grace = graceOn ? Number(row.grace_count) || 0 : 0;
    return Math.min(CAP, Math.max(free, grace));
}

/**
 * The person's row, taking the next rank the first time they add a destination (a unique rank: a race retries with
 * the next one). take: false only looks: someone who has not restreamed yet sees the rank they would get, unstored.
 */
async function allowanceOf(userId, nowMs = Date.now(), { take = true } = {}) {
    let row = await db.get('SELECT * FROM restream_places WHERE user_id = ?', [userId]);
    if (!row && !take) {
        const next = Number((await db.get('SELECT COALESCE(MAX(rank), 0) + 1 AS next FROM restream_places')).next);
        const places = placesForRank(next);
        return { rank: next, places, free_for_all: places === 0, limit: limitOf({ places }, nowMs), grace_count: 0, grace_until: null, preview: true };
    }
    for (let attempt = 0; !row && attempt < 5; attempt += 1) {
        try {
            row = await db.get(`INSERT INTO restream_places (user_id, rank, places)
                SELECT ?, COALESCE(MAX(rank), 0) + 1, 0 FROM restream_places
                ON CONFLICT (user_id) DO NOTHING RETURNING *`, [userId]);
            if (row) {
                const places = placesForRank(Number(row.rank));
                await db.run('UPDATE restream_places SET places = ? WHERE user_id = ?', [places, userId]);
                row = { ...row, places };
            } else {
                row = await db.get('SELECT * FROM restream_places WHERE user_id = ?', [userId]);
            }
        } catch (err) {
            // Two people took the same next rank at once: the unique rank refused one of them; ask again.
            if (!/unique|duplicate/i.test(String(err && err.message))) throw err;
        }
    }
    if (!row) throw new Error('restream places could not be assigned');
    const rank = Number(row.rank);
    const held = await billingPlacesOf(userId, { nowMs });
    const memberPlaces = held.plan ? (MEMBER_PLACES[held.plan] || 0) : 0;
    const bought = Math.min(CAP, held.bought);
    return {
        rank,
        places: Number(row.places),
        free_for_all: Number(row.places) === 0 || memberPlaces >= CAP || bought >= CAP,
        limit: Math.min(CAP, Math.max(limitOf(row, nowMs), memberPlaces, bought)),
        membership: held.plan,
        bought_places: bought,
        bought_until: bought ? held.bought_until : null,
        grace_count: Number(row.grace_count) || 0,
        grace_until: row.grace_until || null,
    };
}

const ordinal = (n) => {
    const s = n % 100 >= 11 && n % 100 <= 13 ? 'th' : ({ 1: 'st', 2: 'nd', 3: 'rd' }[n % 10] || 'th');
    return `${n}${s}`;
};

function say(a) {
    if (!a) return '';
    if (a.preview) return a.free_for_all ? `Restream now and you are the ${ordinal(a.rank)}: every destination free.` : `Restream now and you are the ${ordinal(a.rank)}: ${a.places} places free.`;
    const who = `You were the ${ordinal(a.rank)} person to restream`;
    const all = (n) => (n >= CAP ? 'every destination' : `${n} places`);
    if (a.bought_places && a.bought_places >= a.limit && a.places !== 0) return `You bought ${all(a.limit)}${a.bought_until ? ` until ${String(a.bought_until).slice(0, 10)}` : ''}. ${who}.`;
    if (a.membership && a.limit > (a.places || 0) && a.places !== 0) return `${a.membership === 'pro' ? 'Pro' : 'Plus'} member: ${all(a.limit)}. ${who}.`;
    if (a.free_for_all) return `${who}: every destination is free.`;
    const base = `${who}: ${a.places} places free.`;
    return a.limit > a.places && a.grace_until ? `${base} You keep the ${a.limit} you had until ${a.grace_until.slice(0, 10)}.` : base;
}

// ── More places through Billing (its restream places plan; off there until the owner switches it on and prices it) ──
const SITE = 'live';
const NOT_YET = 'More places are not on sale yet; a membership includes 5.';

/**
 * What the Go live page and the 402 offer: Billing's quote (the price is Billing's, never Live's), or the plan the
 * person already bought and whether it renews. Nothing to offer before the first destination or at every destination.
 */
async function offerFor(userId, a, { trace } = {}) {
    if (!a || a.preview || (a.limit >= CAP && !a.bought_places)) return null;
    const billing = require('../monetization/billing-client');
    let q;
    try { q = await billing.api.restreamPlaces(await billing.subjectFor(userId), { trace }); } catch {
        return { available: false, text: 'More places cannot be priced right now. Try again soon.' };
    }
    const plan = q && q.plan && q.plan.active ? q.plan : null;
    if (plan) {
        const day = String(plan.period_end || '').slice(0, 10);
        return { available: false, plan: { places: plan.places, period_end: plan.period_end, auto_renew: plan.auto_renew },
            can_stop: Boolean(plan.auto_renew), text: plan.auto_renew ? `Your places renew on ${day}.` : `Your places end on ${day} and do not renew.` };
    }
    if (a.limit >= CAP) return null;
    const o = q && q.available ? q.offer : null;
    if (!o || !(Number(o.places) > a.limit)) return { available: false, text: NOT_YET };
    const vs = require('../monetization/vibes-scale');
    const price = `${vs.text(o.cost_bits, await vs.current())} Vibes a month`;
    return { available: true, offer: o, places: o.places, price_text: price, text: `Get ${o.places >= CAP ? 'every destination' : `${o.places} places`} for ${price}.` };
}

/** The quote's offer as the browser sends it back: every field a whole number, unchanged, or null. */
function offerFromBody(v) {
    const o = v && typeof v === 'object' && !Array.isArray(v) ? v : null;
    const int = (x) => Number.isSafeInteger(x) && x >= 0;
    if (!o || !int(o.places) || o.places < 1 || !int(o.price_cents) || !int(o.cost_bits) || o.per !== 'month') return null;
    return { places: o.places, price_cents: o.price_cents, cost_bits: o.cost_bits, per: 'month' };
}

/**
 * One Billing write for the person, journaled and keyed like every money action (billing-actions.perform). Whatever the
 * answer, even none (Billing may have charged before the answer was lost), the places are read from Billing again.
 */
async function placesWrite(req, action, path, extra, { key, sid } = {}) {
    const actions = require('../monetization/billing-actions');
    const billing = require('../monetization/billing-client');
    const subject = sid || await billing.subjectFor(req.user.id);
    try {
        const { out } = await actions.perform({ action, path, body: { subject: billing.ref(subject), ...extra }, key: key || actions.actionKey(action, req),
            liveUserId: req.user.id, liveRef: 'restream_places', trace: req.headers });
        return out;
    } finally {
        forget(req.user.id);
    }
}

// One purchase a person at a time in this process, so the second of two at once sees the plan the first bought.
const buying = new Map();
async function oneAtATime(userId, fn) {
    const run = (buying.get(userId) || Promise.resolve()).then(fn);
    const tail = run.then(() => {}, () => {});
    buying.set(userId, tail);
    try { return await run; } finally { if (buying.get(userId) === tail) buying.delete(userId); }
}

/**
 * Buy the offer the person saw. Billing sells another month to a person whose plan still runs (it extends the plan), and
 * Live never offers that: a Buy from a tab that still shows the old offer, or a second click, would charge a second
 * month. So a new purchase asks Billing first and is refused, nothing charged, while a plan runs. A retry of a purchase
 * this key already sent goes on to Billing unchecked: Billing answers its receipt, never a second charge.
 */
async function buy(req, offer) {
    return await oneAtATime(req.user.id, async () => {
        const actions = require('../monetization/billing-actions');
        const billing = require('../monetization/billing-client');
        const key = actions.actionKey('restream_places', req);
        const sid = await billing.subjectFor(req.user.id);
        const sent = await db.get('SELECT status FROM billing_actions WHERE idempotency_key = ?', [key]);
        if (!sent || sent.status === 'refused') {
            const q = await billing.api.restreamPlaces(sid, { trace: req.headers });
            const plan = q && q.plan && q.plan.active ? q.plan : null;
            if (plan) {
                const day = String(plan.period_end || '').slice(0, 10);
                throw new billing.BillingCallError('refused', { status: 409, code: 'restream_places.already_bought',
                    detail: `You already have your places${day ? ` until ${day}` : ''}. Nothing was charged.` });
            }
        }
        return await placesWrite(req, 'restream_places', '/restream-places', { offer, site: SITE }, { key, sid });
    });
}
const stop = (req) => placesWrite(req, 'restream_places_cancel', '/restream-places/cancel', {});

module.exports = { placesForRank, limitOf, allowanceOf, say, membershipOf, offerFor, offerFromBody, buy, stop, CAP, NOT_YET, _memberCache: memberCache, _buying: buying };
