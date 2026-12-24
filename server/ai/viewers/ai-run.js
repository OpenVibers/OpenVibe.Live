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

/** → { output, usage: { input, output, cached }, model, cost, latencyMs } or null (quiet). */
async function viewerRun(workflow, input, { provider = null, ownerUserId = null, kind, role, guard = null, carries = null, idempotencyKey = null, onDispatch = null, onUnsent = null, onRefused = null }) {
    const unsent = () => { try { if (typeof onUnsent === 'function') onUnsent(); } catch { /* */ } };
    const own = provider ? provider.credentialSubject : null;
    if (provider && !own) { unsent(); return null; }
    if (!aiService.enabled()) { unsent(); return null; }
    // The site's AI never runs a job while the switch is on, whatever the worker's older snapshot chose; nor does a
    // prompt that took in speech or frame text before the switch went on, even on their own computer.
    const fence = async () => (!guard || await guard()) && await localOnly.allowsRunNow(ownerUserId, !!own, carries);
    try {
        if (!own && !(await llm.isEnabled() && await llm.withinBudget())) { unsent(); return null; }
        // Final admission for stop/Kill fences after the budget preflight awaits: never start a provider request for a
        // worker that stopped while preflight was in flight.
        if (!await fence()) { unsent(); return null; }
    } catch { unsent(); return null; }
    const started = Date.now();
    const r = await aiService.run(workflow, input, { attribution: aiService.ownerRef(ownerUserId), credentialSubject: own || null, waitMs: 60000, guard: fence, idempotencyKey, onDispatch, onUnsent, onAdmissionRefused: onRefused });
    await aiService.meter(r, { kind, role, ownerUserId, source: 'ai_viewers', provider: own ? 'byo' : 'openvibe-ai' });
    const output = aiService.usable(r);
    if (!output) return null;
    return {
        output,
        usage: { input: (r.usage && r.usage.tokens_in) || 0, output: (r.usage && r.usage.tokens_out) || 0, cached: 0 },
        model: (r.provenance && r.provenance.model) || null, cost: (r.usage && r.usage.cost_usd) || 0, latencyMs: Date.now() - started,
    };
}

module.exports = { viewerRun };
