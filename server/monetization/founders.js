'use strict';
/**
 * Founders (the owner's decision of 2026-12-07 §8: "first 100 keep 100 % for a year + founder badge + wall"). Billing
 * holds the 100 seats and the year and pays founders their whole tips and subscriptions (OpenVibe.Billing
 * ops/founders.js); Live names who started streaming first. Every 15 minutes the first 100 people to go live, in the
 * order of their first stream, are named to Billing (idempotent: a founder already is a 200); a full house stops it.
 * Someone without a Network account link yet is skipped this round and named once linked.
 */
const db = require('../db/database');

const SEATS = 100;
const named = new Set();          // Live user ids Billing has confirmed since boot
let full = false;
const stats = { named: 0, skipped: 0, failed: 0, lastError: null, lastRunAt: null, full: false };

/** The first 100 people to go live, in the order of their first stream. */
async function firstStreamers(limit = SEATS) {
    return db.all(`SELECT user_id, MIN(COALESCE(started_at, created_at)) AS first FROM streams
        GROUP BY user_id ORDER BY first ASC, user_id ASC LIMIT ?`, [limit]);
}

// billing-client's calls are under .api (the first deploy passed the module itself: "billing.founder is not a function").
async function run({ billing = require('./billing-client').api, subjectOf = require('../auth/identity-sync').subjectOf } = {}) {
    stats.lastRunAt = new Date().toISOString();
    if (full) return stats;
    for (const row of await firstStreamers()) {
        const userId = Number(row.user_id);
        if (named.has(userId)) continue;
        const subject = await subjectOf(userId).catch(() => null);
        if (!subject) { stats.skipped += 1; continue; }
        try {
            await billing.founder(subject, { idempotencyKey: `live-founder:${subject}` });
            named.add(userId);
            stats.named += 1;
        } catch (err) {
            if ((err && err.status === 409) || (err && err.code === 'billing.founders_full')) { full = true; stats.full = true; break; }
            stats.failed += 1;
            stats.lastError = String((err && err.message) || err).slice(0, 200);
        }
    }
    if (stats.failed) console.warn(`[Founders] ${stats.failed} not named yet: ${stats.lastError}`);
    return stats;
}

function init() {
    if (!process.env.OV_OAUTH_CLIENT_SECRET || process.env.LIVE_FOUNDERS === 'off') return false;
    const jobs = require('../utils/jobs');
    jobs.every('founders-name', 15 * 60 * 1000, () => run(), { initialDelayMs: 2 * 60 * 1000, jitterMs: 30 * 1000 });
    return true;
}

function status() { return { ...stats, named_since_boot: named.size }; }
function _reset() { named.clear(); full = false; Object.assign(stats, { named: 0, skipped: 0, failed: 0, lastError: null, lastRunAt: null, full: false }); }

module.exports = { init, run, firstStreamers, status, _reset, SEATS };
