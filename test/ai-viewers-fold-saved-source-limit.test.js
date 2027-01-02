'use strict';
// The actual fold entry, with invented source IDs and inert in-memory adapters.
// No database, Media, provider or other external service is loaded.
const assert = require('assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

function load(file, deps) {
    const module = { exports: {} };
    vm.compileFunction(fs.readFileSync(path.join(__dirname, '..', file), 'utf8'), ['require', 'module', 'exports'])(
        (name) => { assert.ok(Object.hasOwn(deps, name), 'unexpected dependency: ' + name); return deps[name]; },
        module, module.exports);
    return module.exports;
}
const ranges = (a, b) => Array.from({ length: b - a + 1 }, (_, i) => a + i);
async function scenario({ channel = [], bots, unknown = [], freshIds = [], output = null }) {
    const make = (id, ids) => ({ id, username: 'bot' + id,
        brain_json: JSON.stringify({ memory: 'Old memory ' + id, past_stream_ids: ids, timeline: [], identity: 'identity' + id }) });
    const saved = new Map(bots.map(({ id, ids }) => [id, make(id, ids)]));
    let cfg = { channel_memory: 'Old channel memory', past_stream_ids: channel, tone: 'calm' };
    const worker = { userId: 1, streamId: 99, bots: [...saved.values()],
        botLines: new Map(bots.filter(({ talking }) => talking).map(({ id }) => [id, ['a', 'b', 'c']])),
        stable: { text: 'cached' } };
    const asked = [], local = [], clearedBeforeRun = [];
    const db = {
        getChannelAiConfig: async () => ({ settings_json: JSON.stringify(cfg) }),
        updateChannelAiBot: async (id, { brain_json }) => saved.set(id, { ...saved.get(id), brain_json: JSON.stringify(brain_json) }),
        mergeChannelAiConfigSettings: async (_, f) => { cfg = await f(cfg); },
    };
    const ps = load('server/ai/viewers/past-streams.js', { '../../db/database': {},
        '../../rundown/visibility': { OWN_AUDIENCE_SQL: () => { throw new Error('not a database test'); } } });
    ps.loadPastStreams = async () => freshIds.map((id) => ({ id, title: "Sample " + id }));
    ps.sourceStatus = async (_, ids, opts = {}) => {
        (opts.localOnly ? local : asked).push([...ids]);
        const unknownIds = new Set(opts.localOnly ? [] : ids.filter((id) => unknown.includes(id)));
        return { eligible: new Set(ids.filter((id) => !unknownIds.has(id))), withdrawn: new Set(), unknown: unknownIds };
    };
    let sent;
    const fold = load('server/ai/viewers/fold.js', { '../../db/database': db, './past-streams': ps, './ai-run': {
        viewerRun: async (_, args) => {
            sent = args;
            for (const [id, bot] of saved) if (JSON.parse(bot.brain_json).memory === '') clearedBeforeRun.push(id);
            return output && { output, cost: 0 };
        },
    } });
    const res = await fold.foldAll(worker);
    return { res, asked, local, sent, cfg, worker, clearedBeforeRun,
        brain: (id) => JSON.parse(saved.get(id).brain_json) };
}
(async () => {
    // Total distinct saved IDs at the actual boundary, without quiet sources.
    for (const n of [13, 12, 11]) {
        const r = await scenario({ channel: [1, 2], bots: [
            { id: 1, ids: ranges(2, n - 1), talking: true },
            { id: 2, ids: [n], talking: true },
        ] });
        assert.deepEqual(r.asked.flat(), ranges(1, Math.min(n, 12)), 'saved-source cap at total ' + n);
        assert.equal(r.sent.personas[1].memory, n > 12 ? '' : 'Old memory 2');
        assert.deepEqual(r.brain(2).past_stream_ids, n > 12 ? [] : [n]);
    }
    // Same overlap with an earlier quiet roster entry; quiet cannot consume the active/channel budget.
    for (const n of [13, 12, 11]) {
        const r = await scenario({ channel: [1, 2], bots: [
            { id: 3, ids: [14], talking: false },
            { id: 1, ids: ranges(2, n - 1), talking: true },
            { id: 2, ids: [n - 1, n], talking: true },
        ], freshIds: [91, 92], output: { memories: [{ bot: 'bot2', memory: 'Fresh memory 2' }], channel_memory: '' } });
        const expected = n === 11 ? [...ranges(1, 11), 14] : n === 12 ? ranges(1, 12) : [...ranges(1, 12)];
        assert.deepEqual(r.asked.flat(), expected, 'one bounded, deduplicated saved-source union at ' + n);
        assert.equal(r.asked.length, 1, 'one saved-source lookup at ' + n);
        assert.deepEqual(new Set(r.local.flat()), new Set([...ranges(1, n), 14, 91, 92]), 'all sources get the final local read');
        assert.equal(r.sent.channel_memory, 'Old channel memory');
        assert.equal(r.sent.personas[0].memory.includes('Old memory 1'), n !== 13, 'existing per-memory union cap still applies to fresh sources');
        assert.equal(r.sent.personas[1].memory.includes('Old memory 2'), n !== 13, 'only fully included memories are sent');
        assert.ok(r.sent.personas[1].memory.includes('Sample 91'));
        assert.equal(r.brain(2).memory, 'Fresh memory 2');
        assert.deepEqual(r.brain(2).past_stream_ids, n === 13 ? [91, 92] : [n - 1, n, 91, 92], 'no old provenance remains beside fresh words');
        assert.equal(r.brain(3).memory, n === 11 ? 'Old memory 3' : '', 'quiet memory is also retired if omitted');
        assert.deepEqual(r.brain(3).past_stream_ids, n === 11 ? [14] : []);
        assert.equal(r.brain(3).identity, 'identity3', 'retirement keeps identity');
        assert.deepEqual(r.clearedBeforeRun, n === 11 ? [] : n === 12 ? [3] : [3, 2]);
        if (n !== 11) {
            assert.equal(r.worker.stable, null, 'retirement discards cached prefix');
            assert.equal(JSON.parse(r.worker.bots[0].brain_json).memory, '', 'retirement discards worker memory too');
        }
    }
    const overflow = await scenario({ channel: ranges(1, 13), bots: [{ id: 1, ids: [7], talking: true },
        { id: 2, ids: ranges(20, 32), talking: true }] });
    assert.deepEqual(overflow.asked, [[7]], 'one over-limit memory cannot consume the selection');
    assert.equal(overflow.sent.channel_memory, '');
    assert.equal(overflow.sent.personas[1].memory, '');
    assert.equal(overflow.cfg.channel_memory, '', 'channel starts over even with no replacement');
    assert.deepEqual(overflow.cfg.past_stream_ids, []);
    assert.equal(overflow.cfg.tone, 'calm');
    assert.equal(overflow.brain(2).memory, '', 'bot starts over even with no replacement');
    assert.deepEqual(overflow.brain(2).past_stream_ids, []);
    const unavailable = await scenario({ channel: [1], bots: [{ id: 1, ids: [1], talking: true },
        { id: 2, ids: [], talking: true }], unknown: [1] });
    assert.deepEqual(unavailable.sent.personas.map((p) => p.username), ['bot2']);
    assert.equal(unavailable.sent.channel_memory, '');
    assert.equal(unavailable.brain(1).memory, 'Old memory 1', 'included but unresolved is not overflow');
    assert.equal(unavailable.cfg.channel_memory, 'Old channel memory');
    console.log('ai-viewers-fold-saved-source-limit: 11/12/13, overlap, quiet and channel retirement, absent reply and included unavailable controls passed');
})().catch((e) => { console.error(e); process.exitCode = 1; });
