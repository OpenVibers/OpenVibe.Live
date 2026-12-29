'use strict';
/**
 * Billing's Vibes scale for Live's own words (D13, from 12-11 00:00 UTC: 1.00 Vibes is a dollar, 500 units read 5.00).
 * Asked of Billing's public rates at most every five minutes, on a request (never at load: drill mode stays quiet); the
 * last answer stands while Billing is away; whole units until Billing first answers. Amounts stay units everywhere
 * else (the API, the database, Billing).
 *
 *   current()            → 0 or 2, asking Billing when the last answer is five minutes old
 *   known()              → whether Billing has answered since Live started: before, the 0 is a guess, not its scale
 *   text(units, scale)   → "5.00" at 2, "500" at 0 (the last known scale when none is given)
 */
const EVERY_MS = 300_000;
const state = { value: 0, at: 0, known: false };

async function current() {
    if (Date.now() - state.at > EVERY_MS) {
        state.at = Date.now();
        try {
            const r = await require('./billing-client').api.rates();
            state.value = Number(r && r.vibes_scale) === 2 ? 2 : 0;
            state.known = true;
        } catch { /* the last answer stands */ }
    }
    return state.value;
}

function text(units, scale = state.value) {
    const n = Number(units) || 0;
    if (scale === 2) return (n / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    return n.toLocaleString('en-US');
}

module.exports = { current, text, known: () => state.known, _state: state };
