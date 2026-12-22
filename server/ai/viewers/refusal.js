/**
 * AI viewers — wait after a refused run (plan card 68, AI-MEDIA-02: "proper zero/temporary provider-refusal").
 *
 * A director pass or a fast reply that comes back empty (OpenVibe.AI over quota with 429, resting with 503, a failed
 * or refused run) used to be retried at the next cadence, and a chat message, a mention or a nudge pulls that pass
 * to within seconds. So a refusing provider got another billable request every few seconds while it said no.
 *
 * One backoff per worker: after a refusal the worker sends nothing to AI for `baseMs` (30 s), doubling for each
 * refusal in a row up to `maxMs` (10 min), and never less than AI's own retry-after. A run that comes back resets
 * it. Queued intents are kept, so the streamer is still answered once AI takes runs again. Nothing here posts or
 * calls a provider; the engine asks `remainingMs()` before it does.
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
    return {
        /** A run was refused or came back empty. `problem` is ai-service's lastProblem(). → the wait in ms. */
        refused(problem) {
            streak = Math.min(streak + 1, 20);
            let wait = Math.min(max, base * 2 ** (streak - 1));
            const retryAfter = problem && typeof problem === 'object' ? Number(problem.retry_after_seconds) : NaN;
            if (Number.isFinite(retryAfter) && retryAfter > 0) wait = Math.min(max, Math.max(wait, retryAfter * 1000));
            until = clock() + wait;
            return wait;
        },
        /** A run came back: the next refusal starts from the base wait again. */
        succeeded() { streak = 0; until = 0; },
        /** How long the worker must still wait before its next AI run; 0 = it may run. */
        remainingMs() { return until ? Math.max(0, until - clock()) : 0; },
        streak: () => streak,
    };
}

module.exports = { createRefusalBackoff, REFUSAL_BASE_MS, REFUSAL_MAX_MS };
