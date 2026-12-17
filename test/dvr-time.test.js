'use strict';
/**
 * The DVR bar's time model (public/js/dvr-time.js): stream time and the bar, and where a seek aimed at a point of the
 * bar really goes. The rules it has to keep (owner, 2026-12-17, on his own stream 3413: "it force jumps me back way
 * earlier in the stream, and the seek bar does not properly represent how far we can watch forward"):
 *
 *   - the bar shows what can really be watched: from the earliest moment there is anything for to the live edge;
 *   - the part the recording does not have yet is not landable: a seek aimed there goes to the newest playable moment,
 *     or back to live when the recording is within a few seconds of live;
 *   - a seek aimed inside the recording lands where it was aimed (the last half second of a part is its end);
 *   - an earlier part is played at its own time, never past its end;
 *   - the numbers agree: a moment, its place on the bar and how far behind live it is are one calculation.
 *
 *   node test/dvr-time.test.js
 */
const assert = require('assert');
const path = require('path');
const T = require(path.join(__dirname, '..', 'public', 'js', 'dvr-time.js'));

const nearTo = (a, b, eps = 1e-9, what = '') => assert.ok(Math.abs(a - b) <= eps, (what ? what + ': ' : '') + a + ' is not ' + b + ' (within ' + eps + ')');
/** A resolved seek: every number within a millionth, everything else equal. */
const same = (r, want, what = '') => {
    for (const k of Object.keys(want)) {
        if (typeof want[k] === 'number') nearTo(r[k], want[k], 1e-6, what ? what + ' ' + k : k);
        else assert.strictEqual(r[k], want[k], what ? what + ' ' + k : k);
    }
};

assert.strictEqual(T.LIVE_SLACK, 6, 'a recording within 6 s of live is live for the viewer');
assert.strictEqual(T.END_MARGIN, 0.5, 'the newest playable moment is half a second before a part\'s end');

// ── Stream 3413 (2026-12-17, 09:08 UTC): one recording part from 2.4 s, its DVR playlist held 443.58 s, the stream was
//    1,990 s old. The bar ran to the live edge, but 78% of it was not in the recording. ──
const owner = T.model({ parts: [], recordingStart: 2.4, recorded: 443.58, liveEdge: 1990 });
nearTo(owner.start, 2.4, 1e-9, 'the earliest moment there is anything for');
nearTo(owner.total, 1987.6, 1e-9, 'the bar ends at the live edge');
nearTo(owner.dvrEnd, 445.98, 1e-9, 'the newest moment the recording has');
assert.strictEqual(owner.live, 1990);
nearTo(owner.gap, 1544.02);
nearTo(owner.pending, 443.58 / 1987.6);
assert.ok(owner.pending > 0.223 && owner.pending < 0.224, 'the part that cannot be watched begins at 22.3% of the bar');

// ── The bar shows what can really be watched ──
// Two earlier parts and a recording: it starts at the first part, not at the recording.
const parts = [{ at: 28, end: 706 }, { at: 709, end: 1200 }];
const two = T.model({ parts, recordingStart: 1205, recorded: 880, liveEdge: 2100 });
assert.strictEqual(two.start, 28);
assert.strictEqual(two.total, 2100 - 28);
assert.strictEqual(two.dvrEnd, 2085);
// The bar never ends before the newest playable moment (a clock that is behind the recording).
const behind = T.model({ parts, recordingStart: 1205, recorded: 880, liveEdge: 2000 });
assert.strictEqual(behind.live, 2085);
assert.strictEqual(behind.total, 2085 - 28);
assert.strictEqual(behind.gap, 0);
// Parts in any order, and things that are not parts.
const messy = T.model({ parts: [parts[1], parts[0], { at: 800, end: 790 }, { at: NaN, end: 5 }, { at: null, end: 5 }, null], recordingStart: 1205, recorded: 880, liveEdge: 2100 });
assert.deepStrictEqual(messy.parts.map((p) => p.at), [28, 709]);
assert.strictEqual(messy.start, 28);
// A recording that starts before any earlier part: the earliest moment is the recording's own start.
assert.strictEqual(T.model({ parts: [{ at: 500, end: 600 }], recordingStart: 100, recorded: 900, liveEdge: 1000 }).start, 100);
// Nothing known: an empty bar, nothing to land in.
const empty = T.model();
assert.strictEqual(empty.start, 0);
assert.strictEqual(empty.live, 0);
assert.strictEqual(empty.total, 1e-6);
same(empty.resolve(5), { part: -1, local: 0, toLive: true, pending: true, behind: 0, partRef: null }, 'nothing known');

// ── The part the recording does not have yet is not landable ──
// The owner's click at 96% of the bar (stream 1,910.5 s): the newest playable moment, 443.08 s into the recording.
const aim = owner.streamSec(0.96);
nearTo(aim, 2.4 + 0.96 * 1987.6);
same(owner.resolve(aim), { part: -1, local: 443.08, toLive: false, pending: true, behind: 1544.52, partRef: null }, 'the owner\'s click');
assert.strictEqual(owner.resolve(owner.dvrEnd).pending, true, 'the recording\'s end itself is not in it');
assert.strictEqual(owner.resolve(owner.dvrEnd - 0.01).pending, false);
nearTo(owner.resolve(owner.dvrEnd - 0.2).local, 443.08, 1e-9, 'the last half second of the recording is its end');
// The recording keeps up (its playlist ends 1.6 s before live): a seek past its end goes back to live.
const keeping = T.model({ parts: [], recordingStart: 2.4, recorded: 1986, liveEdge: 1990 });
same(keeping.resolve(1989), { part: -1, local: 1985.5, toLive: true, pending: true, behind: 0, partRef: null }, 'keeping up');
// Six seconds is the line: 6 s → live, a hair more → the newest playable moment.
assert.strictEqual(T.model({ parts: [], recordingStart: 0, recorded: 100, liveEdge: 106 }).resolve(105).toLive, true);
assert.strictEqual(T.model({ parts: [], recordingStart: 0, recorded: 100, liveEdge: 106.01 }).resolve(105).toLive, false);
assert.strictEqual(T.model({ parts: [], recordingStart: 0, recorded: 100, liveEdge: 106.01 }).resolve(105).local, 99.5);
// A recording that has nothing yet: its start is the newest playable moment.
assert.strictEqual(T.model({ parts: [], recordingStart: 10, recorded: 0, liveEdge: 500 }).resolve(300).local, 0);

// ── A seek inside the recording lands where it was aimed ──
for (const f of [0, 0.02, 0.1, 0.15, 0.2, 0.2231]) {
    const t = owner.streamSec(f);
    const r = owner.resolve(t);
    assert.strictEqual(r.pending, false, f + ' is inside the recording');
    assert.strictEqual(r.part, -1);
    const landed = owner.at(r.part, r.local);
    if (t <= owner.dvrEnd - T.END_MARGIN) nearTo(landed, t);
    else assert.ok(landed < t && t - landed <= T.END_MARGIN, 'the last half second lands at the newest playable moment');
}

// ── Earlier parts: played at their own time, never past their end ──
const p0 = two.parts[0].ref;
const p1 = two.parts[1].ref;
assert.strictEqual(p0, parts[0], 'a part is answered by the object it came in as');
assert.strictEqual(p1, parts[1]);
const at = (t) => {
    const r = two.resolve(t);
    return { part: r.part, local: r.local, ref: r.partRef === p0 ? 'p0' : r.partRef === p1 ? 'p1' : null, pending: r.pending, toLive: r.toLive };
};
same(at(28), { part: 0, local: 0, ref: 'p0', pending: false, toLive: false }, 'a part\'s start');
same(at(100), { part: 0, local: 72, ref: 'p0', pending: false, toLive: false }, 'inside a part');
same(at(706), { part: 0, local: 677.5, ref: 'p0', pending: false, toLive: false }, 'the end of a part is half a second before it');
same(at(707.5), { part: 0, local: 677.5, ref: 'p0', pending: false, toLive: false }, 'the gap between parts plays the part before to its end');
same(at(709), { part: 1, local: 0, ref: 'p1', pending: false, toLive: false }, 'the next part');
same(at(1200), { part: 1, local: 490.5, ref: 'p1', pending: false, toLive: false }, 'its end');
same(at(1300), { part: -1, local: 95, ref: null, pending: false, toLive: false }, 'the recording');
same(at(2000), { part: -1, local: 795, ref: null, pending: false, toLive: false }, 'the recording, later');
same(at(2100), { part: -1, local: 879.5, ref: null, pending: true, toLive: false }, 'past the recording\'s end');

// ── The numbers agree: a moment, its place on the bar, how far behind live ──
nearTo(owner.fraction(owner.start), 0);
nearTo(owner.fraction(owner.live), 1);
assert.strictEqual(owner.fraction(owner.start - 50), 0, 'clamped below the bar');
assert.strictEqual(owner.fraction(owner.live + 50), 1, 'clamped above the bar');
assert.strictEqual(owner.streamSec(-1), owner.start);
assert.strictEqual(owner.streamSec(2), owner.live);
for (const t of [2.4, 100, 445.98, 1000, 1990]) nearTo(owner.streamSec(owner.fraction(t)), t);
// Where the owner's click really goes: 445.48 s into the stream, 22.3% of the bar, 1,544.52 s behind live.
const landed = owner.resolve(owner.streamSec(0.96));
const where = owner.at(landed.part, landed.local);
nearTo(where, 445.48);
nearTo(owner.fraction(where), 0.2229, 1e-4);
nearTo(owner.live - where, 1544.52);
nearTo(landed.behind, owner.live - where);
// An earlier part's own time, and the recording's.
assert.strictEqual(two.at(0, 72), 100);
assert.strictEqual(two.at(1, 0), 709);
assert.strictEqual(two.at(-1, 95), 1300);
assert.strictEqual(two.at(7, 0), 1205, 'a part that is not there is the recording part');
assert.strictEqual(two.at(parts[1], 0), 709, 'a part can be named by the object it came in as');
assert.strictEqual(two.at(null, 95), 1300);
assert.strictEqual(messy.at(parts[0], 0), 28, 'whatever order the parts came in');
assert.strictEqual(messy.at(parts[1], 0), 709);

// ── A click further right never lands further back ──
for (const m of [owner, keeping, two, behind]) {
    let prev = -Infinity;
    for (let i = 0; i <= 1000; i++) {
        const r = m.resolve(m.streamSec(i / 1000));
        const t = r.toLive ? m.live : m.at(r.part, r.local);
        assert.ok(t >= prev - 1e-9, 'a click at ' + (i / 10) + '% landed before the one before it');
        prev = t;
    }
}

// ── A playlist's own numbers (durations from stream 3413's first and last segments) ──
const text = ['#EXTM3U', '#EXT-X-VERSION:7', '#EXT-X-TARGETDURATION:10', '#EXT-X-MEDIA-SEQUENCE:0', '#EXT-X-PLAYLIST-TYPE:EVENT',
    '#EXT-X-INDEPENDENT-SEGMENTS', '#EXT-X-MAP:URI="dvr/init.mp4"', '#EXTINF:6.000,', 'dvr/1000-2000.m4s', '#EXTINF:6.007,',
    'dvr/3000-4000.m4s', '#EXTINF:6.326,', 'dvr/7000-8000.m4s', '#EXTINF:7.000,', 'dvr/9000-1000.m4s',
    '#EXTINF:2.004,', 'dvr/11000-12000.m4s', ''].join('\n');
const pl = T.playlist(text);
nearTo(pl.total, 27.337);
assert.strictEqual(pl.segments, 5);
assert.strictEqual(pl.ended, false, 'a recording in progress has no end list');
assert.strictEqual(T.playlist(text + '#EXT-X-ENDLIST\n').ended, true);
assert.deepStrictEqual(T.playlist(''), { total: 0, segments: 0, ended: false });
assert.deepStrictEqual(T.playlist('#EXTINF:abc,\nx.m4s\n#EXTINF:,\ny.m4s\n#EXTINF:-2,\nz.m4s\n'), { total: 0, segments: 0, ended: false });

console.log('dvr time: the bar shows what can be watched, the part not in the recording is not landable, a seek lands where it was aimed — all checks passed');
