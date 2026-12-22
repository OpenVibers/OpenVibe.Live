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
// Fitted into the silences between speech (AI-MEDIA-01), the way audio descriptions are: a sound never covers a line.
const speech = [{ start: 0, end: 4 }, { start: 8, end: 12 }, { start: 20, end: 60 }];
const clear = (list) => list.every((c) => speech.every((s) => c.end <= s.start || c.start >= s.end));
const fitted = sc.fitToSpeech([{ start: 2, end: 3.5, text: '[applause]' }, { start: 9, end: 12, text: '[laughter]' }], speech, 120);
assert.deepStrictEqual(fitted, [{ start: 4.35, end: 5.85, text: '[applause]' }, { start: 12.35, end: 15.35, text: '[laughter]' }],
    'a sound during speech moves to the next silence and keeps its length');
assert.ok(clear(fitted), 'no fitted cue covers speech');
assert.deepStrictEqual(sc.fitToSpeech([{ start: 5, end: 7, text: '[music]' }], speech, 120), [{ start: 5, end: 7, text: '[music]' }],
    'a sound already in a silence stays where it is');
assert.deepStrictEqual(sc.fitToSpeech([{ start: 17, end: 23, text: '[cheering]' }], speech, 120), [{ start: 17, end: 18.5, text: '[cheering]' }],
    'a long sound shrinks to fit the silence it starts in');
assert.deepStrictEqual(sc.fitToSpeech([{ start: 30, end: 32, text: '[laughter]' }], speech, 120), [],
    'with no silence within 8 s the sound is dropped; the speech captions carry that moment');
assert.deepStrictEqual(sc.fitToSpeech([{ start: 40, end: 42, text: '[laughter]' }, { start: 40, end: 43, text: '[applause]' }], [], 0),
    [{ start: 40, end: 42, text: '[laughter]' }, { start: 42.1, end: 45.1, text: '[applause]' }], 'no speech: cues stay, never overlapping');
assert.deepStrictEqual(sc.fitToSpeech([{ start: 61, end: 64, text: '[applause]' }], speech, 61), [], 'a cue never runs past the video');
assert.deepStrictEqual(sc.fitToSpeech(null, speech, 60), []);
console.log('sound captions: all checks passed');
