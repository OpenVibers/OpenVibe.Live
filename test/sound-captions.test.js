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

// fit-bounded-before-after-and-shrink (review of 05582e96, C2): only a start inside the cue's window counts.
// A closer silence 1.4 s early (outside the 1 s allowance) used to hide the one 5.6 s later, and the cue was dropped.
const busy = [{ start: 4.88, end: 10.35 }, { start: 12.88, end: 17.74 }, { start: 21.41, end: 22.91 }];
assert.deepStrictEqual(sc.fitToSpeech([{ start: 12.44, end: 15.61, text: '[laughter]' }], busy, 120), [{ start: 18.09, end: 19.59, text: '[laughter]' }],
    'a closer gap outside the window never hides the one inside it');
// A silence that holds the cue starting exactly 1 s early is inside the window (it used to fall off by a rounding hair).
assert.deepStrictEqual(sc.fitToSpeech([{ start: 2.93, end: 5.05, text: '[applause]' }], [{ start: 3.78, end: 7.94 }], 120), [{ start: 1.93, end: 3.43, text: '[applause]' }],
    'the earlier gap at the edge of the 1 s allowance keeps the cue, shrunk to fit it');
// Full length 7.35 s late, or 1.5 s right on the sound: the closer one wins.
assert.deepStrictEqual(sc.fitToSpeech([{ start: 2, end: 7, text: '[cheering]' }], [{ start: 4.5, end: 9 }], 120), [{ start: 2, end: 3.5, text: '[cheering]' }],
    'a cue shrinks rather than move seconds away from its sound');
// Equally close: the full length stays.
assert.deepStrictEqual(sc.fitToSpeech([{ start: 3.5, end: 6.5, text: '[music]' }], [{ start: 4.2, end: 6 }], 120), [{ start: 6.35, end: 9.35, text: '[music]' }],
    'a tie keeps the cue\'s length');
// Every fitted cue, over many cases: inside its window, off padded speech, inside the video, in order.
let seed = 11;
const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
let placed = 0;
for (let t = 0; t < 3000; t++) {
    const lines = [];
    let x = rnd() * 3;
    for (let i = 0; i < 5; i++) { const a = x + rnd() * 4; const b = a + 0.5 + rnd() * 5; lines.push({ start: a, end: b }); x = b; }
    const total = 20 + rnd() * 20;
    const input = [0, 1, 2].map(() => { const a = rnd() * total; return { start: a, end: a + rnd() * 7, text: '[laughter]' }; });
    const out = sc.fitToSpeech(input, lines, total);
    const byStart = input.slice().sort((a, b) => a.start - b.start);
    let prevEnd = -Infinity;
    for (const c of out) {
        const src = byStart.find((i) => c.start >= i.start - 1.006 && c.start <= i.start + 8.006);
        assert.ok(src, `cue ${c.start} is within 1 s before / 8 s after a heard sound`);
        assert.ok(c.end - c.start >= 1.48 && c.end <= total + 1e-9, `cue ${c.start}-${c.end} is at least 1.5 s and inside the ${total} s video`);
        assert.ok(lines.every((l) => c.end <= l.start - 0.34 || c.start >= l.end + 0.34), `cue ${c.start}-${c.end} stays off speech`);
        assert.ok(c.start >= prevEnd, 'fitted cues never overlap');
        prevEnd = c.end;
        placed++;
    }
}
assert.ok(placed > 500, 'the sweep placed real cues');

// A recording joined from parts: a cue never moves across a join, early or late.
const joinSpeech = [{ start: 45, end: 49.9 }, { start: 53, end: 56 }];
assert.deepStrictEqual(sc.fitToSpeech([{ start: 48, end: 49.5, text: '[laughter]' }], joinSpeech, 90, { parts: [{ start: 0, end: 50 }, { start: 50, end: 90 }] }), [],
    'no silence left in its part: dropped, not moved over the next part');
assert.deepStrictEqual(sc.fitToSpeech([{ start: 48, end: 49.5, text: '[laughter]' }], joinSpeech, 90), [{ start: 50.25, end: 51.75, text: '[laughter]' }],
    'one continuous video: it may wait for the next silence');
assert.deepStrictEqual(sc.fitToSpeech([{ start: 50.5, end: 52, text: '[applause]' }], [{ start: 51, end: 60 }], 90, { parts: [{ start: 0, end: 50 }, { start: 50, end: 90 }] }), [],
    'not moved back into the part before');
assert.deepStrictEqual(sc.fitToSpeech([{ start: 95, end: 96, text: '[applause]' }], [], 120, { parts: [{ start: 0, end: 50 }, { start: 50, end: 90 }] }), [],
    'a cue in no part is not placed');

// A long stream: thousands of sounds between twenty thousand lines are fitted in well under a second (the request runs
// on the event loop, any signed-out caller can ask for a public VOD's), and each cue lands where a fit over every line
// would put it (the reference below looks at all the lines for every cue, as the first version did).
{
    const { gapStart, speechSpans } = require('../server/ai/descriptions');
    const reference = (list, lines, total) => {
        const spans = speechSpans(lines.slice().sort((a, b) => a.start - b.start));
        const out = [];
        let lastEnd = 0;
        for (const c of list.slice().sort((a, b) => a.start - b.start)) {
            const want = Math.min(6, Math.max(1.5, c.end - c.start));
            let best = null;
            for (const len of want > 1.5 ? [want, 1.5] : [1.5]) {
                const start = gapStart(c.start, len, spans, total, lastEnd + (out.length ? 0.1 : 0), { earliest: c.start - 1, latest: c.start + 8 });
                if (start != null && (!best || Math.abs(start - c.start) < Math.abs(best.start - c.start))) best = { start, len };
            }
            if (!best) continue;
            out.push({ start: Math.round(best.start * 100) / 100, end: Math.min(Math.round((best.start + best.len) * 100) / 100, total), text: c.text });
            lastEnd = out[out.length - 1].end;
        }
        return out;
    };
    const lines = [];
    let t = 0;
    for (let i = 0; i < 19999; i++) { lines.push({ start: t, end: t + 2 }); t += 5; }
    const many = [];
    for (let i = 0; i < 4000; i++) many.push({ start: (i / 4000) * t, end: (i / 4000) * t + 1.5, text: '[laughter]' });
    const began = process.hrtime.bigint();
    const out = sc.fitToSpeech(many, lines, t + 10);
    const ms = Number(process.hrtime.bigint() - began) / 1e6;
    assert.strictEqual(out.length, 4000);
    assert.ok(ms < 400, `fitted 4000 cues over 19999 lines in ${Math.round(ms)} ms`);
    assert.deepStrictEqual(out.slice(0, 300), reference(many.slice(0, 300), lines.filter((l) => l.start < 300 * t / 4000 + 30), t + 10), 'the long stream fits as over every line');
    seed = 29;
    for (let n = 0; n < 2000; n++) {
        const ls = [];
        let x = rnd() * 2;
        for (let i = 0; i < 12; i++) { const a = x + rnd() * 3; const b = a + 0.2 + rnd() * 4; ls.push({ start: a, end: b }); x = b - rnd() * 0.6; }
        const total = 30 + rnd() * 30;
        const input = [0, 1, 2, 3, 4].map(() => { const a = rnd() * total; return { start: a, end: a + rnd() * 7, text: '[laughter]' }; });
        assert.deepStrictEqual(sc.fitToSpeech(input, ls, total), reference(input, ls, total), `case ${n}: the same as over every line`);
    }
}
console.log('sound captions: all checks passed');
