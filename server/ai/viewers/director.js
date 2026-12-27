/**
 * AI viewers v3 — the director.
 *
 * ONE structured run per pass plans up to K lines for the whole roster: who speaks,
 * to whom (a viewer, another bot in a thread, the streamer, or nobody), with what text,
 * after what delay, and why. The rules and the stable context go in the (cached) system
 * prompt of OpenVibe.AI's template live.viewers.plan; the volatile tail is the user message.
 * Batching lines per call is the single biggest token saving over the old one-call-per-line
 * engine; the cached prefix is the second.
 */
'use strict';
const { viewerRun } = require('./ai-run');

const clip = (t, n) => String(t == null ? '' : t).slice(0, n);
const ANON_WORDING = 'Call a viewer who is not signed in an anon (plural: anons).\n';
const stableWithWording = (text) => ANON_WORDING + clip(text, 40000 - ANON_WORDING.length);

/**
 * Plan a pass: live.viewers.plan (the director's rules and plan schema are AI's; the stream context is Live's).
 * Returns { plan, usage, model, cost, latencyMs } or null (quiet).
 * @param {object} args { stableText, volatileText, maxLines, provider (null = site AI, { credentialSubject } = own key), ownerUserId, temperature,
 *   guard, onOutcome (receives the run's typed answer, ai-run.js viewerAttempt()) }
 */
// carries: the senses whose text is in the context (context.stablePrefix / volatileTail say); null = the caller does not
// say, which the "Nothing leaves this computer" fence counts as carrying both (local-only.js allowsRunNow).
// prepareVolatile(fence): the volatile text rebuilt right before the POST (null = send nothing); it awaits fence last.
async function plan({ stableText, volatileText, maxLines = 3, provider = null, ownerUserId = null, temperature = 0.9, guard = null, carries = null, onDispatch = null, onUnsent = null, onRefused = null, onOutcome = null, prepareVolatile = null }) {
    const input = {
        stable: stableWithWording(stableText), volatile: clip(volatileText, 60000), max_lines: Math.max(1, Math.min(12, Math.round(maxLines) || 3)), temperature,
    };
    const prepareInput = prepareVolatile && (async (fence) => {
        const text = await prepareVolatile(fence);
        return text == null ? null : { ...input, volatile: clip(text, 60000) };
    });
    const r = await viewerRun('live.viewers.plan', input, { provider, ownerUserId, kind: 'ai_viewers_director', role: 'director', guard, carries, onDispatch, onUnsent, onRefused, onOutcome, prepareInput });
    if (!r) return null;
    const p = r.output || {};
    const lines = Array.isArray(p.lines) ? p.lines.filter(l => l && typeof l === 'object' && typeof l.text === 'string' && l.bot) : [];
    return { plan: { skip: !!p.skip && !lines.length, notes: String(p.notes || '').slice(0, 200), lines, threads_close: Array.isArray(p.threads_close) ? p.threads_close.map(String) : [] }, usage: r.usage, model: r.model, cost: r.cost, latencyMs: r.latencyMs };
}

/**
 * Fast path: ONE line from ONE bot answering the streamer right now (no full plan): live.viewers.reply.
 */
async function quickReply({ stableText, situationText, bot, streamerLine, maxWords = 18, provider = null, ownerUserId = null, guard = null, carries = null, idempotencyKey = null, onDispatch = null, onUnsent = null, onRefused = null, onOutcome = null }) {
    const r = await viewerRun('live.viewers.reply', {
        stable: stableWithWording(stableText), situation: clip(situationText, 20000), bot: clip(bot.username, 80), streamer_line: clip(streamerLine, 400), max_words: Math.max(1, Math.min(80, Math.round(maxWords) || 18)),
    }, { provider, ownerUserId, kind: 'ai_viewers_reply', role: 'chat', guard, carries, idempotencyKey, onDispatch, onUnsent, onRefused, onOutcome });
    return r ? { text: r.output.text, usage: r.usage, model: r.model, cost: r.cost } : null;
}

module.exports = { plan, quickReply };
