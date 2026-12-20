'use strict';
// Window builder for the blind AI viewers realism score (plan-ai-viewers-1219, V4).
// Builds deterministic real/bot chat windows for Live#1620 makeBlindPairs() without touching its helpers.

const assert = require('assert');
const { buildRealismWindows, readRealismWindows } = require('../server/ai/viewers/realism-windows');

function botDummies(count, { withIds = false } = {}) {
    const out = [];
    for (let i = 0; i < count; i += 1) {
        const row = { username: 'joiner', message: `dummy ${i + 1}`, is_ai_viewer: true };
        if (withIds) row.id = 100000 + i;
        out.push(row);
    }
    return out;
}

function realLines(rows, options = {}) {
    const windows = buildRealismWindows([...rows, ...botDummies(rows.length)], {
        windowLines: 1,
        maxWindows: 100,
        ...options,
    });
    return windows.map((window) => window.real[0]);
}

function sideRows(prefix, count, extra = {}) {
    const out = [];
    for (let i = 0; i < count; i += 1) {
        out.push({ username: 'u', message: `${prefix}${i + 1}`, ...extra });
    }
    return out;
}

async function main() {
    // Human vs AI/bot markers and case-insensitive botNames.
    const realRows = [
        { username: 'ann', message: 'hello' },
        {
            username: 'bob',
            message: 'hi',
            isBot: false,
            is_ai: false,
            is_bot: false,
            fromAi: false,
            is_ai_viewer: false,
            source_platform: 'twitch',
            origin: 'human',
            kind: 'chat',
            frame: { is_ai: false },
        },
        { username: 'sora2', message: 'not a bot' },
    ];
    for (let i = 4; i <= 11; i += 1) realRows.push({ username: `human${i}`, message: `real ${i}` });
    const botRows = [
        { username: 'b1', message: 'bot one', isBot: true },
        { username: 'b2', message: 'bot two', is_ai: true },
        { username: 'b3', message: 'bot three', is_bot: true },
        { username: 'b4', message: 'bot four', fromAi: true },
        { username: 'b5', message: 'bot five', is_ai_viewer: true },
        { username: 'b6', message: 'bot six', source_platform: 'ai' },
        { username: 'b7', message: 'bot seven', origin: 'ai' },
        { username: 'b8', message: 'bot eight', kind: 'ai' },
        { username: 'b9', message: 'bot nine', frame: { is_ai: true } },
        { username: 'SoRa', message: 'bot ten' },
        { username: 'KAI', message: 'bot eleven' },
    ];
    const classified = buildRealismWindows([...realRows, ...botRows], {
        windowLines: 1,
        maxWindows: 20,
        botNames: [' sOrA ', 'kAi'],
    });
    const expectedReal = [
        'ann: hello',
        'bob: hi',
        'sora2: not a bot',
        ...[4, 5, 6, 7, 8, 9, 10, 11].map((i) => `human${i}: real ${i}`),
    ];
    const expectedBot = [
        'b1: bot one',
        'b2: bot two',
        'b3: bot three',
        'b4: bot four',
        'b5: bot five',
        'b6: bot six',
        'b7: bot seven',
        'b8: bot eight',
        'b9: bot nine',
        'SoRa: bot ten',
        'KAI: bot eleven',
    ];
    assert.strictEqual(classified.length, 11);
    for (let i = 0; i < 11; i += 1) {
        assert.deepStrictEqual(classified[i], {
            id: `window-${i + 1}`,
            real: [expectedReal[i]],
            bot: [expectedBot[i]],
        });
    }

    // Line formatting: username, whitespace/control collapse, username clip, missing username, field fallbacks.
    const formatted = realLines([
        { username: ' ann ', message: '  hello\n\tworld  ' },
        { username: 'bob', message: 'a\u0000b\u0007c\u001fd\r\ne' },
        { username: 'u'.repeat(60), message: 'long name' },
        { message: 'no name here' },
        { username: '   ', message: 'blank name' },
        { username: 'precedence', message: 'from message', text: 'from text' },
        { username: 'fallback', message: null, text: 'from text' },
        { username: 'bodyonly', body: 'from body' },
    ], { maxLineChars: 100 });
    assert.deepStrictEqual(formatted, [
        'ann: hello world',
        'bob: a b c d e',
        `${'u'.repeat(40)}: long name`,
        'no name here',
        'blank name',
        'precedence: from message',
        'fallback: from text',
        'bodyonly: from body',
    ]);

    // maxLineChars clips the whole formatted line, and defaults to 120.
    const clippedMessage = '012345678901234567890123456789';
    const clipped = realLines([{ username: 'clip', message: clippedMessage }], { maxLineChars: 20 });
    assert.deepStrictEqual(clipped, [`clip: ${clippedMessage}`.slice(0, 20)]);
    assert.strictEqual(clipped[0].length, 20);
    const defaultClip = realLines([{ username: 'x', message: 'z'.repeat(500) }]);
    assert.strictEqual(defaultClip[0], `x: ${'z'.repeat(500)}`.slice(0, 120));
    assert.strictEqual(defaultClip[0].length, 120);

    // Empty, malformed and deleted rows are skipped.
    const skipped = realLines([
        null,
        undefined,
        42,
        'nope',
        [],
        {},
        { username: 'empty', message: '   ' },
        { username: 'empty2', message: '\u0000\u0001' },
        { username: 'object', message: { bad: true } },
        { username: 'deleted1', message: 'gone', deleted: true },
        { username: 'deleted2', message: 'gone', is_deleted: 1 },
        { username: 'kept', message: 'first' },
        { username: 'kept2', text: 'second' },
    ]);
    assert.deepStrictEqual(skipped, ['kept: first', 'kept2: second']);

    // Numeric id ordering vs input order.
    const rowsWithIds = [
        { id: 10, username: 'u', message: 'ten' },
        { id: 2, username: 'u', message: 'two' },
        { id: 1, username: 'u', message: 'one' },
    ];
    const ordered = buildRealismWindows([...rowsWithIds, ...botDummies(3, { withIds: true })], {
        windowLines: 1,
        maxWindows: 10,
    });
    assert.deepStrictEqual(ordered.map((w) => w.real[0]), ['u: one', 'u: two', 'u: ten']);

    const stringIds = [
        { id: '10', username: 'u', message: 'ten' },
        { id: '2', username: 'u', message: 'two' },
        { id: '1', username: 'u', message: 'one' },
    ];
    const orderedStrings = buildRealismWindows([...stringIds, ...botDummies(3, { withIds: true })], {
        windowLines: 1,
        maxWindows: 10,
    });
    assert.deepStrictEqual(orderedStrings.map((w) => w.real[0]), ['u: one', 'u: two', 'u: ten']);

    const inputOrder = [
        { username: 'u', message: 'a' },
        { username: 'u', message: 'b' },
        { username: 'u', message: 'c' },
    ];
    const preserved = buildRealismWindows([...inputOrder, ...botDummies(3)], { windowLines: 1, maxWindows: 10 });
    assert.deepStrictEqual(preserved.map((w) => w.real[0]), ['u: a', 'u: b', 'u: c']);

    // maxWindows selects newest windows, chronological; maxRows keeps the last numeric-id slice.
    const maxWindowRows = [
        ...sideRows('r', 10),
        ...sideRows('b', 10, { is_ai_viewer: true }),
    ];
    const newestTwo = buildRealismWindows(maxWindowRows, { windowLines: 2, maxWindows: 2 });
    assert.deepStrictEqual(newestTwo, [
        { id: 'window-1', real: ['u: r7', 'u: r8'], bot: ['u: b7', 'u: b8'] },
        { id: 'window-2', real: ['u: r9', 'u: r10'], bot: ['u: b9', 'u: b10'] },
    ]);

    const maxDefault = buildRealismWindows([
        ...sideRows('r', 22),
        ...sideRows('b', 22, { is_ai_viewer: true }),
    ], { windowLines: 2 });
    assert.strictEqual(maxDefault.length, 10);
    assert.deepStrictEqual(maxDefault[0].real, ['u: r3', 'u: r4']);
    assert.deepStrictEqual(maxDefault[9].real, ['u: r21', 'u: r22']);
    assert.strictEqual(maxDefault[0].id, 'window-1');
    assert.strictEqual(maxDefault[9].id, 'window-10');

    const alternating = [];
    for (let id = 1; id <= 8; id += 1) {
        if (id % 2 === 1) alternating.push({ id, username: 'u', message: `r${id}` });
        else alternating.push({ id, username: 'u', message: `b${id}`, is_ai_viewer: true });
    }
    const lastFour = buildRealismWindows(alternating, { windowLines: 2, maxRows: 4 });
    assert.deepStrictEqual(lastFour, [
        { id: 'window-1', real: ['u: r5', 'u: r7'], bot: ['u: b6', 'u: b8'] },
    ]);

    const noIdsSlice = buildRealismWindows([
        { username: 'u', message: 'a' },
        { username: 'joiner', message: 'dummy 1', is_ai_viewer: true },
        { username: 'joiner', message: 'dummy 2', is_ai_viewer: true },
        { username: 'u', message: 'b' },
    ], { windowLines: 1, maxRows: 2 });
    assert.deepStrictEqual(noIdsSlice, [
        { id: 'window-1', real: ['u: b'], bot: ['joiner: dummy 2'] },
    ]);

    // Chunking: full windows only, older partial group dropped, newest complete windows in chronological order.
    const chunkEdges = buildRealismWindows([
        ...sideRows('r', 5),
        ...sideRows('b', 5, { is_ai_viewer: true }),
    ], { windowLines: 2 });
    assert.deepStrictEqual(chunkEdges, [
        { id: 'window-1', real: ['u: r2', 'u: r3'], bot: ['u: b2', 'u: b3'] },
        { id: 'window-2', real: ['u: r4', 'u: r5'], bot: ['u: b4', 'u: b5'] },
    ]);

    const unequal = buildRealismWindows([
        ...sideRows('r', 5),
        ...sideRows('b', 3, { is_ai_viewer: true }),
    ], { windowLines: 2 });
    assert.deepStrictEqual(unequal, [
        { id: 'window-1', real: ['u: r2', 'u: r3'], bot: ['u: b2', 'u: b3'] },
    ]);

    const tooShortReal = buildRealismWindows([
        ...sideRows('r', 2),
        ...sideRows('b', 5, { is_ai_viewer: true }),
    ], { windowLines: 3 });
    assert.deepStrictEqual(tooShortReal, []);

    const tooShortBoth = buildRealismWindows([
        ...sideRows('r', 3),
        ...sideRows('b', 3, { is_ai_viewer: true }),
    ], { windowLines: 4 });
    assert.deepStrictEqual(tooShortBoth, []);

    // windowLines behaviour: default 8, explicit size.
    const defaultEight = buildRealismWindows([
        ...sideRows('r', 15),
        ...sideRows('b', 15, { is_ai_viewer: true }),
    ]);
    assert.strictEqual(defaultEight.length, 1);
    assert.deepStrictEqual(defaultEight[0].real, [8, 9, 10, 11, 12, 13, 14, 15].map((n) => `u: r${n}`));
    assert.deepStrictEqual(defaultEight[0].bot, [8, 9, 10, 11, 12, 13, 14, 15].map((n) => `u: b${n}`));

    const sizeThree = buildRealismWindows([
        ...sideRows('r', 7),
        ...sideRows('b', 7, { is_ai_viewer: true }),
    ], { windowLines: 3 });
    assert.deepStrictEqual(sizeThree, [
        { id: 'window-1', real: ['u: r2', 'u: r3', 'u: r4'], bot: ['u: b2', 'u: b3', 'u: b4'] },
        { id: 'window-2', real: ['u: r5', 'u: r6', 'u: r7'], bot: ['u: b5', 'u: b6', 'u: b7'] },
    ]);

    // No real or no bot full window -> [].
    assert.deepStrictEqual(buildRealismWindows(sideRows('r', 10), { windowLines: 2 }), []);
    assert.deepStrictEqual(buildRealismWindows(sideRows('b', 10, { is_ai_viewer: true }), { windowLines: 2 }), []);
    assert.deepStrictEqual(buildRealismWindows([], { windowLines: 1 }), []);

    // Malformed inputs never throw.
    for (const bad of [null, undefined, 'x', 42, {}, { length: 3 }, [], [null, undefined, 7, 'str', [], {}]]) {
        let out;
        assert.doesNotThrow(() => { out = buildRealismWindows(bad); });
        assert.ok(Array.isArray(out));
    }
    const oddOptions = [
        null,
        undefined,
        'bad',
        42,
        [],
        { windowLines: 0, maxWindows: -1, maxRows: null, maxLineChars: Infinity, botNames: 'bad' },
        { windowLines: '2', maxWindows: '2', maxRows: '4', maxLineChars: '20', botNames: [null, 7, { x: 1 }] },
        { windowLines: 1e9, maxWindows: 1e9, maxRows: 1e9, maxLineChars: 1e9, botNames: new Array(50).fill('Joiner') },
    ];
    for (const options of oddOptions) {
        let out;
        assert.doesNotThrow(() => { out = buildRealismWindows([...sideRows('r', 6), ...sideRows('b', 6, { is_ai_viewer: true })], options); });
        assert.ok(Array.isArray(out));
        for (const window of out) {
            assert.ok(window.real.length <= 8 && window.bot.length <= 8);
            for (const line of [...window.real, ...window.bot]) assert.strictEqual(typeof line, 'string');
        }
    }
    const throwingRow = {};
    Object.defineProperty(throwingRow, 'username', { get() { throw new Error('boom'); } });
    let afterThrow;
    assert.doesNotThrow(() => { afterThrow = buildRealismWindows([...sideRows('r', 2), throwingRow, ...sideRows('b', 2, { is_ai_viewer: true })], { windowLines: 1 }); });
    assert.ok(Array.isArray(afterThrow));

    // Deterministic IDs and shape matching Live#1620 makeBlindPairs() input: [{ id, real, bot }].
    const shapeRows = [
        ...sideRows('r', 10),
        ...sideRows('b', 10, { is_ai_viewer: true }),
    ];
    const shapeOptions = { windowLines: 4, maxWindows: 2, maxLineChars: 60 };
    const firstShape = buildRealismWindows(shapeRows, shapeOptions);
    const secondShape = buildRealismWindows(shapeRows, shapeOptions);
    assert.deepStrictEqual(firstShape, secondShape);
    assert.strictEqual(firstShape.length, 2);
    firstShape.forEach((window, index) => {
        assert.deepStrictEqual(Object.keys(window).sort(), ['bot', 'id', 'real']);
        assert.strictEqual(window.id, `window-${index + 1}`);
        assert.ok(Array.isArray(window.real) && window.real.length === 4);
        assert.ok(Array.isArray(window.bot) && window.bot.length === 4);
        for (const line of [...window.real, ...window.bot]) {
            assert.strictEqual(typeof line, 'string');
            assert.ok(line.length > 0 && line.length <= 60);
        }
    });
    assert.deepStrictEqual(JSON.parse(JSON.stringify(firstShape)), firstShape);

    // readRealismWindows: success, args, limit, failure, non-array, missing channel.
    const readRows = [
        { username: 'ann', message: 'hello' },
        { username: 'bob', message: 'yo' },
        { username: 'Sora (AI)', message: 'nice' },
        { username: 'Sora (AI)', message: 'wow' },
    ];
    const calls = [];
    const reader = async (...args) => {
        calls.push(args);
        return readRows;
    };
    const expectedRead = [{
        id: 'window-1',
        real: ['ann: hello', 'bob: yo'],
        bot: ['Sora (AI): nice', 'Sora (AI): wow'],
    }];
    const readResult = await readRealismWindows(9001, {
        readMessages: reader,
        botNames: ['sora (ai)'],
        windowLines: 2,
        maxRows: 200,
    });
    assert.deepStrictEqual(readResult, expectedRead);
    assert.deepStrictEqual(calls.pop(), [9001, { limit: 200 }]);

    const defaultLimitResult = await readRealismWindows(9001, {
        readMessages: reader,
        botNames: ['sora (ai)'],
        windowLines: 2,
    });
    assert.deepStrictEqual(defaultLimitResult, expectedRead);
    assert.deepStrictEqual(calls.pop(), [9001, { limit: 500 }]);

    await readRealismWindows(9001, { readMessages: reader, maxRows: 900 });
    assert.deepStrictEqual(calls.pop(), [9001, { limit: 500 }]);

    await readRealismWindows(9001, { readMessages: reader, maxRows: 123 });
    assert.deepStrictEqual(calls.pop(), [9001, { limit: 123 }]);

    const stringIdResult = await readRealismWindows('9002', {
        readMessages: reader,
        botNames: ['sora (ai)'],
        windowLines: 2,
        maxRows: 10,
    });
    assert.deepStrictEqual(stringIdResult, expectedRead);
    assert.deepStrictEqual(calls.pop(), ['9002', { limit: 10 }]);

    const throwingReader = async () => { throw new Error('read failed'); };
    assert.deepStrictEqual(await readRealismWindows(9001, { readMessages: throwingReader, windowLines: 2 }), []);
    const syncThrowingReader = () => { throw new Error('sync failed'); };
    assert.deepStrictEqual(await readRealismWindows(9001, { readMessages: syncThrowingReader, windowLines: 2 }), []);
    for (const badReturn of [null, undefined, {}, { messages: [] }, 'rows', 42]) {
        const badReader = async () => badReturn;
        assert.deepStrictEqual(await readRealismWindows(9001, { readMessages: badReader, windowLines: 1 }), []);
    }
    assert.deepStrictEqual(await readRealismWindows(9001, { readMessages: 42, windowLines: 1 }), []);

    let called = false;
    const spyReader = async () => { called = true; return readRows; };
    for (const badChannel of [undefined, null, 0, -5, 'abc', '', NaN, 1.5, {}]) {
        assert.deepStrictEqual(await readRealismWindows(badChannel, { readMessages: spyReader, windowLines: 1 }), []);
    }
    assert.strictEqual(called, false);
    assert.deepStrictEqual(await readRealismWindows(), []);
    assert.deepStrictEqual(await readRealismWindows(0, null), []);
    assert.deepStrictEqual(await readRealismWindows(9001, { readMessages: async () => 'nope' }), []);

    console.log('ai viewers realism windows: all checks passed');
}

main().catch((error) => {
    console.error(error);
    process.exit(1);
});
