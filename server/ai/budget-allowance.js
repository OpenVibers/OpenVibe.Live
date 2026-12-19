'use strict';

// D28 v1 advisory read model only. AI reserves and settles independently at the provider boundary.
// This module has no network transport or dispatch authority: a quote MUST NOT replace the Live
// gate until the atomic AI dispatcher is enabled for the workflow by the rollout owner.
const WORKFLOWS = Object.freeze([
    'live.hero.slogans',
    'live.rundown.segment',
    'live.rundown.episode',
    'live.rundown.topic',
    'live.rundown.today',
]);
const allowed = new Set(WORKFLOWS);
const MAX_TTL_MS = 60_000;
const nullableInteger = (value) => value === null || (Number.isSafeInteger(value) && value >= 0);
const nullableBoolean = (value) => value === null || typeof value === 'boolean';

function unavailable(workflow, asOfMs = null, expiresAtMs = null) {
    return {
        version: 1, workflow, source: 'openvibe.ai', status: 'unavailable',
        as_of_ms: asOfMs, expires_at_ms: expiresAtMs,
        remaining_credit_micros: null, next_eligible_at_ms: null,
        free_route_available: null, remaining_cash_micros: null,
    };
}

function normalize(workflow, raw, now) {
    if (!allowed.has(workflow) || !raw || raw.version !== 1 || raw.workflow !== workflow
        || !Number.isSafeInteger(raw.as_of_ms) || raw.as_of_ms <= 0 || raw.as_of_ms > now
        || !Number.isSafeInteger(raw.expires_at_ms) || raw.expires_at_ms <= now
        || raw.expires_at_ms - raw.as_of_ms > MAX_TTL_MS
        || !['quoted', 'unavailable'].includes(raw.status)
        || !nullableInteger(raw.remaining_credit_micros) || !nullableInteger(raw.remaining_cash_micros)
        || !nullableInteger(raw.next_eligible_at_ms) || !nullableBoolean(raw.free_route_available)) return unavailable(workflow);
    if (raw.status === 'unavailable') return unavailable(workflow, raw.as_of_ms, raw.expires_at_ms);
    // Copy only the declared read model: no account, provider credential or other upstream metadata.
    return {
        version: 1, workflow, source: 'openvibe.ai', status: 'quoted',
        as_of_ms: raw.as_of_ms, expires_at_ms: raw.expires_at_ms,
        remaining_credit_micros: raw.remaining_credit_micros,
        next_eligible_at_ms: raw.next_eligible_at_ms, free_route_available: raw.free_route_available,
        remaining_cash_micros: raw.remaining_cash_micros,
    };
}

/** An injectable adapter for the future owner display. Transport (including timeout/auth) belongs to AI's client. */
function createAllowanceReader({ read, now = Date.now } = {}) {
    const cache = new Map();
    const pending = new Map();
    return async (workflow) => {
        if (!allowed.has(workflow) || typeof read !== 'function') return unavailable(workflow);
        const cached = cache.get(workflow);
        if (cached && cached.expires_at_ms > now() && cached.as_of_ms <= now()) return { ...cached };
        cache.delete(workflow);
        if (!pending.has(workflow)) {
            pending.set(workflow, Promise.resolve()
                .then(async () => normalize(workflow, await read(workflow), now()))
                .catch(() => unavailable(workflow))
                .then((quote) => {
                    if (quote.expires_at_ms !== null) cache.set(workflow, quote);
                    return quote;
                })
                .finally(() => { pending.delete(workflow); }));
        }
        return { ...await pending.get(workflow) };
    };
}

module.exports = { WORKFLOWS, createAllowanceReader };
