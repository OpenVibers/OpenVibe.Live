'use strict';
// AI viewers real chat moment source (plan-ai-viewers-1219 §1): new human chat rows become moments.js-shaped chat
// events (questions pass through, bot mentions/raid/follow get their kind); AI/bot/own-viewer rows, the baseline
// window, duplicates, malformed rows, offline streams and read failures stay quiet and never throw.
const assert = require('assert');
const C = require('../server/ai/viewers/chat-moments');

(async () => {
    const startedAt = Date.parse('2026-12-20T12:00:00Z');
    let rows = [
        { id: 1, username: 'alice', message: 'hello all', created_at: '2026-12-20 12:00:00' },
        { id: 2, username: 'aibot', message: 'what is this?', source_platform: 'ai', created_at: '2026-12-20 12:00:01' },
        { id: 3, username: 'bob', message: 'old line', created_at: '2026-12-20 12:00:02' },
    ];
    let args = null;
    const readMessages = async (channelUserId, opts) => { args = { channelUserId, opts }; return rows; };
    const source = C.createChatMomentSource({ readMessages, now: () => startedAt + 120000, botNames: ['botty'] });
    const stream = { id: 7, user_id: 42, is_live: 1 };

    // First poll baselines the newest id in the current window and returns nothing (no replay of old chat).
    assert.deepStrictEqual(await source.poll(stream, { nowMs: startedAt + 120000 }), []);
    assert.deepStrictEqual(args, { channelUserId: 42, opts: { afterId: 0, limit: C.CHAT_LIMIT } });
    assert.deepStrictEqual(source.snapshot(7), { cursor: 3, primed: true });

    // New human rows: questions/normal messages pass through for moments.js; bot mentions, raids and follows carry kind.
    rows = [
        ...rows,
        { id: 4, username: 'carol', message: 'what is that  ?', created_at: '2026-12-20 12:01:10' },
        { id: 5, username: 'ASCII', message: '@botty are you real?', created_at: '2026-12-20 12:01:11' },
        { id: 6, username: 'botty', message: '@botty nothing', source_platform: 'ai', created_at: '2026-12-20 12:01:12' },
        { id: 7, username: 'alice', message: '@botty are you real?', created_at: '2026-12-20 12:01:13' },
        { id: 8, username: 'dave', kind: 'raid', message: '5 raiders', created_at: '2026-12-20 12:01:14' },
        { id: 9, username: 'erin', event_type: 'follow', message: '', created_at: '2026-12-20 12:01:15' },
        { id: 10, username: 'frank', message: '   ', created_at: '2026-12-20 12:01:16' },
        { id: 11, username: 'grace', message: '  nice   play ', at: startedAt + 80000 },
        { id: 12, username: 'hacker', isBot: true, message: 'bot chat', created_at: '2026-12-20 12:01:17' },
        { id: 13, username: 'hank', is_ai_viewer: true, message: 'ai viewer', created_at: '2026-12-20 12:01:18' },
        { id: 14, username: 'iris', message: 'from ai', fromAi: true, created_at: '2026-12-20 12:01:19' },
        { id: 4, username: 'carol', message: 'duplicate id', created_at: '2026-12-20 12:01:20' },
        { id: 'bad', username: 'bad', message: 'no id', created_at: '2026-12-20 12:01:21' },
        null,
    ];
    const first = await source.poll(stream, { nowMs: startedAt + 120000 });
    assert.deepStrictEqual(first, [
        { source: 'chat', text: 'what is that ?', at: Date.parse('2026-12-20T12:01:10Z'), streamId: 7 },
        { source: 'chat', text: '@botty are you real?', at: Date.parse('2026-12-20T12:01:11Z'), streamId: 7, kind: 'mention' },
        { source: 'chat', text: '@botty are you real?', at: Date.parse('2026-12-20T12:01:13Z'), streamId: 7, kind: 'mention' },
        { source: 'chat', text: '5 raiders', at: Date.parse('2026-12-20T12:01:14Z'), streamId: 7, kind: 'raid' },
        { source: 'chat', text: 'new follower', at: Date.parse('2026-12-20T12:01:15Z'), streamId: 7, kind: 'follow' },
        { source: 'chat', text: 'nice play', at: startedAt + 80000, streamId: 7 },
    ]);
    assert.deepStrictEqual(source.snapshot(7), { cursor: 14, primed: true });
    assert.deepStrictEqual(await source.poll(stream, { nowMs: startedAt + 120000 }), [], 'the same rows are not emitted twice');

    // Out-of-order older ids are ignored; new higher ids emit; botNames override works and mention detection is case-insensitive.
    rows = [{ id: 4, username: 'old', message: 'late old row', created_at: '2026-12-20 12:01:25' }, { id: 15, username: 'jane', message: '@R2D2 hello?', created_at: '2026-12-20 12:01:26' }];
    const override = await source.poll(stream, { nowMs: startedAt + 200000, botNames: ['R2D2'] });
    assert.deepStrictEqual(override, [{ source: 'chat', text: '@R2D2 hello?', at: Date.parse('2026-12-20T12:01:26Z'), streamId: 7, kind: 'mention' }]);
    assert.strictEqual(args.opts.afterId, 14, 'the read is asked from the cursor');

    // Row without a timestamp falls back to nowMs; explicit typed row with no text gets a safe label.
    rows = [{ id: 16, username: 'kim', kind: 'raid' }, { id: 17, username: 'lee', message: 'a'.repeat(500) }];
    const fallback = await source.poll(stream, { nowMs: startedAt + 300000 });
    assert.deepStrictEqual(fallback, [
        { source: 'chat', text: 'raid', at: startedAt + 300000, streamId: 7, kind: 'raid' },
        { source: 'chat', text: 'a'.repeat(200), at: startedAt + 300000, streamId: 7 },
    ]);

    // Failure paths: offline streams make no read; read failures and malformed inputs return [] and never throw.
    let reads = 0;
    const failing = C.createChatMomentSource({ readMessages: async () => { reads += 1; throw new Error('chat down'); } });
    assert.deepStrictEqual(await failing.poll(stream, { nowMs: startedAt }), []);
    assert.strictEqual(reads, 1);
    assert.deepStrictEqual(await failing.poll({ id: 7, user_id: 42, is_live: 0 }, { nowMs: startedAt }), []);
    assert.strictEqual(reads, 1, 'an offline stream is not read');
    assert.deepStrictEqual(await failing.poll(null), []);
    assert.deepStrictEqual(await failing.poll({ id: 7, is_live: 1 }), [], 'a stream with no channel user is quiet');
    assert.strictEqual(reads, 1);
    const nonArray = C.createChatMomentSource({ readMessages: async () => ({ nope: true }) });
    assert.deepStrictEqual(await nonArray.poll(stream, { nowMs: startedAt }), []);
    const badRows = C.createChatMomentSource({ readMessages: async () => [{ id: 1, username: 'x', message: 'first' }, null, { id: -1, message: 'bad' }, { id: 2, message: '' }] });
    assert.deepStrictEqual(await badRows.poll(stream, { nowMs: startedAt }), []);

    // Bounded streams: the oldest is forgotten; forget() and clear() release state.
    const tiny = C.createChatMomentSource({ readMessages: async () => [{ id: 1, username: 'x', message: 'hi' }], maxStreams: 2 });
    await tiny.poll({ id: 1, user_id: 10, is_live: 1 }, { nowMs: startedAt });
    await tiny.poll({ id: 2, user_id: 10, is_live: 1 }, { nowMs: startedAt });
    await tiny.poll({ id: 3, user_id: 10, is_live: 1 }, { nowMs: startedAt });
    assert.strictEqual(tiny.size(), 2);
    assert.strictEqual(tiny.snapshot(1), null);
    assert.ok(tiny.snapshot(2) && tiny.snapshot(3));
    tiny.forget(2);
    assert.strictEqual(tiny.snapshot(2), null);
    tiny.clear();
    assert.strictEqual(tiny.size(), 0);
    assert.strictEqual(C.parseTs('2026-12-20 12:00:00'), Date.parse('2026-12-20T12:00:00Z'));

    console.log('ai-viewers-chat-moments: new human chat rows become one chat event each after the baseline; bot/own/AI rows stay out');
})().catch((e) => { console.error(e); process.exit(1); });
