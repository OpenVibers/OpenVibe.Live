'use strict';
/**
 * The VOD source revision (MediaHub #692 contract): a hash over Media's content revision
 * for the primary file and every joined part, plus the presented timeline and part
 * mapping. Stable for the same presented source; moves on any content replacement --
 * including at the same path -- and on timeline/part changes; no stamp at all without
 * complete proof. Title, visibility and counters never move it.
 */
const assert = require('assert');
const { sourceRevisionOf } = require('../server/media-proxy/source-revision');

const base = () => ({
    id: 6025, title: 'BIRD DRAMA', visibility: 'public', view_count: 10,
    updated_at: '2026-10-26T21:30:00.000Z',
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
const stamps = () => new Map([
    [6025, { updated_at: '2026-10-26T21:30:00.000Z', file_path: 'vod_6025.mp4' }],
    [6026, { updated_at: '2026-10-26T21:31:00.000Z', file_path: 'vod_6026.mp4' }],
]);

const rev = sourceRevisionOf(base(), stamps());
assert.match(rev, /^[0-9a-f]{64}$/, 'a sha256 hex revision');
assert.strictEqual(sourceRevisionOf(base(), stamps()), rev, 'stable across reads of the same presented source');
assert.strictEqual(sourceRevisionOf(JSON.parse(JSON.stringify(base())), stamps()), rev, 'stable across copies');

const same = (mutate, label) => {
    const v = base();
    mutate(v);
    assert.strictEqual(sourceRevisionOf(v, stamps()), rev, label);
};
const changed = (mutate, label, mutateStamps) => {
    const v = base();
    const st = stamps();
    mutate(v);
    if (mutateStamps) mutateStamps(st);
    assert.notStrictEqual(sourceRevisionOf(v, st), rev, label);
};

// Irrelevant to what captions say or when they land: the revision must not move.
same((v) => { v.title = 'A new title'; }, 'a title edit keeps the revision');
same((v) => { v.visibility = 'private'; }, 'a visibility flip keeps the revision (access is checked separately)');
same((v) => { v.view_count = 999; }, 'a view-count change keeps the revision');
same((v) => { v.recording.parts.reverse(); }, 'part list order alone keeps the revision (sorted by start)');

// Content replacements -- the primary file and every joined part -- move it, even at the
// same path, because the binding is Media's content revision, not the URL.
changed((v) => { v.updated_at = '2026-10-26T22:00:00.000Z'; }, 'primary replacement at the same path moves the revision (row revision bound)',
    (st) => st.set(6025, { updated_at: '2026-10-26T22:00:00.000Z', file_path: 'vod_6025.mp4' }));
changed(() => {}, 'a joined-part replacement moves the revision',
    (st) => st.set(6026, { updated_at: '2026-10-26T22:05:00.000Z', file_path: 'vod_6026.mp4' }));
changed(() => {}, 'a joined-part file change moves the revision',
    (st) => st.set(6026, { updated_at: '2026-10-26T21:31:00.000Z', file_path: 'vod_6026-v2.mp4' }));

// Timeline and mapping changes move it too.
changed((v) => { v.duration_seconds += 1; }, 'a duration change moves the revision');
changed((v) => { v.stream_started_at = '2026-10-26 20:53:40'; }, 'a stream-start change moves the revision');
changed((v) => { v.recording.parts[1].stream_offset_sec = 710; }, 'a joined-part offset change moves the revision');
changed((v) => { v.recording.parts[1].gap_before_sec = 4; }, 'a gap change moves the revision');
changed((v) => { v.recording.parts.pop(); }, 'dropping a part moves the revision');
changed((v) => { v.recording.id = 'med_REC2'; }, 'a re-join (new recording row) moves the revision');
changed((v) => { v.stream_offset_sec = 29; }, 'this part\'s stream offset moves the revision');

// No complete proof, no stamp.
const noStamp = (label, v, st) => assert.strictEqual(sourceRevisionOf(v, st || stamps()), null, label);
noStamp('no VOD, no revision', null);
noStamp('no id, no revision', {});
noStamp('missing primary row revision: no stamp', { ...base(), updated_at: undefined });
noStamp('missing timeline base: no stamp', { ...base(), stream_started_at: undefined });
noStamp('missing duration: no stamp', { ...base(), duration_seconds: undefined });
noStamp('missing file identity: no stamp', { ...base(), file_path: undefined, file_url: undefined });
noStamp('a joined part without its Media stamp: no stamp', base(), new Map([[6025, stamps().get(6025)]]));
noStamp('a part stamp without a row revision: no stamp', base(), new Map([...stamps(), [6026, { file_path: 'vod_6026.mp4' }]]));
noStamp('a part stamp without a file: no stamp', base(), new Map([...stamps(), [6026, { updated_at: '2026-10-26T21:31:00.000Z' }]]));
noStamp('a recording with no parts: no stamp', { ...base(), recording: { id: 'med_REC', vod_id: 6025, joined: true, duration_seconds: 1899, start_sec: 0, parts: [] } });
assert.match(sourceRevisionOf({ id: 7, updated_at: '2026-01-01T00:00:00Z', duration_seconds: 10, stream_started_at: '2026-01-01 00:00:00', file_path: 'v.mp4' }), /^[0-9a-f]{64}$/, 'a complete bare VOD still stamps');

console.log('source-revision: bound to Media content revisions, omitted without complete proof');
