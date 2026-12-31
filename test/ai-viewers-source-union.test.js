'use strict';
/**
 * AI viewers: the 12-source cap is per memory, but one fold checks every saved memory's sources with Media in one
 * budget (3 s, six requests at a time), in the database's row order (oldest streams first). A quiet bot keeping 12
 * old sources used the whole budget while Media was slow, so the active bot's recent sources came back "not known"
 * on every fold and its memory never updated: the stall the cap was meant to end. Now the memories this fold sends
 * (the channel's and the bots with lines) are asked about first, at most MAX_SOURCES in all; the rest are asked
 * after. A memory to send that did not fit and could not be settled starts over instead of waiting forever. A quiet
 * bot's sources are still checked with Media, and a withdrawal Media reports still clears its memory.
 */
const assert = require('assert');

(async () => {
    const db = require('../server/db/database');
    await db.initDb();
    const raw = db.getDb();
    await raw.prepare(`INSERT INTO users (id, username, display_name, stream_key) OVERRIDING SYSTEM VALUE
        VALUES (9841, 'unionmem', 'Union Memory', ?)`).run('u'.repeat(32));
    await db.ensureChannel(9841);
    const ch = await db.getChannelByUserId(9841);
    const day = (n) => `2026-11-${String(n).padStart(2, '0')}`;
    const sid = (n) => 20400 + n;
    for (let n = 1; n <= 20; n++) {
        await raw.prepare(`INSERT INTO streams (id, user_id, channel_id, title, category, protocol, is_live, ai_overview, started_at, ended_at, created_at)
            OVERRIDING SYSTEM VALUE VALUES (?, 9841, ?, ?, 'irl', 'rtmp', 0, ?, ?, ?, ?)`)
            .run(sid(n), ch.id, `Stream ${n}`, `We did thing ${n}.`, `${day(n)} 10:00:00`, `${day(n)} 11:00:00`, `${day(n)} 10:00:00`);
    }
    await raw.prepare(`INSERT INTO streams (id, user_id, channel_id, title, category, protocol, is_live, started_at, created_at)
        OVERRIDING SYSTEM VALUE VALUES (20400, 9841, ?, 'Live now', 'irl', 'rtmp', 1, '2026-12-30 10:00:00', '2026-12-30 10:00:00')`).run(ch.id);
    const range = (a, b) => { const out = []; for (let n = a; n <= b; n++) out.push(sid(n)); return out; };

    // Media through the real lookup: every recording public, 1.1 s a request (two rounds of six fit in 3 s).
    const media = require('../server/media-client');
    const origList = media.listVods;
    let delayMs = 0;
    let down = new Set();
    let gone = new Set();
    media.listVods = async ({ stream_id: id }) => {
        if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
        if (down.has(id)) throw new Error('Media 503');
        if (gone.has(id)) return { vods: [], total: 0, hasMore: false };
        return { vods: [{ id: id * 10, stream_id: id, visibility: 'public' }], total: 1, hasMore: false };
    };
    const aiRun = require('../server/ai/viewers/ai-run');
    const origRun = aiRun.viewerRun;
    let sent = null;
    let reply = null;
    aiRun.viewerRun = async (workflow, input) => { sent = input; return { output: reply, cost: 0, usage: {}, model: 'stub' }; };
    const foldPath = require.resolve('../server/ai/viewers/fold');
    delete require.cache[foldPath];
    const fold = require(foldPath);
    const brainOf = async (id) => JSON.parse((await db.getChannelAiBot(id)).brain_json);
    const makeBot = (username, memory, ids) => db.createChannelAiBot({
        channel_user_id: 9841, username, display_name: username, source: 'ambient',
        persona_json: {}, brain_json: { memory, past_stream_ids: ids, timeline: [] },
    });
    const run = async (bots, talking) => fold.foldAll({
        userId: 9841, streamId: 20400, bots: await Promise.all(bots.map((b) => db.getChannelAiBot(b.id))),
        botLines: new Map(talking.map((b) => [b.id, ['a', 'b', 'c']])), settings: {},
    }, { provider: null });
    try {
        // 1. A quiet bot (first in the roster) keeps 12 old sources; the active bot cites two recent ones.
        const quiet = await makeBot('quiet_old', 'Quiet old memory.', range(1, 12));
        const active = await makeBot('active_now', 'Active memory.', range(17, 18));
        delayMs = 1100;
        reply = { memories: [{ bot: 'active_now', memory: 'Active, updated.' }], channel_memory: '' };
        sent = null;
        const res = await run([quiet, active], [active]);
        delayMs = 0;
        assert.ok(res && res.updated === 1, 'the active bot folds even though the quiet bot cites 12 other sources');
        assert.ok(sent && sent.personas[0].memory.includes('Active memory.'), 'its settled memory is sent, not started over');
        assert.strictEqual((await brainOf(active.id)).memory, 'Active, updated.');
        assert.strictEqual((await brainOf(quiet.id)).memory, 'Quiet old memory.', 'the quiet bot is left as it is');

        // 2. Two bots with lines whose sources pass 12 together; Media cannot answer for the second one's extra
        // sources. It starts over (not sent, replaced) instead of waiting for a check that never fits.
        const first = await makeBot('talk_first', 'First memory.', range(9, 14));
        const second = await makeBot('talk_second', 'Second memory.', range(1, 7));
        down = new Set(range(1, 7));
        reply = { memories: [{ bot: 'talk_first', memory: 'First, updated.' }, { bot: 'talk_second', memory: 'Second, fresh.' }], channel_memory: '' };
        sent = null;
        const res2 = await run([first, second], [first, second]);
        down = new Set();
        assert.ok(res2 && res2.updated === 2, 'both bots fold');
        const sentSecond = sent.personas.find((p) => p.username === 'talk_second');
        assert.ok(sentSecond && !sentSecond.memory.includes('Second memory.'), 'the unsettled memory is not sent');
        assert.ok(sent.personas.find((p) => p.username === 'talk_first').memory.includes('First memory.'), 'the settled one is');
        const fresh = await brainOf(second.id);
        assert.strictEqual(fresh.memory, 'Second, fresh.');
        assert.ok(fresh.past_stream_ids.every((id) => id >= sid(18)), 'the new memory cites only the current streams');
        assert.ok(!(await brainOf(first.id)).past_stream_ids.includes(sid(1)), 'the first one keeps its own sources');

        // 3. Media now answers that a quiet bot's source has no public recording: it is still asked, and cleared.
        gone = new Set([sid(2)]);
        reply = { memories: [{ bot: 'active_now', memory: 'Active again.' }], channel_memory: '' };
        await run([quiet, active], [active]);
        gone = new Set();
        const cleared = await brainOf(quiet.id);
        assert.strictEqual(cleared.memory, '', 'a withdrawal Media reports clears a quiet bot memory');
        assert.deepStrictEqual(cleared.past_stream_ids, []);
    } finally {
        media.listVods = origList;
        aiRun.viewerRun = origRun;
        delete require.cache[foldPath];
    }
    console.log('ai-viewers-source-union: the memories a fold sends are checked first, so a quiet bot cannot stall them');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
