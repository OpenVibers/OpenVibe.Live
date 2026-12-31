/**
 * AI viewers — wait after a refused run (plan card 68, AI-MEDIA-02: "proper zero/temporary provider-refusal").
 *
 * A director pass or a fast reply that AI refused (OpenVibe.AI over quota with 429, resting with 503, a failed run,
 * AI unreachable) used to be retried at the next cadence, and a chat message, a mention or a nudge pulls that pass
 * to within seconds. So a refusing provider got another billable request every few seconds while it said no.
 *
 * One backoff per worker: after a refusal the worker sends nothing to AI (director, fast reply, vision, fold) for
 * `baseMs` (30 s), doubling for each refusal in a row up to `maxMs` (10 min), and never less than the Retry-After AI
 * sent with THAT refusal (each run carries its own hint; see ai-run.js viewerAttempt()). A later refusal never
 * shortens a wait already set. A run AI took resets it. Queued intents are kept, so the streamer is still answered
 * once AI takes runs again. Runs that were never sent (no key, budget, stopped) change nothing.
 *
 * Runs overlap (a fast reply, a director pass, a fold), so each one takes a ticket from begin() when it is admitted.
 * A success clears the wait only when no run admitted after it was refused: an older success that comes back late
 * never erases a newer refusal's wait. A refusal always counts, whatever order the answers come back in (the
 * cautious side: at worst the viewers are quiet a little longer, never a new request to a provider that said no).
 * Nothing here posts or calls a provider; the engine asks `remainingMs()` before it does.
 */
'use strict';

const REFUSAL_BASE_MS = 30 * 1000;
const REFUSAL_MAX_MS = 10 * 60 * 1000;

function finite(v, fallback) { return typeof v === 'number' && Number.isFinite(v) ? v : fallback; }

function createRefusalBackoff({ now = () => Date.now(), baseMs = REFUSAL_BASE_MS, maxMs = REFUSAL_MAX_MS } = {}) {
    const base = Math.max(1000, finite(baseMs, REFUSAL_BASE_MS));
    const max = Math.max(base, finite(maxMs, REFUSAL_MAX_MS));
    const clock = () => { try { return finite(now(), Date.now()); } catch { return Date.now(); } };
    let streak = 0;
    let until = 0;
    let issued = 0;          // tickets handed out by begin()
    let refusedTicket = 0;   // the newest admitted run AI refused
    const remainingMs = () => (until ? Math.max(0, until - clock()) : 0);
    const ticketOf = (t) => (Number.isInteger(t) && t > 0 && t <= issued ? t : (issued += 1));
    return {
        /** A run is being admitted: → its ticket, handed back to refused()/succeeded() with its answer. */
        begin() { issued += 1; return issued; },
        /**
         * The run with `ticket` was refused. `hint.retryAfterMs` is AI's Retry-After for that run (or null).
         * → the wait now in force, in ms.
         */
        refused(ticket, hint) {
            const t = ticketOf(ticket);
            refusedTicket = Math.max(refusedTicket, t);
            streak = Math.min(streak + 1, 20);
            let wait = Math.min(max, base * 2 ** (streak - 1));
            const retryAfter = hint && typeof hint === 'object' ? Number(hint.retryAfterMs) : NaN;
            if (retryAfter > 0) wait = Math.min(max, Math.max(wait, retryAfter));   // NaN is ignored; a huge one is the cap
            // One reading of the clock: the wait is answered as of this refusal (with Date.now() standing in for a
            // broken clock, a second reading could fall a millisecond later and answer less than the wait just set).
            const at = clock();
            until = Math.max(until, at + wait);         // never shorten a wait already set (a longer hint stands)
            return Math.max(0, until - at);
        },
        /** The run with `ticket` was taken by AI. → false when a run admitted after it was refused (the wait stays). */
        succeeded(ticket) {
            const t = ticketOf(ticket);
            if (t < refusedTicket) return false;
            streak = 0;
            until = 0;
            return true;
        },
        /** How long the worker must still wait before its next AI run; 0 = it may run. */
        remainingMs,
        streak: () => streak,
    };
}

module.exports = { createRefusalBackoff, REFUSAL_BASE_MS, REFUSAL_MAX_MS };
