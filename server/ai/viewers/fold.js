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
 * @param {object} worker { userId, bots, botLines: Map<botId, string[]>, settings }
 * @returns {Promise<{updated:number, cost:number}|null>}
 */
async function foldAll(worker, { provider = null, guard = null } = {}) {
    const allowed = async () => !guard || await guard();
    if (!await allowed()) return null;
    const botStates = new Map();
    const entries = [];
    for (const bot of worker.bots || []) {
        let brain = {}; try { brain = JSON.parse(bot.brain_json || '{}'); } catch { /* */ }
        const state = {
            bot,
            brain,
            memory: brain.memory || '',
            priorIds: pastStreams.sourceIds(brain.past_stream_ids),
            priorValid: true,
            trustedMemory: '',
        };
        botStates.set(bot.id, state);
        const lines = worker.botLines.get(bot.id) || [];
        if (lines.length < 3) continue;
        entries.push({ bot, lines: lines.slice(-20), state });
    }
    if (!entries.length) return null;
    let channelMemory = '';
    let channelProvenance = [];
    try {
        const cfgRow = await db.getChannelAiConfig(worker.userId);
        const settings = JSON.parse((cfgRow && cfgRow.settings_json) || '{}') || {};
        channelMemory = settings.channel_memory || '';
        channelProvenance = pastStreams.sourceIds(settings.past_stream_ids);
    } catch { /* */ }
    // A stop/Kill during the settings read must not dispatch the provider-facing fold run.
    if (!await allowed()) return null;
    // Real public past streams (Rundown episodes/takes + ended streams' overviews) let each bot remember what
    // this channel actually streamed before, across sessions. Only currently eligible sources enter the fold input.
    const pastRows = await pastStreams.loadPastStreams(worker.userId, { excludeStreamId: worker.streamId || null });
    const past = pastStreams.formatDigest(pastRows);
    const currentIds = pastRows.map((r) => Number(r && r.id)).filter((id) => Number.isSafeInteger(id) && id > 0);
    if (!await allowed()) return null;

    // A persisted memory (bot or channel) can contain facts from a past-stream source that has since become
    // private, deleted, hidden or opted out. Check every recorded source before sending or keeping that memory;
    // when any source is withdrawn, the derived memory stops contributing to prompts and is cleared.
    const storedIds = new Set(channelProvenance);
    for (const state of botStates.values()) for (const id of state.priorIds) storedIds.add(id);
    let eligibleStored = new Set();
    if (storedIds.size) eligibleStored = await pastStreams.eligibleSources(worker.userId, [...storedIds]);
    if (!await allowed()) return null;
    for (const state of botStates.values()) {
        state.priorValid = state.priorIds.every((id) => eligibleStored.has(id));
        state.trustedMemory = state.priorValid ? state.memory : '';
        if (state.priorIds.length && !state.priorValid) {
            try {
                await db.updateChannelAiBot(state.bot.id, { brain_json: { ...state.brain, memory: '', past_stream_ids: [] } });
                state.brain = { ...state.brain, memory: '', past_stream_ids: [] };
                state.memory = '';
            } catch { /* the prompt still gets no memory */ }
        }
    }
    if (channelProvenance.length && !channelProvenance.every((id) => eligibleStored.has(id))) {
        try {
            await db.mergeChannelAiConfigSettings(worker.userId, (current) => ({
                ...current, channel_memory: '', past_stream_ids: [],
            }));
        } catch { /* the prompt still gets no memory */ }
        channelMemory = '';
        channelProvenance = [];
    }
    if (!await allowed()) return null;

    // The fold instructions and schema are OpenVibe.AI's versioned template live.viewers.fold (WS-O task 2).
    const r = await viewerRun('live.viewers.fold', {
        channel_memory: clip(channelMemory, 2000),
        personas: entries.slice(0, 30).map(e => ({
            username: clip(e.bot.username, 80),
            memory: pastStreams.memoryWithHistory(e.state.trustedMemory, past),
            lines: e.lines.map(l => clip(l, 400)).slice(-20),
        })),
    }, { provider, ownerUserId: worker.userId, kind: 'ai_viewers_fold', role: 'summary', guard: allowed });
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
    if (out.channel_memory && String(out.channel_memory).trim()) {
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
