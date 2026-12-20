'use strict';
// AI viewers timeline moment source (plan-ai-viewers-1219 §1): new speech and audio rows from Live's timeline
// become moments.js-shaped events once; the first poll is a baseline, and offline streams, read failures,
// malformed rows, duplicates, old rows and bounded state stay quiet and never throw.
const assert = require('assert');
const T = require('../server/ai/viewers/timeline-moments');

(async () => {
    let rows = [
        { kind: 'speech', start_sec: 10, end_sec: 12, text: 'what is this game?' },
        { kind: 'sound', start_sec: 20, end_sec: 21, label: 'gunshot', confidence: 0.8 },
        { kind: 'title', start_sec: 25, text: 'Ignored title row' },
        { kind: 'speech', start_sec: 30, text: '   ' },
        { kind: 'speech', start_sec: 'bad', text: 'bad row' },
        null,
    ];
    let seen = null;
    const readTimeline = async (streamId, opts) => {
        seen = { streamId, opts };
        return rows.filter((r) => r && Number.isFinite(Number(r.start_sec)) && Number(r.start_sec) >= opts.from && Number(r.start_sec) <= opts.to).sort((a, b) => Number(a.start_sec) - Number(b.start_sec));
    };
    const started = '2026-12-20 12:00:00';
    const at = (sec) => Date.parse('2026-12-20T12:00:00Z') + sec * 1000;
    const source = T.createTimelineMomentSource({ readTimeline, now: () => at(120) });
    const stream = { id: 7, is_live: 1, started_at: started };

    // First poll baselines the current window and returns nothing (no replay of old speech on a late worker).
    assert.deepStrictEqual(await source.poll(stream, { nowMs: at(120) }), []);
    assert.deepStrictEqual(seen, { streamId: 7, opts: { from: 0, to: 120, limit: T.TIMELINE_MAX_ROWS } });
    assert.deepStrictEqual(source.snapshot(7), { offset: 120, keys: 2 });

    // New speech/sound rows after the baseline become events once; title, blank, malformed and duplicate rows stay quiet.
    rows = [...rows, { kind: 'speech', start_sec: 110, text: '  clutch   play  ' }, { kind: 'sound', start_sec: 115, label: 'dog bark', confidence: 1.8 }, { kind: 'speech', start_sec: 110, text: '  clutch   play  ' }, { kind: 'sound', start_sec: 116, label: 'quiet', confidence: -0.5 }];
    const first = await source.poll(stream, { nowMs: at(120) });
    assert.deepStrictEqual(first, [
        { source: 'speech', text: 'clutch play', at: at(110), streamId: 7 },
        { source: 'audio', kind: 'sound', label: 'dog bark', at: at(115), streamId: 7, confidence: 1 },
        { source: 'audio', kind: 'sound', label: 'quiet', at: at(116), streamId: 7, confidence: 0 },
    ]);
    assert.deepStrictEqual(await source.poll(stream, { nowMs: at(120) }), [], 'the same rows are not emitted twice');

    // Sliding window: old rows leave the window and their keys are pruned; a later new row is emitted; long text is clipped.
    const later = { id: 7, is_live: 1, started_at: started };
    rows = [
        { kind: 'speech', start_sec: 300, text: 'a'.repeat(900) },
        { kind: 'sound', start_sec: 301, label: '' },
    ];
    const second = await source.poll(later, { nowMs: at(400) });
    assert.strictEqual(second.length, 1);
    assert.deepStrictEqual([second[0].source, second[0].at, second[0].text.length], ['speech', at(300), 500]);
    assert.ok(second[0].text.length <= 500);

    // Window bounds and row cap are clamped, and stream offset can be supplied explicitly when started_at is absent.
    let args = null;
    let customRows = [{ kind: 'speech', start_sec: 28, text: 'old' }];
    const custom = T.createTimelineMomentSource({
        readTimeline: async (id, opts) => { args = { id, opts }; return customRows; },
        windowSec: 5000,
        maxRows: 999,
        now: () => 50_000,
    });
    assert.deepStrictEqual(await custom.poll({ id: 3, is_live: true, offset_sec: 30 }, { offsetSec: 30, nowMs: 50_000 }), [], 'first poll is baseline');
    assert.deepStrictEqual(args, { id: 3, opts: { from: 0, to: 30, limit: 200 } }, 'window and row cap clamp to safe bounds');
    customRows = [{ kind: 'speech', start_sec: 29, text: 'hello' }, { kind: 'speech', start_sec: 29.5, text: 'second' }];
    const customEvents = await custom.poll({ id: 3, is_live: true }, { offsetSec: 30, nowMs: 50_000 });
    assert.deepStrictEqual(customEvents, [
        { source: 'speech', text: 'hello', at: 49_000, streamId: 3 },
        { source: 'speech', text: 'second', at: 49_500, streamId: 3 },
    ]);

    // Failure paths: offline streams make no read; read failures and malformed streams return [] and never throw.
    let reads = 0;
    const failing = T.createTimelineMomentSource({ readTimeline: async () => { reads += 1; throw new Error('timeline down'); } });
    assert.deepStrictEqual(await failing.poll(stream, { nowMs: at(120) }), []);
    assert.strictEqual(reads, 1);
    assert.deepStrictEqual(await failing.poll({ id: 7, is_live: 0, started_at: started }, { nowMs: at(120) }), []);
    assert.strictEqual(reads, 1, 'an offline stream is not read');
    assert.deepStrictEqual(await failing.poll(null), []);
    assert.deepStrictEqual(await failing.poll({}), []);
    const nonArray = T.createTimelineMomentSource({ readTimeline: async () => ({ nope: true }) });
    assert.deepStrictEqual(await nonArray.poll(stream, { nowMs: at(120) }), []);
    const badRows = T.createTimelineMomentSource({ readTimeline: async () => [{ kind: 'speech', start_sec: -1, text: 'neg' }, { kind: 'sound', start_sec: 1, label: '<b>' }, { kind: 'speech', start_sec: 2, text: null }, { kind: 'other', start_sec: 3, text: 'x' }] });
    assert.deepStrictEqual(await badRows.poll({ id: 4, is_live: 1, started_at: started }, { nowMs: at(10) }), [], 'baseline malformed rows are ignored');

    // Bounded streams: the oldest is forgotten; forget() and clear() release state.
    const tiny = T.createTimelineMomentSource({ readTimeline: async () => [], maxStreams: 2 });
    await tiny.poll({ id: 1, is_live: 1, started_at: started }, { nowMs: at(5) });
    await tiny.poll({ id: 2, is_live: 1, started_at: started }, { nowMs: at(5) });
    await tiny.poll({ id: 3, is_live: 1, started_at: started }, { nowMs: at(5) });
    assert.strictEqual(tiny.size(), 2);
    assert.strictEqual(tiny.snapshot(1), null);
    assert.ok(tiny.snapshot(2) && tiny.snapshot(3));
    tiny.forget(2);
    assert.strictEqual(tiny.snapshot(2), null);
    tiny.clear();
    assert.strictEqual(tiny.size(), 0);
    assert.strictEqual(T.parseTs('2026-12-20 12:00:00'), Date.parse('2026-12-20T12:00:00Z'));

    console.log('ai-viewers-timeline-moments: new timeline speech and audio rows become one moment each after the baseline');
})().catch((e) => { console.error(e); process.exit(1); });
