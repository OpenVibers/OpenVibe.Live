'use strict';

const assert = require('node:assert/strict');
const { validateFixture, measure, runReplay } = require('../scripts/ai-viewers-replay');

const unit = {
    schema_version: 1,
    fixture_kind: 'unit',
    duration_ms: 480_000,
    events: [
        { at_ms: 0, type: 'vision', text: 'Quiet room lit with purple lighting', tags: ['purple lighting'] },
        { at_ms: 8_000, type: 'transcript', text: 'let us watch this', end_ms: 9_000 },
        { at_ms: 10_000, type: 'audio', text: 'laughter', label: 'laughter', tags: ['laugh'] },
        { at_ms: 20_000, type: 'chat', actor: 'viewer-1', text: 'that surprised me' },
        { at_ms: 70_000, type: 'vision', text: 'The purple lighting is brighter', tags: ['purple lighting'] },
        { at_ms: 110_000, type: 'chat', actor: 'viewer-2', text: 'the room is quiet now' },
        { at_ms: 160_000, type: 'transcript', text: 'I will be right back' },
        { at_ms: 406_000, type: 'chat', actor: 'viewer-1', text: 'good to see the stream again' },
        { at_ms: 420_000, type: 'vision', text: 'A new view looks brightly lit', tags: ['brightly lit'] },
    ],
    quiet_windows: [{ start_ms: 180_000, end_ms: 360_000 }],
    big_moments: [{ id: 'm1', at_ms: 10_000, type: 'audio', label: 'laughter', anchors: ['laugh', 'laughter'] }],
};

(async () => {
    assert.throws(() => validateFixture(unit), /never count as baseline/);
    assert.throws(() => validateFixture({ ...unit, big_moments: [{ ...unit.big_moments[0], at_ms: 10_001 }] }, { allowUnit: true }), /source|fixture event/);
    assert.throws(() => validateFixture({ ...unit, events: [{ at_ms: 0, type: 'chat', text: 'visit https://example.com' }] }, { allowUnit: true }), /unsanitized/);
    assert.throws(() => validateFixture({ ...unit, quiet_windows: [{ start_ms: 10, end_ms: 1000 }] }, { allowUnit: true }), /quiet window/);

    const scores = measure(unit, [
        { at_ms: 4_000, text: 'purple lighting looks bright', target: 'ambient', topic: 'purple lighting' },
        { at_ms: 13_000, text: 'that laugh got me', target: 'ambient', topic: 'laugh' },
        { at_ms: 14_000, text: 'same purple lighting looks bright', target: 'bot', reply_to: 'bot-one', topic: 'purple lighting' },
        { at_ms: 180_000, text: 'nothing happening right now', target: 'ambient', topic: 'quiet' },
        { at_ms: 360_000, text: 'not in the quiet window', target: 'ambient', topic: 'new chat' },
    ]);
    assert.deepEqual(scores.repeated_topics, { count: 1, total: 5, share: 0.2, pass: false });
    assert.deepEqual(scores.distinct_trigrams, { unique: 10, total: 12, share: 10 / 12, pass: false });
    assert.deepEqual(scores.bot_echo, { count: 1, total: 5, share: 0.2, pass: false });
    assert.deepEqual(scores.moment_tied, { count: 3, total: 5, share: 0.6, pass: false });
    assert.deepEqual(scores.median_words, { value: 4, pass: true });
    assert.deepEqual(scores.quiet_stretch, { windows: [{ start_ms: 180000, end_ms: 360000, lines: 1 }], pass: false });
    assert.deepEqual(scores.big_moment_latency, { moments: [{ id: 'm1', latency_ms: 3000 }], worst_ms: 3000, pass: true });
    assert.equal(measure(unit, []).moment_tied.share, null, 'silence is not perfect grounding');
    assert.equal(measure(unit, [{ at_ms: 9_000, text: 'laugh', topic: 'laugh' }]).big_moment_latency.pass, false,
        'a line posted before a moment is not a reaction');
    assert.equal(measure(unit, [{ at_ms: 11_000, text: 'nice', topic: 'laugh' }]).moment_tied.count, 0,
        'a claimed topic is not evidence of a grounded line');
    const notYetHeard = { ...unit, events: unit.events.map((e) => e.type === 'audio' ? { ...e, end_ms: 15_000 } : e) };
    assert.equal(measure(notYetHeard, [{ at_ms: 13_000, text: 'that laugh got me' }]).big_moment_latency.pass, false,
        'the complete cue cannot ground a reaction before it becomes available');

    const first = await runReplay(unit, { allowUnit: true });
    const second = await runReplay(unit, { allowUnit: true });
    assert.deepEqual(first, second, 'same inputs and seed produce identical real-engine output');
    assert.equal(first.report.is_baseline_input, false);
    assert.ok(first.report.planner_calls >= 2, 'the real engine asked the stub director');
    assert.ok(first.report.metrics.lines > 1, 'the real engine posted scheduled lines');
    assert.ok(first.report.metrics.repeated_topics.count > 0, 'fixed plans exercise the old repetitive purple-lighting behavior');
    assert.ok(first.report.metrics.bot_echo.count > 0, 'fixed plans exercise bot echoes');
    assert.ok(first.emitted.every(({ at_ms }) => at_ms >= 0 && at_ms < unit.duration_ms));
    console.log('ai-viewers-replay: real engine, deterministic fake clock, topic/echo regression, strict metric boundaries and no synthetic baseline');
})().catch((err) => { console.error(err); process.exitCode = 1; });
