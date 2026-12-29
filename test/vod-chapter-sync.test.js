'use strict';
/**
 * S2 acceptance proof: one stream moment, every clock. A stream recorded in two parts (the second
 * after a 60 s gap nobody recorded) must give the SAME moment on the joined recording and on the
 * part VOD that holds it — the Media chapter list is synchronized across VODs/parts end to end:
 *
 *   stream 660 (part 2's first frame) = joined 600 = part-2 VOD 0
 *   stream 1200                       = joined 1140 = part-2 VOD 540
 *   stream 600 (part 1's exact end) and 630 (the gap) are in no VOD: dropped everywhere, never
 *   drawn over the next part; stream 1560 (the exact end) is outside the half-open last part.
 *
 * Pure mapping test (the mapping is injected, so no database): `node test/vod-chapter-sync.test.js`
 */
const assert = require('assert');
const { inVodTime, playbackDuration, vodSegments, spansInVodTime, streamBounds, playableEnd } = require('../server/media-proxy/vod-time');
const soundCaptions = require('../server/ai/sound-captions');
const { aiStoredCues, insideSegments } = require('./helpers/ai-sound-cues');
const recordings = require('../server/streaming/recordings');

(async () => {
    const parts = [
        { vod_id: 6025, start_sec: 0, duration_sec: 600, gap_before_sec: 0, stream_offset_sec: 0 },
        { vod_id: 6026, start_sec: 600, duration_sec: 900, gap_before_sec: 60, stream_offset_sec: 660 },
    ];
    const joinedVod = {
        id: 6025, stream_id: 2795, duration_seconds: 1500,
        recording: { vod_id: 6025, hls_url: 'https://media.test/joined.m3u8', parts: [
            { vod_id: 6025, start_ms: 0, duration_ms: 600000, stream_offset_ms: 0 },
            { vod_id: 6026, start_ms: 600000, duration_ms: 900000, stream_offset_ms: 660000 },
        ] },
    };
    const part2Vod = { id: 6026, stream_id: 2795, duration_seconds: 900 };
    const chapters = [
        { start_sec: 60, end: 120, title: 'intro' },
        { start_sec: 600, end: 660, title: 'exact part end' },
        { start_sec: 630, end: 660, title: 'in the gap' },
        { start_sec: 660, end: 720, title: 'part 2 opens' },
        { start_sec: 1200, end: 1260, title: 'mid part 2' },
        { start_sec: 1560, title: 'exact stream end' },
    ];

    const joined = await inVodTime(joinedVod, chapters, 'start_sec', { mapping: { parts } });
    assert.deepStrictEqual(joined.map((r) => [r.title, r.start_sec, r.end]), [
        ['intro', 60, 120],
        ['part 2 opens', 600, 660],
        ['mid part 2', 1140, 1200],
    ], 'joined recording time: gaps removed, boundary and gap moments dropped');

    const perPart = await inVodTime(part2Vod, chapters, 'start_sec', { mapping: { part: { at: 660, end: 1560, stream_id: 2795 } } });
    assert.deepStrictEqual(perPart.map((r) => [r.title, r.start_sec, r.end]), [
        ['part 2 opens', 0, 60],
        ['mid part 2', 540, 600],
    ], 'part-2 VOD time: only its own moments, from its first frame');

    // The sync itself: joined time = part time + the part's start in the joined recording, for every
    // chapter both clocks kept; and stream time converts there and back through the same parts.
    const joinedByTitle = new Map(joined.map((r) => [r.title, r]));
    for (const r of perPart) {
        assert.strictEqual(joinedByTitle.get(r.title).start_sec, r.start_sec + 600, `${r.title}: joined = part + 600`);
        assert.strictEqual(recordings.toRecordingTime(parts, r.start_sec + 660), joinedByTitle.get(r.title).start_sec, `${r.title}: stream -> recording agrees`);
        assert.strictEqual(recordings.toStreamTime(parts, joinedByTitle.get(r.title).start_sec), r.start_sec + 660, `${r.title}: recording -> stream agrees`);
    }
    assert.strictEqual(recordings.toRecordingTime(parts, 630), null, 'a gap moment is in no clock');
    assert.strictEqual(recordings.toRecordingTime(parts, 600), 600, 'part 1 keeps its last instant (closed end there)');
    // No gap: exact stream boundary belongs to the new part, even with
    // fractional Media offsets. Raw timestamps are used before rounding.
    const fractional = [
        { start_sec: 0, duration_sec: 8.303, stream_offset_sec: 0.1 },
        { start_sec: 8.303, duration_sec: 7.5, stream_offset_sec: 8.403 },
    ];
    const mapped = await inVodTime(joinedVod, [
        { t: 8.402, end: 8.405, name: 'straddles join' },
        { t: 8.403, end: 8.803, name: 'opens new part' },
        { t: 15.902, end: 16, name: 'clamped final cue' },
        { t: 15.903, name: 'exact final end' },
    ], 't', { round: false, mapping: { parts: fractional } });
    assert.deepStrictEqual(mapped.map((r) => [r.t, r.end, r.name]), [
        [8.302, 8.303, 'straddles join'],
        [8.303, 8.703, 'opens new part'],
        [15.802, 15.803, 'clamped final cue'],
    ]);

    // Standalone exact Media bound (Live review): Media's VOD detail has whole seconds only
    // (duration_seconds 8 for an 8.3 s part) and NO top-level duration_ms; the exact length is
    // recording.this_part.duration_ms. Chapters and sounds keep the playable tail, EOF exclusive.
    const tailVod = { id: 6100, stream_id: 2795, duration_seconds: 8, recording: {
        id: 'med_R', vod_id: 6099, parts: [{ vod_id: 6099, start_ms: 0, duration_ms: 5000 }, { vod_id: 6100, start_ms: 5000, duration_ms: 8300 }],
        this_part: { seq: 2, vod_id: 6100, start_ms: 5000, duration_ms: 8300 },
    } };
    const tailPart = { part: { at: 100, end: null, stream_id: 2795 } };
    const tail = await inVodTime(tailVod, [
        { start_sec: 100, end: 100.4, title: 'opens' },
        { start_sec: 108.2, end: 109, title: 'tail chapter' },
        { start_sec: 108.3, title: 'exact end' },
    ], 'start_sec', { round: false, mapping: tailPart });
    assert.deepStrictEqual(tail.map((r) => [r.title, r.start_sec, r.end]), [
        ['opens', 0, 0.4], ['tail chapter', 8.2, 8.3],
    ], 'standalone: this_part.duration_ms bounds the part, half-open at the end');
    assert.strictEqual(playbackDuration(tailVod), 8.3, 'standalone playback duration is the exact Media length');
    assert.deepStrictEqual(vodSegments(tailVod, tailPart), [{ start: 0, end: 8.3, stream: 100 }], 'one verified segment');
    assert.deepStrictEqual(streamBounds(tailVod, tailPart), [{ start: 100, end: 108.3 }]);
    // A closed history row shorter than the file still wins (the verified part bound is the shorter).
    assert.deepStrictEqual(vodSegments(tailVod, { part: { at: 100, end: 108, stream_id: 2795 } }), [{ start: 0, end: 8, stream: 100 }]);
    // The fitted sounds' end bound and the speech they fit around use the same exact length: a
    // line running past the file is speech to 8.3 s, and no fitted cue may end before or after it.
    assert.strictEqual(playableEnd(tailVod, tailPart), 8.3, 'playable end is the exact Media length, not the rounded 8 s');
    assert.strictEqual(playableEnd(joinedVod, { parts }), 1500, 'the joined recording\'s first VOD ends with the recording, not its own part');
    assert.deepStrictEqual(spansInVodTime(tailVod, [{ start: 107, end: 110 }], tailPart), [{ start: 7, end: 8.3 }], 'speech clipped at the exact end');
    assert.strictEqual(spansInVodTime({ id: 6102, stream_id: 2795 }, [{ start: 107, end: 110 }], tailPart), null, 'no bound at all: unknown speech');
    // No exact length anywhere: whole seconds, as before.
    assert.deepStrictEqual(vodSegments({ id: 6101, stream_id: 2795, duration_seconds: 8 }, tailPart), [{ start: 0, end: 8, stream: 100 }]);

    // Speech spans map BOTH endpoints and are cut at every cut (Live review): a line from the
    // gap into part 2 is speech at part 2's opening, on the joined and the part clock alike.
    const line = [{ start: 650, end: 665 }, { start: 590, end: 605 }];
    assert.deepStrictEqual(spansInVodTime(joinedVod, line, { parts }), [{ start: 590, end: 600 }, { start: 600, end: 605 }]);
    assert.deepStrictEqual(spansInVodTime(part2Vod, line, { part: { at: 660, end: 1560, stream_id: 2795 } }), [{ start: 0, end: 5 }]);

    // What OpenVibe.AI stores never clamps (test/helpers/ai-sound-cues.js): Live must hand it only
    // events whose cues stay inside their own segment.
    // Standalone 8.3 s part: an event 0.1 s before EOF would be stored to 9.7 s.
    const tailEvents = [
        { start_sec: 1, end_sec: 1.4, label: 'Applause', confidence: 0.9 },
        { start_sec: 8.2, end_sec: 8.25, label: 'Laughter', confidence: 0.9 },
    ];
    assert.ok(!insideSegments(aiStoredCues(tailEvents), [{ start: 0, end: 8.3 }]), 'unfitted, AI pads the tail event past the end of the file');
    const fittedTail = soundCaptions.fitToSegments(tailEvents, vodSegments(tailVod, tailPart));
    assert.deepStrictEqual(fittedTail.map((e) => [e.start_sec, e.end_sec, e.label]), [[1, 1.4, 'Applause']], 'only the event that cannot fit drops');
    assert.ok(insideSegments(aiStoredCues(fittedTail), [{ start: 0, end: 8.3 }]), 'every stored cue inside the 8.3 s file');
    // Joined seam (fractional join at 8.303): the part-1 tail would merge across the cut, and
    // part 2's opening at 8.303 would round to 8.30, in part 1. Part 2 keeps its opening.
    const seam = [{ start: 0, end: 8.303 }, { start: 8.303, end: 15.803 }];
    const seamEvents = [
        { start_sec: 2, end_sec: 2.5, label: 'Applause', confidence: 0.9 },
        { start_sec: 7.5, end_sec: 8.303, label: 'Laughter', confidence: 0.9 },
        { start_sec: 8.303, end_sec: 9, label: 'Laughter', confidence: 0.9 },
        { start_sec: 15, end_sec: 15.5, label: 'Music', confidence: 0.9 },
    ];
    assert.ok(!insideSegments(aiStoredCues(seamEvents), seam), 'unfitted, AI merges across the seam');
    const fittedSeam = soundCaptions.fitToSegments(seamEvents, seam);
    assert.deepStrictEqual(fittedSeam.map((e) => [e.start_sec, e.end_sec, e.label]), [[2, 2.5, 'Applause'], [8.31, 9, 'Laughter']],
        'the part-1 tail drops, part 2 opens on the 0.01 s grid inside part 2, the music past EOF drops');
    assert.ok(insideSegments(aiStoredCues(fittedSeam), seam), 'no stored cue crosses the cut or the end');

    console.log('vod chapter sync: joined and per-part clocks agree across the join');
})().catch((e) => { console.error(e); process.exit(1); });
