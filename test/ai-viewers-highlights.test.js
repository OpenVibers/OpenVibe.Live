'use strict';
// AI viewers highlight moment source (plan-ai-viewers-1219 §1): a kept auto-clip score becomes one
// highlight/salient moment with its salience; skipped, weak, invalid, duplicated, out-of-order and malformed
// inputs stay quiet, state is bounded and score failures never throw.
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

    // Duplicate same-time same-score results and older/out-of-order results are ignored; newer/different results emit.
    const dup = source.fromRated({ id: 7 }, { verdict: 'public', score: strongRated.score }, { at: 1000 });
    assert.strictEqual(dup, null, 'same result at the same time is ignored');
    assert.strictEqual(source.fromRated({ id: 7 }, { verdict: 'public', score: strongRated.score }, { at: 900 }), null, 'an older timestamp is ignored');
    assert.strictEqual(source.snapshot(7).at, 1000, 'ignored results do not move state');
    const later = source.fromRated({ id: 7 }, { verdict: 'public', score: 0.8 }, { at: 1000 });
    assert.deepStrictEqual([later.salience, later.at], [0.8, 1000], 'a different salience at the same time is a new score');
    const next = source.fromRated({ id: 7 }, { verdict: 'public', score: 0.8 }, { at: 2000 });
    assert.deepStrictEqual([next.salience, next.at], [0.8, 2000], 'the same score at a later moment is a new highlight');

    // Malformed evidence never throws when scoring; a throwing score function answers null.
    assert.strictEqual(source.consider(null, strong), null);
    assert.strictEqual(source.consider({ id: 2 }, null, { at: 1 }), null);
    const throwing = H.createHighlightMomentSource({ scoreFn: () => { throw new Error('score down'); } });
    assert.strictEqual(throwing.consider({ id: 2 }, strong, { at: 1 }), null);
    assert.strictEqual(throwing.fromRated({ id: 2 }, { verdict: 'public', score: 0.9 }, { at: 1 }).salience, 0.9, 'fromRated still works without scoring');

    // Bounded streams: the oldest is forgotten; forget() and clear() release state.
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

    console.log('ai-viewers-highlights: kept auto-clip scores become bounded highlight/salient moments with salience');
})().catch((e) => { console.error(e); process.exit(1); });
