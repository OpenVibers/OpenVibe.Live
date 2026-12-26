/**
 * AI viewers v3 — memory fold. One summary-role run per channel (OpenVibe.AI's live.viewers.fold) folds every bot's recent
 * lines (and the threads they took part in) into their rolling memory, plus a channel-wide
 * "running bits" note. Replaces the per-bot fold of v2 (N calls → 1).
 */
'use strict';
const db = require('../../db/database');
const { viewerRun } = require('./ai-run');
const pastStreams = require('./past-streams');

function clip(str, n) { return (str || '').toString().replace(/\s+/g, ' ').trim().slice(0, n); }
function uniqueIds(...lists) {
    const out = [];
    for (const list of lists) for (const value of list || []) {
        const id = Number(value);
        if (Number.isSafeInteger(id) && id > 0 && !out.includes(id)) out.push(id);
    }
    return out;
}

/**
 * A withdrawn memory was just cleared in the database: the worker's copies go too, whatever this fold returns (the
 * engine refreshes its bots and its cached prompt prefix only after a fold that updated something). The bot's copy
 * gets the cleared brain, and the cached prefix with its memory check is dropped, so the next prompt checks again.
 */
function forgetCopies(worker, bot = null, brain = null) {
    if (!worker) return;
    if (bot && Array.isArray(worker.bots)) {
        const i = worker.bots.findIndex((b) => b && b.id === bot.id);
        if (i >= 0) worker.bots[i] = { ...worker.bots[i], brain_json: JSON.stringify(brain || {}) };
    }
    worker.stable = null;
}

/**
 * @param {object} worker { userId, bots, botLines: Map<botId, string[]>, settings }
 * Options: guard (stop/Pause/Kill fence, rechecked before every write); admit (an extra check for the AI request
 * only: the engine's wait after AI refused a run); onOutcome (the run's typed answer, ai-run.js viewerAttempt()).
 * @returns {Promise<{updated:number, cost:number}|null>}
 */
async function foldAll(worker, { provider = null, guard = null, admit = null, onOutcome = null } = {}) {
    const allowed = async () => !guard || await guard();
    const admitted = async () => (!admit || await admit()) && await allowed();
    if (!await allowed()) return null;
    const botStates = new Map();
    const candidates = [];
    for (const bot of worker.bots || []) {
        let brain = {}; try { brain = JSON.parse(bot.brain_json || '{}'); } catch { /* */ }
        const state = {
            bot,
            brain,
            memory: brain.memory || '',
            priorIds: pastStreams.sourceIds(brain.past_stream_ids),
            trustedMemory: '',
        };
        botStates.set(bot.id, state);
        const lines = worker.botLines.get(bot.id) || [];
        if (lines.length < 3) continue;
        candidates.push({ bot, lines: lines.slice(-20), state });
    }
    if (!candidates.length) return null;
    let channelMemory = '';
    let channelProvenance = [];
    let channelKnown = true;
    try {
        const cfgRow = await db.getChannelAiConfig(worker.userId);
        const settings = JSON.parse((cfgRow && cfgRow.settings_json) || '{}') || {};
        channelMemory = settings.channel_memory || '';
        channelProvenance = pastStreams.sourceIds(settings.past_stream_ids);
    } catch { channelKnown = false; }
    // A stop/Kill during the settings read must not dispatch the provider-facing fold run.
    if (!await allowed()) return null;
    // Real public past streams (Rundown episodes/takes + ended streams' overviews) let each bot remember what
    // this channel actually streamed before, across sessions. Only currently eligible sources enter the fold input.
    const pastRows = await pastStreams.loadPastStreams(worker.userId, { excludeStreamId: worker.streamId || null });
    const past = pastStreams.formatDigest(pastRows);
    const currentIds = pastRows.map((r) => Number(r && r.id)).filter((id) => Number.isSafeInteger(id) && id > 0);
    if (!await allowed()) return null;

    // A persisted memory (bot or channel) can contain facts from a past-stream source that has since become
    // private, deleted, hidden or opted out. Check every recorded source before sending or keeping that memory.
    // Only a positive "withdrawn" answer clears it from the database. When a source cannot be settled now (Media
    // down or slow), the memory is kept as it is but sits this fold out: it is not sent, and nothing replaces it.
    const storedIds = new Set(channelProvenance);
    for (const state of botStates.values()) for (const id of state.priorIds) storedIds.add(id);
    let status = { eligible: new Set(), withdrawn: new Set(), unknown: new Set() };
    if (storedIds.size) status = await pastStreams.sourceStatus(worker.userId, [...storedIds]);
    if (!await allowed()) return null;
    for (const state of botStates.values()) {
        state.verdict = state.priorIds.length ? pastStreams.memoryStatus(state.priorIds, status) : 'eligible';
        if (state.verdict === 'eligible') state.trustedMemory = state.memory;
        if (state.verdict !== 'withdrawn') continue;
        try {
            await db.updateChannelAiBot(state.bot.id, { brain_json: { ...state.brain, memory: '', past_stream_ids: [] } });
            state.brain = { ...state.brain, memory: '', past_stream_ids: [] };
            state.memory = '';
            state.priorIds = [];
            forgetCopies(worker, state.bot, state.brain);
        } catch { /* the prompt still gets no memory */ }
    }
    // An unsettled bot memory is not sent and no fold output overwrites it; that bot's lines wait for the next fold.
    const entries = candidates.filter((e) => e.state.verdict !== 'unknown');
    // The channel memory follows the same rule; when it cannot be settled, it is left out and left alone.
    let writeChannel = channelKnown;
    const channelVerdict = channelProvenance.length ? pastStreams.memoryStatus(channelProvenance, status) : 'eligible';
    if (channelVerdict === 'withdrawn') {
        try {
            await db.mergeChannelAiConfigSettings(worker.userId, (current) => ({
                ...current, channel_memory: '', past_stream_ids: [],
            }));
            forgetCopies(worker);
        } catch { /* the prompt still gets no memory */ }
        channelMemory = '';
        channelProvenance = [];
    } else if (channelVerdict === 'unknown') {
        channelMemory = '';
        writeChannel = false;
    }
    if (!entries.length) return null;
    if (!await admitted()) return null;

    // The fold instructions and schema are OpenVibe.AI's versioned template live.viewers.fold (WS-O task 2).
    const r = await viewerRun('live.viewers.fold', {
        channel_memory: clip(channelMemory, 2000),
        personas: entries.slice(0, 30).map(e => ({
            username: clip(e.bot.username, 80),
            memory: pastStreams.memoryWithHistory(e.state.trustedMemory, past),
            lines: e.lines.map(l => clip(l, 400)).slice(-20),
        })),
    }, { provider, ownerUserId: worker.userId, kind: 'ai_viewers_fold', role: 'summary', guard: admitted, carries: [], onOutcome });
    if (!r || !await allowed()) return null;
    const out = r.output;
    if (!out || !Array.isArray(out.memories)) return null;
    let updated = 0;
    for (const m of out.memories) {
        const e = entries.find(x => x.bot.username.toLowerCase() === String(m.bot || '').toLowerCase());
        if (!e || !m.memory || !String(m.memory).trim()) continue;
        if (!await allowed()) return null;
        let brain = {}; try { brain = JSON.parse(e.bot.brain_json || '{}'); } catch { /* */ }
        brain.memory = clip(m.memory, 900);
        // The new memory may retain valid older sources and was also shown the current past-stream line.
        brain.past_stream_ids = uniqueIds(e.state.trustedMemory ? e.state.priorIds : [], currentIds);
        brain.timeline = (brain.timeline || []).slice(-8);
        brain.timeline.push({ n: e.bot.msg_count || 0, note: clip(e.lines[e.lines.length - 1], 80) });
        try {
            await db.updateChannelAiBot(e.bot.id, { brain_json: brain });
            if (!await allowed()) return null;
            worker.botLines.set(e.bot.id, []);
            updated++;
        } catch { /* */ }
    }
    if (writeChannel && out.channel_memory && String(out.channel_memory).trim()) {
        if (!await allowed()) return null;
        try {
            if (!await allowed()) return null;
            await db.mergeChannelAiConfigSettings(worker.userId, async (current) => {
                // The row lock may have waited while the owner stopped the viewers: recheck after the lock.
                if (!await allowed()) return undefined;
                return {
                    ...current,
                    channel_memory: clip(out.channel_memory, 600),
                    past_stream_ids: uniqueIds(channelMemory ? channelProvenance : [], currentIds),
                };
            });
        } catch { /* */ }
    }
    return { updated, cost: r.cost || 0, usage: r.usage, model: r.model };
}

/** Clear a bot's rolling memory (keeps its identity/persona). */
async function clearBrain(botId) {
    const bot = await db.getChannelAiBot(botId);
    if (!bot) return false;
    let persona = {}; try { persona = JSON.parse(bot.persona_json || '{}'); } catch { /* */ }
    await db.updateChannelAiBot(botId, { brain_json: { memory: '', timeline: [], identity: persona.identity || '' } });
    return true;
}

module.exports = { foldAll, clearBrain };
