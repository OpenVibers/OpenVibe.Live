/**
 * AI viewers v3 — the director.
 *
 * ONE structured run per pass plans up to K lines for the whole roster: who speaks,
 * to whom (another bot, the streamer, or nobody), with what text,
 * after what delay, and why. The rules and the stable context go in the (cached) system
 * prompt of OpenVibe.AI's template live.viewers.plan; the volatile tail is the user message.
 * Batching lines per call is the single biggest token saving over the old one-call-per-line
 * engine; the cached prefix is the second.
 */
'use strict';
const { viewerRun } = require('./ai-run');
const { limitOf, plannerEvidence, directorData } = require('../context/viewer-plan');

const clip = (t, n) => String(t == null ? '' : t).slice(0, n);
const ANON_WORDING = 'Call a viewer who is not signed in an anon (plural: anons).\n';
const stableWithWording = (text) => ANON_WORDING + clip(text, 40000 - ANON_WORDING.length);

const quietPlan = (notes = '') => ({ skip: true, notes, lines: [], threads_close: [] });
const comparison = (text) => String(text ?? '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

function readPlan(output, maxLines, evidence) {
    const p = output || {};
    if (!Array.isArray(p.lines) || p.lines.length > maxLines) return quietPlan('invalid plan length');
    const notes = clip(p.notes, 200);
    if (p.skip === true || !p.lines.length) return quietPlan(notes);
    const blocked = new Set(evidence.banned_topics.map(comparison).filter(Boolean));
    const lines = p.lines.filter((line) => {
        if (!line || typeof line.bot !== 'string' || !line.bot.trim() || typeof line.text !== 'string' || !line.text.trim()) return false;
        // Ambient people were not sent to the model. Never let it guess their handles or an existing thread id.
        if (!['ambient', 'bot', 'streamer'].includes(line.target)) return false;
        if (blocked.has(comparison(line.topic)) || blocked.has(comparison(line.text))) return false;
        return !/\b(?:on (?:the|your) screen|the screen (?:shows|says)|i can see (?:the|your))\b/i.test(line.text);
    }).map((line) => ({
        bot: clip(line.bot, 80), target: line.target, text: clip(line.text, 500),
        reply_to: line.target === 'bot' && typeof line.reply_to === 'string' ? clip(line.reply_to, 80) : null,
        thread: line.target === 'bot' && line.thread === 'new' ? 'new' : null,
        topic: typeof line.topic === 'string' ? clip(line.topic, 80) : null,
        delay_ms: Math.max(0, Math.min(45000, Math.round(Number(line.delay_ms) || 0))),
        reason: clip(line.reason, 120),
    }));
    return lines.length ? { skip: false, notes, lines, threads_close: [] } : quietPlan(notes);
}

/**
 * Plan the whole pass with a bounded, already privacy-filtered Live snapshot: live.viewers.plan (the director's
 * rules and plan schema are AI's; the stream context is Live's). Returns { plan, usage, model, cost, latencyMs } or null (quiet).
 * provider: null = site AI, { credentialSubject } = own key. onOutcome receives the run's typed answer (ai-run.js viewerAttempt()).
 * carries: the senses whose text is in the context (context.viewerPlanPrefix / viewerPlanTail say, plus the moment's);
 * null = the caller does not say, which the "Nothing leaves this computer" fence counts as carrying both
 * (local-only.js allowsRunNow).
 */
// onDispatch / onUnsent / onRefused: the run's dispatch, unsent and refusal hooks (ai-run.js), passed through.
// prepareVolatile(volatile, fence, data): the director's own context text, rebuilt right before the POST with the
// channel's consented real-chat style (engine.js _prepareDirectorText); null = send nothing. It awaits fence last.
// data is the context that text was built from (after refreshContext): what the owner's Preview reports as sent.
// refreshContext(data): the context read again (context.viewerPlanTail recheck: the Rundown takes still eligible now);
// null = send nothing. Called on every dispatch (the 401 retry too, ai-service.js), so the text sent is built from it,
// never from the snapshot taken when the pass began, and once more as the very last check before the POST: a take
// that left meanwhile withdraws the run.
async function plan({ stableText, contextData, maxLines = 3, provider = null, ownerUserId = null, temperature = 0.9, guard = null, moment = null, bannedTopics = [], carries = null, onDispatch = null, onUnsent = null, onRefused = null, onOutcome = null, prepareVolatile = null, refreshContext = null }) {
    const cap = limitOf(maxLines);
    if (!cap) return { plan: quietPlan('no lines allowed'), usage: { input: 0, output: 0, cached: 0 }, model: null, cost: 0, latencyMs: 0 };
    const evidence = plannerEvidence(moment, bannedTopics);
    const volatileOf = (data) => clip(JSON.stringify(directorData(data, evidence)), 60000);
    const input = { stable: stableWithWording(stableText), volatile: volatileOf(contextData), max_lines: cap, temperature };
    const takes = (data) => (data && Array.isArray(data.rundown) ? data.rundown.length : 0);
    const prepareInput = (prepareVolatile || refreshContext) && (async (fence) => {
        let data = contextData;
        let last = fence;
        if (refreshContext) {
            data = await refreshContext(contextData);
            if (data == null) return null;
            last = async () => {
                const again = await refreshContext(data);
                return again != null && takes(again) === takes(data) && (!fence || await fence());
            };
        }
        const volatile = volatileOf(data);
        const text = prepareVolatile ? await prepareVolatile(volatile, last, data) : (!last || await last() ? volatile : null);
        return text == null ? null : { ...input, volatile: clip(text, 60000) };
    });
    const r = await viewerRun('live.viewers.plan', input, { provider, ownerUserId, kind: 'ai_viewers_director', role: 'director', guard, carries, onDispatch, onUnsent, onRefused, onOutcome, prepareInput });
    if (!r) return null;
    return { plan: readPlan(r.output, cap, evidence), usage: r.usage, model: r.model, cost: r.cost, latencyMs: r.latencyMs };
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
