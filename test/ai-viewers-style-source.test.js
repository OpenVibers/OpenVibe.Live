'use strict';
/**
 * Bounded real-chat style source for AI viewers (plan-ai-viewers-1219, "Style from the real channel").
 * Owner, 12-19: "the entire AI viewer system needs to be completely recoded and made more realistic
 * and not less spammy and more reactiony, and also like use all the AI features and analysis and
 * transcriptions and all the other data together."
 */
const assert = require('assert');
const { normalizeStyleRows, createStyleSource, MAX_ROWS, MAX_CHARS } = require('../server/ai/viewers/style-source');

async function main() {
    // ── normalizeStyleRows: privacy, filters, cleaning, bounds ───────────────
    const rows = [
        { id: 1, username: 'alice', user_id: 901, message: 'hello there' },
        { id: 2, username: 'sora', message: 'is_ai row', is_ai: true },
        { id: 3, username: 'bota', message: 'is_bot row', is_bot: true },
        { id: 4, username: 'botb', message: 'isBot row', isBot: true },
        { id: 5, username: 'viewer', message: 'is_ai_viewer row', is_ai_viewer: 1 },
        { id: 6, username: 'from', message: 'fromAi row', fromAi: 'true' },
        { id: 7, username: 'src', message: 'source ai row', source_platform: 'ai' },
        { id: 8, username: 'origin', message: 'origin ai row', origin: 'ai' },
        { id: 9, username: 'kind', message: 'kind ai row', kind: 'ai' },
        { id: 10, username: 'frame', message: 'frame ai row', frame: { is_ai: true } },
        { id: 11, username: 'ReLaYbOt', message: 'named bot row' },
        { id: 12, username: 'alice', message: 'deleted row', deleted: true },
        { id: 13, username: 'alice', message: 'is_deleted row', is_deleted: 1 },
        { id: 14, username: 'alice', message: '' },
        { id: 15, username: 'alice', message: '   \n\t ' },
        { id: 16, username: 'alice', message: 'x'.repeat(501) },
        { id: 17, username: 'alice', message: '  hi\n\t THERE\u0007  ' },
        { id: 18, username: 'alice', text: 'from text' },
        { id: 19, username: 'alice', body: 'from body' },
        { id: 20, username: 'twitchfan', message: 'relayed human', source_platform: 'twitch' },
        { id: 21, username: 'human', message: 'not ai flag', is_ai: false, deleted: false },
    ];
    const clean = normalizeStyleRows(rows, { botNames: ['relaybot', 'ReLaYbOt'] });
    assert.deepStrictEqual(clean, ['hello there', 'hi THERE', 'from text', 'from body', 'relayed human', 'not ai flag'],
        'keeps real human chat in id order; drops every AI/bot/deleted/empty/long row');
    assert.ok(clean.every((line) => typeof line === 'string'), 'returns plain strings only');
    assert.ok(clean.every((line) => !line.includes('alice') && !line.includes('twitchfan')), 'usernames and ids never leak');
    assert.deepStrictEqual(normalizeStyleRows([{ id: 1, username: 'Someone', message: 'hello' }], { botNames: new Set(['someone']) }), [],
        'botNames matching is case-insensitive and accepts a Set');

    assert.deepStrictEqual(normalizeStyleRows(null), [], 'non-array rows');
    assert.deepStrictEqual(normalizeStyleRows('hello'), [], 'string input is not a row list');
    assert.deepStrictEqual(normalizeStyleRows([
        null, undefined, 42, true, ['array row'], { message: 42 }, { message: null }, { message: '   ' }, {},
        '  plain string  ',
    ]), ['plain string'], 'malformed rows are skipped; plain string rows are cleaned');

    // Whitespace and control characters collapse to single spaces; text is bounded by maxChars.
    assert.deepStrictEqual(normalizeStyleRows(['  one   two\tthree\nfour\u0000five\u001f ']), ['one two three four five'],
        'whitespace and control characters collapse');
    assert.deepStrictEqual(normalizeStyleRows([
        { id: 1, message: 'a'.repeat(10) },
        { id: 2, message: 'b'.repeat(11) },
    ], { maxChars: 10 }), ['a'.repeat(10)], 'maxChars skips text longer than the bound');
    assert.deepStrictEqual(normalizeStyleRows([{ id: 1, message: 'a'.repeat(500) }, { id: 2, message: 'b'.repeat(501) }]),
        ['a'.repeat(500)], 'default maxChars is 500, matching the style aggregator');
    assert.strictEqual(MAX_CHARS, 500);
    assert.strictEqual(MAX_ROWS, 2000);

    // Ordering: numeric ids sort ascending; rows without numeric ids keep input order.
    assert.deepStrictEqual(normalizeStyleRows([
        { id: 30, message: 'three' },
        { id: 2, message: 'one' },
        { id: 10, message: 'two' },
    ]), ['one', 'two', 'three'], 'numeric ids sort ascending, including numeric strings');
    assert.deepStrictEqual(normalizeStyleRows([
        { id: '10', message: 'ten' },
        { id: '2', message: 'two' },
    ]), ['two', 'ten'], 'numeric string ids sort numerically');
    assert.deepStrictEqual(normalizeStyleRows(['first', 'second', 'third']), ['first', 'second', 'third'],
        'rows without ids preserve input order');
    assert.deepStrictEqual(normalizeStyleRows([{ message: 'first' }, { message: 'second' }, { message: 'third' }]),
        ['first', 'second', 'third'], 'id-less objects preserve input order');

    // maxRows keeps the newest rows in chronological order.
    const ten = Array.from({ length: 10 }, (_, i) => ({ id: i + 1, message: `m${i + 1}` }));
    assert.deepStrictEqual(normalizeStyleRows(ten, { maxRows: 3 }), ['m8', 'm9', 'm10'],
        'maxRows keeps newest numeric-id rows chronologically');
    assert.deepStrictEqual(normalizeStyleRows(['a', 'b', 'c', 'd'], { maxRows: 2 }), ['c', 'd'],
        'maxRows keeps the last rows when input order is preserved');
    const many = Array.from({ length: 2100 }, (_, i) => ({ id: i + 1, message: `m${i + 1}` }));
    const cappedRows = normalizeStyleRows(many, { maxRows: 9999 });
    assert.strictEqual(cappedRows.length, 2000, 'maxRows is capped at 2000');
    assert.strictEqual(cappedRows[0], 'm101', 'capped maxRows keeps the newest 2000 rows');
    assert.strictEqual(cappedRows[cappedRows.length - 1], 'm2100');
    assert.strictEqual(normalizeStyleRows([{ message: 'y'.repeat(600) }], { maxChars: 9999 }).length, 0,
        'maxChars is capped at the 500 style bound');

    // ── createStyleSource: caching, TTL, limits, eviction, errors ────────────
    let clock = 1000;
    const calls = [];
    const source = createStyleSource({
        ttlMs: 100,
        maxRows: 500,
        maxChars: 500,
        maxChannels: 100,
        now: () => clock,
        readMessages: async (id, limit) => {
            calls.push({ id, limit });
            return [
                { id: 1, username: 'alice', message: 'first line' },
                { id: 2, username: 'bob', message: 'second line' },
            ];
        },
    });

    const first = await source.rows(42);
    assert.deepStrictEqual(first, ['first line', 'second line']);
    assert.deepStrictEqual(calls[0], { id: 42, limit: 500 }, 'default read asks Chat for 500 messages');
    assert.strictEqual(source.size(), 1, 'one cached channel');

    const cached = await source.rows(42);
    assert.deepStrictEqual(cached, ['first line', 'second line']);
    assert.strictEqual(calls.length, 1, 'within TTL rows are served from cache');
    cached.push('mutated');
    assert.deepStrictEqual(await source.rows(42), ['first line', 'second line'], 'callers cannot mutate cached rows');

    clock += 99;
    await source.rows(42);
    assert.strictEqual(calls.length, 1, 'still cached just before TTL');
    clock += 1;
    await source.rows(42);
    assert.strictEqual(calls.length, 2, 'refresh after TTL');

    // Caller maxRows override slices cached rows and drives the Chat limit (bounded 40..500).
    await source.rows(42, { maxRows: 1 });
    assert.deepStrictEqual(await source.rows(42, { maxRows: 1 }), ['second line'], 'override maxRows slices cached rows');
    assert.strictEqual(calls.length, 2, 'smaller override serves from cached rows');
    source.invalidate(42);
    await source.rows(42, { maxRows: 10 });
    assert.deepStrictEqual(calls[calls.length - 1], { id: 42, limit: 40 }, 'Chat limit floor is 40');
    source.invalidate(42);
    await source.rows(42, { maxRows: 60 });
    assert.deepStrictEqual(calls[calls.length - 1], { id: 42, limit: 60 }, 'mid maxRows asks for that limit');
    source.invalidate(42);
    await source.rows(42, { maxRows: 1000 });
    assert.deepStrictEqual(calls[calls.length - 1], { id: 42, limit: 500 }, 'Chat limit ceiling is 500');

    // invalidate / clear / size
    source.clear();
    assert.strictEqual(source.size(), 0, 'clear empties the cache');
    await source.rows(42);
    await source.rows(43);
    assert.strictEqual(source.size(), 2, 'size counts cached channels');
    source.invalidate(42);
    assert.strictEqual(source.size(), 1, 'invalidate drops one channel');
    const beforeInvalidated = calls.length;
    await source.rows(42);
    assert.strictEqual(calls.length, beforeInvalidated + 1, 'invalidated channel is read again');
    assert.strictEqual(source.size(), 2);
    source.invalidate(0);
    source.invalidate('nope');
    source.invalidate(9999);
    assert.strictEqual(source.size(), 2, 'invalidate of missing/invalid ids is a no-op');
    source.clear();
    assert.strictEqual(source.size(), 0);
    await source.rows(43);
    assert.strictEqual(calls.length, beforeInvalidated + 2, 'cleared channels are read again');

    // Missing or invalid channel ids return [] without touching Chat.
    const noReadBefore = calls.length;
    assert.deepStrictEqual(await source.rows(), []);
    assert.deepStrictEqual(await source.rows(0), []);
    assert.deepStrictEqual(await source.rows(null), []);
    assert.deepStrictEqual(await source.rows(''), []);
    assert.deepStrictEqual(await source.rows(-5), []);
    assert.deepStrictEqual(await source.rows('abc'), []);
    assert.deepStrictEqual(await source.rows(1.5), []);
    assert.strictEqual(calls.length, noReadBefore, 'missing/zero/invalid channel id never calls Chat');
    assert.strictEqual(source.size(), 1, 'missing/zero ids do not touch the cache');

    // maxChannels evicts the oldest entry.
    let evictClock = 0;
    const evictCalls = [];
    const bounded = createStyleSource({
        maxChannels: 2,
        ttlMs: 10_000,
        now: () => evictClock,
        readMessages: async (id) => {
            evictCalls.push(id);
            return [{ message: `channel ${id}` }];
        },
    });
    await bounded.rows(1);
    await bounded.rows(2);
    assert.strictEqual(bounded.size(), 2);
    await bounded.rows(3);
    assert.strictEqual(bounded.size(), 2, 'maxChannels bounds the cache');
    assert.deepStrictEqual(evictCalls, [1, 2, 3]);
    await bounded.rows(2);
    assert.strictEqual(evictCalls.length, 3, 'newest channels remain cached');
    await bounded.rows(1);
    assert.deepStrictEqual(evictCalls, [1, 2, 3, 1], 'oldest channel was evicted and is read again');
    assert.strictEqual(bounded.size(), 2);

    // Failure / non-array keeps last good rows; without last good returns [].
    let failClock = 0;
    let mode = 'good';
    let failReads = 0;
    let value = [{ id: 1, message: 'old good' }];
    const flaky = createStyleSource({
        ttlMs: 50,
        now: () => failClock,
        readMessages: async () => {
            failReads++;
            if (mode === 'throw') throw new Error('chat down');
            if (mode === 'nonarray') return { messages: value };
            return value;
        },
    });
    assert.deepStrictEqual(await flaky.rows(7), ['old good']);
    assert.deepStrictEqual(await flaky.rows(7), ['old good']);
    assert.strictEqual(failReads, 1, 'cached before failure');

    failClock += 50;
    mode = 'throw';
    assert.deepStrictEqual(await flaky.rows(7), ['old good'], 'read failure keeps last good stale rows');
    assert.strictEqual(failReads, 2);
    mode = 'nonarray';
    assert.deepStrictEqual(await flaky.rows(7), ['old good'], 'non-array result keeps last good stale rows');
    assert.strictEqual(failReads, 3);
    mode = 'throw';
    assert.deepStrictEqual(await flaky.rows(99), [], 'failure without last good rows returns []');
    mode = 'nonarray';
    assert.deepStrictEqual(await flaky.rows(99), [], 'non-array without last good rows returns []');
    assert.strictEqual(flaky.size(), 1, 'failures without prior data are not cached');

    // An empty successful read updates the cache to [] and is cached until TTL.
    failClock += 50;
    mode = 'good';
    value = [];
    const readsBeforeEmpty = failReads;
    assert.deepStrictEqual(await flaky.rows(7), [], 'empty successful read resets cached rows to []');
    assert.strictEqual(failReads, readsBeforeEmpty + 1);
    assert.deepStrictEqual(await flaky.rows(7), []);
    assert.strictEqual(failReads, readsBeforeEmpty + 1, 'empty result is cached within TTL');
    failClock += 50;
    value = [{ id: 2, message: 'fresh again' }];
    assert.deepStrictEqual(await flaky.rows(7), ['fresh again'], 'refreshes after TTL from empty');
    assert.strictEqual(flaky.size(), 1);

    // botNames variants get their own cache key and never corrupt the base channel cache.
    let botClock = 0;
    const botReads = [];
    const botRows = [
        { id: 1, username: 'BotOne', message: 'bot one says' },
        { id: 2, username: 'BotTwo', message: 'bot two says' },
        { id: 3, username: 'human', message: 'human says' },
    ];
    const bots = createStyleSource({
        ttlMs: 10_000,
        now: () => botClock,
        readMessages: async (id) => {
            botReads.push(id);
            return botRows;
        },
    });
    assert.deepStrictEqual(await bots.rows(5, { botNames: ['BotOne'] }), ['bot two says', 'human says']);
    assert.strictEqual(botReads.length, 1);
    assert.deepStrictEqual(await bots.rows(5), ['bot one says', 'bot two says', 'human says'],
        'base cache is not filtered by an earlier botNames call');
    assert.strictEqual(botReads.length, 2);
    assert.deepStrictEqual(await bots.rows(5), ['bot one says', 'bot two says', 'human says']);
    assert.strictEqual(botReads.length, 2, 'base cache holds unfiltered rows');
    assert.deepStrictEqual(await bots.rows(5, { botNames: ['botone'] }), ['bot two says', 'human says']);
    assert.strictEqual(botReads.length, 2, 'botNames cache key is canonical (case/order insensitive)');
    assert.deepStrictEqual(await bots.rows(5, { botNames: ['BOTTWO', 'BotOne'] }), ['human says']);
    assert.strictEqual(botReads.length, 3);
    assert.deepStrictEqual(await bots.rows(5, { botNames: [] }), ['bot one says', 'bot two says', 'human says']);
    assert.strictEqual(botReads.length, 3, 'empty botNames uses the base cache');
    bots.invalidate(5);
    assert.strictEqual(bots.size(), 0, 'invalidate clears every botNames variant for the channel');

    // Default reader is chat-reads.channelMessages, called with the numeric channel and bounded limit.
    const chatReads = require('../server/chat/chat-reads');
    const original = chatReads.channelMessages;
    const defaultCalls = [];
    chatReads.channelMessages = async (id, limit) => {
        defaultCalls.push({ id, limit });
        return [{ id: 1, username: 'alice', message: 'lazy read' }];
    };
    try {
        const lazy = createStyleSource({ maxRows: 500 });
        assert.deepStrictEqual(await lazy.rows('77'), ['lazy read']);
        assert.deepStrictEqual(defaultCalls[0], { id: 77, limit: 500 }, 'lazy default reader passes numeric id and limit');
        lazy.invalidate(77);
        await lazy.rows(77, { maxRows: 5 });
        assert.deepStrictEqual(defaultCalls[1], { id: 77, limit: 40 }, 'default reader limit floor 40');
        lazy.invalidate(77);
        await lazy.rows(77, { maxRows: 5000 });
        assert.deepStrictEqual(defaultCalls[2], { id: 77, limit: 500 }, 'default reader limit ceiling 500');
    } finally {
        chatReads.channelMessages = original;
    }

    console.log('ai viewers style source: all checks passed');
}

main().catch((e) => { console.error(e); process.exit(1); });
