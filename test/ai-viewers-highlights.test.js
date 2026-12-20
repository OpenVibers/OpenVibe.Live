'use strict';
// AI viewers highlight moment source (plan-ai-viewers-1219 §1): a kept auto-clip score becomes one
// highlight/salient moment with its salience; skipped, weak, invalid, duplicated, same-time rescored,
// out-of-order and malformed inputs stay quiet, scores must be finite numbers, at most one moment is accepted
// per stream per timestamp, state is bounded and score failures never throw.
const assert = require('assert');
const clipScore = require('../server/ai/clip-score');
const H = require('../server/ai/viewers/highlights');

(async () => {
    const source = H.createHighlightMomentSource({ now: () => 5000 });

    // Real clip-score evidence: a strong public moment scores high; a weak/AI-said-no moment skips quietly.
    const strong = { spike: { peak: 20, avg: 2 }, chatters: 5, sounds: [{ label: 'laughter', confidence: 0.8 }], speechWords: 30, ai: { clip: true } };
    const strongRated = clipScore.score(strong);
    assert.strictEqual(strongRated.verdict, 'public');
    const ev = source.consider({ id: 7 }, strong, { at: 1000 });
    assert.deepStrictEqual(ev, { source: 'highlight', kind: 'salient', salience: strongRated.score, streamId: 7, at: 1000 });
    assert.ok(ev.salience >= 0.7 && ev.salience <= 1);
    assert.deepStrictEqual(source.snapshot(7), { at: 1000, salience: strongRated.score });
    assert.strictEqual(source.consider({ id: 7 }, { spike: { peak: 1, avg: 1 }, ai: { clip: false } }, { at: 2000 }), null, 'AI no / skipped score is quiet');
    const weak = { spike: { peak: 3, avg: 2 }, chatters: 1, sounds: [], speechWords: 0, ai: { clip: false } };
    assert.strictEqual(clipScore.score(weak).verdict, 'skip');
    assert.strictEqual(source.consider({ id: 8 }, weak, { at: 2000 }), null);

    // An unlisted (kept but not public) score still emits with its lower salience; floor is configurable.
    const medium = { spike: { peak: 12, avg: 2 }, chatters: 3, sounds: [{ label: 'applause', confidence: 0.6 }], speechWords: 0, ai: { clip: true } };
    const mediumRated = clipScore.score(medium);
    assert.strictEqual(mediumRated.verdict, 'unlisted');
    const mid = source.consider({ id: 9 }, medium, { at: 3000 });
    assert.deepStrictEqual(mid, { source: 'highlight', kind: 'salient', salience: mediumRated.score, streamId: 9, at: 3000 });
    assert.ok(mid.salience < 0.7);

    // fromRated: skip/unknown verdicts, missing/zero/negative scores, too-low salience and malformed inputs are quiet.
    assert.strictEqual(source.fromRated({ id: 1 }, { verdict: 'skip', score: 0.9 }, { at: 1 }), null);
    assert.strictEqual(source.fromRated({ id: 1 }, { score: 0.9 }, { at: 1 }), null);
    assert.strictEqual(source.fromRated({ id: 1 }, { verdict: 'public', score: 0 }, { at: 1 }), null);
    assert.strictEqual(source.fromRated({ id: 1 }, { verdict: 'public', score: -1 }, { at: 1 }), null);
    assert.strictEqual(source.fromRated({ id: 1 }, { verdict: 'public', score: 'nope' }, { at: 1 }), null);
    assert.strictEqual(source.fromRated(null, { verdict: 'public', score: 0.9 }), null);
    assert.strictEqual(source.fromRated({ id: 1 }, null), null);
    assert.strictEqual(source.fromRated({ id: 1 }, { verdict: 'public', score: 0.9 }, { at: 'bad' }).at, 5000, 'invalid at falls back to now');
    const highFloor = H.createHighlightMomentSource({ minScore: 0.99 });
    assert.strictEqual(highFloor.fromRated({ id: 1 }, { verdict: 'public', score: 0.8 }, { at: 1 }), null, 'below custom floor is quiet');
    assert.strictEqual(highFloor.fromRated({ id: 1 }, { verdict: 'public', score: 2 }, { at: 1 }).salience, 1, 'salience is clamped to 0..1');

    // Strict numeric scores: booleans, arrays, objects, numeric strings, NaN/Infinity and non-positive values are
    // rejected before any clamping and never create or move stream state.
    const strict = H.createHighlightMomentSource({ now: () => 5000 });
    const badScores = [
        true, false, [0.9], ['0.9'], { valueOf: () => 0.9 }, new Number(0.9), '0.9', '0.8',
        NaN, Infinity, -Infinity, -1, 0, undefined, null, {},
    ];
    for (const score of badScores) {
        assert.strictEqual(
            strict.fromRated({ id: 'bad' }, { verdict: 'public', score }, { at: 1000 }),
            null,
            `non-numeric or non-positive score ${String(score)} is rejected`
        );
        assert.strictEqual(strict.snapshot('bad'), null, 'invalid score does not create stream state');
    }
    assert.strictEqual(strict.size(), 0, 'invalid scores leave the source empty');

    assert.strictEqual(strict.fromRated({ id: 'held' }, { verdict: 'public', score: 0.9 }, { at: 1000 }).salience, 0.9);
    for (const score of badScores) {
        assert.strictEqual(
            strict.fromRated({ id: 'held' }, { verdict: 'public', score }, { at: 2000 }),
            null,
            `invalid score ${String(score)} is rejected on an existing stream`
        );
        assert.deepStrictEqual(strict.snapshot('held'), { at: 1000, salience: 0.9 }, 'invalid score does not move existing state');
    }
    assert.strictEqual(strict.fromRated({ id: 'clampLow' }, { verdict: 'public', score: 0.8 }, { at: 1 }).salience, 0.8);
    assert.strictEqual(strict.fromRated({ id: 'clampHigh' }, { verdict: 'public', score: 2 }, { at: 1 }).salience, 1, 'numeric scores above 1 clamp to 1');
    assert.strictEqual(strict.fromRated({ id: 'clampHuge' }, { verdict: 'unlisted', score: 1e9 }, { at: 1 }).salience, 1);

    // minScore must be a finite number too; anything else falls back to the default floor.
    const badFloors = [true, '0.99', [0.99], { valueOf: () => 0.99 }, NaN, Infinity, -Infinity, null, undefined, {}];
    for (const minScore of badFloors) {
        const fallbackFloor = H.createHighlightMomentSource({ minScore, now: () => 5000 });
        assert.strictEqual(
            fallbackFloor.fromRated({ id: 1 }, { verdict: 'public', score: 0.8 }, { at: 1 }).salience,
            0.8,
            `non-numeric minScore ${String(minScore)} falls back to the default floor`
        );
    }

    // at must be a finite number; invalid or missing at falls back to now(), and a non-finite now() answers null.
    const atSource = H.createHighlightMomentSource({ now: () => 5000 });
    for (const at of ['5000', 'bad', true, [1234], NaN, Infinity, -Infinity, null]) {
        assert.strictEqual(
            atSource.fromRated({ id: `at-${String(at)}` }, { verdict: 'public', score: 0.9 }, { at }).at,
            5000,
            `invalid at ${String(at)} falls back to now()`
        );
    }
    assert.strictEqual(atSource.fromRated({ id: 'no-at' }, { verdict: 'public', score: 0.9 }).at, 5000, 'missing at uses now()');
    assert.strictEqual(atSource.fromRated({ id: 'null-opts' }, { verdict: 'public', score: 0.9 }, null).at, 5000, 'null options use now()');
    assert.strictEqual(atSource.fromRated({ id: 'primitive-opts' }, { verdict: 'public', score: 0.9 }, 'opts').at, 5000, 'non-object options use now()');
    assert.strictEqual(atSource.fromRated({ id: 'valid-at' }, { verdict: 'public', score: 0.9 }, { at: 1000 }).at, 1000, 'finite numeric at is kept');
    for (const badNow of [NaN, Infinity, -Infinity, '5000', null, undefined]) {
        const badNowSource = H.createHighlightMomentSource({ now: () => badNow });
        assert.strictEqual(
            badNowSource.fromRated({ id: 1 }, { verdict: 'public', score: 0.9 }, { at: 'bad' }),
            null,
            `non-finite now() result ${String(badNow)} answers null`
        );
        assert.strictEqual(badNowSource.snapshot(1), null, 'non-finite now() does not create state');
        assert.strictEqual(badNowSource.size(), 0);
    }
    const throwingNow = H.createHighlightMomentSource({ now: () => { throw new Error('clock down'); } });
    assert.strictEqual(throwingNow.fromRated({ id: 1 }, { verdict: 'public', score: 0.9 }, { at: 'bad' }), null, 'throwing now() answers null');
    const noClock = H.createHighlightMomentSource({ now: () => NaN });
    assert.strictEqual(noClock.fromRated({ id: 1 }, { verdict: 'public', score: 0.9 }, { at: 1000 }).at, 1000, 'valid at works without a usable now()');

    // Malformed result objects and options never throw.
    assert.strictEqual(source.fromRated(), null);
    assert.strictEqual(source.fromRated({ id: 1 }), null);
    assert.strictEqual(source.fromRated({ id: 1 }, 5), null);
    assert.strictEqual(source.fromRated({ id: 1 }, []), null);
    const throwingRated = new Proxy({}, { get() { throw new Error('rated down'); } });
    assert.strictEqual(source.fromRated({ id: 1 }, throwingRated, { at: 9000 }), null, 'throwing rated getter answers null');
    const throwingStream = { get id() { throw new Error('id down'); } };
    assert.strictEqual(source.fromRated(throwingStream, { verdict: 'public', score: 0.9 }, { at: 9000 }), null, 'throwing stream getter answers null');
    const nullOptsSource = H.createHighlightMomentSource(null);
    assert.ok(nullOptsSource.fromRated({ id: 'x' }, { verdict: 'public', score: 0.9 }, { at: 1 }));

    // Duplicate same-time same-score results, same-time rescores (A→B→A) and older/out-of-order results are
    // ignored; newer timestamps emit.
    const dup = source.fromRated({ id: 7 }, { verdict: 'public', score: strongRated.score }, { at: 1000 });
    assert.strictEqual(dup, null, 'same result at the same time is ignored');
    assert.strictEqual(source.fromRated({ id: 7 }, { verdict: 'public', score: strongRated.score }, { at: 900 }), null, 'an older timestamp is ignored');
    assert.deepStrictEqual(source.snapshot(7), { at: 1000, salience: strongRated.score }, 'ignored results do not move state');
    assert.strictEqual(source.fromRated({ id: 7 }, { verdict: 'public', score: 0.8 }, { at: 1000 }), null, 'a different salience at the same time is ignored');
    assert.deepStrictEqual(source.snapshot(7), { at: 1000, salience: strongRated.score }, 'same-time rescore does not move state');
    const next = source.fromRated({ id: 7 }, { verdict: 'public', score: 0.8 }, { at: 2000 });
    assert.deepStrictEqual([next.salience, next.at], [0.8, 2000], 'the same score at a later moment is a new highlight');

    // At most one moment per stream per timestamp: A→B→A at one timestamp emits only A (later two calls null).
    const moments = H.createHighlightMomentSource({ now: () => 5000 });
    const A = { verdict: 'public', score: 0.6 };
    const B = { verdict: 'public', score: 0.9 };
    const firstA = moments.fromRated({ id: 7 }, A, { at: 1000 });
    assert.deepStrictEqual(firstA, { source: 'highlight', kind: 'salient', salience: 0.6, streamId: 7, at: 1000 });
    assert.strictEqual(moments.fromRated({ id: 7 }, B, { at: 1000 }), null, 'distinct score B at the same timestamp is ignored');
    assert.strictEqual(moments.fromRated({ id: 7 }, A, { at: 1000 }), null, 'A again after B at the same timestamp is ignored');
    assert.deepStrictEqual(moments.snapshot(7), { at: 1000, salience: 0.6 }, 'A→B→A leaves the first accepted moment in state');

    // Adjacent same-timestamp results with the same or a different score are both ignored.
    assert.strictEqual(moments.fromRated({ id: 7 }, A, { at: 1000 }), null, 'adjacent same-time same-score is ignored');
    assert.strictEqual(moments.fromRated({ id: 7 }, B, { at: 1000 }), null, 'adjacent same-time different-score is ignored');
    assert.deepStrictEqual(moments.snapshot(7), { at: 1000, salience: 0.6 });

    // A stale older timestamp is ignored and does not move state.
    assert.strictEqual(moments.fromRated({ id: 7 }, B, { at: 900 }), null, 'an older timestamp is ignored');
    assert.deepStrictEqual(moments.snapshot(7), { at: 1000, salience: 0.6 }, 'stale older result does not move state');

    // Later timestamps are new moments, including the same score as before.
    const laterSame = moments.fromRated({ id: 7 }, A, { at: 2000 });
    assert.deepStrictEqual([laterSame.salience, laterSame.at], [0.6, 2000], 'the same score at a later moment is a new highlight');
    assert.strictEqual(moments.fromRated({ id: 7 }, A, { at: 2000 }), null, 'duplicate at the later timestamp is ignored');
    assert.strictEqual(moments.fromRated({ id: 7 }, B, { at: 2000 }), null, 'rescore at the later timestamp is ignored');
    const laterDifferent = moments.fromRated({ id: 7 }, B, { at: 3000 });
    assert.deepStrictEqual([laterDifferent.salience, laterDifferent.at], [0.9, 3000], 'a later timestamp with a different score emits');
    assert.deepStrictEqual(moments.snapshot(7), { at: 3000, salience: 0.9 });

    // Same timestamp after a later timestamp is ignored, and stale timestamps never move state.
    assert.strictEqual(moments.fromRated({ id: 7 }, A, { at: 2000 }), null, 'earlier accepted timestamp is now stale');
    assert.strictEqual(moments.fromRated({ id: 7 }, A, { at: 3000 }), null, 'same timestamp as the latest accepted result is ignored');
    assert.strictEqual(moments.fromRated({ id: 7 }, { verdict: 'public', score: 0.7 }, { at: 3000 }), null, 'same latest timestamp with another score is ignored');
    assert.deepStrictEqual(moments.snapshot(7), { at: 3000, salience: 0.9 }, 'stale and duplicate results do not move state');

    // Interleaved streams stay independent at the same and at different timestamps.
    const interleaved = H.createHighlightMomentSource({ now: () => 5000 });
    const a1 = interleaved.fromRated({ id: 11 }, { verdict: 'public', score: 0.7 }, { at: 1000 });
    assert.deepStrictEqual([a1.streamId, a1.salience, a1.at], [11, 0.7, 1000]);
    const b1 = interleaved.fromRated({ id: 12 }, { verdict: 'public', score: 0.9 }, { at: 1000 });
    assert.deepStrictEqual([b1.streamId, b1.salience, b1.at], [12, 0.9, 1000], 'another stream at the same timestamp emits independently');
    assert.strictEqual(interleaved.fromRated({ id: 11 }, { verdict: 'public', score: 0.8 }, { at: 1000 }), null, 'stream 11 rescore at its accepted timestamp is ignored');
    assert.strictEqual(interleaved.fromRated({ id: 12 }, { verdict: 'public', score: 0.9 }, { at: 1000 }), null, 'stream 12 duplicate at its accepted timestamp is ignored');
    assert.ok(interleaved.fromRated({ id: 11 }, { verdict: 'public', score: 0.7 }, { at: 1100 }), 'stream 11 advances at a later timestamp');
    assert.strictEqual(interleaved.fromRated({ id: 12 }, { verdict: 'public', score: 0.9 }, { at: 900 }), null, 'stream 12 ignores an older timestamp');
    assert.deepStrictEqual(interleaved.snapshot(12), { at: 1000, salience: 0.9 }, 'stale result on stream 12 does not move its state');
    assert.deepStrictEqual(interleaved.snapshot(11), { at: 1100, salience: 0.7 }, 'stream 11 keeps its own state');
    const b2 = interleaved.fromRated({ id: 12 }, { verdict: 'public', score: 0.5 }, { at: 1200 });
    assert.deepStrictEqual([b2.streamId, b2.salience, b2.at], [12, 0.5, 1200], 'stream 12 advances at its own later timestamp');
    assert.strictEqual(interleaved.fromRated({ id: 11 }, { verdict: 'public', score: 0.7 }, { at: 1100 }), null, 'stream 11 same timestamp remains ignored');
    assert.strictEqual(interleaved.size(), 2);

    // Malformed evidence never throws when scoring; a throwing score function answers null; scoreFn results go
    // through the same strict fromRated validation.
    assert.strictEqual(source.consider(null, strong), null);
    assert.strictEqual(source.consider({ id: 2 }, null, { at: 1 }), null);
    assert.strictEqual(source.consider({}, strong), null);
    const throwing = H.createHighlightMomentSource({ scoreFn: () => { throw new Error('score down'); } });
    assert.strictEqual(throwing.consider({ id: 2 }, strong, { at: 1 }), null);
    assert.strictEqual(throwing.fromRated({ id: 2 }, { verdict: 'public', score: 0.9 }, { at: 1 }).salience, 0.9, 'fromRated still works without scoring');
    const nonFunctionScoreFn = H.createHighlightMomentSource({ scoreFn: 'nope', now: () => 5000 });
    assert.strictEqual(nonFunctionScoreFn.consider({ id: 1 }, strong, { at: 1000 }).salience, strongRated.score, 'non-function scoreFn falls back to clip-score');
    const badScoreFnResults = [
        null, undefined, true, false, 0.9, 'public', [0.9],
        { verdict: 'public', score: true }, { verdict: 'public', score: [0.9] },
        { verdict: 'public', score: ['0.9'] }, { verdict: 'public', score: { valueOf: () => 0.9 } },
        { verdict: 'public', score: '0.9' }, { verdict: 'public', score: NaN }, { verdict: 'public', score: Infinity },
    ];
    for (const rated of badScoreFnResults) {
        const badScorer = H.createHighlightMomentSource({ scoreFn: () => rated, now: () => 5000 });
        assert.strictEqual(badScorer.consider({ id: 1 }, strong, { at: 1000 }), null, `scoreFn result ${String(rated)} is rejected`);
        assert.strictEqual(badScorer.snapshot(1), null, 'invalid scoreFn result does not create state');
        assert.strictEqual(badScorer.size(), 0);
    }
    const goodScoreFn = H.createHighlightMomentSource({ scoreFn: () => ({ verdict: 'public', score: 0.8 }), now: () => 5000 });
    assert.deepStrictEqual(
        goodScoreFn.consider({ id: 3 }, strong, { at: 2000 }),
        { source: 'highlight', kind: 'salient', salience: 0.8, streamId: 3, at: 2000 }
    );
    assert.strictEqual(goodScoreFn.consider({ id: 3 }, strong, { at: 2000 }), null, 'same-time duplicate from scoreFn is ignored');

    // Bounded streams: the oldest is forgotten; ignored same-time rescoring does not refresh LRU order;
    // forget() and clear() release state.
    const tiny = H.createHighlightMomentSource({ maxStreams: 2 });
    tiny.fromRated({ id: 1 }, { verdict: 'public', score: 0.9 }, { at: 1 });
    tiny.fromRated({ id: 2 }, { verdict: 'public', score: 0.9 }, { at: 1 });
    tiny.fromRated({ id: 3 }, { verdict: 'public', score: 0.9 }, { at: 1 });
    assert.strictEqual(tiny.size(), 2);
    assert.strictEqual(tiny.snapshot(1), null);
    assert.ok(tiny.snapshot(2) && tiny.snapshot(3));
    tiny.forget(2);
    assert.strictEqual(tiny.snapshot(2), null);
    tiny.clear();
    assert.strictEqual(tiny.size(), 0);

    const lru = H.createHighlightMomentSource({ maxStreams: 2, now: () => 5000 });
    lru.fromRated({ id: 1 }, { verdict: 'public', score: 0.9 }, { at: 1000 });
    lru.fromRated({ id: 2 }, { verdict: 'public', score: 0.9 }, { at: 1000 });
    assert.strictEqual(lru.fromRated({ id: 1 }, { verdict: 'public', score: 0.8 }, { at: 1000 }), null);
    lru.fromRated({ id: 3 }, { verdict: 'public', score: 0.9 }, { at: 1000 });
    assert.strictEqual(lru.size(), 2);
    assert.strictEqual(lru.snapshot(1), null, 'ignored same-time rescore did not refresh stream 1 in the LRU');
    assert.ok(lru.snapshot(2) && lru.snapshot(3));

    console.log('ai-viewers-highlights: kept auto-clip scores become bounded per-stream per-timestamp highlight/salient moments with salience');
})().catch((e) => { console.error(e); process.exit(1); });
