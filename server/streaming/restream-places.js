'use strict';
/**
 * Restream places by the order people first restream (migrations/0048_restream_places.sql; the owner's decision of
 * 2026-12-07): two places free, more for $5 a month. The first 10 people to restream get every destination free, the
 * next 100 get 5, the next 500 get 3, then 2. Anyone who had more on launch day keeps them until 2027-03-08.
 *
 *   placesForRank(rank)         the free places a rank gives (0 = every destination)
 *   allowanceOf(userId)         { rank, places, limit, grace_count, grace_until, free_for_all } — the rank is taken
 *                               the first time it is asked for (the first destination a person adds)
 *   limitOf(row, nowMs)         how many destinations a slot may have now
 *   say(allowance)              the plain sentence the Go live page shows
 */
const db = require('../db/database');

// A membership's places (the owner's 12-07 §10): Plus restreams to 5, Pro to every destination. Read from Billing's
// entitlements, cached a minute a person; unreadable is no membership (the rank's places still hold).
const MEMBER_PLACES = { plus: 5, pro: 10 };
const memberCache = new Map();
async function membershipOf(userId, { billing = require('../monetization/billing-client').api, subjectOf = require('../auth/identity-sync').subjectOf, nowMs = Date.now() } = {}) {
    const hit = memberCache.get(userId);
    if (hit && nowMs - hit.at < 60_000) return hit.plan;
    let plan = null;
    try {
        const subject = await subjectOf(userId);
        if (subject) {
            const out = await billing.entitlements(subject);
            const m = (out && out.entitlements || []).find((e) => e.kind === 'membership' && e.active !== false);
            plan = m ? String(m.scope) : null;
        }
    } catch { plan = null; }
    memberCache.set(userId, { plan, at: nowMs });
    return plan;
}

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
        return { rank: next, places, free_for_all: places === 0, limit: limitOf({ places }, nowMs), grace_count: 0, grace_until: null, preview: true,
            more: { price_usd_month: 5, note: 'More places for $5 a month are coming; a membership includes 5.' } };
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
    const member = await membershipOf(userId, { nowMs });
    const memberPlaces = member ? (MEMBER_PLACES[member] || 0) : 0;
    return {
        rank,
        places: Number(row.places),
        free_for_all: Number(row.places) === 0 || memberPlaces >= CAP,
        limit: Math.min(CAP, Math.max(limitOf(row, nowMs), memberPlaces)),
        membership: member,
        grace_count: Number(row.grace_count) || 0,
        grace_until: row.grace_until || null,
        more: { price_usd_month: 5, note: 'More places for $5 a month are coming; a membership includes 5.' },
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
    if (a.membership && a.limit > (a.places || 0) && a.places !== 0) return `${a.membership === 'pro' ? 'Pro' : 'Plus'} member: ${a.limit >= CAP ? 'every destination' : `${a.limit} places`}. ${who}.`;
    if (a.free_for_all) return `${who}: every destination is free.`;
    const base = `${who}: ${a.places} places free.`;
    return a.limit > a.places && a.grace_until ? `${base} You keep the ${a.limit} you had until ${a.grace_until.slice(0, 10)}.` : base;
}

module.exports = { placesForRank, limitOf, allowanceOf, say, membershipOf, CAP, _memberCache: memberCache };
