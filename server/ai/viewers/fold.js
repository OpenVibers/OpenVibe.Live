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
    let past = pastStreams.formatDigest(pastRows);
    const idsOf = (rows) => rows.map((r) => Number(r && r.id)).filter((id) => Number.isSafeInteger(id) && id > 0);
    let currentIds = idsOf(pastRows);
    if (!await allowed()) return null;

    // A persisted memory (bot or channel) can contain facts from a past-stream source that has since become
    // private, deleted, hidden or opted out. Check every recorded source before sending or keeping that memory.
    // Only a positive "withdrawn" answer clears it from the database. When a source cannot be settled now (Media
    // down or slow), the memory is kept as it is but sits this fold out: it is not sent, and nothing replaces it.
    // A memory citing more than MAX_SOURCES streams (saved before the cap) is not asked about with Media, where it
    // would run out of time on every fold and never update: it gets the local check (withdrawn clears it), is not
    // sent, and this fold's new memory for that bot replaces it.
    const tooMany = pastStreams.tooManySources;
    // The cap is per memory, but every memory is checked in this one fold. Media is asked first about the memories
    // this fold sends (the channel's, then each bot with lines), at most MAX_SOURCES sources in all, so a quiet bot's
    // old sources cannot use up the budget they need. The rest are asked after; a memory to send that did not fit and
    // could not be settled then starts over (not sent, replaced) rather than waiting for a check that never fits.
    const firstIds = new Set();
    const laterIds = new Set();
    const localIds = new Set();
    const deferred = new Set();
    const plan = (ids, sends) => {
        if (!ids.length) return;
        if (tooMany(ids)) { for (const id of ids) localIds.add(id); return; }
        const extra = ids.filter((id) => !firstIds.has(id));
        if (sends && firstIds.size + extra.length <= pastStreams.MAX_SOURCES) { for (const id of extra) firstIds.add(id); return; }
        if (sends) deferred.add(ids);
        for (const id of extra) laterIds.add(id);
    };
    const talking = new Set(candidates.map((e) => e.state));
    plan(channelProvenance, true);
    for (const state of talking) plan(state.priorIds, true);
    for (const state of botStates.values()) if (!talking.has(state)) plan(state.priorIds, false);
    const none = () => ({ eligible: new Set(), withdrawn: new Set(), unknown: new Set() });
    let first = none();
    let later = none();
    if (firstIds.size) first = await pastStreams.sourceStatus(worker.userId, [...firstIds]);
    const laterList = [...laterIds].filter((id) => !firstIds.has(id));
    if (laterList.length) later = await pastStreams.sourceStatus(worker.userId, laterList);
    // Each Media check reads the database before it waits for Media, so a stream deleted, hidden or made private while
    // Media was answering "public" is not in its answer. One last local read, after every Media answer, covers every
    // source any memory cites and every stream in this fold's past-stream line (the over-cap memories' own check is
    // this read too). Whatever it finds withdrawn is withdrawn for every memory, before any prompt is built.
    const finalIds = uniqueIds([...firstIds], [...laterIds], [...localIds], currentIds);
    const local = finalIds.length
        ? await pastStreams.sourceStatus(worker.userId, finalIds, { localOnly: true })
        : none();
    if (!await allowed()) return null;
    // One answer per source across the checks. A withdrawal any of them confirmed wins over an earlier "public", and
    // every memory citing it is cleared, not only the one that check was for.
    const withdrawn = new Set([...first.withdrawn, ...later.withdrawn, ...local.withdrawn]);
    // When that last read failed, nothing proves a source still stands after Media answered: every source not
    // withdrawn is unknown (its memory is kept but not sent), and the past-stream line is left out of this fold.
    const recheckFailed = Boolean(local.failed);
    const settled = (key) => {
        const ids = recheckFailed ? (key === 'unknown' ? finalIds : []) : [...first[key], ...later[key]];
        return new Set(ids.filter((id) => !withdrawn.has(id)));
    };
    const status = { eligible: settled('eligible'), withdrawn, unknown: settled('unknown') };
    if (recheckFailed) {
        past = '';
        currentIds = [];
    } else if (pastRows.some((r) => withdrawn.has(Number(r && r.id)))) {
        // The past-stream line was read before these checks: a stream withdrawn since leaves it (and the new sources).
        const shown = pastRows.filter((r) => !withdrawn.has(Number(r && r.id)));
        past = pastStreams.formatDigest(shown);
        currentIds = idsOf(shown);
    }
    const verdictOf = (ids) => {
        if (!ids.length) return 'eligible';
        if (tooMany(ids)) return ids.some((id) => status.withdrawn.has(id)) ? 'withdrawn' : 'over';
        const verdict = pastStreams.memoryStatus(ids, status);
        return verdict === 'unknown' && deferred.has(ids) ? 'over' : verdict;
    };
    // Kept, a memory cites its old sources plus the current ones. When that would pass MAX_SOURCES, it starts over
    // from the current ones instead (it is not sent): no source is ever dropped while words from it remain.
    const overflows = (ids) => tooMany(uniqueIds(ids, currentIds));
    for (const state of botStates.values()) {
        state.verdict = verdictOf(state.priorIds);
        if (state.verdict === 'eligible' && !overflows(state.priorIds)) state.trustedMemory = state.memory;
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
    // The channel memory follows the same rules; when it cannot be settled, it is left out and left alone.
    let writeChannel = channelKnown;
    const channelVerdict = verdictOf(channelProvenance);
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
    } else if (channelVerdict === 'over' || (channelMemory && overflows(channelProvenance))) {
        // Not sent; a new channel memory from this fold replaces it and cites only the current sources.
        channelMemory = '';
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
