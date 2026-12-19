'use strict';
/**
 * The VOD source revision (MediaHub #692 contract): a hash over Media's issued
 * content_revision for the primary file and every joined part, plus the presented
 * timeline and part mapping. Stable for the same presented source; moves on any content
 * replacement -- including at the same path -- and on timeline/part changes; no stamp at
 * all without complete proof. Title, visibility and counters never move it.
 */
const assert = require('assert');
const { sourceRevisionOf, clipPlanOf, clipSourceRevisionOf } = require('../server/media-proxy/source-revision');

const A = 'a'.repeat(64);
const B = 'b'.repeat(64);
const base = () => ({
    id: 6025, title: 'BIRD DRAMA', visibility: 'public', view_count: 10,
    content_revision: A,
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
    [6025, { content_revision: A }],
    [6026, { content_revision: B }],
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
same((v) => { v.file_path = 'renamed.mp4'; }, 'a same-bytes rename keeps the revision (bytes facts bind, not the name)');

// Content replacements -- the primary file and every joined part -- move it, even at the
// same path, because the binding is Media's issued revision over the recorded bytes.
changed((v) => { v.content_revision = 'c'.repeat(64); }, 'primary replacement at the same path moves the revision',
    (st) => st.set(6025, { content_revision: 'c'.repeat(64) }));
changed(() => {}, 'a joined-part replacement moves the revision',
    (st) => st.set(6026, { content_revision: 'd'.repeat(64) }));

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
noStamp('missing primary content_revision: no stamp', { ...base(), content_revision: undefined });
noStamp('malformed primary content_revision: no stamp', { ...base(), content_revision: 'v1-abc' });
noStamp('missing timeline base: no stamp', { ...base(), stream_started_at: undefined });
noStamp('unknown duration: no stamp', { ...base(), duration_seconds: undefined });
noStamp('zero duration: no stamp', { ...base(), duration_seconds: 0 });
noStamp('a joined part without its fresh stamp: no stamp', base(), new Map([[6025, stamps().get(6025)]]));
noStamp('a part stamp that is not a Media revision: no stamp', base(), new Map([...stamps(), [6026, { content_revision: '2026-10-26' }]]));
noStamp('a part with unknown stream offset: no stamp', { ...base(), recording: { ...base().recording, parts: [base().recording.parts[0], { ...base().recording.parts[1], stream_offset_sec: null }] } });
noStamp('a part with invalid geometry: no stamp', { ...base(), recording: { ...base().recording, parts: [base().recording.parts[0], { ...base().recording.parts[1], start_sec: -1 }] } });
noStamp('a recording with no parts: no stamp', { ...base(), recording: { id: 'med_REC', vod_id: 6025, joined: true, duration_seconds: 1899, start_sec: 0, parts: [] } });
// Timeline fields validate before coercion (13:30): a missing/blank/boolean part start is
// unknown, never a real zero; a malformed timestamp never reaches the hash.
noStamp('a joined part with a missing start_sec: no stamp (never hashes as zero)', { ...base(), recording: { ...base().recording, parts: [base().recording.parts[0], { ...base().recording.parts[1], start_sec: null }] } });
noStamp('a joined part with a blank start_sec: no stamp', { ...base(), recording: { ...base().recording, parts: [base().recording.parts[0], { ...base().recording.parts[1], start_sec: '' }] } });
noStamp('a joined part with a boolean start_sec: no stamp', { ...base(), recording: { ...base().recording, parts: [base().recording.parts[0], { ...base().recording.parts[1], start_sec: true }] } });
noStamp('a recording with a missing start_sec: no stamp', { ...base(), recording: { ...base().recording, start_sec: null } });
noStamp('a malformed stream_started_at: no stamp', { ...base(), stream_started_at: 'banana' });
noStamp('an impossible stream_started_at (month 13, hour 99): no stamp', { ...base(), stream_started_at: '2026-13-40 99:99:99' });
noStamp('a malformed stream_ended_at: no stamp', { ...base(), stream_ended_at: 'whenever' });
noStamp('a blank stream offset on the presented part: no stamp', { ...base(), stream_offset_sec: '' });
same((v) => { v.stream_started_at = '2026-10-26T20:53:39.000Z'; }, 'the same start instant in ISO form keeps the revision (canonical instant)');
// Against the corrected Media producer (#693): an unverified copy carries no
// content_revision (null), so the joined source stamps nothing until it verifies.
noStamp('a part whose Media revision is null (unverified copy): no stamp', base(), new Map([...stamps(), [6026, { content_revision: null }]]));
noStamp('a primary whose Media revision is null (unverified copy): no stamp', { ...base(), content_revision: null });
assert.match(sourceRevisionOf({ id: 7, content_revision: A, duration_seconds: 10, stream_started_at: '2026-01-01 00:00:00' }), /^[0-9a-f]{64}$/, 'a complete bare VOD still stamps');

// The clip snapshot stamp (#692 clip gating): clip id + exact presented window + the
// verified clip object bound to the source recording's verified revision. The VOD
// stamp alone proves nothing about a clip's window or bytes, and no complete proof
// means no stamp.
{
    const { clipObjectBinding } = require('../server/media-proxy/source-revision');
    const clip = { id: 201, vod_id: 6025, start_time: 100, end_time: 130, duration_seconds: 30, visibility: 'public', title: 'A clip' };
    const bind = { id: 'med_' + '0'.repeat(26), content_hash: 'd'.repeat(64) };
    const stamp = clipSourceRevisionOf(clip, bind, rev);
    assert.match(stamp, /^[0-9a-f]{64}$/, 'a clip stamp is a sha256 hex');
    assert.strictEqual(clipSourceRevisionOf({ ...clip }, bind, rev), stamp, 'stable for the same presented clip');
    assert.notStrictEqual(clipSourceRevisionOf({ ...clip, id: 202 }, bind, rev), stamp, 'a different clip id moves the stamp');
    assert.notStrictEqual(clipSourceRevisionOf({ ...clip, vod_id: 6026 }, bind, rev), stamp, 're-pointing at another source moves the stamp');
    assert.notStrictEqual(clipSourceRevisionOf({ ...clip, start_time: 101 }, bind, rev), stamp, 'a re-trim (start) moves the stamp');
    assert.notStrictEqual(clipSourceRevisionOf({ ...clip, end_time: 131 }, bind, rev), stamp, 'a re-trim (end) moves the stamp');
    assert.notStrictEqual(clipSourceRevisionOf(clip, { ...bind, content_hash: 'e'.repeat(64) }, rev), stamp, 'a same-window clip replacement (new content hash) moves the stamp');
    assert.notStrictEqual(clipSourceRevisionOf(clip, { ...bind, id: 'med_' + '1'.repeat(26) }, rev), stamp, 'a different clip object moves the stamp');
    assert.notStrictEqual(clipSourceRevisionOf(clip, bind, 'c'.repeat(64)), stamp, 'a replaced source (new source revision) moves the stamp');
    assert.strictEqual(clipSourceRevisionOf({ ...clip, title: 'Renamed', visibility: 'private', view_count: 99 }, bind, rev), stamp, 'title/visibility/counters never move the clip stamp');
    assert.strictEqual(clipSourceRevisionOf({ ...clip, start_time: '100', end_time: '130' }, bind, rev), stamp, 'numeric-string window values hash as their numbers');
    const noClipStamp = (label, c, b, st) => assert.strictEqual(clipSourceRevisionOf(c, b === undefined ? bind : b, st === undefined ? rev : st), null, label);
    noClipStamp('no clip, no stamp', null);
    noClipStamp('no clip id: no stamp', { ...clip, id: undefined });
    noClipStamp('detached clip (vod_id null): no stamp', { ...clip, vod_id: null });
    noClipStamp('windowless clip (start null): no stamp', { ...clip, start_time: null });
    noClipStamp('blank start is unknown, never zero: no stamp', { ...clip, start_time: '' });
    noClipStamp('boolean start is unknown: no stamp', { ...clip, start_time: true });
    noClipStamp('inverted window: no stamp', { ...clip, start_time: 130, end_time: 100 });
    noClipStamp('empty window: no stamp', { ...clip, start_time: 100, end_time: 100 });
    noClipStamp('negative start: no stamp', { ...clip, start_time: -1 });
    noClipStamp('unbound clip object (unverified/missing): no stamp', clip, null);
    noClipStamp('missing source stamp: no stamp', clip, bind, null);
    noClipStamp('malformed source stamp: no stamp', clip, bind, 'v1-abc');
    assert.strictEqual(clipPlanOf({ ...clip, start_time: null }, bind), null, 'the plan itself is null without a window');
    assert.strictEqual(clipPlanOf(clip, null), null, 'the plan itself is null without the verified object');
    assert.match(clipPlanOf(clip, bind), /^\{/, 'a complete clip has a plan');
    // The object binding itself: only a readiness-verified hash binds.
    const verifiedObj = { id: bind.id, content_hash: 'D'.repeat(64), readiness: { bytes_verified: true, hash_verified: true } };
    assert.deepStrictEqual(clipObjectBinding(verifiedObj), bind, 'a readiness-verified hash binds (case normalized)');
    assert.strictEqual(clipObjectBinding({ ...verifiedObj, readiness: { bytes_verified: true, hash_verified: false } }), null, 'an unverified hash does not bind');
    assert.strictEqual(clipObjectBinding({ ...verifiedObj, readiness: { bytes_verified: false, hash_verified: true } }), null, 'unverified bytes do not bind');
    assert.strictEqual(clipObjectBinding({ ...verifiedObj, id: 'med_short' }), null, 'a malformed object id does not bind');
    assert.strictEqual(clipObjectBinding(null), null, 'no object, no binding');
}

console.log('source-revision: bound to Media-issued content revisions, omitted without complete proof; clip stamp binds id + exact window + source revision');
