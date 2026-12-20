'use strict';
// AI viewers stream milestone moments (plan-ai-viewers-1219 §1): going live, a new title and speech resuming
// after a long silence each become one `vision`-compatible milestone event; quiet streams, ordinary speech,
// case/space-only title edits, duplicates, offline streams and malformed input emit nothing and never throw.
const assert = require('assert');
const M = require('../server/ai/viewers/milestones');

(async () => {
    let clock = 1000;
    const tracker = M.createMilestoneTracker({ now: () => clock, silenceMs: 90_000 });

    // Going live: first live snapshot emits once; a repeated live snapshot or an ordinary title observation is quiet.
    assert.strictEqual(await tracker.observe({ id: 7, is_live: 0, title: 'Before' }), null, 'offline observation is quiet');
    clock = 2000;
    let ev = tracker.observe({ id: 7, is_live: 1, title: 'Speedrun night' });
    assert.deepStrictEqual(ev, { source: 'milestone', kind: 'milestone', streamId: 7, at: 2000, text: 'stream went live' });
    assert.deepStrictEqual(tracker.snapshot(7), { live: true, title: 'Speedrun night', lastSpeechAt: null, at: 2000 });
    assert.strictEqual(tracker.observe({ id: 7, is_live: true, title: 'Speedrun night' }), null, 'same live snapshot does not repeat');
    assert.strictEqual(tracker.observe({ id: 7, is_live: 1, title: '  speedrun   NIGHT ' }), null, 'case/space-only title edits are not a new title');
    assert.strictEqual(tracker.observe({ id: 7, is_live: 1, title: '' }), null, 'an empty title is not a new title');
    assert.strictEqual(tracker.snapshot(7).title, 'Speedrun night', 'an empty title keeps the last known title');

    // New title while live emits the public title; going offline is quiet; going live again emits and resets speech.
    clock = 3000;
    ev = tracker.observe({ id: 7, is_live: 1, title: 'Final boss attempt' });
    assert.deepStrictEqual(ev, { source: 'milestone', kind: 'milestone', streamId: 7, at: 3000, text: 'new title: "Final boss attempt"' });
    assert.strictEqual(tracker.observe({ id: 7, is_live: 0, title: 'Final boss attempt' }), null, 'going offline is quiet');
    clock = 4000;
    ev = tracker.observe({ id: 7, is_live: 1, title: 'Final boss attempt' });
    assert.deepStrictEqual([ev.text, ev.at], ['stream went live', 4000], 'going live again is a new milestone');
    assert.strictEqual(tracker.snapshot(7).lastSpeechAt, null, 'a new live session starts with no speech clock');

    // Speech: first speech is quiet; normal cadence is quiet; a gap of at least 90 s emits once.
    assert.strictEqual(tracker.speech(7, 5000), null, 'first speech is the baseline');
    assert.strictEqual(tracker.speech(7, 12000), null, 'ordinary speech is quiet');
    assert.strictEqual(tracker.speech(7, 70000), null, 'a 58 s gap is not a long silence');
    ev = tracker.speech(7, 165000);
    assert.deepStrictEqual(ev, { source: 'milestone', kind: 'milestone', streamId: 7, at: 165000, text: 'speaking again after 1m 35s of silence' });
    assert.strictEqual(tracker.speech(7, 166000), null, 'speech right after resuming is quiet');
    assert.strictEqual(tracker.speech(7, 165000), null, 'a duplicate timestamp is ignored');
    assert.strictEqual(tracker.speech(7, 10000), null, 'an older out-of-order timestamp is ignored');
    assert.strictEqual(tracker.snapshot(7).lastSpeechAt, 166000, 'ignored timestamps do not rewind the clock');
    ev = tracker.speech({ id: 7 }, 166000 + 120000);
    assert.strictEqual(ev.text, 'speaking again after 2m of silence', 'object stream references work too');
    assert.strictEqual(tracker.speech(7, 166000 + 120000 + 30_000), null, 'exactly the 30 s mark is below the 90 s default');
    ev = tracker.speech(7, 166000 + 120000 + 30_000 + 90_000);
    assert.strictEqual(ev.text, 'speaking again after 1m 30s of silence');

    // Offline speech never emits or moves the clock.
    tracker.observe({ id: 8, is_live: 0, title: 'Offline' });
    assert.strictEqual(tracker.speech(8, 10_000), null);
    assert.strictEqual(tracker.snapshot(8).lastSpeechAt, null);

    // Independent streams; offline title changes are stored but not announced; custom threshold and gap formatting.
    assert.strictEqual(tracker.observe({ id: 8, is_live: 0, title: 'Changed offline' }), null);
    assert.strictEqual(tracker.snapshot(8).title, 'Changed offline');
    const fast = M.createMilestoneTracker({ now: () => 500, silenceMs: 30_000 });
    fast.observe({ id: 2, is_live: 1, title: 'A' });
    assert.strictEqual(fast.speech(2, 100_000), null);
    ev = fast.speech(2, 130_000);
    assert.deepStrictEqual([ev.at, ev.text], [130_000, 'speaking again after 30s of silence']);
    assert.strictEqual(fast.speech(2, 130_000 + 29_999), null, 'one millisecond short does not count');
    assert.strictEqual(fast.speech(2, 130_000 + 29_999 + 60_000).text, 'speaking again after 1m of silence');

    // Malformed input never throws; missing stream/speech state stays quiet.
    assert.strictEqual(tracker.observe(null), null);
    assert.strictEqual(tracker.observe({}), null);
    assert.strictEqual(tracker.observe({ id: 9, is_live: 1, title: null }).text, 'stream went live');
    assert.strictEqual(tracker.speech(null, 1), null);
    assert.strictEqual(tracker.speech(999, 1), null, 'speech for an unobserved stream is quiet');
    assert.strictEqual(tracker.speech(7, 'nope'), null);
    assert.strictEqual(M.formatGap(1), '1s');
    assert.strictEqual(M.formatGap(59_600), '1m');
    assert.strictEqual(M.formatGap(61_000), '1m 1s');

    // Bounded streams: the oldest is forgotten; forget and clear release state.
    const tiny = M.createMilestoneTracker({ maxStreams: 2 });
    tiny.observe({ id: 1, is_live: 1, title: 'One' });
    tiny.observe({ id: 2, is_live: 1, title: 'Two' });
    tiny.observe({ id: 3, is_live: 1, title: 'Three' });
    assert.strictEqual(tiny.size(), 2);
    assert.strictEqual(tiny.snapshot(1), null, 'oldest stream forgotten');
    assert.ok(tiny.snapshot(2) && tiny.snapshot(3));
    tiny.forget(2);
    assert.strictEqual(tiny.snapshot(2), null);
    tiny.clear();
    assert.strictEqual(tiny.size(), 0);

    console.log('ai-viewers-milestones: going live, new title and long-silence-ending events are bounded and quiet otherwise');
})().catch((e) => { console.error(e); process.exit(1); });
