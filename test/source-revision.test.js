'use strict';
/**
 * The VOD source revision (MediaHub #692 contract): a hash over the presented timeline,
 * file identity and joined-part mapping. Stable for the same presented source; changes on
 * any mutation a generated caption track depends on; ignores title/visibility/counters.
 */
const assert = require('assert');
const { sourceRevisionOf } = require('../server/media-proxy/source-revision');

const base = () => ({
    id: 6025, title: 'BIRD DRAMA', visibility: 'public', view_count: 10,
    duration_seconds: 1221, part_duration_seconds: 1221,
    stream_started_at: '2026-10-26 20:53:39', stream_ended_at: '2026-10-26 21:26:00',
    stream_offset_sec: 28, file_path: 'vod_6025.mp4', file_url: 'https://openvibe.media/v/6025',
    recording: {
        id: 'med_REC', vod_id: 6025, joined: true, duration_seconds: 1899, start_sec: 0,
        parts: [
            { vod_id: 6025, start_sec: 0, duration_sec: 678, stream_offset_sec: 28, gap_before_sec: 0 },
            { vod_id: 6026, start_sec: 678, duration_sec: 1221, stream_offset_sec: 709, gap_before_sec: 3 },
        ],
    },
});

const rev = sourceRevisionOf(base());
assert.match(rev, /^[0-9a-f]{64}$/, 'a sha256 hex revision');
assert.strictEqual(sourceRevisionOf(base()), rev, 'stable across reads of the same presented source');
assert.strictEqual(sourceRevisionOf(JSON.parse(JSON.stringify(base()))), rev, 'stable across copies');

const same = (mutate, label) => {
    const v = base();
    mutate(v);
    assert.strictEqual(sourceRevisionOf(v), rev, label);
};
const changed = (mutate, label) => {
    const v = base();
    mutate(v);
    assert.notStrictEqual(sourceRevisionOf(v), rev, label);
};

// Irrelevant to what captions say or when they land: the revision must not move.
same((v) => { v.title = 'A new title'; }, 'a title edit keeps the revision');
same((v) => { v.visibility = 'private'; }, 'a visibility flip keeps the revision (access is checked separately)');
same((v) => { v.view_count = 999; }, 'a view-count change keeps the revision');
same((v) => { v.recording.parts.reverse(); }, 'part list order alone keeps the revision (sorted by start)');

// Everything a caption generated from this snapshot depends on must move it.
changed((v) => { v.duration_seconds += 1; }, 'a duration change moves the revision');
changed((v) => { v.stream_started_at = '2026-10-26 20:53:40'; }, 'a stream-start change moves the revision');
changed((v) => { v.file_path = 'vod_6025-remux.mp4'; }, 'a file replacement moves the revision');
changed((v) => { v.recording.parts[1].stream_offset_sec = 710; }, 'a joined-part offset change moves the revision');
changed((v) => { v.recording.parts[1].gap_before_sec = 4; }, 'a gap change moves the revision');
changed((v) => { v.recording.parts.pop(); }, 'dropping a part moves the revision');
changed((v) => { v.recording.id = 'med_REC2'; }, 'a re-join (new recording row) moves the revision');
changed((v) => { v.stream_offset_sec = 29; }, 'this part\'s stream offset moves the revision');

assert.strictEqual(sourceRevisionOf(null), null, 'no VOD, no revision');
assert.strictEqual(sourceRevisionOf({}), null, 'no id, no revision');
assert.match(sourceRevisionOf({ id: 7 }), /^[0-9a-f]{64}$/, 'a bare VOD still hashes its (empty) timeline');

console.log('source-revision: stable across reads, moves only on timeline/parts/file changes');
