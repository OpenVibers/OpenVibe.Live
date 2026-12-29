'use strict';
// AI viewers timeline moment source (plan-ai-viewers-1219 §1): new speech and audio rows from Live's timeline
// become moments.js-shaped events once through a stable per-stream row-id cursor. The first successful poll is a
// baseline, dense/mixed/equal-time/late rows drain in id order, cold and warm read failures never replay old rows,
// and offline streams, malformed rows/reads and bounded state stay quiet and never throw.
const assert = require('assert');
const T = require('../server/ai/viewers/timeline-moments');

function makeTimeline(seed = []) {
    const rows = seed.map((r) => (r && typeof r === 'object' ? { ...r } : r));
    const calls = { max: [], since: [] };
    let failMax = false;
    let failSince = false;
    let maxOverride;
    let sinceOverride;
    const eligible = (r) => !!r && (r.kind === 'speech' || r.kind === 'sound');
    const forStream = (r, streamId) => !!r && (r.stream_id == null || Number(r.stream_id) === Number(streamId));
    const validId = (r) => typeof r.id === 'number' && Number.isSafeInteger(r.id) && r.id >= 0;
    return {
        calls,
        add(...next) { rows.push(...next); },
        setFailMax(value) { failMax = value; },
        setFailSince(value) { failSince = value; },
        setMaxOverride(value) { maxOverride = value; },
        setSinceOverride(value) { sinceOverride = value; },
        async readMaxId(streamId) {
            calls.max.push(streamId);
            if (failMax) throw new Error('max read failed');
            if (maxOverride !== undefined) return typeof maxOverride === 'function' ? maxOverride(streamId) : maxOverride;
            let max = 0;
            for (const r of rows) {
                if (forStream(r, streamId) && eligible(r) && validId(r)) max = Math.max(max, r.id);
            }
            return max;
        },
        async readSince(streamId, afterId, limit) {
            calls.since.push({ streamId, afterId, limit });
            if (failSince) throw new Error('since read failed');
            if (sinceOverride !== undefined) return typeof sinceOverride === 'function' ? sinceOverride(streamId, afterId, limit) : sinceOverride;
            return rows
                .filter((r) => forStream(r, streamId) && eligible(r) && validId(r) && r.id > afterId)
                .map((r) => ({ ...r }))
                .sort((a, b) => a.id - b.id)
                .slice(0, limit);
        },
    };
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

(async () => {
    const started = '2026-12-20 12:00:00';
    const base = Date.parse('2026-12-20T12:00:00Z');
    const at = (sec) => base + sec * 1000;
    const stream = { id: 7, is_live: 1, started_at: started };

    // Baseline takes the max eligible id and returns nothing; later polls read strictly after the cursor in id order.
    {
        const fake = makeTimeline([
            { id: 1, kind: 'speech', start_sec: 10, text: 'old one' },
            { id: 2, kind: 'sound', start_sec: 11, label: 'old sound', confidence: 0.5 },
            { id: 5, kind: 'speech', start_sec: 30, text: 'old last' },
            { id: 6, kind: 'title', start_sec: 31, text: 'not eligible for max' },
        ]);
        const src = T.createTimelineMomentSource({ readSince: fake.readSince, readMaxId: fake.readMaxId, now: () => at(120) });
        assert.deepStrictEqual(await src.poll(stream), [], 'baseline returns nothing');
        assert.deepStrictEqual(fake.calls.max, [7]);
        assert.deepStrictEqual(fake.calls.since, [], 'baseline does not read since');
        assert.deepStrictEqual(src.snapshot(7), { cursor: 5, primed: true });

        fake.add(
            { id: 7, kind: 'speech', start_sec: 110, text: '  clutch   play  ' },
            { id: 8, kind: 'sound', start_sec: 115, label: 'dog bark', confidence: 1.8 },
            { id: 9, kind: 'speech', start_sec: 111, text: 'after' },
        );
        const first = await src.poll(stream);
        assert.deepStrictEqual(first, [
            { source: 'speech', text: 'clutch play', at: at(110), streamId: 7 },
            { source: 'audio', kind: 'sound', label: 'dog bark', at: at(115), streamId: 7, confidence: 1 },
            { source: 'speech', text: 'after', at: at(111), streamId: 7 },
        ]);
        assert.deepStrictEqual(fake.calls.since, [{ streamId: 7, afterId: 5, limit: T.TIMELINE_MAX_ROWS }]);
        assert.deepStrictEqual(src.snapshot(7), { cursor: 9, primed: true });

        assert.deepStrictEqual(await src.poll(stream), [], 'nothing new stays quiet');
        assert.deepStrictEqual(fake.calls.since[1], { streamId: 7, afterId: 9, limit: T.TIMELINE_MAX_ROWS });
        assert.strictEqual(fake.calls.max.length, 1, 'readMaxId is only used for the baseline');
    }

    // Dense window (> default cap 80): drains across successive polls without missing or replaying a row.
    {
        const seed = [];
        for (let i = 1; i <= 250; i++) {
            seed.push(i % 2
                ? { id: i, kind: 'speech', start_sec: 100 + i, text: `row ${i}` }
                : { id: i, kind: 'sound', start_sec: 100 + i, label: `snd ${i}`, confidence: 0.25 });
        }
        const fake = makeTimeline(seed);
        fake.setMaxOverride(0);
        const src = T.createTimelineMomentSource({ readSince: fake.readSince, readMaxId: fake.readMaxId });
        assert.deepStrictEqual(await src.poll(stream), []);
        assert.deepStrictEqual(src.snapshot(7), { cursor: 0, primed: true });
        const sizes = [];
        const emittedIds = [];
        for (;;) {
            const events = await src.poll(stream);
            if (!events.length) break;
            sizes.push(events.length);
            for (const ev of events) {
                const label = ev.source === 'speech' ? ev.text : ev.label;
                emittedIds.push(Number(label.split(' ')[1]));
            }
        }
        assert.deepStrictEqual(sizes, [80, 80, 80, 10]);
        assert.deepStrictEqual(emittedIds, Array.from({ length: 250 }, (_, i) => i + 1));
        assert.deepStrictEqual(fake.calls.since.map((c) => c.afterId), [0, 80, 160, 240, 250]);
        assert.deepStrictEqual(fake.calls.since.map((c) => c.limit), [80, 80, 80, 80, 80]);
        assert.deepStrictEqual(src.snapshot(7), { cursor: 250, primed: true });
    }

    // Unordered rows and rows over the cap sort by id, cap cursor advancement safely, and keep the rest for next poll.
    {
        const args = [];
        let response = [
            { id: 5, kind: 'speech', start_sec: 1, text: 'five' },
            { id: 2, kind: 'speech', start_sec: 1, text: 'two' },
            { id: 4, kind: 'speech', start_sec: 1, text: 'four' },
            { id: 1, kind: 'speech', start_sec: 1, text: 'one' },
            { id: 3, kind: 'speech', start_sec: 1, text: 'three' },
        ];
        const src = T.createTimelineMomentSource({
            maxRows: 2,
            readMaxId: async () => 0,
            readSince: async (id, afterId, limit) => { args.push({ id, afterId, limit }); return response.filter((r) => r.id > afterId); },
        });
        assert.deepStrictEqual(await src.poll(stream), []);
        assert.deepStrictEqual((await src.poll(stream)).map((e) => e.text), ['one', 'two']);
        assert.deepStrictEqual(src.snapshot(7), { cursor: 2, primed: true });
        assert.deepStrictEqual((await src.poll(stream)).map((e) => e.text), ['three', 'four']);
        assert.deepStrictEqual((await src.poll(stream)).map((e) => e.text), ['five']);
        assert.deepStrictEqual(await src.poll(stream), []);
        assert.deepStrictEqual(args.map((a) => [a.id, a.afterId, a.limit]), [[7, 0, 2], [7, 2, 2], [7, 4, 2], [7, 5, 2]]);

        const limits = [];
        const high = T.createTimelineMomentSource({
            maxRows: 999,
            readMaxId: async () => 0,
            readSince: async (id, afterId, limit) => { limits.push(limit); return []; },
        });
        await high.poll(stream);
        await high.poll(stream);
        assert.deepStrictEqual(limits, [200], 'maxRows clamps high to 200');
        const lowLimits = [];
        const low = T.createTimelineMomentSource({
            maxRows: 0,
            readMaxId: async () => 0,
            readSince: async (id, afterId, limit) => { lowLimits.push(limit); return []; },
        });
        await low.poll(stream);
        await low.poll(stream);
        assert.deepStrictEqual(lowLimits, [80], 'zero maxRows falls back to 80');
    }

    // Mixed kinds advance the cursor; ignored/invalid/blank rows stay quiet; malformed ids are skipped; non-array reads stay quiet.
    {
        let sinceCalls = 0;
        let response = [];
        const src = T.createTimelineMomentSource({
            readMaxId: async () => 20,
            readSince: async (id, afterId) => {
                sinceCalls += 1;
                assert.strictEqual(id, 7);
                assert.strictEqual(afterId, sinceCalls === 1 ? 20 : sinceCalls === 2 ? 27 : sinceCalls === 3 ? 28 : sinceCalls === 4 ? 29 : 29);
                return response;
            },
        });
        assert.deepStrictEqual(await src.poll(stream), []);
        response = [
            { id: 22, kind: 'speech', start_sec: 2, text: 'second' },
            { id: 21, kind: 'title', start_sec: 1, text: 'ignored title' },
            { id: 23, kind: 'sound', start_sec: 3, label: 'bang', confidence: 0 },
            { id: 24, kind: 'other', start_sec: 4, text: 'ignored other' },
            { id: 25, kind: 'speech', start_sec: 5, text: '   ' },
            { kind: 'speech', start_sec: 6, text: 'no id' },
            { id: 'abc', kind: 'speech', start_sec: 6, text: 'bad string id' },
            { id: -3, kind: 'speech', start_sec: 8, text: 'negative id' },
            { id: 1.5, kind: 'speech', start_sec: 9, text: 'fractional id' },
            { id: true, kind: 'speech', start_sec: 10, text: 'boolean id' },
            { id: 27, kind: 'title', start_sec: 11, text: 'trailing title advances cursor' },
            null,
            { id: 26, kind: 'speech', start_sec: 12, text: 'last' },
            { id: 20, kind: 'speech', start_sec: 13, text: 'stale below cursor' },
        ];
        const events = await src.poll(stream);
        assert.deepStrictEqual(events, [
            { source: 'speech', text: 'second', at: at(2), streamId: 7 },
            { source: 'audio', kind: 'sound', label: 'bang', at: at(3), streamId: 7, confidence: 0 },
            { source: 'speech', text: 'last', at: at(12), streamId: 7 },
        ], 'title/other/blank/malformed rows are ignored but valid ids still advance the cursor');
        assert.deepStrictEqual(src.snapshot(7), { cursor: 27, primed: true });

        response = [
            { id: 27, kind: 'speech', start_sec: 13, text: 'stale at cursor' },
            { id: 28, kind: 'speech', start_sec: 14, text: 'new' },
        ];
        assert.deepStrictEqual((await src.poll(stream)).map((e) => e.text), ['new']);
        assert.deepStrictEqual(src.snapshot(7), { cursor: 28, primed: true });

        response = [{ id: '29', kind: 'speech', start_sec: 15, text: 'numeric string id' }];
        assert.deepStrictEqual((await src.poll(stream)).map((e) => e.text), ['numeric string id']);
        assert.deepStrictEqual(src.snapshot(7), { cursor: 29, primed: true });

        response = { nope: true };
        assert.deepStrictEqual(await src.poll(stream), [], 'malformed read non-array is treated as no rows');
        assert.deepStrictEqual(src.snapshot(7), { cursor: 29, primed: true }, 'non-array read leaves cursor/baseline');
        response = [];
        assert.deepStrictEqual(await src.poll(stream), []);
        assert.deepStrictEqual(src.snapshot(7), { cursor: 29, primed: true });
        assert.strictEqual(sinceCalls, 5);
    }

    // Malformed readMaxId results stay unprimed (like a failed baseline) and never throw; recovery still baselines.
    {
        const badValues = [NaN, 'abc', null, undefined, -1, true, [], {}, 1.5];
        for (const bad of badValues) {
            let maxCalls = 0;
            let sinceCalls = 0;
            let maxValue = bad;
            const src = T.createTimelineMomentSource({
                readMaxId: async () => { maxCalls += 1; return maxValue; },
                readSince: async () => { sinceCalls += 1; return [{ id: 4, kind: 'speech', start_sec: 1, text: 'must not emit yet' }]; },
            });
            assert.deepStrictEqual(await src.poll(stream), []);
            assert.deepStrictEqual(src.snapshot(7), { cursor: 0, primed: false }, `malformed maxId ${String(bad)} stays unprimed`);
            assert.strictEqual(sinceCalls, 0);
            maxValue = '3';
            assert.deepStrictEqual(await src.poll(stream), [], 'recovered baseline returns nothing');
            assert.deepStrictEqual(src.snapshot(7), { cursor: 3, primed: true });
            assert.strictEqual(sinceCalls, 0, 'readSince only after a successful baseline');
            assert.strictEqual(maxCalls, 2);
        }
    }

    // Equal start times with distinct ids each emit once in id order (same text on two rows stays two moments).
    {
        const fake = makeTimeline([{ id: 10, kind: 'speech', start_sec: 1, text: 'base' }]);
        const src = T.createTimelineMomentSource({ readSince: fake.readSince, readMaxId: fake.readMaxId, now: () => at(50) });
        assert.deepStrictEqual(await src.poll(stream), []);
        fake.add(
            { id: 11, kind: 'speech', start_sec: 42, text: 'same time' },
            { id: 12, kind: 'speech', start_sec: 42, text: 'same time' },
            { id: 13, kind: 'sound', start_sec: 42, label: 'equal beep', confidence: 0.7 },
        );
        assert.deepStrictEqual(await src.poll(stream), [
            { source: 'speech', text: 'same time', at: at(42), streamId: 7 },
            { source: 'speech', text: 'same time', at: at(42), streamId: 7 },
            { source: 'audio', kind: 'sound', label: 'equal beep', at: at(42), streamId: 7, confidence: 0.7 },
        ]);
        assert.deepStrictEqual(await src.poll(stream), []);
    }

    // Late writes: a higher id with an older/lower start_sec is emitted once even far behind the live offset.
    {
        const fake = makeTimeline([{ id: 1, kind: 'speech', start_sec: 1, text: 'old baseline' }]);
        const src = T.createTimelineMomentSource({ readSince: fake.readSince, readMaxId: fake.readMaxId, now: () => at(500) });
        assert.deepStrictEqual(await src.poll(stream), []);
        fake.add({ id: 2, kind: 'speech', start_sec: 3, text: 'late older speech' });
        assert.deepStrictEqual(await src.poll(stream, { offsetSec: 500, nowMs: at(500) }), [
            { source: 'speech', text: 'late older speech', at: at(3), streamId: 7 },
        ]);
        fake.add({ id: 3, kind: 'sound', start_sec: 2, label: 'late older sound', confidence: 0.1 });
        assert.deepStrictEqual(await src.poll(stream, { offsetSec: 500, nowMs: at(500) }), [
            { source: 'audio', kind: 'sound', label: 'late older sound', at: at(2), streamId: 7, confidence: 0.1 },
        ]);
        assert.deepStrictEqual(await src.poll(stream), []);
    }

    // Clipping and the explicit offset/now fallback keep the existing event shape when started_at is absent.
    {
        let args = null;
        const response = [
            { id: 1, kind: 'speech', start_sec: 29, text: 'a'.repeat(900) },
            { id: 2, kind: 'speech', start_sec: 29.5, text: 'second' },
            { id: 3, kind: 'sound', start_sec: 30, label: 'L'.repeat(100) },
        ];
        const src = T.createTimelineMomentSource({
            readMaxId: async () => 0,
            readSince: async (id, afterId, limit) => { args = { id, afterId, limit }; return response; },
            now: () => 50_000,
        });
        assert.deepStrictEqual(await src.poll({ id: 3, is_live: true }, { offsetSec: 30, nowMs: 50_000 }), []);
        const events = await src.poll({ id: 3, is_live: true }, { offsetSec: 30, nowMs: 50_000 });
        assert.deepStrictEqual(args, { id: 3, afterId: 0, limit: 80 });
        assert.deepStrictEqual(events, [
            { source: 'speech', text: 'a'.repeat(500), at: 49_000, streamId: 3 },
            { source: 'speech', text: 'second', at: 49_500, streamId: 3 },
            { source: 'audio', kind: 'sound', label: 'L'.repeat(80), at: 50_000, streamId: 3 },
        ]);
        assert.ok(!Object.prototype.hasOwnProperty.call(events[2], 'confidence'));
    }

    // Confidence matrix: unknown (NULL/undefined/empty/malformed) omits confidence; explicit zero stays confidence: 0.
    {
        const cases = [
            ['null', null, null],
            ['undefined', undefined, null],
            ['empty', '', null],
            ['spaces', '   ', null],
            ['zero', 0, 0],
            ['zero-string', '0', 0],
            ['float', 0.8, 0.8],
            ['numeric-string', ' 0.42 ', 0.42],
            ['clamp-high', 1.8, 1],
            ['clamp-low', -0.5, 0],
            ['boolean-true', true, null],
            ['boolean-false', false, null],
            ['array', [0.5], null],
            ['empty-array', [], null],
            ['object', { value: 0.5 }, null],
            ['nan', NaN, null],
            ['infinity', Infinity, null],
            ['neg-infinity', -Infinity, null],
            ['nan-string', 'NaN', null],
            ['infinity-string', 'Infinity', null],
        ];
        const rows = cases.map(([label, confidence], i) => {
            const row = { id: i + 1, kind: 'sound', start_sec: i, label };
            if (confidence !== undefined || label === 'undefined') row.confidence = confidence;
            return row;
        });
        const src = T.createTimelineMomentSource({
            readMaxId: async () => 0,
            readSince: async (id, afterId, limit) => rows.filter((r) => r.id > afterId).slice(0, limit),
            now: () => at(120),
        });
        assert.deepStrictEqual(await src.poll(stream), []);
        const events = await src.poll(stream);
        assert.strictEqual(events.length, cases.length);
        for (let i = 0; i < cases.length; i++) {
            const [label, , expected] = cases[i];
            const ev = events[i];
            assert.strictEqual(ev.label, label);
            if (expected === null) {
                assert.ok(!Object.prototype.hasOwnProperty.call(ev, 'confidence'), `${label} confidence must be omitted`);
                assert.deepStrictEqual(ev, { source: 'audio', kind: 'sound', label, at: at(i), streamId: 7 });
            } else {
                assert.ok(Object.prototype.hasOwnProperty.call(ev, 'confidence'), `${label} confidence must be present`);
                assert.strictEqual(ev.confidence, expected, `${label} confidence value`);
                assert.deepStrictEqual(ev, { source: 'audio', kind: 'sound', label, at: at(i), streamId: 7, confidence: expected });
            }
        }
    }

    // Cold outage: readMaxId failure stays unprimed; recovery baselines at the current max and never replays old speech.
    {
        const fake = makeTimeline([
            { id: 1, kind: 'speech', start_sec: 5, text: 'old speech 1' },
            { id: 5, kind: 'speech', start_sec: 9, text: 'old speech 5' },
        ]);
        let maxDown = true;
        let maxCalls = 0;
        const src = T.createTimelineMomentSource({
            readMaxId: async (id) => {
                maxCalls += 1;
                if (maxDown) throw new Error('cold db down');
                return fake.readMaxId(id);
            },
            readSince: fake.readSince,
            now: () => at(120),
        });
        assert.deepStrictEqual(await src.poll(stream), [], 'cold outage returns []');
        assert.deepStrictEqual(src.snapshot(7), { cursor: 0, primed: false }, 'cold outage never primes');
        assert.deepStrictEqual(await src.poll(stream), []);
        assert.deepStrictEqual(src.snapshot(7), { cursor: 0, primed: false });
        assert.strictEqual(fake.calls.since.length, 0, 'cold outage never reads rows');
        assert.strictEqual(maxCalls, 2);
        fake.add({ id: 6, kind: 'speech', start_sec: 10, text: 'written during outage' });
        maxDown = false;
        assert.deepStrictEqual(await src.poll(stream), [], 'recovery baseline returns []');
        assert.deepStrictEqual(src.snapshot(7), { cursor: 6, primed: true }, 'recovery baselines at current max');
        assert.strictEqual(fake.calls.since.length, 0, 'recovery baseline does not read old rows');
        fake.add({ id: 7, kind: 'speech', start_sec: 11, text: 'fresh after recovery' });
        assert.deepStrictEqual(await src.poll(stream), [
            { source: 'speech', text: 'fresh after recovery', at: at(11), streamId: 7 },
        ]);
        assert.deepStrictEqual(fake.calls.since, [{ streamId: 7, afterId: 6, limit: 80 }]);
    }

    // Warm outage: a failed readSince keeps cursor/state; recovery emits only ids after the old cursor with no replay.
    {
        const rows = [
            { id: 1, kind: 'speech', start_sec: 10, text: 'old 1' },
            { id: 2, kind: 'speech', start_sec: 11, text: 'old 2' },
        ];
        let maxCalls = 0;
        let failSince = false;
        const sinceCalls = [];
        const src = T.createTimelineMomentSource({
            readMaxId: async () => {
                maxCalls += 1;
                return rows.reduce((max, r) => Math.max(max, r.id), 0);
            },
            readSince: async (id, afterId, limit) => {
                sinceCalls.push({ id, afterId, limit });
                if (failSince) throw new Error('warm db down');
                return rows.filter((r) => r.id > afterId).sort((a, b) => a.id - b.id).slice(0, limit);
            },
            now: () => at(120),
        });
        assert.deepStrictEqual(await src.poll(stream), []);
        assert.deepStrictEqual(src.snapshot(7), { cursor: 2, primed: true });
        rows.push(
            { id: 3, kind: 'speech', start_sec: 12, text: 'new 3' },
            { id: 4, kind: 'sound', start_sec: 13, label: 'new 4', confidence: 0.4 },
        );
        const first = await src.poll(stream);
        assert.deepStrictEqual(first.map((e) => e.text || e.label), ['new 3', 'new 4']);
        assert.deepStrictEqual(src.snapshot(7), { cursor: 4, primed: true });
        failSince = true;
        rows.push(
            { id: 5, kind: 'speech', start_sec: 14, text: 'outage 5' },
            { id: 6, kind: 'speech', start_sec: 15, text: 'outage 6' },
        );
        assert.deepStrictEqual(await src.poll(stream), [], 'warm outage returns []');
        assert.deepStrictEqual(src.snapshot(7), { cursor: 4, primed: true }, 'warm outage keeps cursor/state');
        assert.deepStrictEqual(await src.poll(stream), []);
        assert.deepStrictEqual(src.snapshot(7), { cursor: 4, primed: true });
        assert.strictEqual(maxCalls, 1, 'warm retries do not re-baseline');
        failSince = false;
        assert.deepStrictEqual((await src.poll(stream)).map((e) => e.text), ['outage 5', 'outage 6']);
        assert.deepStrictEqual(src.snapshot(7), { cursor: 6, primed: true });
        assert.deepStrictEqual(sinceCalls.map((c) => c.afterId), [2, 4, 4, 4]);
        rows.push({ id: 7, kind: 'speech', start_sec: 16, text: 'after recovery' });
        assert.deepStrictEqual((await src.poll(stream)).map((e) => e.text), ['after recovery']);
        assert.deepStrictEqual(await src.poll(stream), [], 'no replay after warm recovery');
        assert.deepStrictEqual(sinceCalls.map((c) => c.afterId), [2, 4, 4, 4, 6, 7]);
    }

    // Serialized cold polls: the second poll waits in call order; a stale/slower readMax cannot rewind the baseline.
    {
        const rows = [
            { id: 6, kind: 'speech', start_sec: 20, text: 'after baseline 6' },
            { id: 8, kind: 'sound', start_sec: 21, label: 'after baseline 8', confidence: 0.3 },
        ];
        let maxCalls = 0;
        const maxResolvers = [];
        const sinceCalls = [];
        const src = T.createTimelineMomentSource({
            now: () => at(120),
            readMaxId: () => {
                maxCalls += 1;
                return new Promise((resolve) => { maxResolvers.push(resolve); });
            },
            readSince: async (id, afterId, limit) => {
                sinceCalls.push({ id, afterId, limit });
                return rows.filter((r) => r.id > afterId).sort((a, b) => a.id - b.id).slice(0, limit);
            },
        });
        const p1 = src.poll(stream);
        const p2 = src.poll(stream);
        await flush();
        assert.strictEqual(maxCalls, 1, 'only the first cold poll reads max while the second waits');
        assert.strictEqual(maxResolvers.length, 1);
        assert.strictEqual(sinceCalls.length, 0, 'the queued poll does not read rows before the baseline commits');
        maxResolvers[0](5);
        assert.deepStrictEqual(await p1, []);
        assert.deepStrictEqual(await p2, [
            { source: 'speech', text: 'after baseline 6', at: at(20), streamId: 7 },
            { source: 'audio', kind: 'sound', label: 'after baseline 8', at: at(21), streamId: 7, confidence: 0.3 },
        ]);
        assert.strictEqual(maxCalls, 1, 'the queued poll sees the committed baseline and does not call readMax again');
        assert.deepStrictEqual(sinceCalls, [{ id: 7, afterId: 5, limit: 80 }]);
        assert.deepStrictEqual(src.snapshot(7), { cursor: 8, primed: true });
    }

    // Serialized warm polls: overlapping polls run in call order, so a later cursor cannot be rewound and rows emit once.
    {
        const rows = [
            { id: 2, kind: 'speech', start_sec: 2, text: 'two' },
            { id: 3, kind: 'speech', start_sec: 3, text: 'three' },
            { id: 4, kind: 'speech', start_sec: 4, text: 'four' },
        ];
        let sinceCalls = 0;
        const gates = [];
        const src = T.createTimelineMomentSource({
            now: () => at(120),
            readMaxId: async () => 1,
            readSince: (id, afterId, limit) => {
                sinceCalls += 1;
                return new Promise((resolve) => { gates.push({ id, afterId, limit, resolve }); });
            },
        });
        assert.deepStrictEqual(await src.poll(stream), []);
        const p1 = src.poll(stream);
        const p2 = src.poll(stream);
        await flush();
        assert.strictEqual(sinceCalls, 1, 'only the first warm poll starts readSince while the second waits');
        assert.strictEqual(gates.length, 1);
        assert.deepStrictEqual([gates[0].id, gates[0].afterId, gates[0].limit], [7, 1, 80]);
        gates[0].resolve(rows.filter((r) => r.id > gates[0].afterId && r.id <= 3).slice(0, gates[0].limit));
        assert.deepStrictEqual(await p1, [
            { source: 'speech', text: 'two', at: at(2), streamId: 7 },
            { source: 'speech', text: 'three', at: at(3), streamId: 7 },
        ]);
        await flush();
        assert.strictEqual(sinceCalls, 2);
        assert.deepStrictEqual([gates[1].id, gates[1].afterId, gates[1].limit], [7, 3, 80]);
        gates[1].resolve(rows.filter((r) => r.id > gates[1].afterId).slice(0, gates[1].limit));
        assert.deepStrictEqual(await p2, [
            { source: 'speech', text: 'four', at: at(4), streamId: 7 },
        ]);
        assert.deepStrictEqual(src.snapshot(7), { cursor: 4, primed: true });
    }

    // forget() fences pending polls: late reads emit nothing and do not resurrect/overwrite state; a newer poll
    // started after forget runs independently and keeps its baseline.
    {
        let maxCalls = 0;
        const maxGates = [];
        const src = T.createTimelineMomentSource({
            now: () => at(120),
            readMaxId: () => {
                maxCalls += 1;
                return new Promise((resolve) => { maxGates.push(resolve); });
            },
            readSince: async () => [{ id: 99, kind: 'speech', start_sec: 9, text: 'must not emit' }],
        });
        const p1 = src.poll(stream);
        await flush();
        assert.strictEqual(maxCalls, 1);
        src.forget(7);
        assert.strictEqual(src.snapshot(7), null);
        const p2 = src.poll(stream);
        await flush();
        assert.strictEqual(maxCalls, 2, 'a poll started after forget does not wait for the invalidated read');
        maxGates[1](20);
        assert.deepStrictEqual(await p2, []);
        assert.deepStrictEqual(src.snapshot(7), { cursor: 20, primed: true });
        maxGates[0](5);
        assert.deepStrictEqual(await p1, [], 'the stale cold read emits nothing after forget');
        assert.deepStrictEqual(src.snapshot(7), { cursor: 20, primed: true }, 'the stale baseline cannot overwrite newer state');
        assert.strictEqual(src.size(), 1);

        const sinceGates = [];
        const warmSrc = T.createTimelineMomentSource({
            now: () => at(120),
            readMaxId: async () => 1,
            readSince: (id, afterId, limit) => new Promise((resolve) => { sinceGates.push({ id, afterId, limit, resolve }); }),
        });
        assert.deepStrictEqual(await warmSrc.poll(stream), []);
        const pending = warmSrc.poll(stream);
        await flush();
        assert.strictEqual(sinceGates.length, 1);
        warmSrc.forget(7);
        sinceGates[0].resolve([{ id: 2, kind: 'speech', start_sec: 2, text: 'late after forget' }]);
        assert.deepStrictEqual(await pending, [], 'forgotten pending read emits nothing');
        assert.strictEqual(warmSrc.snapshot(7), null, 'forgotten pending read does not resurrect state');
        assert.strictEqual(warmSrc.size(), 0);
        assert.deepStrictEqual(await warmSrc.poll(stream), []);
        assert.deepStrictEqual(warmSrc.snapshot(7), { cursor: 1, primed: true });
    }

    // clear() fences pending polls across streams; new polls after clear run independently and stale reads cannot overwrite.
    {
        const maxGates = new Map();
        const maxCalls = [];
        const sinceGates = [];
        const src = T.createTimelineMomentSource({
            now: () => at(120),
            readMaxId: (id) => {
                maxCalls.push(id);
                return new Promise((resolve) => {
                    const list = maxGates.get(id) || [];
                    list.push(resolve);
                    maxGates.set(id, list);
                });
            },
            readSince: (id, afterId, limit) => new Promise((resolve) => { sinceGates.push({ id, afterId, limit, resolve }); }),
        });
        const s1 = { id: 7, is_live: 1, started_at: started };
        const s2 = { id: 8, is_live: 1, started_at: started };
        const prime7 = src.poll(s1);
        const prime8 = src.poll(s2);
        await flush();
        assert.deepStrictEqual(maxCalls.slice().sort(), [7, 8]);
        maxGates.get(7)[0](5);
        maxGates.get(8)[0](6);
        assert.deepStrictEqual(await prime7, []);
        assert.deepStrictEqual(await prime8, []);
        assert.deepStrictEqual(src.snapshot(7), { cursor: 5, primed: true });
        assert.deepStrictEqual(src.snapshot(8), { cursor: 6, primed: true });

        const warm7 = src.poll(s1);
        const warm7b = src.poll(s1);
        const warm8 = src.poll(s2);
        await flush();
        assert.deepStrictEqual(sinceGates.map((g) => g.id).sort(), [7, 8], 'one in-flight read per stream');
        src.clear();
        assert.strictEqual(src.size(), 0);
        assert.strictEqual(src.snapshot(7), null);
        assert.strictEqual(src.snapshot(8), null);

        const fresh7 = src.poll(s1);
        const fresh8 = src.poll(s2);
        await flush();
        assert.strictEqual(maxGates.get(7).length, 2, 'a poll started after clear does not wait for the stale read');
        assert.strictEqual(maxGates.get(8).length, 2);
        maxGates.get(7)[1](70);
        maxGates.get(8)[1](80);
        assert.deepStrictEqual(await fresh7, []);
        assert.deepStrictEqual(await fresh8, []);
        assert.deepStrictEqual(src.snapshot(7), { cursor: 70, primed: true });
        assert.deepStrictEqual(src.snapshot(8), { cursor: 80, primed: true });

        sinceGates.find((g) => g.id === 7).resolve([{ id: 71, kind: 'speech', start_sec: 1, text: 'stale 7' }]);
        sinceGates.find((g) => g.id === 8).resolve([{ id: 81, kind: 'speech', start_sec: 1, text: 'stale 8' }]);
        assert.deepStrictEqual(await warm7, [], 'cleared pending read emits nothing');
        assert.deepStrictEqual(await warm8, []);
        assert.deepStrictEqual(await warm7b, [], 'a poll queued before clear is also fenced');
        assert.deepStrictEqual(src.snapshot(7), { cursor: 70, primed: true });
        assert.deepStrictEqual(src.snapshot(8), { cursor: 80, primed: true });
        assert.strictEqual(src.size(), 2);
    }

    // Overlapping failures stay serialized and preserve state: cold stays unprimed (malformed max then recovery),
    // warm keeps its cursor when the first read throws and the queued recovery reads from that preserved cursor.
    {
        let maxCalls = 0;
        const maxGates = [];
        const coldSrc = T.createTimelineMomentSource({
            now: () => at(120),
            readMaxId: () => {
                maxCalls += 1;
                return new Promise((resolve) => { maxGates.push(resolve); });
            },
            readSince: async () => [],
        });
        const p1 = coldSrc.poll(stream);
        const p2 = coldSrc.poll(stream);
        await flush();
        assert.strictEqual(maxCalls, 1, 'overlapping cold failure/recovery is serialized');
        maxGates[0]({ bad: true });
        assert.deepStrictEqual(await p1, []);
        assert.deepStrictEqual(coldSrc.snapshot(7), { cursor: 0, primed: false }, 'cold malformed baseline stays unprimed');
        await flush();
        assert.strictEqual(maxCalls, 2);
        maxGates[1](9);
        assert.deepStrictEqual(await p2, []);
        assert.deepStrictEqual(coldSrc.snapshot(7), { cursor: 9, primed: true });

        let sinceCalls = 0;
        let rejectFirst;
        let resolveSecond;
        const sinceLog = [];
        const warmSrc = T.createTimelineMomentSource({
            now: () => at(120),
            readMaxId: async () => 9,
            readSince: (id, afterId, limit) => {
                sinceCalls += 1;
                sinceLog.push(afterId);
                if (sinceCalls === 1) return new Promise((resolve, reject) => { rejectFirst = reject; });
                return new Promise((resolve) => { resolveSecond = resolve; });
            },
        });
        assert.deepStrictEqual(await warmSrc.poll(stream), []);
        assert.deepStrictEqual(warmSrc.snapshot(7), { cursor: 9, primed: true });
        const w1 = warmSrc.poll(stream);
        const w2 = warmSrc.poll(stream);
        await flush();
        assert.strictEqual(sinceCalls, 1, 'overlapping warm failure/recovery is serialized');
        rejectFirst(new Error('warm read failed'));
        assert.deepStrictEqual(await w1, [], 'warm failure returns []');
        assert.deepStrictEqual(warmSrc.snapshot(7), { cursor: 9, primed: true }, 'warm failure keeps the cursor');
        await flush();
        assert.strictEqual(sinceCalls, 2);
        assert.deepStrictEqual(sinceLog, [9, 9], 'queued recovery reads from the preserved cursor');
        resolveSecond([{ id: 10, kind: 'speech', start_sec: 2, text: 'recovered' }]);
        assert.deepStrictEqual(await w2, [
            { source: 'speech', text: 'recovered', at: at(2), streamId: 7 },
        ]);
        assert.deepStrictEqual(warmSrc.snapshot(7), { cursor: 10, primed: true });
    }

    // Speech prefers stored English text_en over the raw text; untranslated/empty/malformed text_en falls back,
    // and both paths keep the 500-char clip and the exact speech event shape.
    {
        const rows = [
            { id: 1, kind: 'speech', start_sec: 1, text: 'est-ce que ça marche ?', text_en: 'what is happening here?' },
            { id: 2, kind: 'speech', start_sec: 2, text: 'untranslated statement', text_en: null },
            { id: 3, kind: 'speech', start_sec: 3, text: 'empty translation fallback', text_en: '' },
            { id: 4, kind: 'speech', start_sec: 4, text: 'blank translation fallback', text_en: ' \u0000\u0001 ' },
            { id: 5, kind: 'speech', start_sec: 5, text: 'object translation fallback', text_en: { en: 'nope' } },
            { id: 6, kind: 'speech', start_sec: 6, text: 'array translation fallback', text_en: ['nope'] },
            { id: 7, kind: 'speech', start_sec: 7, text: 'number translation fallback', text_en: 123 },
            { id: 8, kind: 'speech', start_sec: 8, text: 'boolean translation fallback', text_en: true },
            { id: 9, kind: 'speech', start_sec: 9, text: 'short', text_en: '  translated\tquestion?  ' },
            { id: 10, kind: 'speech', start_sec: 10, text: 'unused', text_en: 'x'.repeat(600) },
            { id: 11, kind: 'speech', start_sec: 11, text: 'source fallback long ' + 'y'.repeat(600), text_en: '   ' },
            { id: 12, kind: 'speech', start_sec: 12, text: 'no translation at all' },
            { id: 13, kind: 'speech', start_sec: 13, text: 'undefined translation fallback', text_en: undefined },
            { id: 14, kind: 'sound', start_sec: 14, label: 'translated?', text_en: 'sound ignores text_en', confidence: 0.2 },
        ];
        const src = T.createTimelineMomentSource({
            readMaxId: async () => 0,
            readSince: async (id, afterId, limit) => rows.filter((r) => r.id > afterId).slice(0, limit),
            now: () => at(120),
        });
        assert.deepStrictEqual(await src.poll(stream), []);
        const events = await src.poll(stream);
        assert.strictEqual(events.length, rows.length);
        assert.deepStrictEqual(events[0], { source: 'speech', text: 'what is happening here?', at: at(1), streamId: 7 });
        assert.strictEqual(events[1].text, 'untranslated statement');
        assert.strictEqual(events[2].text, 'empty translation fallback');
        assert.strictEqual(events[3].text, 'blank translation fallback');
        assert.strictEqual(events[4].text, 'object translation fallback');
        assert.strictEqual(events[5].text, 'array translation fallback');
        assert.strictEqual(events[6].text, 'number translation fallback');
        assert.strictEqual(events[7].text, 'boolean translation fallback');
        assert.strictEqual(events[8].text, 'translated question?');
        assert.strictEqual(events[9].text, 'x'.repeat(500), 'text_en clips to 500');
        assert.strictEqual(events[10].text, ('source fallback long ' + 'y'.repeat(600)).slice(0, 500), 'source fallback clips to 500');
        assert.strictEqual(events[11].text, 'no translation at all');
        assert.strictEqual(events[12].text, 'undefined translation fallback');
        assert.deepStrictEqual(events[13], { source: 'audio', kind: 'sound', label: 'translated?', at: at(14), streamId: 7, confidence: 0.2 });
        for (const ev of events.slice(0, 13)) {
            assert.deepStrictEqual(Object.keys(ev).sort(), ['at', 'source', 'streamId', 'text']);
        }
        assert.deepStrictEqual(src.snapshot(7), { cursor: 14, primed: true });
    }

    // Offline/malformed streams make no reads and never throw; default db helpers stay lazy until a live poll needs them.
    {
        let reads = 0;
        const src = T.createTimelineMomentSource({
            readMaxId: async () => { reads += 1; return 5; },
            readSince: async () => { reads += 1; return []; },
        });
        assert.deepStrictEqual(await src.poll({ id: 7, is_live: 0, started_at: started }), []);
        assert.deepStrictEqual(await src.poll({ id: 7, is_live: false, started_at: started }), []);
        assert.deepStrictEqual(await src.poll({ id: 7, is_live: '0', started_at: started }), []);
        assert.strictEqual(reads, 0, 'an offline stream is not read');
        assert.deepStrictEqual(await src.poll(null), []);
        assert.deepStrictEqual(await src.poll({}), []);
        assert.deepStrictEqual(await src.poll({ id: null }), []);
        assert.strictEqual(reads, 0);
        assert.strictEqual(src.size(), 0);
        const lazy = T.createTimelineMomentSource();
        assert.deepStrictEqual(await lazy.poll(null), []);
        assert.deepStrictEqual(await lazy.poll({ id: 8, is_live: 0 }), []);
    }

    // Bounded streams: LRU refresh evicts the oldest stream; forget() and clear() release state.
    {
        const src = T.createTimelineMomentSource({
            readMaxId: async (id) => id * 10,
            readSince: async () => [],
            maxStreams: 2,
        });
        await src.poll({ id: 1, is_live: 1, started_at: started }, { nowMs: at(5) });
        await src.poll({ id: 2, is_live: 1, started_at: started }, { nowMs: at(5) });
        assert.strictEqual(src.size(), 2);
        await src.poll({ id: 1, is_live: 1, started_at: started }, { nowMs: at(5) });
        await src.poll({ id: 3, is_live: 1, started_at: started }, { nowMs: at(5) });
        assert.strictEqual(src.size(), 2);
        assert.deepStrictEqual(src.snapshot(1), { cursor: 10, primed: true });
        assert.strictEqual(src.snapshot(2), null);
        assert.deepStrictEqual(src.snapshot(3), { cursor: 30, primed: true });
        src.forget(1);
        assert.strictEqual(src.snapshot(1), null);
        assert.strictEqual(src.size(), 1);
        src.clear();
        assert.strictEqual(src.size(), 0);
        assert.strictEqual(src.snapshot(3), null);
        assert.strictEqual(T.parseTs('2026-12-20 12:00:00'), base);
        assert.strictEqual(T.parseTs('nope'), null);
        assert.strictEqual(T.TIMELINE_MAX_ROWS, 80);
        assert.strictEqual(T.TIMELINE_MAX_STREAMS, 200);
    }

    // Writer tick serialization (finding 1): slow timelineEnabled / transcriptionEnabled readiness must not let
    // two ticks overlap. Overlapping tick attempts run under both commit orders (higher-id-first and lower-id-first)
    // with dense (> cap) mixed speech/sound batches and late rows (higher id, older start_sec); the id-cursor
    // reader must deliver every row exactly once and no lower id may be stranded. A readiness failure still
    // rejects and releases single-flight for the next tick.
    {
        const jobPath = require.resolve('../server/ai/timeline-job');
        const stubPaths = {
            db: require.resolve('../server/db/database'),
            ai: require.resolve('../server/ai/ai-analysis'),
            audio: require.resolve('../server/ai/stream-audio'),
            title: require.resolve('../server/streaming/auto-title-sources'),
            transcribe: require.resolve('../server/ai/transcribe'),
            translate: require.resolve('../server/i18n/translate'),
            audioEvents: require.resolve('../server/ai/audio-events'),
            recorder: require.resolve('../server/streaming/recorder'),
            audioHealth: require.resolve('../server/streaming/audio-health'),
            vibe: require.resolve('../server/ai/vibe-voice'),
        };
        const saved = new Map();
        const installStub = (id, exports) => {
            if (!saved.has(id)) saved.set(id, require.cache[id]);
            require.cache[id] = { id, filename: id, loaded: true, exports };
        };
        const settle = async () => { await flush(); await flush(); };
        const jobStream = { id: 7, user_id: null, is_live: 1, started_at: started };
        const makeSpeechSegments = (prefix, count, baseStart) => Array.from({ length: count }, (_, i) => ({
            text: `${prefix}-speech-${i}`, start: baseStart + i, end: baseStart + i + 0.5,
        }));
        const makeDetectedSounds = (prefix, count, baseStart) => Array.from({ length: count }, (_, i) => ({
            start: baseStart + i, end: baseStart + i + 0.5, label: `${prefix}-sound-${i}`, confidence: 0.5,
        }));
        const controller = {
            holdReadiness: false,
            readinessStage: 'timelineEnabled',
            readinessGates: [],
            segments: [],
            liveStreams: [],
            transcriptionThrows: 0,
            getSettingCalls: 0,
            transcriptionCalls: 0,
            liveCalls: 0,
            store: null,
        };
        const readinessValue = (value) => {
            if (!controller.holdReadiness) return Promise.resolve(value);
            return new Promise((resolve) => { controller.readinessGates.push(() => resolve(value)); });
        };
        const makeCommitStore = () => {
            let nextId = 1;
            let callCount = 0;
            let active = 0;
            let maxConcurrentWrites = 0;
            const entries = [];
            const allocated = [];
            return {
                get maxConcurrentWrites() { return maxConcurrentWrites; },
                addTimelineEvents(rows) {
                    callCount += 1;
                    active += 1;
                    if (active > maxConcurrentWrites) maxConcurrentWrites = active;
                    const batch = rows.map((row) => ({ ...row, id: nextId++ }));
                    allocated.push(...batch);
                    let resolveGate;
                    const gate = new Promise((resolve) => { resolveGate = resolve; });
                    const entry = { call: callCount, rows: batch, committed: false, resolve: resolveGate };
                    entry.promise = gate.then(() => {
                        active -= 1;
                        return rows.length;
                    });
                    entries.push(entry);
                    return entry.promise;
                },
                openEntries() { return entries.filter((entry) => !entry.committed); },
                commit(entry) {
                    if (entry.committed) return Promise.resolve();
                    entry.committed = true;
                    entry.resolve();
                    return entry.promise;
                },
                allocatedRows() { return allocated.slice(); },
            };
        };
        const freshJob = () => {
            delete require.cache[jobPath];
            return require('../server/ai/timeline-job');
        };
        installStub(stubPaths.db, {
            async getSetting() {
                controller.getSettingCalls += 1;
                if (controller.holdReadiness && controller.readinessStage === 'timelineEnabled') return await readinessValue('true');
                return 'true';
            },
            async getListedStreams() {
                controller.liveCalls += 1;
                return controller.liveStreams;
            },
            async getTimelineVodId() { return null; },
            async isStreamUnlisted() { return false; },
            addTimelineEvents(rows, opts) { return controller.store.addTimelineEvents(rows, opts); },
        });
        installStub(stubPaths.ai, {
            async transcriptionEnabled() {
                controller.transcriptionCalls += 1;
                if (controller.transcriptionThrows > 0) {
                    controller.transcriptionThrows -= 1;
                    throw new Error('readiness failed');
                }
                if (controller.holdReadiness && controller.readinessStage === 'transcriptionEnabled') return await readinessValue(true);
                return true;
            },
        });
        installStub(stubPaths.audio, {
            isCapturing() { return true; },
            async startContinuousCapture() {},
            spooledStreamIds() { return []; },
            stopContinuousCapture() {},
            pendingSegments() { return controller.segments.length ? [controller.segments.shift()] : []; },
            discardSegment() {},
            purgeSpool() {},
            async stopAllCaptures() {},
        });
        installStub(stubPaths.title, { enabled() { return false; }, sounds() {} });
        installStub(stubPaths.transcribe, {
            async transcribeWavDetailed(path) {
                if (path === 'segA.wav') return { ok: true, segments: makeSpeechSegments('a', 45, 100) };
                if (path === 'segB.wav') return { ok: true, segments: makeSpeechSegments('b', 20, 1) };
                return { ok: true, segments: [] };
            },
        });
        installStub(stubPaths.translate, {
            async channelLanguage() { return 'en'; },
            async translateLines(lines) { return lines.slice(); },
        });
        installStub(stubPaths.audioEvents, {
            available() { return true; },
            async detect(path) {
                if (path === 'segA.wav') return makeDetectedSounds('a', 45, 200);
                if (path === 'segB.wav') return makeDetectedSounds('b', 20, 2);
                return [];
            },
        });
        installStub(stubPaths.recorder, { getActiveRecording() { return null; } });
        installStub(stubPaths.audioHealth, { drainPendingSettles() {}, noteSegment() {}, streamEnded() {} });
        installStub(stubPaths.vibe, { onSpeech() { return Promise.resolve(); } });

        try {
            controller.holdReadiness = false;
            controller.segments = [];
            controller.liveStreams = [];
            controller.transcriptionThrows = 1;
            controller.liveCalls = 0;
            controller.transcriptionCalls = 0;
            controller.store = makeCommitStore();
            const failedJob = freshJob();
            await assert.rejects(() => failedJob.tick(), /readiness failed/);
            assert.strictEqual(controller.liveCalls, 0);
            await failedJob.tick();
            assert.strictEqual(controller.liveCalls, 1, 'a failed readiness tick releases single-flight');
            assert.strictEqual(controller.transcriptionCalls, 2);

            for (const order of ['higher-first', 'lower-first']) {
                for (const stage of ['timelineEnabled', 'transcriptionEnabled']) {
                    controller.holdReadiness = true;
                    controller.readinessStage = stage;
                    controller.readinessGates.length = 0;
                    controller.segments = [
                        { name: 'segA.wav', path: 'segA.wav', offsetSec: 100, endedAtMs: 0 },
                        { name: 'segB.wav', path: 'segB.wav', offsetSec: 1, endedAtMs: 0 },
                    ];
                    controller.liveStreams = [jobStream];
                    controller.transcriptionThrows = 0;
                    controller.getSettingCalls = 0;
                    controller.transcriptionCalls = 0;
                    controller.liveCalls = 0;
                    const store = makeCommitStore();
                    controller.store = store;
                    const fake = makeTimeline();
                    const src = T.createTimelineMomentSource({ readSince: fake.readSince, readMaxId: fake.readMaxId, now: () => at(500) });
                    assert.deepStrictEqual(await src.poll(stream), [], `${order}/${stage}: reader baseline`);
                    const emitted = [];
                    const drainReader = async () => {
                        for (;;) {
                            const events = await src.poll(stream);
                            if (!events.length) break;
                            for (const ev of events) emitted.push(ev.source === 'speech' ? ev.text : ev.label);
                        }
                    };
                    const job = freshJob();
                    const p1 = job.tick();
                    const p2 = job.tick();
                    await settle();
                    controller.holdReadiness = false;
                    const gates = controller.readinessGates.splice(0);
                    for (const release of gates) release();
                    await settle();
                    let initial = store.openEntries().sort((a, b) => a.call - b.call);
                    if (order === 'higher-first') initial = initial.slice().reverse();
                    for (const entry of initial) {
                        await store.commit(entry);
                        fake.add(...entry.rows);
                        await drainReader();
                    }
                    await Promise.all([p1, p2]);
                    let guard = 0;
                    while (controller.segments.length > 0) {
                        if (++guard > 5) throw new Error('timeline segments did not drain');
                        const follow = job.tick();
                        await settle();
                        const next = store.openEntries().sort((a, b) => a.call - b.call);
                        assert.strictEqual(next.length, 1, `${order}/${stage}: follow-up tick enters one batch`);
                        for (const entry of next) {
                            await store.commit(entry);
                            fake.add(...entry.rows);
                            await drainReader();
                        }
                        await follow;
                    }
                    await drainReader();
                    const allocated = store.allocatedRows();
                    const expected = allocated.map((row) => (row.kind === 'speech' ? row.text : row.label));
                    assert.ok(expected.length > T.TIMELINE_MAX_ROWS, `${order}/${stage}: dense window exceeds cap`);
                    const kinds = new Set(allocated.map((row) => row.kind));
                    assert.ok(kinds.has('speech') && kinds.has('sound'), `${order}/${stage}: mixed speech and sound rows`);
                    const late = allocated.find((row) => row.kind === 'speech' && row.text.startsWith('b-speech-'));
                    const earlier = allocated.find((row) => row.kind === 'speech' && row.text.startsWith('a-speech-'));
                    assert.ok(late && earlier && late.id > earlier.id && late.start_sec < earlier.start_sec, `${order}/${stage}: late row has higher id and older start_sec`);
                    assert.deepStrictEqual(emitted, expected, `${order}/${stage}: every dense/mixed/late row delivered exactly once in id order, none stranded`);
                    assert.strictEqual(store.maxConcurrentWrites, 1, `${order}/${stage}: writer ticks never overlap transaction batches`);
                    assert.deepStrictEqual(src.snapshot(7), { cursor: Math.max(...allocated.map((row) => row.id)), primed: true });
                }
            }
        } finally {
            delete require.cache[jobPath];
            for (const [id, prev] of saved) {
                if (prev) require.cache[id] = prev;
                else delete require.cache[id];
            }
        }
    }

    // Strict DB cursor helpers (only when the test preload opened a migrated database).
    if (globalThis.__ovLiveTestDb) {
        const db = require('../server/db/database');
        const ddl = globalThis.__ovLiveDdl || ((sql) => db.run(sql));
        await db.initDb();
        const streamId = 990701;
        await ddl('ALTER TABLE stream_timeline_events RENAME TO stream_timeline_events_cursor_offline');
        try {
            await assert.rejects(() => db.getTimelineSince(streamId), /stream_timeline_events/);
            await assert.rejects(() => db.getTimelineMaxId(streamId), /stream_timeline_events/);
        } finally {
            await ddl('ALTER TABLE stream_timeline_events_cursor_offline RENAME TO stream_timeline_events');
        }
        await db.run('INSERT INTO users (id, username, password_hash) OVERRIDING SYSTEM VALUE VALUES (?, ?, ?)', [streamId, 'timeline-cursor-test', 'x']);
        await db.run('INSERT INTO streams (id, user_id) OVERRIDING SYSTEM VALUE VALUES (?, ?), (?, ?), (?, ?)', [
            streamId, streamId, streamId + 1, streamId, streamId + 2, streamId,
        ]);
        await db.run(`INSERT INTO stream_timeline_events (id, stream_id, kind, start_sec, end_sec, text, label, confidence, lang, text_en) OVERRIDING SYSTEM VALUE VALUES
            (?, ?, 'speech', 1, 2, 'bonjour', NULL, NULL, 'fr', 'what is happening here?'),
            (?, ?, 'title', 2, NULL, 'skip title', NULL, NULL, NULL, NULL),
            (?, ?, 'sound', 3, 4, NULL, 'beep', NULL, NULL, NULL),
            (?, ?, 'speech', 5, 6, 'late', NULL, NULL, 'en', NULL),
            (?, ?, 'other', 7, NULL, NULL, 'skip other', NULL, NULL, NULL),
            (?, ?, 'sound', 8, 9, NULL, 'zero', 0, NULL, NULL),
            (?, ?, 'title', 20, NULL, 'skip max', NULL, NULL, NULL, NULL),
            (?, ?, 'speech', 1, 2, 'autre', NULL, NULL, 'es', '')`, [
            10, streamId, 11, streamId, 12, streamId, 13, streamId,
            14, streamId, 15, streamId, 16, streamId, 17, streamId + 1,
        ]);
        const rows = await db.getTimelineSince(streamId, 0, 50);
        assert.deepStrictEqual(rows.map((r) => Number(r.id)), [10, 12, 13, 15]);
        assert.deepStrictEqual(rows.map((r) => r.kind), ['speech', 'sound', 'speech', 'sound']);
        assert.deepStrictEqual(rows.map((r) => r.text), ['bonjour', null, 'late', null]);
        assert.deepStrictEqual(rows.map((r) => r.label), [null, 'beep', null, 'zero']);
        assert.deepStrictEqual(rows.map((r) => r.lang), ['fr', null, 'en', null]);
        assert.deepStrictEqual(rows.map((r) => r.text_en), ['what is happening here?', null, null, null]);
        assert.strictEqual(rows[1].confidence, null, 'NULL confidence stays NULL');
        assert.strictEqual(Number(rows[3].confidence), 0, 'explicit zero confidence stays 0');
        const otherRows = await db.getTimelineSince(streamId + 1, 0, 50);
        assert.deepStrictEqual(otherRows.map((r) => [Number(r.id), r.text, r.lang, r.text_en]), [[17, 'autre', 'es', '']]);
        assert.deepStrictEqual((await db.getTimelineSince(streamId, 12, 50)).map((r) => Number(r.id)), [13, 15]);
        assert.deepStrictEqual((await db.getTimelineSince(streamId, 0, 1)).map((r) => Number(r.id)), [10]);
        assert.strictEqual((await db.getTimelineSince(streamId, 0, 0)).length, 1, 'limit clamps to at least 1');
        assert.strictEqual((await db.getTimelineSince(streamId, 0, 999)).length, 4, 'limit clamps to at most 200');
        assert.strictEqual(await db.getTimelineMaxId(streamId), 15, 'max id counts speech/sound rows only');
        assert.strictEqual(await db.getTimelineMaxId(streamId + 1), 17);
        assert.strictEqual(await db.getTimelineMaxId(streamId + 2), 0, 'empty stream max id is 0');
        assert.strictEqual(await db.addTimelineEvents([{
            stream_id: streamId + 2, kind: 'speech', start_sec: 1, text: 'frage', lang: 'de', text_en: 'what is happening here?',
        }]), 1);
        const stored = await db.getTimelineSince(streamId + 2, 0, 50);
        assert.strictEqual(stored.length, 1);
        assert.strictEqual(stored[0].lang, 'de');
        assert.strictEqual(stored[0].text_en, 'what is happening here?', 'stored translation survives insert and cursor read');
    }

    console.log('ai-viewers-timeline-moments: id cursor baseline/dense/mixed/equal/late rows, serialized/fenced polls, translation and writer serialization, cold/warm outages pass');
})().catch((e) => { console.error(e); process.exit(1); });
