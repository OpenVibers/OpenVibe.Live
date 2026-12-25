'use strict';
// AI viewers real chat moment source (plan-ai-viewers-1219 §1): reads persisted Chat rows for one stream
// (`stream_id`, types chat/donation) through the raw chat-client contract (`messages` pages, `max_id` true tail,
// `tail: true` → `{ messages: [], max_id }`, `after_id`/`before_id` positive ids, `after_id` ascending, newest-first
// without `after_id`, rows carry UTC `timestamp`). The first successful read uses Chat's true tail max id as the
// baseline (including relay rows Chat masks after SQL LIMIT); cold failures stay unprimed, empty success primes 0;
// later forward paging emits unseen human rows once, oldest to newest, even over multiple pages and from cursor 0
// (positive-id before_id range, then after_id). Masked/omitted rows never authorize jumping to the stream tail, and
// failure/recovery never replays or strands chat. Raids/follows are transient `chat.event.publish` alerts and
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

function createChatFake(visibleTail = false) {
    const rowsByStream = new Map();
    const hiddenByStream = new Map();
    const calls = [];
    const errors = [];
    const fake = {
        rowsByStream,
        hiddenByStream,
        calls,
        errors,
        set(streamId, rows) { rowsByStream.set(streamId, rows.slice()); hiddenByStream.set(streamId, new Set()); return fake; },
        add(streamId, ...rows) { rowsByStream.set(streamId, [...(rowsByStream.get(streamId) || []), ...rows]); return fake; },
        hide(streamId, ...ids) {
            if (!hiddenByStream.has(streamId)) hiddenByStream.set(streamId, new Set());
            for (const id of ids) hiddenByStream.get(streamId).add(Number(id));
            return fake;
        },
        async read(q) {
            calls.push(q);
            if (!q || typeof q !== 'object' || Array.isArray(q)) { errors.push({ kind: 'query', q }); return null; }
            if ('channel_user_id' in q || 'user_id' in q || 'username' in q || 'id' in q) { errors.push({ kind: 'scope', q }); return null; }
            if (!Number.isInteger(q.stream_id) || q.stream_id <= 0) { errors.push({ kind: 'stream_id', q }); return null; }
            if (q.after_id !== undefined && (!Number.isInteger(q.after_id) || q.after_id <= 0)) { errors.push({ kind: 'after_id', q }); return null; }
            if (q.before_id !== undefined && (!Number.isInteger(q.before_id) || q.before_id <= 0)) { errors.push({ kind: 'before_id', q }); return null; }
            if (q.tail !== undefined && typeof q.tail !== 'boolean') { errors.push({ kind: 'tail', q }); return null; }
            if (q.tail === true && (q.after_id !== undefined || q.before_id !== undefined)) { errors.push({ kind: 'tail_cursor', q }); return null; }
            if (q.limit !== undefined && (!Number.isInteger(q.limit) || q.limit < 1 || q.limit > C.CHAT_MAX_PAGE_LIMIT)) { errors.push({ kind: 'limit', q }); return null; }
            if (q.limit === undefined && q.tail !== true) { errors.push({ kind: 'limit', q }); return null; }
            if (!Array.isArray(q.types) || q.types.length !== 2 || q.types[0] !== 'chat' || q.types[1] !== 'donation') { errors.push({ kind: 'types', q }); return null; }
            const all = (rowsByStream.get(q.stream_id) || []).filter((r) => r && typeof r === 'object' && q.types.includes(r.message_type));
            const hidden = hiddenByStream.get(q.stream_id) || new Set();
            const tailRows = visibleTail ? all.filter((r) => !hidden.has(Number(r.id))) : all;
            const maxId = tailRows.length ? Math.max(...tailRows.map((r) => Number(r.id))) : null;
            if (q.tail === true) return { ok: true, messages: [], max_id: maxId };
            let ordered;
            if (q.after_id !== undefined) {
                ordered = all.filter((r) => Number(r.id) > q.after_id).sort((a, b) => Number(a.id) - Number(b.id));
                if (q.before_id !== undefined) ordered = ordered.filter((r) => Number(r.id) < q.before_id);
            } else {
                ordered = all.filter((r) => q.before_id === undefined || Number(r.id) < q.before_id)
                    .sort((a, b) => Number(b.id) - Number(a.id));
            }
            // Both Chat versions mask after SQL LIMIT. The older max_id is raw; the new one is the visible tail.
            const messages = ordered.slice(0, q.limit).filter((r) => !hidden.has(Number(r.id)));
            return { ok: true, messages, max_id: maxId };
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
    assert.deepStrictEqual(fake.calls, [{ stream_id: 7, tail: true, types: ['chat', 'donation'] }]);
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
        ['bad max_id', async () => ({ ok: true, messages: [], max_id: 'not-an-id' })],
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
        assert.deepStrictEqual(coldFake.calls, [{ stream_id: 10, tail: true, types: ['chat', 'donation'] }], `${name}: recovery baseline query`);
        coldFake.add(10, chatRow(4, { stream_id: 10, message: `after ${name}`, timestamp: '2026-12-20 12:05:00' }));
        coldFake.calls.length = 0;
        const recovered = await coldSource.poll(coldStream, { nowMs: startedAt + 300000 });
        assert.deepStrictEqual(recovered, [{ source: 'chat', text: `after ${name}`, at: sqlDate('2026-12-20 12:05:00'), streamId: 10 }], `${name}: only the new row emits after recovery`);
        assert.strictEqual(coldFake.calls[0].after_id, 3, `${name}: recovery resumes after the baseline`);
        assertClean(coldFake, `cold failure ${name}`);
    }

    // Successful empty baseline is not unavailable: tail max_id null primes cursor 0. Later forward polling never
    // sends after_id=0 (Chat refuses it): the complete first positive-id range includes id 1 and is sorted
    // before emission; later ranges/forward pages preserve oldest-first delivery.
    const emptyFake = createChatFake();
    emptyFake.set(11, []);
    const emptySource = C.createChatMomentSource({ readMessages: emptyFake.read, now: () => startedAt + 700000 });
    const stream11 = { id: 11, is_live: true };
    assert.deepStrictEqual(await emptySource.poll(stream11, { nowMs: startedAt + 700000 }), []);
    assert.deepStrictEqual(emptySource.snapshot(11), { cursor: 0, primed: true });
    assert.deepStrictEqual(emptyFake.calls[0], { stream_id: 11, tail: true, types: ['chat', 'donation'] });
    emptyFake.add(11, chatRow(20, { stream_id: 11, message: 'first after empty', timestamp: '2026-12-20 12:10:00' }));
    emptyFake.calls.length = 0;
    const firstAfterEmpty = await emptySource.poll(stream11, { nowMs: startedAt + 800000 });
    assert.deepStrictEqual(firstAfterEmpty, [{ source: 'chat', text: 'first after empty', at: sqlDate('2026-12-20 12:10:00'), streamId: 11 }]);
    assert.deepStrictEqual(emptyFake.calls[0], { stream_id: 11, before_id: 101, limit: C.CHAT_PAGE_LIMIT, types: ['chat', 'donation'] });
    assert.deepStrictEqual(emptyFake.calls[1], { stream_id: 11, after_id: 20, limit: C.CHAT_PAGE_LIMIT, types: ['chat', 'donation'] });
    assert.ok(emptyFake.calls.every((q) => q.after_id !== 0), 'never sends invalid after_id=0');
    assert.deepStrictEqual(emptySource.snapshot(11), { cursor: 20, primed: true });
    assertClean(emptyFake, 'empty baseline');

    // Empty baseline then oldest row id 1: the before_id boundary reaches id 1 before forward paging.
    const firstIdFake = createChatFake();
    firstIdFake.set(12, []);
    const firstIdSource = C.createChatMomentSource({ readMessages: firstIdFake.read, limit: 2, maxPages: 1, now: () => startedAt + 710000 });
    const stream12 = { id: 12, is_live: true };
    assert.deepStrictEqual(await firstIdSource.poll(stream12, { nowMs: startedAt + 710000 }), []);
    assert.deepStrictEqual(firstIdSource.snapshot(12), { cursor: 0, primed: true });
    firstIdFake.add(12, chatRow(1, { stream_id: 12, message: 'oldest possible', timestamp: '2026-12-20 12:11:00' }));
    firstIdFake.calls.length = 0;
    const firstIdEvents = await firstIdSource.poll(stream12, { nowMs: startedAt + 800000 });
    assert.deepStrictEqual(firstIdEvents, [{ source: 'chat', text: 'oldest possible', at: sqlDate('2026-12-20 12:11:00'), streamId: 12 }]);
    assert.deepStrictEqual(firstIdFake.calls[0], { stream_id: 12, before_id: 3, limit: 2, types: ['chat', 'donation'] });
    assert.deepStrictEqual(firstIdSource.snapshot(12), { cursor: 1, primed: true });
    assertClean(firstIdFake, 'empty baseline id 1');

    // Empty baseline then a burst larger than one page (and larger than the default 100-row page): every row emits
    // once, oldest to newest, including id 1, without replay or loss across forward pages.
    const emptyBurstFake = createChatFake();
    emptyBurstFake.set(13, []);
    const emptyBurstSource = C.createChatMomentSource({ readMessages: emptyBurstFake.read, now: () => startedAt + 720000 });
    const stream13 = { id: 13, is_live: true };
    assert.deepStrictEqual(await emptyBurstSource.poll(stream13, { nowMs: startedAt + 720000 }), []);
    const emptyBurstRows = [];
    for (let id = 1; id <= 135; id++) emptyBurstRows.push(chatRow(id, { stream_id: 13, message: `empty burst ${id}` }));
    emptyBurstFake.add(13, ...emptyBurstRows);
    emptyBurstFake.calls.length = 0;
    const emptyBurst = await emptyBurstSource.poll(stream13, { nowMs: startedAt + 800000 });
    assert.strictEqual(emptyBurst.length, 135);
    assert.deepStrictEqual(emptyBurst.map((e) => e.text), emptyBurstRows.map((r) => r.message));
    assert.deepStrictEqual(emptyBurstSource.snapshot(13), { cursor: 135, primed: true });
    assert.deepStrictEqual(emptyBurstFake.calls.map((q) => q.before_id !== undefined ? 'before' : q.after_id), ['before', 100, 135]);
    assert.ok(emptyBurstFake.calls.every((q) => q.limit <= C.CHAT_PAGE_LIMIT));
    assert.ok(emptyBurstFake.calls.every((q) => q.after_id !== 0));
    emptyBurstFake.calls.length = 0;
    assert.deepStrictEqual(await emptyBurstSource.poll(stream13, { nowMs: startedAt + 900000 }), [], 'repeat after empty-baseline burst emits nothing');
    assert.deepStrictEqual(emptyBurstFake.calls.map((q) => q.after_id), [135]);
    assert.deepStrictEqual(emptyBurstSource.snapshot(13), { cursor: 135, primed: true });
    assertClean(emptyBurstFake, 'empty baseline large burst');

    // Bounded pages from cursor 0: one poll never reads more than maxPages, starts at the oldest rows, and the
    // remaining rows continue on the next poll from the kept cursor without loss, replay or out-of-order emission.
    const emptyBoundFake = createChatFake();
    emptyBoundFake.set(14, []);
    const emptyBoundSource = C.createChatMomentSource({ readMessages: emptyBoundFake.read, limit: 2, maxPages: 2, now: () => startedAt + 730000 });
    const stream14 = { id: 14, is_live: true };
    assert.deepStrictEqual(await emptyBoundSource.poll(stream14, { nowMs: startedAt + 730000 }), []);
    for (let id = 1; id <= 6; id++) emptyBoundFake.add(14, chatRow(id, { stream_id: 14, message: `empty bound ${id}` }));
    emptyBoundFake.calls.length = 0;
    const emptyBoundFirst = await emptyBoundSource.poll(stream14, { nowMs: startedAt + 800000 });
    assert.deepStrictEqual(emptyBoundFirst.map((e) => e.text), ['empty bound 1', 'empty bound 2', 'empty bound 3', 'empty bound 4']);
    assert.ok(emptyBoundFake.calls.length <= 2, 'cursor-0 poll stays within maxPages reads');
    assert.deepStrictEqual(emptyBoundSource.snapshot(14), { cursor: 4, primed: true });
    emptyBoundFake.calls.length = 0;
    const emptyBoundSecond = await emptyBoundSource.poll(stream14, { nowMs: startedAt + 900000 });
    assert.deepStrictEqual(emptyBoundSecond.map((e) => e.text), ['empty bound 5', 'empty bound 6']);
    assert.ok(emptyBoundFake.calls.length <= 2, 'remaining cursor-0 rows stay bounded');
    assert.deepStrictEqual(emptyBoundSource.snapshot(14), { cursor: 6, primed: true });
    emptyBoundFake.calls.length = 0;
    assert.deepStrictEqual(await emptyBoundSource.poll(stream14, { nowMs: startedAt + 900000 }), []);
    assertClean(emptyBoundFake, 'empty baseline bounded pages');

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
            if (warmMode === 'okfalse') return { ok: false, error: 'down', messages: [chatRow(32, { stream_id: 20 })], max_id: 33 };
            if (warmMode === 'badmax') return { ok: true, messages: [chatRow(32, { stream_id: 20 })], max_id: 'bad' };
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
    for (const mode of ['throw', 'null', 'nope', 'messages', 'array', 'okfalse', 'badmax']) {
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
        { stream_id: 41, tail: true, types: ['chat', 'donation'] },
        { stream_id: 42, tail: true, types: ['chat', 'donation'] },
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

    // Masked newest rows at a cold baseline: Chat's tail max_id is the unfiltered true tail, so priming records
    // the masked newest id (not the newest visible id). Old visible chat never replays, and a later visible row
    // emits alone; masked text/handles never appear in events or state.
    const maskedBaseFake = createChatFake();
    maskedBaseFake.set(80, [
        chatRow(1, { stream_id: 80, username: 'old-a', message: 'OLD-VISIBLE-ONE', timestamp: '2026-12-20 11:00:01' }),
        chatRow(2, { stream_id: 80, username: 'old-b', message: 'OLD-VISIBLE-TWO', timestamp: '2026-12-20 11:00:02' }),
        chatRow(3, { stream_id: 80, username: 'masked-relay-handle-a', source_platform: 'twitch', message: 'MASKED-SECRET-BASE-3' }),
        chatRow(4, { stream_id: 80, username: 'masked-relay-handle-b', source_platform: 'twitch', message: 'MASKED-SECRET-BASE-4' }),
    ]);
    maskedBaseFake.hide(80, 3, 4);
    const maskedBaseSource = C.createChatMomentSource({ readMessages: maskedBaseFake.read, now: () => startedAt + 800000 });
    const stream80 = { id: 80, is_live: true };
    assert.deepStrictEqual(await maskedBaseSource.poll(stream80, { nowMs: startedAt + 800000 }), [], 'masked newest baseline emits nothing');
    assert.deepStrictEqual(maskedBaseSource.snapshot(80), { cursor: 4, primed: true }, 'baseline cursor is Chat true tail including masked newest rows');
    assert.deepStrictEqual(maskedBaseFake.calls[0], { stream_id: 80, tail: true, types: ['chat', 'donation'] });
    maskedBaseFake.calls.length = 0;
    assert.deepStrictEqual(await maskedBaseSource.poll(stream80, { nowMs: startedAt + 810000 }), [], 'masked newest baseline does not replay old visible chat');
    assert.strictEqual(maskedBaseFake.calls[0].after_id, 4);
    assert.deepStrictEqual(maskedBaseSource.snapshot(80), { cursor: 4, primed: true });
    maskedBaseFake.add(80, chatRow(5, { stream_id: 80, username: 'new', message: 'AFTER-MASKED-TAIL', timestamp: '2026-12-20 12:01:00' }));
    maskedBaseFake.calls.length = 0;
    const maskedBaseEvents = await maskedBaseSource.poll(stream80, { nowMs: startedAt + 820000 });
    assert.deepStrictEqual(maskedBaseEvents, [{ source: 'chat', text: 'AFTER-MASKED-TAIL', at: sqlDate('2026-12-20 12:01:00'), streamId: 80 }]);
    assert.strictEqual(maskedBaseFake.calls[0].after_id, 4);
    assert.deepStrictEqual(maskedBaseSource.snapshot(80), { cursor: 5, primed: true });
    assert.ok(!JSON.stringify(maskedBaseEvents).includes('MASKED-SECRET'), 'masked row text never leaks into events');
    assert.ok(!JSON.stringify(maskedBaseEvents).includes('masked-relay-handle'), 'masked row handles never leak into events');
    assert.ok(!JSON.stringify(maskedBaseSource.snapshot(80)).includes('MASKED-SECRET'));
    assertClean(maskedBaseFake, 'masked newest baseline');

    // Mixed masked/visible pages: visible rows emit once, cursor advances past masked ids (no content leak), and
    // later visible rows after masked gaps deliver. A fully masked page (all rows hidden up to the true tail)
    // advances past the masked ids/tail without stalling/repeating, then a later visible row emits on the next poll.
    const mixedFake = createChatFake();
    mixedFake.set(81, [chatRow(1, { stream_id: 81, username: 'base', message: 'MIXED-BASE', timestamp: '2026-12-20 11:00:01' })]);
    const mixedSource = C.createChatMomentSource({ readMessages: mixedFake.read, limit: 3, now: () => startedAt + 800000 });
    const stream81 = { id: 81, is_live: true };
    assert.deepStrictEqual(await mixedSource.poll(stream81, { nowMs: startedAt + 800000 }), []);
    assert.deepStrictEqual(mixedSource.snapshot(81), { cursor: 1, primed: true });
    mixedFake.add(81,
        chatRow(2, { stream_id: 81, username: 'visible', message: 'MIXED-VISIBLE-2', timestamp: '2026-12-20 12:01:02' }),
        chatRow(3, { stream_id: 81, username: 'masked-relay-handle-3', source_platform: 'twitch', message: 'MASKED-SECRET-MIX-3' }),
        chatRow(4, { stream_id: 81, username: 'masked-relay-handle-4', source_platform: 'twitch', message: 'MASKED-SECRET-MIX-4' }),
        chatRow(5, { stream_id: 81, username: 'visible', message: 'MIXED-VISIBLE-5', timestamp: '2026-12-20 12:01:05' }),
        chatRow(6, { stream_id: 81, username: 'masked-relay-handle-6', source_platform: 'twitch', message: 'MASKED-SECRET-MIX-6' }),
        chatRow(7, { stream_id: 81, username: 'visible', message: 'MIXED-VISIBLE-7', timestamp: '2026-12-20 12:01:07' }),
    );
    mixedFake.hide(81, 3, 4, 6);
    mixedFake.calls.length = 0;
    const mixedEvents = await mixedSource.poll(stream81, { nowMs: startedAt + 810000 });
    assert.deepStrictEqual(mixedEvents.map((e) => e.text), ['MIXED-VISIBLE-2', 'MIXED-VISIBLE-5', 'MIXED-VISIBLE-7']);
    assert.deepStrictEqual(mixedSource.snapshot(81), { cursor: 7, primed: true });
    assert.deepStrictEqual(mixedFake.calls.map((q) => q.after_id), [1, 2, 5, 7]);
    assert.ok(mixedFake.calls.every((q) => q.stream_id === 81 && q.limit === 3));
    assert.ok(!JSON.stringify(mixedEvents).includes('MASKED-SECRET'));
    assert.ok(!JSON.stringify(mixedEvents).includes('masked-relay-handle'));
    assert.ok(!JSON.stringify(mixedSource.snapshot(81)).includes('MASKED-SECRET'));
    mixedFake.add(81,
        chatRow(8, { stream_id: 81, username: 'masked-relay-handle-8', source_platform: 'twitch', message: 'MASKED-SECRET-FULL-8' }),
        chatRow(9, { stream_id: 81, username: 'masked-relay-handle-9', source_platform: 'twitch', message: 'MASKED-SECRET-FULL-9' }),
        chatRow(10, { stream_id: 81, username: 'masked-relay-handle-10', source_platform: 'twitch', message: 'MASKED-SECRET-FULL-10' }),
    );
    mixedFake.hide(81, 8, 9, 10);
    mixedFake.calls.length = 0;
    assert.deepStrictEqual(await mixedSource.poll(stream81, { nowMs: startedAt + 820000 }), [], 'fully masked tail page is quiet');
    assert.deepStrictEqual(mixedSource.snapshot(81), { cursor: 10, primed: true }, 'fully masked page advances past the masked tail');
    assert.ok(mixedFake.calls.length <= 3);
    mixedFake.calls.length = 0;
    assert.deepStrictEqual(await mixedSource.poll(stream81, { nowMs: startedAt + 830000 }), [], 'fully masked page does not repeat/stall');
    assert.strictEqual(mixedFake.calls.length, 1, 'cursor moved past masked ids so the poll finishes in one tail read');
    assert.strictEqual(mixedFake.calls[0].after_id, 10);
    mixedFake.add(81, chatRow(11, { stream_id: 81, username: 'late', message: 'AFTER-FULL-MASKED', timestamp: '2026-12-20 12:02:00' }));
    mixedFake.calls.length = 0;
    const afterFullMasked = await mixedSource.poll(stream81, { nowMs: startedAt + 840000 });
    assert.deepStrictEqual(afterFullMasked, [{ source: 'chat', text: 'AFTER-FULL-MASKED', at: sqlDate('2026-12-20 12:02:00'), streamId: 81 }], 'visible chat after a fully masked page is not stranded');
    assert.strictEqual(mixedFake.calls[0].after_id, 10);
    assert.deepStrictEqual(mixedSource.snapshot(81), { cursor: 11, primed: true });
    assert.ok(!JSON.stringify(afterFullMasked).includes('MASKED-SECRET'));
    assert.ok(!JSON.stringify(afterFullMasked).includes('masked-relay-handle'));
    assertClean(mixedFake, 'mixed and fully masked pages');

    // A one-page budget still reaches id 1; a later first id outside the first complete range is picked
    // up by the next forward page, and neither choice drops overflow rows.
    for (const start of [1, 2, 37]) {
        for (const count of [1, 7]) {
            const service = createChatFake();
            const item = { id: 79, is_live: true };
            const reader = C.createChatMomentSource({ readMessages: service.read, limit: 2, maxPages: 1 });
            assert.deepStrictEqual(await reader.poll(item), []);
            const rows = Array.from({ length: count }, (_, i) => chatRow(start + i, { stream_id: item.id }));
            service.add(item.id, ...rows);
            const caught = [];
            for (let run = 0; run < 6; run++) {
                service.calls.length = 0;
                caught.push(...(await reader.poll(item)).map((event) => event.text));
                assert.equal(service.calls.length, 1, 'the warm read honors a one-page budget');
            }
            assert.deepStrictEqual(caught, rows.map((row) => row.message), `one page: first=${start}, count=${count}`);
            assertClean(service, 'one-page first-id and overflow');
        }
    }

    // Either max_id flavor is still a stream tail. A completely masked first/middle/final SQL page is
    // not permission to jump there. Test one-page continuation, mixed rows and a sparse global-id gap.
    for (const visibleTail of [false, true]) {
        for (const pageCap of [1, 4]) {
            const service = createChatFake(visibleTail);
            const item = { id: 90, channel_user_id: 77, is_live: true };
            const adjacent = { id: 91, channel_user_id: 77, is_live: true };
            const make = (id, masked = false, streamId = item.id) => chatRow(id, { stream_id: streamId, channel_user_id: 77,
                ...(masked ? { username: 'hidden-relay', source_platform: 'relay', message: 'MASKED-LINE' } : {}) });
            service.set(item.id, [make(100)]);
            service.set(adjacent.id, [make(101, false, adjacent.id)]);
            const reader = C.createChatMomentSource({ readMessages: service.read, limit: 2, maxPages: pageCap });
            assert.deepStrictEqual(await reader.poll(item), []);
            assert.deepStrictEqual(await reader.poll(adjacent), []);
            const hidden = [102, 104, 109, 110, 119, 120];
            const publicIds = [107, 114, 115];
            const ids = [...hidden, ...publicIds].sort((a, b) => a - b);
            service.add(item.id, ...ids.map((id) => make(id, hidden.includes(id))));
            service.hide(item.id, ...hidden);
            service.add(adjacent.id, make(116, false, adjacent.id));
            const caught = [];
            for (let run = 0; run < 28; run++) {
                service.calls.length = 0;
                caught.push(...await reader.poll(item));
                assert.ok(service.calls.length <= pageCap);
                assert.ok(service.calls.every((q) => q.stream_id === item.id));
            }
            assert.deepStrictEqual(caught.map((e) => e.text), publicIds.map((id) => `message ${id}`));
            assert.ok(caught.every((e) => e.streamId === item.id));
            assert.equal(reader.snapshot(adjacent.id).cursor, 101);
            assert.deepStrictEqual((await reader.poll(adjacent)).map((e) => e.text), ['message 116']);
            service.add(item.id, make(122));
            const after = [];
            for (let run = 0; run < 10; run++) after.push(...await reader.poll(item));
            assert.deepStrictEqual(after.map((e) => e.text), ['message 122']);
            assert.ok(!JSON.stringify([caught, after, reader.snapshot(item.id)]).includes('MASKED-LINE'));
            assertClean(service, 'fully masked pages');
        }
    }

    // A failure on the bounded recovery window rolls back earlier visible lines and cursor advancement together.
    const interrupted = createChatFake();
    const interruptedStream = { id: 92, is_live: true };
    interrupted.set(92, [chatRow(100, { stream_id: 92 })]);
    let failRange = true;
    const interruptedSource = C.createChatMomentSource({ limit: 2, readMessages: (q) =>
        failRange && q.before_id === 104 ? null : interrupted.read(q) });
    assert.deepStrictEqual(await interruptedSource.poll(interruptedStream), []);
    interrupted.add(92, ...[101, 102, 103, 104, 105].map((id) => chatRow(id, { stream_id: 92 })));
    interrupted.hide(92, 102, 103);
    assert.deepStrictEqual(await interruptedSource.poll(interruptedStream), []);
    assert.deepStrictEqual(interruptedSource.snapshot(92), { cursor: 100, primed: true });
    failRange = false;
    assert.deepStrictEqual((await interruptedSource.poll(interruptedStream)).map((e) => e.text), ['message 101', 'message 104', 'message 105']);
    assert.deepStrictEqual(await interruptedSource.poll(interruptedStream), []);
    assertClean(interrupted, 'masked-window failure and retry');

    // Cold failure/recovery with masked newest rows: each failure mode stays unprimed; recovery uses the true tail
    // baseline, never replays old visible chat, and then emits only new rows without masked content.
    const maskedColdModes = [
        ['throw', async () => { throw new Error('chat down'); }],
        ['null', async () => null],
        ['ok false', async () => ({ ok: false, error: 'down', messages: [chatRow(1, { stream_id: 82 })] })],
        ['bad max_id', async () => ({ ok: true, messages: [], max_id: 'bad' })],
    ];
    for (const [name, failure] of maskedColdModes) {
        const coldMaskedFake = createChatFake();
        coldMaskedFake.set(82, [
            chatRow(1, { stream_id: 82, username: 'old', message: 'OLD-MASKED-COLD', timestamp: '2026-12-20 11:00:01' }),
            chatRow(2, { stream_id: 82, username: 'masked-relay-handle', source_platform: 'twitch', message: 'MASKED-SECRET-COLD-2' }),
            chatRow(3, { stream_id: 82, username: 'masked-relay-handle', source_platform: 'twitch', message: 'MASKED-SECRET-COLD-3' }),
        ]);
        coldMaskedFake.hide(82, 2, 3);
        let maskedColdFailing = true;
        const coldMaskedSource = C.createChatMomentSource({
            readMessages: async (q) => (maskedColdFailing ? await failure() : await coldMaskedFake.read(q)),
            now: () => startedAt + 800000,
        });
        const stream82 = { id: 82, is_live: true };
        assert.deepStrictEqual(await coldMaskedSource.poll(stream82, { nowMs: startedAt + 800000 }), []);
        assert.strictEqual(coldMaskedSource.snapshot(82), null, `${name}: masked cold failure stays unprimed`);
        assert.strictEqual(coldMaskedSource.size(), 0);
        maskedColdFailing = false;
        assert.deepStrictEqual(await coldMaskedSource.poll(stream82, { nowMs: startedAt + 810000 }), [], `${name}: masked recovery baseline emits nothing`);
        assert.deepStrictEqual(coldMaskedSource.snapshot(82), { cursor: 3, primed: true }, `${name}: masked recovery baselines true tail`);
        assert.deepStrictEqual(coldMaskedFake.calls, [{ stream_id: 82, tail: true, types: ['chat', 'donation'] }]);
        coldMaskedFake.add(82, chatRow(4, { stream_id: 82, username: 'new', message: `MASKED-COLD-AFTER-${name}`, timestamp: '2026-12-20 12:03:00' }));
        coldMaskedFake.calls.length = 0;
        const coldMaskedEvents = await coldMaskedSource.poll(stream82, { nowMs: startedAt + 820000 });
        assert.deepStrictEqual(coldMaskedEvents, [{ source: 'chat', text: `MASKED-COLD-AFTER-${name}`, at: sqlDate('2026-12-20 12:03:00'), streamId: 82 }], `${name}: only new visible row after masked recovery`);
        assert.strictEqual(coldMaskedFake.calls[0].after_id, 3);
        assert.ok(!JSON.stringify(coldMaskedEvents).includes('MASKED-SECRET'));
        assert.ok(!JSON.stringify(coldMaskedEvents).includes('OLD-MASKED-COLD'));
        assertClean(coldMaskedFake, `masked cold failure ${name}`);
    }

    // Warm failure/recovery with masking: a failed later page discards the whole poll transactionally (cursor kept),
    // surviving throw/null/ok:false/malformed reads keeps state, and recovery emits visible rows once past masked
    // gaps without replay or masked content.
    const maskedWarmFake = createChatFake();
    maskedWarmFake.set(83, [chatRow(1, { stream_id: 83, username: 'base', message: 'WARM-MASK-BASE' })]);
    let maskedWarmFailSecond = true;
    let maskedWarmReads = 0;
    const maskedWarmSource = C.createChatMomentSource({
        readMessages: async (q) => {
            if (q.after_id !== undefined) {
                maskedWarmReads++;
                if (maskedWarmFailSecond && maskedWarmReads === 2) return null;
            }
            return await maskedWarmFake.read(q);
        },
        limit: 2,
        now: () => startedAt + 800000,
    });
    const stream83 = { id: 83, is_live: true };
    assert.deepStrictEqual(await maskedWarmSource.poll(stream83, { nowMs: startedAt + 800000 }), []);
    assert.deepStrictEqual(maskedWarmSource.snapshot(83), { cursor: 1, primed: true });
    maskedWarmFake.add(83,
        chatRow(2, { stream_id: 83, username: 'visible', message: 'WARM-MASK-V2', timestamp: '2026-12-20 12:04:02' }),
        chatRow(3, { stream_id: 83, username: 'masked-relay-handle', source_platform: 'twitch', message: 'MASKED-SECRET-WARM-3' }),
        chatRow(4, { stream_id: 83, username: 'visible', message: 'WARM-MASK-V4', timestamp: '2026-12-20 12:04:04' }),
    );
    maskedWarmFake.hide(83, 3);
    maskedWarmReads = 0;
    assert.deepStrictEqual(await maskedWarmSource.poll(stream83, { nowMs: startedAt + 810000 }), [], 'failed later masked poll drops partial emit');
    assert.deepStrictEqual(maskedWarmSource.snapshot(83), { cursor: 1, primed: true }, 'failed later masked poll keeps cursor');
    maskedWarmFailSecond = false;
    maskedWarmReads = 0;
    maskedWarmFake.calls.length = 0;
    const maskedWarmRecovered = await maskedWarmSource.poll(stream83, { nowMs: startedAt + 820000 });
    assert.deepStrictEqual(maskedWarmRecovered.map((e) => e.text), ['WARM-MASK-V2', 'WARM-MASK-V4']);
    assert.strictEqual(maskedWarmFake.calls[0].after_id, 1);
    assert.deepStrictEqual(maskedWarmSource.snapshot(83), { cursor: 4, primed: true });
    assert.ok(!JSON.stringify(maskedWarmRecovered).includes('MASKED-SECRET'));
    assert.ok(!JSON.stringify(maskedWarmRecovered).includes('masked-relay-handle'));
    maskedWarmFake.calls.length = 0;
    assert.deepStrictEqual(await maskedWarmSource.poll(stream83, { nowMs: startedAt + 830000 }), [], 'masked warm recovery emits nothing twice');
    assert.strictEqual(maskedWarmFake.calls[0].after_id, 4);
    assertClean(maskedWarmFake, 'warm masked transactional failure');

    const maskedWarmModeFake = createChatFake();
    maskedWarmModeFake.set(84, [chatRow(1, { stream_id: 84, username: 'base', message: 'WARM-MODE-BASE' })]);
    let maskedWarmMode = 'ok';
    const maskedWarmModeSource = C.createChatMomentSource({
        readMessages: async (q) => {
            if (maskedWarmMode === 'throw') throw new Error('chat down');
            if (maskedWarmMode === 'null') return null;
            if (maskedWarmMode === 'messages') return { ok: true, messages: 'not-an-array', max_id: 4 };
            if (maskedWarmMode === 'okfalse') return { ok: false, error: 'down', messages: [chatRow(2, { stream_id: 84 })], max_id: 4 };
            if (maskedWarmMode === 'badmax') return { ok: true, messages: [chatRow(2, { stream_id: 84 })], max_id: 'bad' };
            return await maskedWarmModeFake.read(q);
        },
        now: () => startedAt + 800000,
    });
    const stream84 = { id: 84, is_live: true };
    assert.deepStrictEqual(await maskedWarmModeSource.poll(stream84, { nowMs: startedAt + 800000 }), []);
    assert.deepStrictEqual(maskedWarmModeSource.snapshot(84), { cursor: 1, primed: true });
    maskedWarmModeFake.add(84,
        chatRow(2, { stream_id: 84, username: 'visible', message: 'WARM-MODE-V2', timestamp: '2026-12-20 12:05:02' }),
        chatRow(3, { stream_id: 84, username: 'masked-relay-handle', source_platform: 'twitch', message: 'MASKED-SECRET-MODE-3' }),
        chatRow(4, { stream_id: 84, username: 'visible', message: 'WARM-MODE-V4', timestamp: '2026-12-20 12:05:04' }),
    );
    maskedWarmModeFake.hide(84, 3);
    for (const mode of ['throw', 'null', 'messages', 'okfalse', 'badmax']) {
        maskedWarmMode = mode;
        assert.deepStrictEqual(await maskedWarmModeSource.poll(stream84, { nowMs: startedAt + 810000 }), [], `${mode}: masked warm failure is quiet`);
        assert.deepStrictEqual(maskedWarmModeSource.snapshot(84), { cursor: 1, primed: true }, `${mode}: masked warm failure keeps cursor`);
    }
    maskedWarmMode = 'ok';
    const maskedWarmModeEvents = await maskedWarmModeSource.poll(stream84, { nowMs: startedAt + 820000 });
    assert.deepStrictEqual(maskedWarmModeEvents.map((e) => e.text), ['WARM-MODE-V2', 'WARM-MODE-V4']);
    assert.deepStrictEqual(maskedWarmModeSource.snapshot(84), { cursor: 4, primed: true });
    assert.ok(!JSON.stringify(maskedWarmModeEvents).includes('MASKED-SECRET'));
    assert.ok(!JSON.stringify(maskedWarmModeEvents).includes('masked-relay-handle'));
    assert.deepStrictEqual(await maskedWarmModeSource.poll(stream84, { nowMs: startedAt + 830000 }), []);
    assertClean(maskedWarmModeFake, 'warm masked failure modes');

    // Adjacent streams with masked newest rows, independent tails/cursors, one stream's failure and recovery:
    // stream-scoped queries never mix rows or masked content, and each stream's baseline/cursor stays independent.
    const adjMaskFake = createChatFake();
    adjMaskFake.set(85, [
        chatRow(1, { stream_id: 85, channel_user_id: 99, username: 'a-old', message: 'ADJ-85-OLD', timestamp: '2026-12-20 11:00:01' }),
        chatRow(2, { stream_id: 85, channel_user_id: 99, username: 'masked-relay-handle', source_platform: 'twitch', message: 'MASKED-SECRET-ADJ-85' }),
    ]);
    adjMaskFake.hide(85, 2);
    adjMaskFake.set(86, [
        chatRow(10, { stream_id: 86, channel_user_id: 99, username: 'b-old', message: 'ADJ-86-OLD', timestamp: '2026-12-20 11:00:10' }),
        chatRow(11, { stream_id: 86, channel_user_id: 99, username: 'masked-relay-handle', source_platform: 'twitch', message: 'MASKED-SECRET-ADJ-86' }),
    ]);
    adjMaskFake.hide(86, 11);
    adjMaskFake.set(87, [chatRow(100, { stream_id: 87, channel_user_id: 99, username: 'c-old', message: 'ADJ-87-OLD' })]);
    let failAdj85 = false;
    let failAdj87 = true;
    const adjMaskSource = C.createChatMomentSource({
        readMessages: async (q) => {
            if (q.stream_id === 85 && failAdj85) return { ok: false, error: 'down', messages: [chatRow(3, { stream_id: 85, message: 'MASKED-ADJ-FAIL' })], max_id: 3 };
            if (q.stream_id === 87 && failAdj87) return null;
            return await adjMaskFake.read(q);
        },
        now: () => startedAt + 800000,
    });
    const stream85 = { id: 85, channel_user_id: 99, is_live: true };
    const stream86 = { id: 86, channel_user_id: 99, is_live: true };
    const stream87 = { id: 87, channel_user_id: 99, is_live: true };
    assert.deepStrictEqual(await adjMaskSource.poll(stream85, { nowMs: startedAt + 800000 }), []);
    assert.deepStrictEqual(await adjMaskSource.poll(stream86, { nowMs: startedAt + 800000 }), []);
    assert.deepStrictEqual(adjMaskSource.snapshot(85), { cursor: 2, primed: true });
    assert.deepStrictEqual(adjMaskSource.snapshot(86), { cursor: 11, primed: true });
    assert.deepStrictEqual(adjMaskFake.calls, [
        { stream_id: 85, tail: true, types: ['chat', 'donation'] },
        { stream_id: 86, tail: true, types: ['chat', 'donation'] },
    ]);
    adjMaskFake.add(85, chatRow(3, { stream_id: 85, channel_user_id: 99, username: 'a-new', message: 'ADJ-85-NEW', timestamp: '2026-12-20 12:06:00' }));
    adjMaskFake.add(86, chatRow(12, { stream_id: 86, channel_user_id: 99, username: 'b-new', message: 'ADJ-86-NEW', timestamp: '2026-12-20 12:06:01' }));
    adjMaskFake.calls.length = 0;
    failAdj85 = true;
    assert.deepStrictEqual(await adjMaskSource.poll(stream85, { nowMs: startedAt + 810000 }), [], 'stream 85 masked warm failure is quiet');
    assert.deepStrictEqual(adjMaskSource.snapshot(85), { cursor: 2, primed: true }, 'stream 85 keeps cursor on failure');
    assert.deepStrictEqual(adjMaskSource.snapshot(86), { cursor: 11, primed: true }, 'stream 86 cursor unaffected by stream 85 failure');
    assert.ok(adjMaskFake.calls.every((q) => q.stream_id === 85));
    adjMaskFake.calls.length = 0;
    const adj86Events = await adjMaskSource.poll(stream86, { nowMs: startedAt + 820000 });
    assert.deepStrictEqual(adj86Events, [{ source: 'chat', text: 'ADJ-86-NEW', at: sqlDate('2026-12-20 12:06:01'), streamId: 86 }], 'stream 86 reads only its own masked-tail stream rows');
    assert.strictEqual(adjMaskFake.calls[0].after_id, 11);
    assert.deepStrictEqual(adjMaskSource.snapshot(86), { cursor: 12, primed: true });
    assert.deepStrictEqual(adjMaskSource.snapshot(85), { cursor: 2, primed: true });
    assert.ok(adjMaskFake.calls.every((q) => q.stream_id === 86));
    adjMaskFake.calls.length = 0;
    failAdj85 = false;
    const adj85Events = await adjMaskSource.poll(stream85, { nowMs: startedAt + 830000 });
    assert.deepStrictEqual(adj85Events, [{ source: 'chat', text: 'ADJ-85-NEW', at: sqlDate('2026-12-20 12:06:00'), streamId: 85 }], 'stream 85 recovers after its own cursor without replay');
    assert.strictEqual(adjMaskFake.calls[0].after_id, 2);
    assert.deepStrictEqual(adjMaskSource.snapshot(85), { cursor: 3, primed: true });
    assert.deepStrictEqual(adjMaskSource.snapshot(86), { cursor: 12, primed: true });
    assert.ok(adjMaskFake.calls.every((q) => q.stream_id === 85));
    assert.deepStrictEqual(await adjMaskSource.poll(stream87, { nowMs: startedAt + 840000 }), []);
    assert.strictEqual(adjMaskSource.snapshot(87), null, 'adjacent stream 87 cold failure stays unprimed');
    assert.deepStrictEqual(adjMaskSource.snapshot(85), { cursor: 3, primed: true });
    assert.deepStrictEqual(adjMaskSource.snapshot(86), { cursor: 12, primed: true });
    failAdj87 = false;
    assert.deepStrictEqual(await adjMaskSource.poll(stream87, { nowMs: startedAt + 850000 }), [], 'stream 87 recovery baselines no replay');
    assert.deepStrictEqual(adjMaskSource.snapshot(87), { cursor: 100, primed: true });
    adjMaskFake.add(87, chatRow(101, { stream_id: 87, channel_user_id: 99, username: 'c-new', message: 'ADJ-87-NEW', timestamp: '2026-12-20 12:06:02' }));
    const adj87Events = await adjMaskSource.poll(stream87, { nowMs: startedAt + 860000 });
    assert.deepStrictEqual(adj87Events, [{ source: 'chat', text: 'ADJ-87-NEW', at: sqlDate('2026-12-20 12:06:02'), streamId: 87 }]);
    assert.deepStrictEqual(adjMaskSource.snapshot(87), { cursor: 101, primed: true });
    const adjAllEvents = [...adj86Events, ...adj85Events, ...adj87Events];
    assert.ok(!JSON.stringify(adjAllEvents).includes('MASKED-SECRET'));
    assert.ok(!JSON.stringify(adjAllEvents).includes('masked-relay-handle'));
    assert.ok(!JSON.stringify([
        adjMaskSource.snapshot(85), adjMaskSource.snapshot(86), adjMaskSource.snapshot(87),
    ]).includes('MASKED-SECRET'));
    assertClean(adjMaskFake, 'adjacent masked streams');

    // Legacy post-LIMIT masking behind a dense mask wall: the bounded scan cursor advances one scanned range per
    // request (persisting across polls) instead of alternating with empty fast-forward pages; a visible row behind
    // 1,500 masked ids is delivered within two polls (well under 30 requests over three polls).
    const wallFake = createChatFake();
    wallFake.set(88, [
        chatRow(1, { stream_id: 88, username: 'base', message: 'WALL-BASE', timestamp: '2026-12-20 11:00:01' }),
    ]);
    const wallSource = C.createChatMomentSource({ readMessages: wallFake.read, now: () => startedAt + 800000 });
    const stream88 = { id: 88, is_live: true };
    assert.deepStrictEqual(await wallSource.poll(stream88, { nowMs: startedAt + 800000 }), []);
    assert.deepStrictEqual(wallSource.snapshot(88), { cursor: 1, primed: true });
    const wallRows = [];
    for (let id = 2; id <= 1502; id++) {
        wallRows.push(chatRow(id, { stream_id: 88, username: 'masked-wall', source_platform: 'twitch',
            message: id === 1502 ? 'BEHIND-MASK-WALL' : `MASKED-WALL-${id}`, timestamp: '2026-12-20 12:00:00' }));
    }
    wallFake.add(88, ...wallRows);
    wallFake.hide(88, ...Array.from({ length: 1500 }, (_, i) => i + 2));
    wallFake.calls.length = 0;
    let wallEvents = [];
    for (let poll = 0; poll < 3; poll++) {
        wallEvents = wallEvents.concat(await wallSource.poll(stream88, { nowMs: startedAt + 810000 + poll }));
    }
    assert.deepStrictEqual(wallEvents.map((e) => e.text), ['BEHIND-MASK-WALL'], 'visible chat behind a dense mask wall is not stranded');
    assert.ok(wallFake.calls.length <= 30, `dense masked scan stays bounded (${wallFake.calls.length} requests)`);
    assert.deepStrictEqual(wallSource.snapshot(88), { cursor: 1502, primed: true });
    assert.ok(!JSON.stringify(wallEvents).includes('MASKED-WALL'));
    assertClean(wallFake, 'dense masked wall');

    // Default reader lazily uses chat-client.readMessages (the raw Chat page contract), never the channel-wide
    // chat-reads.channelMessages window.
    const chatClient = require('../server/chat/chat-client');
    const prevRead = chatClient.readMessages;
    const clientCalls = [];
    chatClient.readMessages = async (q) => {
        clientCalls.push(q);
        if (q.tail === true) return { ok: true, messages: [], max_id: null };
        if (q.before_id === 101) return { ok: true, messages: [chatRow(61, { stream_id: 60, username: 'client', message: 'from chat client', timestamp: '2026-12-20 12:30:00' })], max_id: 61 };
        return { ok: true, messages: [], max_id: 61 };
    };
    try {
        const clientSource = C.createChatMomentSource({ now: () => startedAt + 123000 });
        const stream60 = { id: 60, is_live: true };
        assert.deepStrictEqual(await clientSource.poll(stream60, { nowMs: startedAt + 123000 }), []);
        assert.deepStrictEqual(clientSource.snapshot(60), { cursor: 0, primed: true });
        assert.deepStrictEqual(clientCalls[0], { stream_id: 60, tail: true, types: ['chat', 'donation'] });
        const clientEvents = await clientSource.poll(stream60, { nowMs: startedAt + 234000 });
        assert.deepStrictEqual(clientEvents, [{ source: 'chat', text: 'from chat client', at: sqlDate('2026-12-20 12:30:00'), streamId: 60 }]);
        assert.deepStrictEqual(clientCalls[1], { stream_id: 60, before_id: 101, limit: C.CHAT_PAGE_LIMIT, types: ['chat', 'donation'] });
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
