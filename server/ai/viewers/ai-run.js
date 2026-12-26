/**
 * AI viewers' runs on OpenVibe.AI (roadmap WS-O task 2). The director's rules, the fast reply, the memory fold and
 * the clone brief are AI's versioned templates live.viewers.*; Live sends the context it builds (roster, settings,
 * transcript, chat, memories).
 *
 * provider: null = the site's AI (the admin switch and the daily budget apply); { credentialSubject } = the
 * streamer's own key stored in OpenVibe.AI (a run with credential { subject }, metered as 'byo'); anything else —
 * a key that never moved to AI, or none — keeps the streamer's viewers quiet, never falling back to the site's AI.
 * With "Nothing leaves this computer" on (local-only.js), a run goes out only on the streamer's own credential while
 * their AI source is their own computer, checked on their config read right before the request. carries names the
 * senses whose text is in the input ('hear', 'see'): a prompt built before the switch went on is refused with it.
 */
'use strict';
const aiService = require('../ai-service');
const llm = require('../llm');
const localOnly = require('./local-only');

/**
 * One viewer run, with what happened to it (each call gets its own answer; nothing is read from shared state):
 *   { kind: 'ok', result }          AI answered with a usable output; result = { output, usage, model, cost, latencyMs }
 *   { kind: 'quiet' }               AI took and finished the run but gave nothing usable (stub provider, no output)
 *   { kind: 'skipped', reason }     nothing was sent: no own key in AI, AI off, the site's AI off or over budget, the
 *                                   worker stopped/paused (or was fenced), or "Nothing leaves this computer" refused it
 *   { kind: 'refused', status, code, retryAfterMs }
 *                                   AI was asked and said no (429 quota, 503 resting, a failed run) or could not be
 *                                   reached; retryAfterMs is AI's own Retry-After for THIS request, or null
 * onDispatch / onUnsent / onRefused(status) say whether the request left, never left, or was refused admission
 * (ai-service.js), so a caller can tell a retry that cannot bill from one that might bill twice.
 */
async function viewerAttempt(workflow, input, { provider = null, ownerUserId = null, kind, role, guard = null, carries = null, idempotencyKey = null, onDispatch = null, onUnsent = null, onRefused = null, prepareInput = null }) {
    const unsent = () => { try { if (typeof onUnsent === 'function') onUnsent(); } catch { /* */ } };
    const skip = (reason) => { unsent(); return { kind: 'skipped', reason }; };
    const own = provider ? provider.credentialSubject : null;
    if (provider && !own) return skip('no_key');
    if (!aiService.enabled()) return skip('ai_off');
    // The site's AI never runs a job while the switch is on, whatever the worker's older snapshot chose; nor does a
    // prompt that took in speech or frame text before the switch went on, even on their own computer.
    const local = () => localOnly.allowsRunNow(ownerUserId, !!own, carries);
    const fence = async () => (!guard || await guard()) && await local();
    try {
        if (!own && !(await llm.isEnabled() && await llm.withinBudget())) return skip('site_ai_off_or_budget');
        // Final admission for stop/Kill fences after the budget preflight awaits: never start a provider request for a
        // worker that stopped while preflight was in flight.
        if (guard && !await guard()) return skip('stopped');
        if (!await local()) return skip('local_only');
    } catch { return skip('preflight_failed'); }
    const started = Date.now();
    // prepareInput builds time-sensitive input after the fence above passed; it gets the fence and must await it as its
    // last step (after its own reads), so the switch is read right before the request even when preparing took a while.
    // A prepareInput that answers null sends nothing: the run is skipped (cancelled), never counted as AI refusing it.
    const prepare = prepareInput && (() => prepareInput(fence));
    const { run: r, cancelled, problem } = await aiService.runOutcome(workflow, input, { attribution: aiService.ownerRef(ownerUserId), credentialSubject: own || null, waitMs: 60000, guard: fence, idempotencyKey, onDispatch, onUnsent, onAdmissionRefused: onRefused, prepareInput: prepare });
    if (cancelled && !r) return { kind: 'skipped', reason: 'stopped' };
    await aiService.meter(r, { kind, role, ownerUserId, source: 'ai_viewers', provider: own ? 'byo' : 'openvibe-ai' });
    if (!r) return refusedFrom(problem);
    if (!['succeeded', 'cached'].includes(r.status)) {
        const err = r.error && typeof r.error === 'object' ? r.error : {};
        return refusedFrom({ status: 0, code: err.code || `run.${r.status || 'unfinished'}`, retry_after_seconds: err.retry_after_seconds });
    }
    const output = aiService.usable(r);
    if (!output) return { kind: 'quiet' };
    return {
        kind: 'ok',
        result: {
            output,
            usage: { input: (r.usage && r.usage.tokens_in) || 0, output: (r.usage && r.usage.tokens_out) || 0, cached: 0 },
            model: (r.provenance && r.provenance.model) || null, cost: (r.usage && r.usage.cost_usd) || 0, latencyMs: Date.now() - started,
        },
    };
}

function refusedFrom(problem) {
    const p = problem && typeof problem === 'object' ? problem : {};
    const secs = Number(p.retry_after_seconds);
    return { kind: 'refused', status: Number(p.status) || 0, code: String(p.code || 'ai.no_answer').slice(0, 80), retryAfterMs: secs > 0 ? secs * 1000 : null };   // a huge hint stays huge (refusal.js caps it)
}

/**
 * → { output, usage: { input, output, cached }, model, cost, latencyMs } or null (quiet). `onOutcome(attempt)`, when
 * given, receives viewerAttempt()'s typed answer for this run (the engine's refusal wait reads it).
 */
async function viewerRun(workflow, input, opts = {}) {
    const attempt = await viewerAttempt(workflow, input, opts);
    if (typeof opts.onOutcome === 'function') { try { opts.onOutcome(attempt); } catch { /* the caller's bookkeeping never breaks a run */ } }
    return attempt.kind === 'ok' ? attempt.result : null;
}

module.exports = { viewerRun, viewerAttempt };
