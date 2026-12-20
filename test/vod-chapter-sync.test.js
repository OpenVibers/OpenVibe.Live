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
const { inVodTime, playbackDuration } = require('../server/media-proxy/vod-time');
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

    // Standalone exact Media bound (Live review): an 8.3 s part whose duration_seconds rounds
    // down to 8 keeps its playable tail — chapter clocks and sound cues alike.
    const tailVod = { id: 6100, stream_id: 2795, duration_seconds: 8, duration_ms: 8300 };
    const tail = await inVodTime(tailVod, [
        { start_sec: 100, end: 100.4, title: 'opens' },
        { start_sec: 108.2, end: 109, title: 'tail chapter' },
        { start_sec: 108.3, title: 'exact end' },
    ], 'start_sec', { round: false, mapping: { part: { at: 100, end: null, stream_id: 2795 } } });
    assert.deepStrictEqual(tail.map((r) => [r.title, r.start_sec, r.end]), [
        ['opens', 0, 0.4], ['tail chapter', 8.2, 8.3],
    ], 'standalone: the exact duration_ms bound keeps the playable tail, half-open at the end');
    assert.strictEqual(playbackDuration(tailVod), 8.3, 'standalone playback duration is the exact Media length');

    console.log('vod chapter sync: joined and per-part clocks agree across the join');
})().catch((e) => { console.error(e); process.exit(1); });
