'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const owner = require('./fixtures/ai-viewers-replay/window-1.json');
const { validateFixture, measure, runReplay, fakeClock } = require('../scripts/ai-viewers-replay');
const tokens = (text) => String(text).normalize('NFKC').toLowerCase().match(/[\p{L}\p{N}]+(?:['’][\p{L}\p{N}]+)*/gu).join(' ');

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

test('rejects synthetic baseline input and malformed fixture data', () => {
    assert.throws(() => validateFixture(unit), /never count as baseline/);
    assert.throws(() => validateFixture({ ...unit, big_moments: [{ ...unit.big_moments[0], at_ms: 10_001 }] }, { allowUnit: true }), /source|fixture event/);
    assert.throws(() => validateFixture({ ...unit, events: [{ at_ms: 0, type: 'chat', text: 'visit https://example.com' }] }, { allowUnit: true }), /unsanitized/);
    assert.throws(() => validateFixture({ ...unit, quiet_windows: [{ start_ms: 10, end_ms: 1000 }] }, { allowUnit: true }), /quiet window/);
});

test('sanitized owner export retains true duration and verified-empty audio', () => {
    assert.equal(validateFixture(owner), owner);
    assert.equal(owner.duration_ms, 1_227_000);
    assert.deepEqual(owner.coverage, { transcript: 'complete', audio: 'verified-empty', vision: 'complete', chat: 'complete' });
    assert.deepEqual(Object.fromEntries(['transcript', 'audio', 'vision', 'chat'].map((type) =>
        [type, owner.events.filter((e) => e.type === type).length])), { transcript: 69, audio: 0, vision: 6, chat: 9 });
    assert.ok(owner.quiet_windows.every((w) => owner.events.every((e) =>
        e.at_ms >= w.end_ms || Math.max(e.at_ms + 1, e.end_ms || 0) <= w.start_ms)));
    assert.throws(() => validateFixture({ ...owner, source_access: 'documented-public-get' }), /14–16 minutes/);
    assert.throws(() => validateFixture({ ...owner, duration_ms: 1_260_001 }), /14–21 minutes/);
    assert.throws(() => validateFixture({ ...owner, coverage: { ...owner.coverage, audio: 'complete' } }), /audio coverage/);
    assert.throws(() => validateFixture({ ...owner, events: [...owner.events,
        { type: 'audio', at_ms: owner.duration_ms - 1, end_ms: owner.duration_ms, text: 'laughter' },
    ] }), /audio coverage/, 'an audio row, even one completed after replay, disproves verified-empty');
    assert.throws(() => validateFixture({ ...owner, source: 'unsanitized owner source metadata' }), /raw source details/);
});

test('speech anchors are name-free phrases the sanitized transcript still contains', () => {
    const spoken = (e) => ' ' + tokens(e.text) + ' ';
    for (const m of owner.big_moments) {
        const at = owner.events.filter((e) => e.type === m.type && e.at_ms === m.at_ms);
        assert.ok(m.anchors.every((a) => at.some((e) => spoken(e).includes(' ' + tokens(a) + ' '))),
            m.id + ' anchors must be words the published transcript keeps');
        assert.ok(m.anchors.every((a) => !/\[person\]/.test(a)), m.id + ' anchors must not carry a redaction');
    }
    assert.deepEqual(owner.big_moments.map((m) => [m.id, m.anchors]), [['m1', ['hit by a bunch']], ['m2', ['hit by the mud']]],
        'only the two approved name-free phrases are anchors');
    for (const at of [1_102_240, 1_105_040])
        assert.match(owner.events.find((e) => e.at_ms === at).text, /\[person\]!$/, 'the anchored transcript redacts the name');
    const mud = owner.events.find((e) => e.at_ms === 1_105_040);
    // The reply is the sanitized transcript's own words, so it must score.
    const scored = measure(owner, [{ at_ms: 1_110_000, text: 'hit by the mud' }]).big_moment_latency;
    assert.equal(scored.moments.find((m) => m.id === 'm2').latency_ms, 1_110_000 - 1_105_040);
    const verbatim = measure(owner, [{ at_ms: 1_110_000, text: mud.text }]).big_moment_latency;
    assert.equal(verbatim.moments.find((m) => m.id === 'm2').latency_ms, 1_110_000 - 1_105_040,
        'a verbatim reply to the sanitized transcript scores');
});

test('the owner fixture keeps no personal name: a capitalised word inside a sentence is a known word or [person]', () => {
    // Sentence-initial capitals are ordinary; inside a sentence only these non-name words may be capitalised.
    const allowed = new Set(['AI', 'AP', 'I', "I'm", 'Yeah']);
    const named = [];
    for (const e of owner.events)
        for (const sentence of e.text.split(/(?<=[.!?])\s+/))
            for (const w of (sentence.match(/[\p{L}\p{N}]+(?:['’][\p{L}\p{N}]+)*/gu) || []).slice(1))
                if (/^\p{Lu}/u.test(w) && !allowed.has(w)) named.push(e.at_ms);
    assert.deepEqual(named, [], 'redact the name at these offsets to [person]');
    assert.equal(owner.events.filter((e) => /\[person\]/.test(e.text)).length, 7, 'every known name is redacted');
});

test('scores lexical grounding, bot echo, silence, and reaction timing with shared rules', () => {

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
    assert.deepEqual(scores.moment_tied, { count: 1, total: 5, share: 0.2, pass: false });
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
    const purpleLine = [{ at_ms: 4_000, text: 'purple lighting looks bright', target: 'moment' }];
    assert.equal(measure(unit, purpleLine).moment_tied.count, 0, 'a static shot does not ground a lighting loop');
    const changed = { ...unit, events: unit.events.map((e, i) => i === 0 ? { ...e, visualChange: true } : e) };
    assert.equal(measure(changed, purpleLine).moment_tied.count, 1, 'a confirmed visual change can ground a reaction');
    const echo = [{ at_ms: 1_000, text: 'purple lighting here', target: 'ambient' },
        { at_ms: 1_300, text: 'agreed purple lighting here', target: 'moment' }];
    assert.deepEqual(measure(unit, echo).bot_echo, measure(unit, [echo[0], { ...echo[1], target: 'ambient' }]).bot_echo);
    assert.equal(measure(unit, echo).bot_echo.count, 1, 'the new unaddressed target name does not hide agreement');
});

test('same unit input and seed exercise real old-main behavior deterministically', async () => {

    const first = await runReplay(unit, { allowUnit: true });
    const second = await runReplay(unit, { allowUnit: true });
    assert.deepEqual(first, second, 'same inputs and seed produce identical real-engine output');
    assert.equal(first.report.is_baseline_input, false);
    assert.ok(first.report.planner_calls >= 2, 'the real engine asked the stub director');
    // The stub reads the input the engine rebuilt at dispatch (its last Live snapshot), as the real AI run sends it.
    assert.equal(first.report.planner_inputs_prepared, first.report.planner_calls, 'each plan went through the dispatch-time input');
    assert.ok(first.report.metrics.lines > 1, 'the real engine posted scheduled lines');
    assert.ok(first.report.metrics.repeated_topics.count > 0, 'fixed plans exercise the old repetitive purple-lighting behavior');
    // Every fixed plan offers a bot-to-bot agreement. Older engines post some (scored as echoes); since the
    // bot-chatter change (bot_to_bot_ratio 0.1) the engine refuses them, and the report says so, not a silent zero.
    const refusedEcho = ['bot-to-bot ratio', 'agree-reply'].reduce((n, r) => n + (first.report.engine_skipped_lines[r] || 0), 0);
    assert.ok(first.report.metrics.bot_echo.count + refusedEcho > 0,
        'fixed plans exercise bot echoes: ' + JSON.stringify(first.report.engine_skipped_lines));
    assert.ok(first.emitted.every(({ at_ms }) => at_ms >= 0 && at_ms < unit.duration_ms));
});

test('the fixed planner answers each annotated speech moment and the delivery records latency', async () => {
    const speech = {
        ...unit,
        events: [...unit.events, { at_ms: 100_000, end_ms: 102_000, type: 'transcript', text: 'Somebody just knocked over the whole shelf!' }]
            .sort((a, b) => a.at_ms - b.at_ms),
        big_moments: [...unit.big_moments, { id: 'm2', at_ms: 100_000, type: 'transcript', label: 'exclamation', anchors: ['knocked over the whole shelf'] }],
    };
    const { emitted, report } = await runReplay(speech, { allowUnit: true });
    const reply = emitted.find((l) => /knocked over the whole shelf/.test(l.text));
    assert.ok(reply, 'a line reacts to the heard speech: ' + JSON.stringify(emitted.map((l) => l.text)));
    assert.ok(reply.at_ms >= 102_000, 'the reply follows the end of the spoken segment');
    const m2 = report.metrics.big_moment_latency.moments.find((m) => m.id === 'm2');
    assert.equal(m2.latency_ms, reply.at_ms - 100_000, 'on-time delivery records latency');
    assert.ok(report.metrics.moment_tied.count >= 1);
    const quiet = await runReplay({ ...speech, events: speech.events.filter((e) => e.at_ms !== 100_000),
        big_moments: unit.big_moments }, { allowUnit: true });
    assert.ok(!quiet.emitted.some((l) => /knocked over/.test(l.text)), 'without the speech in context the planner does not react');
});

test('a speech moment cut by the plan cap stays open and is answered on a later pass', async () => {
    // Four anchors heard in one pass against three plan slots: the fourth must not be marked answered unposted.
    const said = ['the red kettle started whistling', 'my sock fell into the soup', 'the ladder just tipped over', 'the cat jumped on the keyboard'];
    const anchors = ['kettle started whistling', 'into the soup', 'just tipped over', 'on the keyboard'];
    const crowded = {
        ...unit,
        events: [...unit.events.filter((e) => e.type !== 'audio'),
            ...said.map((text, i) => ({ at_ms: 100_000 + i * 500, end_ms: 100_400 + i * 500, type: 'transcript', text }))]
            .sort((a, b) => a.at_ms - b.at_ms),
        big_moments: anchors.map((a, i) => ({ id: 'm' + (i + 1), at_ms: 100_000 + i * 500, type: 'transcript', label: 'speech', anchors: [a] })),
    };
    const { emitted } = await runReplay(crowded, { allowUnit: true });
    const texts = emitted.map((l) => l.text);
    for (const a of anchors) assert.equal(texts.filter((t) => t.endsWith(' ' + a)).length, 1, a + ' is answered exactly once: ' + JSON.stringify(texts));
});

test('monotonic time in the replay is the virtual clock, never real time', async () => {
    const clock = fakeClock(1);
    const { performance } = clock.globals;
    assert.equal(performance.now(), 0);
    let seen;
    clock.add(250_000, () => { seen = performance.now(); });
    await clock.until(300_000);
    assert.equal(seen, 250_000, 'performance.now() inside a virtual timer reads virtual time');
    assert.equal(performance.now(), 300_000);
    assert.equal(clock.globals.Date.now() - performance.now(), performance.timeOrigin, 'wall and monotonic clocks agree');
});

test('the owner fixture answers both speech anchors through the real engine', async () => {
    const { emitted, report } = await runReplay(owner);
    const moments = report.metrics.big_moment_latency.moments;
    assert.deepEqual(moments.map((m) => m.id), ['m1', 'm2']);
    for (const m of moments) assert.ok(Number.isInteger(m.latency_ms) && m.latency_ms > 0 && m.latency_ms <= 20_000, m.id + ' latency recorded');
    assert.ok(emitted.some((l) => /hit by a bunch/.test(l.text)) && emitted.some((l) => /hit by the mud/.test(l.text)));
    assert.ok(report.metrics.quiet_stretch.pass, 'speech replies do not break the quiet stretch');
});
