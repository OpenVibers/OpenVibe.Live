'use strict';
// Chat's totals while a stream is live (12-13): live.stream.ended was built before Chat's final totals came back, so it
// carried 0 messages and 0 chatters on every stream to Network and OpenVibe.Report. Each viewer snapshot now refreshes
// the stream's totals from Chat (once a minute at most, never lowered), and the ended event carries them.
const assert = require('assert');

const log = console.log; console.log = () => {}; console.warn = () => {};
const db = require('../server/db/database');
console.log = log;

(async () => {
    await db.initDb();
    const d = db.getDb();
    await d.prepare("INSERT INTO users (id, username, password_hash) OVERRIDING SYSTEM VALUE VALUES (71, 'dana', 'x')").run();
    await d.prepare("INSERT INTO streams (id, user_id, title, is_live, started_at) OVERRIDING SYSTEM VALUE VALUES (901, 71, 'Live now', 1, '2026-12-13 01:00:00')").run();

    // The upsert: made while live, never lowered, nothing written for zeros.
    assert.strictEqual(await db.refreshLiveChatTotals(901, 0, 0), null, 'zeros write nothing');
    await db.refreshLiveChatTotals(901, 4, 37);
    await db.refreshLiveChatTotals(901, 3, 20);
    let row = await d.prepare('SELECT unique_chatters, total_messages FROM stream_analytics WHERE stream_id = 901').get();
    assert.deepStrictEqual([Number(row.unique_chatters), Number(row.total_messages)], [4, 37], 'made while live, never lowered');

    // The snapshot route asks Chat once a minute at most per stream.
    const reads = require.resolve('../server/chat/chat-reads');
    let asked = 0;
    require.cache[reads] = { id: reads, filename: reads, loaded: true, exports: { streamStats: async () => { asked++; return { chatters: 6, messages: 52 }; } } };
    const { refreshChatTotals } = require('../server/chat/live-context-routes');
    assert.strictEqual(refreshChatTotals(901, 1_000_000), true);
    assert.strictEqual(refreshChatTotals(901, 1_030_000), false, 'not again within a minute');
    assert.strictEqual(refreshChatTotals(901, 1_061_000), true, 'again after a minute');
    await new Promise((r) => setTimeout(r, 50));
    assert.strictEqual(asked, 2);
    row = await d.prepare('SELECT unique_chatters, total_messages FROM stream_analytics WHERE stream_id = 901').get();
    assert.deepStrictEqual([Number(row.unique_chatters), Number(row.total_messages)], [6, 52], 'Chat\'s running totals');

    // The stream ends: the event's stats carry them (they were 0 before).
    await d.prepare("UPDATE streams SET is_live = 0, ended_at = '2026-12-13 02:00:00', duration_seconds = 3600 WHERE id = 901").run();
    const env = await require('../server/events/stream-events').envelopeFor('ended', 901);
    assert.ok(env && env.payload && env.payload.stats, JSON.stringify(env && env.payload));
    assert.deepStrictEqual([env.payload.stats.messages, env.payload.stats.unique_chatters], [52, 6]);
    console.log('live chat totals: refreshed while live, never lowered, once a minute, carried by live.stream.ended: passed');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
