'use strict';
// What was heard, as caption cues (item 151, C15; server/ai/sound-captions.js): a short list of tags, each from a
// classifier label above its own bar, nothing written by a model. A burst is one cue; background music gives one cue
// where it starts; explosions and gunfire only where they are rare (in a shooter they are the game); the classifier's
// long tail is never captioned.
const assert = require('assert');
const sc = require('../server/ai/sound-captions');
const ev = (start_sec, label, confidence, end_sec) => ({ start_sec, end_sec, label, confidence });

assert.deepStrictEqual(sc.cues([ev(10, 'Laughter', 0.9, 11), ev(12, 'Giggle', 0.8, 13.2), ev(30, 'Laughter', 0.75)]),
    [{ start: 10, end: 13.2, text: '[laughter]' }, { start: 30, end: 31.5, text: '[laughter]' }], 'a burst is one cue; one 17 s later is another');
assert.deepStrictEqual(sc.cues([ev(10, 'Laughter', 0.6), ev(20, 'Applause', 0.69)]), [], 'below the bars, nothing');
assert.deepStrictEqual(sc.cues([ev(5, 'Vehicle', 0.95), ev(6, 'Animal', 0.95), ev(7, 'Glass', 0.95), ev(8, 'Speech', 0.99)]), [], 'the long tail is never captioned');
assert.deepStrictEqual(sc.cues([ev(100, 'Applause', 0.8, 160)]), [{ start: 100, end: 106, text: '[applause]' }], 'a cue lasts at most 6 s');
assert.deepStrictEqual(sc.cues([ev(0, 'Music', 0.7, 300), ev(302, 'Music', 0.7, 400), ev(500, 'Music', 0.4, 600)]),
    [{ start: 0, end: 3, text: '[music]' }, { start: 302, end: 305, text: '[music]' }], 'one cue where music starts, not under every line');

// Explosions: captioned from 0.85, and only where rare in the stream.
const shooter = Array.from({ length: 40 }, (_, i) => ev(i * 90, 'Explosion', 0.9, i * 90 + 1));
assert.deepStrictEqual(sc.cues(shooter, { spanSec: 3600 }), [], '40 explosions an hour are the game');
assert.deepStrictEqual(sc.cues([ev(50, 'Explosion', 0.9, 51), ev(70, 'Gunshot, gunfire', 0.84)], { spanSec: 3600 }),
    [{ start: 50, end: 51.5, text: '[explosion]' }], 'one rare explosion is news; gunfire below 0.85 is not captioned');
assert.deepStrictEqual(sc.cues(null), []);
assert.strictEqual(sc.tagOf('Dog').tag, 'dog barking');

// What a model may hear (evidence): 2026-11-07, a rare misheard "Livestock" in a trading stream became the moment
// "Live chaos: farm noises clash". The long tail never passes; a tag passes above its bar, by its tag; a rare-only tag
// only where it is rare; music is the bed, not a sound.
const heard = sc.evidence([ev(10, 'Livestock, farm animals, working animals', 0.7), ev(12, 'Animal', 0.9), ev(20, 'Chuckle, chortle', 0.8),
    ev(30, 'Laughter', 0.5), ev(40, 'Explosion', 0.9), ev(45, 'Music', 0.9)], { spanSec: 3600 });
assert.deepStrictEqual(heard.map((e) => [e.start_sec, e.label]), [[20, 'laughter'], [40, 'explosion']], 'only tagged sounds above their bar, by tag');
assert.deepStrictEqual(sc.evidence(shooter, { spanSec: 3600 }), [], 'a shooter\'s constant explosions are not evidence');
assert.deepStrictEqual(sc.evidence(null), []);
assert.strictEqual(sc.evidence([ev(5, 'Applause', 0.8)]).length, 1, 'no span given: the events\' own range');
// Recorded-part bounds (Live review): repeats merge only inside their own part — a cue in
// part 1 (or the gap) must not swallow part 2's opening.
const partEvents = [ev(99, 'Laughter', 0.9, 100.5), ev(102, 'Laughter', 0.9, 103.5)];
assert.deepStrictEqual(sc.cues(partEvents), [{ start: 99, end: 103.5, text: '[laughter]' }], 'unbounded: the stream-wide merge it always was');
assert.deepStrictEqual(sc.cues(partEvents, { bounds: [{ start: 0, end: 100 }, { start: 102, end: 200 }] }),
    [{ start: 99, end: 100.5, text: '[laughter]' }, { start: 102, end: 103.5, text: '[laughter]' }], 'bounded: part 2 opens with its own cue');
// The track AI stores (fitToSegments, Live review): an 8.303 s join. A laugh burst's tail drops so its 3.3 s opener
// keeps its cue beside part 2's laugh; part-1 music whose cue would swallow part 2's opening music gives way to it.
const { aiStoredCues, insideSegments } = require('./helpers/ai-sound-cues');
const seam = [{ start: 0, end: 8.303 }, { start: 8.303, end: 15.803 }];
const burst = sc.fitToSegments([ev(3.3, 'Laughter', 0.9, 3.6), ev(4.65, 'Laughter', 0.9, 5), ev(9, 'Laughter', 0.9, 9.5)], seam);
assert.deepStrictEqual(aiStoredCues(burst).map((c) => [c.sound, c.start, c.end]), [['laughter', 3.3, 4.8], ['laughter', 9, 10.5]],
    'both laughs keep a cue; only the 4.65 s tail that bridged the seam drops');
const bed = sc.fitToSegments([ev(5, 'Music', 0.9, 5.4), ev(8.31, 'Music', 0.9, 8.7)], seam);
assert.deepStrictEqual(aiStoredCues(bed).map((c) => [c.sound, c.start, c.end]), [['music', 8.31, 11.31]],
    'part 2 opens with its own music cue: part 1\'s cue (to 8.0) would have swallowed it, and both cannot stay');
assert.ok(insideSegments(aiStoredCues(burst), seam) && insideSegments(aiStoredCues(bed), seam), 'every stored cue inside its part');
console.log('sound captions: all checks passed');
