'use strict';
// AI viewers real chat moment source (plan-ai-viewers-1219 §1): reads persisted Chat rows for one stream
// (`stream_id`, types chat/donation) through the raw chat-client contract (`messages` pages, `after_id` ascending
// and positive, newest-first without `after_id`, rows carry UTC `timestamp`). The first successful read baselines
// the newest id; cold failures stay unprimed, empty success primes 0; later forward paging emits unseen human rows
// once, oldest to newest, even over multiple pages. Raids/follows are transient `chat.event.publish` alerts and
// explicitly out of scope here: row kind/type/event_type never fabricates a raid/follow event.
const assert = require('assert');
const C = require('../server/ai/viewers/chat-moments');

const startedAt = Date.parse('2026-12-20T12:00:00Z');
const sqlTime = (ms) => new Date(ms).toISOString().slice(0, 19).replace('T', ' ');
const sqlDate = (s) => Date.parse(`${s.replace(' ', 'T')}Z`);

function chatRow(id, extra = {}) {
    const base = {
        id,
        user_id: 42,
        anon_id: null,
        username: `user${id}`,
        message: `message ${id}`,
        message_type: 'chat',
        is_global: 0,
        stream_id: 7,
        channel_user_id: 42,
        source_platform: null,
        reply_to_id: null,
        timestamp: sqlTime(startedAt + id * 1000),
    };
    const row = { ...base, ...extra };
    for (const k of Object.keys(row)) if (row[k] === undefined) delete row[k];
    return row;
}

function createChatFake() {
    const rowsByStream = new Map();
    const calls = [];
    const errors = [];
    const fake = {
        rowsByStream,
        calls,
        errors,
        set(streamId, rows) { rowsByStream.set(streamId, rows.slice()); return fake; },
        add(streamId, ...rows) { rowsByStream.set(streamId, [...(rowsByStream.get(streamId) || []), ...rows]); return fake; },
        async read(q) {
            calls.push(q);
            if (!q || typeof q !== 'object' || Array.isArray(q)) { errors.push({ kind: 'query', q }); return null; }
            if ('channel_user_id' in q || 'user_id' in q || 'username' in q || 'id' in q) { errors.push({ kind: 'scope', q }); return null; }
            if (!Number.isInteger(q.stream_id) || q.stream_id <= 0) { errors.push({ kind: 'stream_id', q }); return null; }
            if (q.after_id !== undefined && (!Number.isInteger(q.after_id) || q.after_id <= 0)) { errors.push({ kind: 'after_id', q }); return null; }
            if (!Number.isInteger(q.limit) || q.limit < 1 || q.limit > C.CHAT_MAX_PAGE_LIMIT) { errors.push({ kind: 'limit', q }); return null; }
            if (!Array.isArray(q.types) || q.types.length !== 2 || q.types[0] !== 'chat' || q.types[1] !== 'donation') { errors.push({ kind: 'types', q }); return null; }
            const all = (rowsByStream.get(q.stream_id) || []).filter((r) => r && typeof r === 'object' && q.types.includes(r.message_type));
            const ordered = q.after_id !== undefined
                ? all.filter((r) => Number(r.id) > q.after_id).sort((a, b) => Number(a.id) - Number(b.id)).slice(0, q.limit)
                : all.slice().sort((a, b) => Number(b.id) - Number(a.id)).slice(0, q.limit);
            return { ok: true, messages: ordered, max_id: all.length ? Math.max(...all.map((r) => Number(r.id))) : null };
        },
    };
    return fake;
}
const assertClean = (fake, label) => assert.deepStrictEqual(fake.errors, [], `${label}: chat read queries must stay stream-scoped with Chat's contract`);

(async () => {
    // Stream-scoped baseline asks Chat for the newest row of the stream (not a channel-wide page), emits nothing,
    // and records its id. Later polls emit real Chat rows once, oldest to newest, including donations.
    const fake = createChatFake();
    fake.set(7, [
        chatRow(1, { username: 'alice', message: 'hello all', timestamp: '2026-12-20 12:00:00' }),
        chatRow(2, { username: 'aibot', message: 'what is this?', source_platform: 'ai', timestamp: '2026-12-20 12:00:01' }),
        chatRow(3, { username: 'bob', message: 'old line', timestamp: '2026-12-20 12:00:02' }),
    ]);
    const source = C.createChatMomentSource({ readMessages: fake.read, now: () => startedAt + 999000, botNames: ['botty'] });
    const stream = { id: 7, user_id: 42, is_live: 1 };
    const nowAt = startedAt + 120000;
    assert.deepStrictEqual(await source.poll(stream, { nowMs: nowAt }), []);
    assert.deepStrictEqual(fake.calls, [{ stream_id: 7, limit: 1, types: ['chat', 'donation'] }]);
    assert.deepStrictEqual(source.snapshot(7), { cursor: 3, primed: true });

    fake.add(7,
        chatRow(4, { username: 'carol', message: 'what is that  ?', timestamp: '2026-12-20 12:01:10' }),
        chatRow(5, { username: 'ASCII', message: '@botty are you real?', timestamp: '2026-12-20 12:01:11' }),
        chatRow(6, { username: 'botty', message: '@botty nothing', source_platform: 'ai', timestamp: '2026-12-20 12:01:12' }),
        chatRow(7, { username: 'alice', message: '@botty are you real?', timestamp: '2026-12-20 12:01:13' }),
        chatRow(8, { username: 'dave', kind: 'raid', message: '5 raiders', timestamp: '2026-12-20 12:01:14' }),
        chatRow(9, { username: 'erin', event_type: 'follow', message: '', timestamp: '2026-12-20 12:01:15' }),
        chatRow(10, { username: 'frank', kind: 'follow', message: '   ', timestamp: '2026-12-20 12:01:16' }),
        chatRow(11, { username: 'grace', message: '  nice   play ', timestamp: '2026-12-20 12:01:17' }),
        chatRow(12, { username: 'hacker', isBot: true, message: 'bot chat', timestamp: '2026-12-20 12:01:18' }),
        chatRow(13, { username: 'hank', is_ai_viewer: true, message: 'ai viewer', timestamp: '2026-12-20 12:01:19' }),
        chatRow(14, { username: 'iris', fromAi: true, message: 'from ai', timestamp: '2026-12-20 12:01:20' }),
        chatRow(15, { username: 'donor', message: 'donated!', message_type: 'donation', timestamp: '2026-12-20 12:01:21' }),
        chatRow(16, { username: 'judy', kind: 'follow', message: 'follow message', timestamp: '2026-12-20 12:01:22' }),
        chatRow(4, { username: 'carol', message: 'duplicate id', timestamp: '2026-12-20 12:01:23' }),
    );
    const first = await source.poll(stream, { nowMs: nowAt });
    assert.deepStrictEqual(first, [
        { source: 'chat', text: 'what is that ?', at: sqlDate('2026-12-20 12:01:10'), streamId: 7 },
        { source: 'chat', text: '@botty are you real?', at: sqlDate('2026-12-20 12:01:11'), streamId: 7, kind: 'mention' },
        { source: 'chat', text: '@botty are you real?', at: sqlDate('2026-12-20 12:01:13'), streamId: 7, kind: 'mention' },
        { source: 'chat', text: '5 raiders', at: sqlDate('2026-12-20 12:01:14'), streamId: 7 },
        { source: 'chat', text: 'nice play', at: sqlDate('2026-12-20 12:01:17'), streamId: 7 },
        { source: 'chat', text: 'donated!', at: sqlDate('2026-12-20 12:01:21'), streamId: 7 },
        { source: 'chat', text: 'follow message', at: sqlDate('2026-12-20 12:01:22'), streamId: 7 },
    ]);
    assert.ok(first.every((e) => e.kind !== 'raid' && e.kind !== 'follow'), 'kind/event_type on a chat row never fabricates a raid or follow');
    assert.deepStrictEqual(first.map((e) => e.kind || null), [null, 'mention', 'mention', null, null, null, null]);
    assert.deepStrictEqual(source.snapshot(7), { cursor: 16, primed: true });
    const pageCalls = fake.calls.slice(1);
    assert.strictEqual(pageCalls[0].after_id, 3);
    assert.ok(pageCalls.every((q) => q.stream_id === 7 && q.limit === C.CHAT_PAGE_LIMIT && q.types[0] === 'chat' && q.types[1] === 'donation'));
    assert.ok(pageCalls.every((q) => !('channel_user_id' in q)));
    assert.strictEqual(pageCalls[pageCalls.length - 1].after_id, 16);
    fake.calls.length = 0;
    assert.deepStrictEqual(await source.poll(stream, { nowMs: nowAt }), [], 'repeat poll emits nothing');
    assert.strictEqual(fake.calls.length, 1);
    assert.strictEqual(fake.calls[0].after_id, 16);
    assert.deepStrictEqual(source.snapshot(7), { cursor: 16, primed: true });
    assertClean(fake, 'baseline and real rows');

    // Event `at` comes from the real Chat row timestamp first (SQL or ISO), then created_at/at/numeric, then nowMs.
    const stampFake = createChatFake();
    stampFake.set(9, [chatRow(100, { stream_id: 9, timestamp: '2026-12-20 11:00:00' })]);
    const stampSource = C.createChatMomentSource({ readMessages: stampFake.read, now: () => startedAt + 500000 });
    const stampStream = { id: 9, is_live: true };
    assert.deepStrictEqual(await stampSource.poll(stampStream, { nowMs: startedAt + 500000 }), []);
    stampFake.add(9,
        chatRow(101, { stream_id: 9, message: 'sql timestamp', timestamp: '2026-12-20 12:01:10' }),
        chatRow(102, { stream_id: 9, message: 'iso timestamp', timestamp: '2026-12-20T12:02:20.000Z' }),
        chatRow(103, { stream_id: 9, message: 'timestamp wins', timestamp: '2026-12-20 12:03:30', created_at: '2020-01-01 00:00:00' }),
        chatRow(104, { stream_id: 9, message: 'invalid timestamp', timestamp: 'not-a-time' }),
        chatRow(105, { stream_id: 9, message: 'missing timestamp', timestamp: undefined }),
        chatRow(106, { stream_id: 9, message: 'created_at fallback', timestamp: undefined, created_at: '2026-12-20 12:04:40' }),
        chatRow(107, { stream_id: 9, message: 'at fallback', timestamp: undefined, at: '2026-12-20 12:05:50' }),
        chatRow(108, { stream_id: 9, message: 'numeric at fallback', timestamp: undefined, at: startedAt + 777000 }),
    );
    const stampPollAt = startedAt + 900000;
    const stamped = await stampSource.poll(stampStream, { nowMs: stampPollAt });
    assert.deepStrictEqual(stamped.map((e) => [e.text, e.at]), [
        ['sql timestamp', Date.parse('2026-12-20T12:01:10Z')],
        ['iso timestamp', Date.parse('2026-12-20T12:02:20.000Z')],
        ['timestamp wins', Date.parse('2026-12-20T12:03:30Z')],
        ['invalid timestamp', stampPollAt],
        ['missing timestamp', stampPollAt],
        ['created_at fallback', Date.parse('2026-12-20T12:04:40Z')],
        ['at fallback', Date.parse('2026-12-20T12:05:50Z')],
        ['numeric at fallback', startedAt + 777000],
    ]);
    assert.notStrictEqual(stamped[0].at, stampPollAt, 'the SQL timestamp is used, not poll time');
    assert.ok(stamped.every((e) => e.source === 'chat' && e.streamId === 9));
    assertClean(stampFake, 'timestamps');

    // Cold baseline failures (throw/null/malformed/bare array/ok:false) stay unprimed and store no state; recovery
    // becomes the baseline (old rows are not replayed) and only rows after it emit.
    const coldFake = createChatFake();
    const coldModes = [
        ['throw', async () => { throw new Error('chat down'); }],
        ['null', async () => null],
        ['malformed object', async () => ({ nope: true })],
        ['malformed messages', async () => ({ ok: true, messages: 'not-an-array' })],
        ['bare array', async () => [chatRow(1, { stream_id: 10 })]],
        ['ok false', async () => ({ ok: false, error: 'down', messages: [chatRow(1, { stream_id: 10 })] })],
    ];
    for (const [name, failure] of coldModes) {
        coldFake.set(10, [chatRow(1, { stream_id: 10 }), chatRow(3, { stream_id: 10 })]);
        coldFake.calls.length = 0;
        let mode = 'fail';
        const coldSource = C.createChatMomentSource({
            readMessages: async (q) => (mode === 'fail' ? await failure() : await coldFake.read(q)),
            now: () => startedAt + 200000,
        });
        const coldStream = { id: 10, is_live: true };
        assert.deepStrictEqual(await coldSource.poll(coldStream, { nowMs: startedAt + 200000 }), [], `${name}: cold failure is quiet`);
        assert.strictEqual(coldSource.snapshot(10), null, `${name}: cold failure does not prime`);
        assert.strictEqual(coldSource.size(), 0, `${name}: cold failure stores no state`);
        mode = 'ok';
        assert.deepStrictEqual(await coldSource.poll(coldStream, { nowMs: startedAt + 200000 }), [], `${name}: recovery baseline emits nothing`);
        assert.deepStrictEqual(coldSource.snapshot(10), { cursor: 3, primed: true }, `${name}: recovery becomes baseline`);
        assert.deepStrictEqual(coldFake.calls, [{ stream_id: 10, limit: 1, types: ['chat', 'donation'] }], `${name}: recovery baseline query`);
        coldFake.add(10, chatRow(4, { stream_id: 10, message: `after ${name}`, timestamp: '2026-12-20 12:05:00' }));
        coldFake.calls.length = 0;
        const recovered = await coldSource.poll(coldStream, { nowMs: startedAt + 300000 });
        assert.deepStrictEqual(recovered, [{ source: 'chat', text: `after ${name}`, at: sqlDate('2026-12-20 12:05:00'), streamId: 10 }], `${name}: only the new row emits after recovery`);
        assert.strictEqual(coldFake.calls[0].after_id, 3, `${name}: recovery resumes after the baseline`);
        assertClean(coldFake, `cold failure ${name}`);
    }

    // Successful empty baseline is not unavailable: it primes cursor 0; later rows emit without sending after_id=0
    // (Chat refuses after_id=0).
    const emptyFake = createChatFake();
    emptyFake.set(11, []);
    const emptySource = C.createChatMomentSource({ readMessages: emptyFake.read, now: () => startedAt + 700000 });
    const stream11 = { id: 11, is_live: true };
    assert.deepStrictEqual(await emptySource.poll(stream11, { nowMs: startedAt + 700000 }), []);
    assert.deepStrictEqual(emptySource.snapshot(11), { cursor: 0, primed: true });
    assert.deepStrictEqual(emptyFake.calls[0], { stream_id: 11, limit: 1, types: ['chat', 'donation'] });
    emptyFake.add(11, chatRow(20, { stream_id: 11, message: 'first after empty', timestamp: '2026-12-20 12:10:00' }));
    emptyFake.calls.length = 0;
    const firstAfterEmpty = await emptySource.poll(stream11, { nowMs: startedAt + 800000 });
    assert.deepStrictEqual(firstAfterEmpty, [{ source: 'chat', text: 'first after empty', at: sqlDate('2026-12-20 12:10:00'), streamId: 11 }]);
    assert.deepStrictEqual(emptyFake.calls[0], { stream_id: 11, limit: C.CHAT_PAGE_LIMIT, types: ['chat', 'donation'] });
    assert.strictEqual('after_id' in emptyFake.calls[0], false, 'an empty baseline resumes without after_id=0');
    assert.deepStrictEqual(emptyFake.calls[1], { stream_id: 11, after_id: 20, limit: C.CHAT_PAGE_LIMIT, types: ['chat', 'donation'] });
    assert.deepStrictEqual(emptySource.snapshot(11), { cursor: 20, primed: true });
    assertClean(emptyFake, 'empty baseline');

    // Warm read failures after rows keep cursor/state untouched; recovery reads only after the cursor and never
    // replays earlier rows.
    const warmFake = createChatFake();
    warmFake.set(20, [chatRow(30, { stream_id: 20 }), chatRow(31, { stream_id: 20 })]);
    let warmMode = 'ok';
    const warmSource = C.createChatMomentSource({
        readMessages: async (q) => {
            if (warmMode === 'throw') throw new Error('chat down');
            if (warmMode === 'null') return null;
            if (warmMode === 'nope') return { nope: true };
            if (warmMode === 'messages') return { messages: 7 };
            if (warmMode === 'array') return [];
            return await warmFake.read(q);
        },
        now: () => startedAt + 400000,
    });
    const stream20 = { id: 20, is_live: true };
    assert.deepStrictEqual(await warmSource.poll(stream20, { nowMs: startedAt + 400000 }), []);
    assert.deepStrictEqual(warmSource.snapshot(20), { cursor: 31, primed: true });
    warmFake.add(20,
        chatRow(32, { stream_id: 20, message: 'recovered one', timestamp: '2026-12-20 12:20:00' }),
        chatRow(33, { stream_id: 20, message: 'recovered two', timestamp: '2026-12-20 12:20:01' }),
    );
    for (const mode of ['throw', 'null', 'nope', 'messages', 'array']) {
        warmMode = mode;
        assert.deepStrictEqual(await warmSource.poll(stream20, { nowMs: startedAt + 500000 }), [], `${mode}: warm failure is quiet`);
        assert.deepStrictEqual(warmSource.snapshot(20), { cursor: 31, primed: true }, `${mode}: warm failure keeps cursor/primed`);
    }
    warmMode = 'ok';
    warmFake.calls.length = 0;
    const warmRecovered = await warmSource.poll(stream20, { nowMs: startedAt + 600000 });
    assert.deepStrictEqual(warmRecovered, [
        { source: 'chat', text: 'recovered one', at: sqlDate('2026-12-20 12:20:00'), streamId: 20 },
        { source: 'chat', text: 'recovered two', at: sqlDate('2026-12-20 12:20:01'), streamId: 20 },
    ]);
    assert.strictEqual(warmFake.calls[0].after_id, 31, 'recovery reads after the kept cursor');
    assert.deepStrictEqual(warmSource.snapshot(20), { cursor: 33, primed: true });
    warmFake.calls.length = 0;
    assert.deepStrictEqual(await warmSource.poll(stream20, { nowMs: startedAt + 600000 }), [], 'no duplicates after recovery');
    assert.strictEqual(warmFake.calls[0].after_id, 33);
    assertClean(warmFake, 'warm outage');

    // A failed later page discards the whole poll transactionally: no partial emit, cursor unchanged; recovery
    // continues from the old cursor.
    const txFake = createChatFake();
    txFake.set(21, [chatRow(1, { stream_id: 21 })]);
    let txAfterCalls = 0;
    let txFailSecond = true;
    const txAfterIds = [];
    const txSource = C.createChatMomentSource({
        readMessages: async (q) => {
            if (q.after_id !== undefined) {
                txAfterIds.push(q.after_id);
                txAfterCalls++;
                if (txFailSecond && txAfterCalls === 2) return null;
            }
            return await txFake.read(q);
        },
        limit: 2,
        now: () => startedAt + 700000,
    });
    const stream21 = { id: 21, is_live: true };
    await txSource.poll(stream21, { nowMs: startedAt + 700000 });
    assert.deepStrictEqual(txSource.snapshot(21), { cursor: 1, primed: true });
    txFake.add(21,
        chatRow(2, { stream_id: 21, message: 'two' }),
        chatRow(3, { stream_id: 21, message: 'three' }),
        chatRow(4, { stream_id: 21, message: 'four' }),
    );
    txAfterCalls = 0;
    txAfterIds.length = 0;
    assert.deepStrictEqual(await txSource.poll(stream21, { nowMs: startedAt + 800000 }), [], 'a failed later page discards the poll transactionally');
    assert.strictEqual(txAfterCalls, 2);
    assert.deepStrictEqual(txAfterIds, [1, 3]);
    assert.deepStrictEqual(txSource.snapshot(21), { cursor: 1, primed: true }, 'a failed later page leaves cursor untouched');
    txFailSecond = false;
    txAfterCalls = 0;
    txAfterIds.length = 0;
    const txRecovered = await txSource.poll(stream21, { nowMs: startedAt + 800000 });
    assert.deepStrictEqual(txRecovered.map((e) => e.text), ['two', 'three', 'four']);
    assert.deepStrictEqual(txAfterIds, [1, 3, 4]);
    assert.deepStrictEqual(txSource.snapshot(21), { cursor: 4, primed: true });
    assertClean(txFake, 'transactional pages');

    // A 41-line interval with page size 40 overflows one page: every unseen row emits in order, oldest included.
    const overflowFake = createChatFake();
    overflowFake.set(30, [chatRow(1, { stream_id: 30, timestamp: '2026-12-20 11:00:00' })]);
    const overflowSource = C.createChatMomentSource({ readMessages: overflowFake.read, limit: 40, now: () => startedAt + 1000000 });
    const stream30 = { id: 30, is_live: 1 };
    assert.deepStrictEqual(await overflowSource.poll(stream30, { nowMs: startedAt + 1000000 }), []);
    const burst = [];
    for (let id = 2; id <= 42; id++) burst.push(chatRow(id, { stream_id: 30, username: `u${id}`, message: `line ${id}` }));
    overflowFake.add(30, ...burst);
    overflowFake.calls.length = 0;
    const overflow = await overflowSource.poll(stream30, { nowMs: startedAt + 1000000 });
    assert.strictEqual(overflow.length, 41);
    assert.deepStrictEqual(overflow.map((e) => e.text), Array.from({ length: 41 }, (_, i) => `line ${i + 2}`));
    assert.deepStrictEqual(overflow.map((e) => e.at), Array.from({ length: 41 }, (_, i) => startedAt + (i + 2) * 1000));
    assert.ok(overflow.every((e) => e.streamId === 30 && e.source === 'chat'));
    assert.deepStrictEqual(overflowSource.snapshot(30), { cursor: 42, primed: true });
    assert.deepStrictEqual(overflowFake.calls.map((q) => q.after_id), [1, 41, 42]);
    assert.ok(overflowFake.calls.every((q) => q.stream_id === 30 && q.limit === 40 && q.types[0] === 'chat' && q.types[1] === 'donation'));
    overflowFake.calls.length = 0;
    assert.deepStrictEqual(await overflowSource.poll(stream30, { nowMs: startedAt + 1000000 }), [], 'overflow repeat emits nothing');
    assert.strictEqual(overflowFake.calls.length, 1);
    assert.strictEqual(overflowFake.calls[0].after_id, 42);
    assertClean(overflowFake, '41-line overflow');

    // Default page size (100) pages over >100 rows in one poll; the requested page size is capped at 200.
    const defaultFake = createChatFake();
    defaultFake.set(31, [chatRow(1, { stream_id: 31 })]);
    const defaultSource = C.createChatMomentSource({ readMessages: defaultFake.read, now: () => startedAt + 200000 });
    const stream31 = { id: 31, is_live: true };
    await defaultSource.poll(stream31, { nowMs: startedAt + 200000 });
    const defaultRows = [];
    for (let id = 2; id <= 206; id++) defaultRows.push(chatRow(id, { stream_id: 31, message: `default ${id}` }));
    defaultFake.add(31, ...defaultRows);
    defaultFake.calls.length = 0;
    const defaultOut = await defaultSource.poll(stream31, { nowMs: startedAt + 300000 });
    assert.strictEqual(defaultOut.length, 205);
    assert.strictEqual(defaultOut[0].text, 'default 2', 'oldest new row is not dropped');
    assert.strictEqual(defaultOut[204].text, 'default 206');
    assert.deepStrictEqual(defaultOut.map((e) => e.text), defaultRows.map((r) => r.message));
    assert.deepStrictEqual(defaultFake.calls.map((q) => q.after_id), [1, 101, 201, 206]);
    assert.ok(defaultFake.calls.every((q) => q.limit === C.CHAT_PAGE_LIMIT && q.limit === 100));
    assert.deepStrictEqual(defaultSource.snapshot(31), { cursor: 206, primed: true });
    assertClean(defaultFake, 'default multi-page overflow');

    const capFake = createChatFake();
    capFake.set(32, [chatRow(1, { stream_id: 32 })]);
    const capSource = C.createChatMomentSource({ readMessages: capFake.read, limit: 5000, now: () => startedAt + 200000 });
    await capSource.poll({ id: 32, is_live: true }, { nowMs: startedAt + 200000 });
    capFake.add(32, chatRow(2, { stream_id: 32, message: 'capped' }));
    capFake.calls.length = 0;
    const capOut = await capSource.poll({ id: 32, is_live: true }, { nowMs: startedAt + 300000 });
    assert.deepStrictEqual(capOut.map((e) => e.text), ['capped']);
    assert.strictEqual(capFake.calls[0].limit, C.CHAT_MAX_PAGE_LIMIT);
    assert.strictEqual(C.CHAT_MAX_PAGE_LIMIT, 200);
    assert.ok(capFake.calls.every((q) => q.limit <= 200));
    assertClean(capFake, 'page limit cap');

    // Bounded max pages per poll: excess rows wait for the next poll, never drop or duplicate.
    const boundFake = createChatFake();
    boundFake.set(33, [chatRow(1, { stream_id: 33 })]);
    const boundSource = C.createChatMomentSource({ readMessages: boundFake.read, limit: 40, maxPages: 2, now: () => startedAt + 200000 });
    const stream33 = { id: 33, is_live: true };
    await boundSource.poll(stream33, { nowMs: startedAt + 200000 });
    for (let id = 2; id <= 131; id++) boundFake.add(33, chatRow(id, { stream_id: 33, message: `bound ${id}` }));
    boundFake.calls.length = 0;
    const boundFirst = await boundSource.poll(stream33, { nowMs: startedAt + 300000 });
    assert.strictEqual(boundFirst.length, 80);
    assert.deepStrictEqual(boundFirst.map((e) => e.text), Array.from({ length: 80 }, (_, i) => `bound ${i + 2}`));
    assert.strictEqual(boundFake.calls.length, 2, 'one poll is bounded to maxPages reads');
    assert.deepStrictEqual(boundFake.calls.map((q) => q.after_id), [1, 41]);
    assert.deepStrictEqual(boundSource.snapshot(33), { cursor: 81, primed: true });
    boundFake.calls.length = 0;
    const boundSecond = await boundSource.poll(stream33, { nowMs: startedAt + 300000 });
    assert.strictEqual(boundSecond.length, 50);
    assert.deepStrictEqual(boundSecond.map((e) => e.text), Array.from({ length: 50 }, (_, i) => `bound ${i + 82}`));
    assert.strictEqual(boundFake.calls.length, 2, 'remaining rows continue next poll within bound');
    assert.deepStrictEqual(boundFake.calls.map((q) => q.after_id), [81, 121]);
    assert.deepStrictEqual(boundSource.snapshot(33), { cursor: 131, primed: true });
    boundFake.calls.length = 0;
    assert.deepStrictEqual(await boundSource.poll(stream33, { nowMs: startedAt + 300000 }), []);
    assert.strictEqual(boundFake.calls.length, 1);
    assertClean(boundFake, 'bounded pages');

    // Adjacent streams: same channel_user_id, interleaved rows in one reader, but stream-scoped queries and
    // independent baselines/cursors; one stream's cold failure does not touch another's state.
    const multiFake = createChatFake();
    multiFake.set(41, [
        chatRow(10, { stream_id: 41, channel_user_id: 99, username: 'a-old', message: 'A old', timestamp: '2026-12-20 11:00:10' }),
        chatRow(11, { stream_id: 41, channel_user_id: 99, username: 'a-base', message: 'A base', timestamp: '2026-12-20 11:00:11' }),
    ]);
    multiFake.set(42, [
        chatRow(100, { stream_id: 42, channel_user_id: 99, username: 'b-old', message: 'B old', timestamp: '2026-12-20 11:00:20' }),
        chatRow(101, { stream_id: 42, channel_user_id: 99, username: 'b-base', message: 'B base', timestamp: '2026-12-20 11:00:21' }),
    ]);
    multiFake.set(43, [chatRow(500, { stream_id: 43, channel_user_id: 99, message: 'C base' })]);
    let fail43 = true;
    const multiSource = C.createChatMomentSource({
        readMessages: async (q) => (q.stream_id === 43 && fail43 ? null : await multiFake.read(q)),
        now: () => startedAt + 400000,
    });
    const stream41 = { id: 41, channel_user_id: 99, is_live: true };
    const stream42 = { id: 42, channel_user_id: 99, is_live: true };
    const stream43 = { id: 43, channel_user_id: 99, is_live: true };
    assert.deepStrictEqual(await multiSource.poll(stream41, { nowMs: startedAt + 400000 }), []);
    assert.deepStrictEqual(await multiSource.poll(stream42, { nowMs: startedAt + 400000 }), []);
    assert.deepStrictEqual(multiSource.snapshot(41), { cursor: 11, primed: true });
    assert.deepStrictEqual(multiSource.snapshot(42), { cursor: 101, primed: true });
    assert.deepStrictEqual(multiFake.calls, [
        { stream_id: 41, limit: 1, types: ['chat', 'donation'] },
        { stream_id: 42, limit: 1, types: ['chat', 'donation'] },
    ]);
    multiFake.add(41,
        chatRow(12, { stream_id: 41, channel_user_id: 99, username: 'a-new', message: 'A new', timestamp: '2026-12-20 12:01:00' }),
        chatRow(13, { stream_id: 41, channel_user_id: 99, username: 'a-newer', message: 'A newer', timestamp: '2026-12-20 12:01:01' }),
    );
    multiFake.add(42, chatRow(102, { stream_id: 42, channel_user_id: 99, username: 'b-new', message: 'B new', timestamp: '2026-12-20 12:02:00' }));
    multiFake.calls.length = 0;
    const aEvents = await multiSource.poll(stream41, { nowMs: startedAt + 500000 });
    assert.deepStrictEqual(aEvents, [
        { source: 'chat', text: 'A new', at: sqlDate('2026-12-20 12:01:00'), streamId: 41 },
        { source: 'chat', text: 'A newer', at: sqlDate('2026-12-20 12:01:01'), streamId: 41 },
    ], 'stream 41 reads only its own rows');
    assert.deepStrictEqual(multiSource.snapshot(41), { cursor: 13, primed: true });
    assert.deepStrictEqual(multiSource.snapshot(42), { cursor: 101, primed: true }, 'stream 42 baseline/cursor is independent');
    assert.ok(multiFake.calls.every((q) => q.stream_id === 41));
    multiFake.calls.length = 0;
    const bEvents = await multiSource.poll(stream42, { nowMs: startedAt + 500000 });
    assert.deepStrictEqual(bEvents, [
        { source: 'chat', text: 'B new', at: sqlDate('2026-12-20 12:02:00'), streamId: 42 },
    ], 'stream 42 reads only its own rows');
    assert.ok(multiFake.calls.every((q) => q.stream_id === 42));
    assert.strictEqual(multiFake.calls[0].after_id, 101);
    assert.deepStrictEqual(multiSource.snapshot(42), { cursor: 102, primed: true });
    assert.deepStrictEqual(await multiSource.poll(stream43, { nowMs: startedAt + 500000 }), []);
    assert.strictEqual(multiSource.snapshot(43), null);
    assert.deepStrictEqual(multiSource.snapshot(41), { cursor: 13, primed: true });
    assert.deepStrictEqual(multiSource.snapshot(42), { cursor: 102, primed: true });
    fail43 = false;
    assert.deepStrictEqual(await multiSource.poll(stream43, { nowMs: startedAt + 500000 }), [], 'stream 43 recovery baselines');
    assert.deepStrictEqual(multiSource.snapshot(43), { cursor: 500, primed: true });
    multiFake.add(43, chatRow(501, { stream_id: 43, channel_user_id: 99, username: 'c-new', message: 'C new', timestamp: '2026-12-20 12:03:00' }));
    assert.deepStrictEqual(await multiSource.poll(stream43, { nowMs: startedAt + 600000 }), [
        { source: 'chat', text: 'C new', at: sqlDate('2026-12-20 12:03:00'), streamId: 43 },
    ]);
    assertClean(multiFake, 'adjacent streams');

    // Unsorted, duplicate and malformed rows: valid unseen rows sort oldest to newest; cursor advances past
    // bot/empty/non-chat rows so they never replay.
    const malformedFake = createChatFake();
    malformedFake.set(50, [chatRow(5, { stream_id: 50, timestamp: '2026-12-20 12:00:05' })]);
    let malformedOut = null;
    const malformedSource = C.createChatMomentSource({
        readMessages: async (q) => {
            if (malformedOut) {
                const out = malformedOut;
                malformedOut = null;
                malformedFake.calls.push(q);
                return out;
            }
            return await malformedFake.read(q);
        },
        now: () => startedAt + 600000,
        botNames: ['botty'],
    });
    const stream50 = { id: 50, is_live: true };
    await malformedSource.poll(stream50, { nowMs: startedAt + 600000 });
    malformedFake.calls.length = 0;
    malformedOut = {
        ok: true,
        messages: [
            null,
            'not a row',
            { id: 'bad', username: 'bad', message: 'bad id', message_type: 'chat' },
            { id: -1, username: 'neg', message: 'negative', message_type: 'chat' },
            chatRow(8, { stream_id: 50, username: 'u8', message: 'eight', timestamp: '2026-12-20 12:00:08' }),
            chatRow(6, { stream_id: 50, username: 'u6', message: 'six', timestamp: '2026-12-20 12:00:06' }),
            chatRow(8, { stream_id: 50, username: 'u8', message: 'duplicate eight', timestamp: '2026-12-20 12:00:08' }),
            chatRow(4, { stream_id: 50, username: 'older', message: 'older than cursor', timestamp: '2026-12-20 12:00:04' }),
            chatRow(7, { stream_id: 50, username: 'botty', message: 'configured bot', timestamp: '2026-12-20 12:00:07' }),
            chatRow(9, { stream_id: 50, username: 'empty', message: '', timestamp: '2026-12-20 12:00:09' }),
            chatRow(10, { stream_id: 50, username: 'sys', message: 'system line', message_type: 'system', timestamp: '2026-12-20 12:00:10' }),
        ],
        max_id: 10,
    };
    const malformedEvents = await malformedSource.poll(stream50, { nowMs: startedAt + 600000 });
    assert.deepStrictEqual(malformedEvents, [
        { source: 'chat', text: 'six', at: sqlDate('2026-12-20 12:00:06'), streamId: 50 },
        { source: 'chat', text: 'eight', at: sqlDate('2026-12-20 12:00:08'), streamId: 50 },
    ], 'unsorted/duplicate/invalid rows are skipped and valid rows emit oldest to newest');
    assert.deepStrictEqual(malformedSource.snapshot(50), { cursor: 10, primed: true }, 'cursor advances past bot/empty/non-chat rows');
    assert.deepStrictEqual(malformedFake.calls[0], { stream_id: 50, after_id: 5, limit: C.CHAT_PAGE_LIMIT, types: ['chat', 'donation'] });
    malformedFake.add(50, chatRow(11, { stream_id: 50, message: 'after filtered', timestamp: '2026-12-20 12:00:11' }));
    malformedFake.calls.length = 0;
    assert.deepStrictEqual(await malformedSource.poll(stream50, { nowMs: startedAt + 700000 }), [
        { source: 'chat', text: 'after filtered', at: sqlDate('2026-12-20 12:00:11'), streamId: 50 },
    ]);
    assert.strictEqual(malformedFake.calls[0].after_id, 10);
    assertClean(malformedFake, 'malformed rows');

    // Configured bot names and per-poll overrides skip bot rows; mentions keep kind mention; normal question
    // text passes through without a fabricated kind for moments.js to classify.
    const botFake = createChatFake();
    botFake.set(51, [chatRow(1, { stream_id: 51 })]);
    const botSource = C.createChatMomentSource({ readMessages: botFake.read, now: () => startedAt + 600000, botNames: ['botty'] });
    const stream51 = { id: 51, is_live: true };
    await botSource.poll(stream51, { nowMs: startedAt + 600000 });
    botFake.add(51,
        chatRow(2, { stream_id: 51, username: 'botty', message: 'configured bot line', timestamp: '2026-12-20 12:01:10' }),
        chatRow(3, { stream_id: 51, username: 'jane', message: '@botty hello?', timestamp: '2026-12-20 12:01:11' }),
    );
    assert.deepStrictEqual(await botSource.poll(stream51, { nowMs: startedAt + 600000 }), [
        { source: 'chat', text: '@botty hello?', at: sqlDate('2026-12-20 12:01:11'), streamId: 51, kind: 'mention' },
    ]);
    assert.deepStrictEqual(botSource.snapshot(51), { cursor: 3, primed: true });
    botFake.add(51,
        chatRow(4, { stream_id: 51, username: 'jane', message: '@R2D2 hello?', timestamp: '2026-12-20 12:01:26' }),
        chatRow(5, { stream_id: 51, username: 'R2D2', message: 'override bot line', timestamp: '2026-12-20 12:01:27' }),
        chatRow(6, { stream_id: 51, username: 'kim', message: 'normal question?', timestamp: '2026-12-20 12:01:28' }),
    );
    const overrideEvents = await botSource.poll(stream51, { nowMs: startedAt + 900000, botNames: ['R2D2'] });
    assert.deepStrictEqual(overrideEvents, [
        { source: 'chat', text: '@R2D2 hello?', at: sqlDate('2026-12-20 12:01:26'), streamId: 51, kind: 'mention' },
        { source: 'chat', text: 'normal question?', at: sqlDate('2026-12-20 12:01:28'), streamId: 51 },
    ]);
    assert.strictEqual('kind' in overrideEvents[1], false, 'normal question text passes to moments.js without a fabricated kind');
    assert.deepStrictEqual(botSource.snapshot(51), { cursor: 6, primed: true });
    assertClean(botFake, 'bot names and mentions');

    // Default reader lazily uses chat-client.readMessages (the raw Chat page contract), never the channel-wide
    // chat-reads.channelMessages window.
    const chatClient = require('../server/chat/chat-client');
    const prevRead = chatClient.readMessages;
    const clientCalls = [];
    chatClient.readMessages = async (q) => {
        clientCalls.push(q);
        if (q.limit === 1) return { ok: true, messages: [], max_id: null };
        if (q.after_id === undefined) return { ok: true, messages: [chatRow(61, { stream_id: 60, username: 'client', message: 'from chat client', timestamp: '2026-12-20 12:30:00' })], max_id: 61 };
        return { ok: true, messages: [], max_id: 61 };
    };
    try {
        const clientSource = C.createChatMomentSource({ now: () => startedAt + 123000 });
        const stream60 = { id: 60, is_live: true };
        assert.deepStrictEqual(await clientSource.poll(stream60, { nowMs: startedAt + 123000 }), []);
        assert.deepStrictEqual(clientSource.snapshot(60), { cursor: 0, primed: true });
        assert.deepStrictEqual(clientCalls[0], { stream_id: 60, limit: 1, types: ['chat', 'donation'] });
        const clientEvents = await clientSource.poll(stream60, { nowMs: startedAt + 234000 });
        assert.deepStrictEqual(clientEvents, [{ source: 'chat', text: 'from chat client', at: sqlDate('2026-12-20 12:30:00'), streamId: 60 }]);
        assert.deepStrictEqual(clientCalls[1], { stream_id: 60, limit: C.CHAT_PAGE_LIMIT, types: ['chat', 'donation'] });
        assert.deepStrictEqual(clientCalls[2], { stream_id: 60, after_id: 61, limit: C.CHAT_PAGE_LIMIT, types: ['chat', 'donation'] });
    } finally {
        chatClient.readMessages = prevRead;
    }

    // Offline streams make no read; malformed stream inputs are quiet; a live stream needs no channel user id
    // because reads are scoped by stream id.
    let reads = 0;
    const counting = C.createChatMomentSource({ readMessages: async () => { reads += 1; return { ok: true, messages: [], max_id: null }; } });
    assert.deepStrictEqual(await counting.poll({ id: 70, is_live: 0 }), []);
    assert.deepStrictEqual(await counting.poll({ id: 70, is_live: false }), []);
    assert.strictEqual(reads, 0, 'offline streams make no read');
    assert.deepStrictEqual(await counting.poll(null), []);
    assert.deepStrictEqual(await counting.poll({}), []);
    assert.deepStrictEqual(await counting.poll({ id: null }), []);
    assert.deepStrictEqual(await counting.poll({ id: 0 }), []);
    assert.deepStrictEqual(await counting.poll({ id: 'not-an-id' }), []);
    assert.deepStrictEqual(await counting.poll({ id: 70, is_live: true }), []);
    assert.strictEqual(reads, 1, 'a live stream with no channel user id is still read by stream id');
    assert.deepStrictEqual(counting.snapshot(70), { cursor: 0, primed: true });

    // Bounded streams: the oldest is forgotten; forget() and clear() release state.
    const tiny = C.createChatMomentSource({ readMessages: async () => ({ ok: true, messages: [chatRow(1)], max_id: 1 }), maxStreams: 2 });
    await tiny.poll({ id: 1, is_live: true });
    await tiny.poll({ id: 2, is_live: true });
    await tiny.poll({ id: 3, is_live: true });
    assert.strictEqual(tiny.size(), 2);
    assert.strictEqual(tiny.snapshot(1), null);
    assert.ok(tiny.snapshot(2) && tiny.snapshot(3));
    assert.deepStrictEqual(tiny.snapshot(3), { cursor: 1, primed: true });
    tiny.forget(2);
    assert.strictEqual(tiny.snapshot(2), null);
    tiny.clear();
    assert.strictEqual(tiny.size(), 0);
    assert.strictEqual(C.parseTs('2026-12-20 12:00:00'), Date.parse('2026-12-20T12:00:00Z'));

    console.log('ai-viewers-chat-moments: stream-scoped baseline and forward paging emit real Chat rows once; raids/follows deferred');
})().catch((e) => { console.error(e); process.exit(1); });
