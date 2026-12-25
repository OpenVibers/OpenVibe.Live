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
 *   - a part with nothing to play (no verified end, or playable: false) stays on the bar as its own stretch, and a
 *     seek aimed there goes on to the next part that can be played;
 *   - the playing part is found again by its VOD id when a poll rebuilds the parts;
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

// ── A part with nothing to play stays on the bar (stream 3413, 2026-12-17: after the recording rolled to part 2 at
//    4,125.3 s, part 1 was reported with end: null and src: null, and dropped off the bar, which then began at 4,125.3 s) ──
const lost = { at: 2.4, end: null, playable: false, vodId: 7074 };
const rolled = T.model({ parts: [lost], recordingStart: 4125.3, recorded: 600, liveEdge: 4730.7 });
assert.strictEqual(rolled.start, 2.4, 'the bar begins where the first part did');
assert.strictEqual(rolled.total, 4730.7 - 2.4);
assert.deepStrictEqual(rolled.parts, [], 'nothing before the recording can be played');
assert.deepStrictEqual(rolled.all.map((p) => p.at), [2.4], 'but the part is still on the bar');
assert.strictEqual(rolled.unavailable.length, 1);
nearTo(rolled.unavailable[0].from, 0);
nearTo(rolled.unavailable[0].to, (4125.3 - 2.4) / (4730.7 - 2.4), 1e-9, 'the stretch with nothing to play ends where the recording starts');
// A seek aimed there goes to the start of the recording part: the next thing that can be played.
same(rolled.resolve(1000), { part: -1, local: 0, toLive: false, pending: false, behind: 4730.7 - 4125.3, partRef: null }, 'a part with nothing to play');
// A part without a verified end is one with nothing to play, whatever the player says.
assert.strictEqual(T.model({ parts: [{ at: 10, end: null }], recordingStart: 50, recorded: 10, liveEdge: 60 }).parts.length, 0);
// A part the player cannot play (no URL for this viewer), though its end is known.
const noUrl = T.model({ parts: [{ at: 10, end: 40, playable: false }], recordingStart: 50, recorded: 10, liveEdge: 60 });
assert.strictEqual(noUrl.parts.length, 0);
nearTo(noUrl.unavailable[0].from, 0);
nearTo(noUrl.unavailable[0].to, (50 - 10) / 50);

// With parts that can be played on both sides of it: the stretch is that part's own, and a seek aimed there goes on
// to the start of the next part that can be played.
const hole = T.model({ parts: [{ at: 10, end: 60, vodId: 1 }, { at: 100, end: 200, vodId: 2, playable: false }, { at: 240, end: 300, vodId: 3 }], recordingStart: 340, recorded: 100, liveEdge: 440 });
assert.deepStrictEqual(hole.parts.map((p) => p.at), [10, 240]);
assert.strictEqual(hole.unavailable.length, 1);
nearTo(hole.unavailable[0].from, (100 - 10) / 430);
nearTo(hole.unavailable[0].to, (240 - 10) / 430);
for (const t of [100, 150, 239.9]) same(hole.resolve(t), { part: 1, local: 0, toLive: false, pending: false, behind: 440 - 240, partRef: hole.parts[1].ref }, 'aimed at ' + t);
same(hole.resolve(99), { part: 0, local: 49.5, toLive: false, pending: false, behind: 440 - 59.5, partRef: hole.parts[0].ref }, 'the gap before it still plays the part before it to its end');
same(hole.resolve(240), { part: 1, local: 0, toLive: false, pending: false, behind: 440 - 240, partRef: hole.parts[1].ref }, 'the next part itself');
// Two parts with nothing to play in a row: one stretch each, up to the next part's start; the last one up to the recording's.
const twoHoles = T.model({ parts: [{ at: 10, end: null }, { at: 60, end: null }, { at: 120, end: 150 }], recordingStart: 200, recorded: 50, liveEdge: 250 });
assert.deepStrictEqual(twoHoles.unavailable.map((u) => [Math.round(u.from * 240), Math.round(u.to * 240)]), [[0, 50], [50, 110]], 'the bar is 240 s long and starts at 10 s');
same(twoHoles.resolve(170), { part: 0, local: 29.5, toLive: false, pending: false, behind: 100.5, partRef: twoHoles.parts[0].ref }, 'the gap after the last part plays it to its end');
// A click further right never lands further back, here either.
for (const m of [rolled, noUrl, hole, twoHoles]) {
    let prev = -Infinity;
    for (let i = 0; i <= 1000; i++) {
        const r = m.resolve(m.streamSec(i / 1000));
        const t = r.toLive ? m.live : m.at(r.part, r.local);
        assert.ok(t >= prev - 1e-9, 'a click at ' + (i / 10) + '% landed before the one before it');
        prev = t;
    }
}

// ── One part by two names: a poll rebuilds the parts, and the one playing is then an older object ──
const named = T.model({ parts: [{ vodId: 6025, at: 28, end: 706 }, { vodId: 6026, at: 709, end: 1200 }], recordingStart: 1205, recorded: 880, liveEdge: 2100 });
const older = { vodId: 6025, at: 28, end: 706 };
assert.strictEqual(named.at(older, 20), 48, 'the paused frame is still 48 s into the stream');
assert.strictEqual(named.at({ vodId: 6026, at: 709, end: 1200 }, 20), 729);
assert.strictEqual(T.samePart(older, named.parts[0].ref), true);
assert.strictEqual(T.samePart(older, named.parts[1].ref), false);
assert.strictEqual(T.samePart(null, null), true, 'no part on either side: the recording part');
assert.strictEqual(T.samePart(null, older), false);
assert.strictEqual(T.samePart({ at: 28 }, { at: 28 }), false, 'without a VOD id only the object itself is the part');
// A part that has become one with nothing to play still says where its picture is.
assert.strictEqual(T.model({ parts: [{ vodId: 6025, at: 28, end: null, playable: false }], recordingStart: 709, recorded: 100, liveEdge: 900 }).at(older, 20), 48);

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

// ── The display edge (#1623; the 12-20 phone note, L6): where the bar ends. It is the raw edge plus an offset: between
// re-anchors it moves exactly as the raw edge does, a re-anchor's correction is taken up by the offset and given back at
// EDGE_SLEW s per second, an offset beyond EDGE_RESET is adopted at once. Decisions read the raw edge.
{
    const key = '3:3413';
    const T0 = 1e12;                                          // the page's clock at the first read (ms)
    const running = (base, at, t) => base + Math.max(0, (t - at) / 1000);   // stream-player's _dvrLiveEdge
    const close = (a, b, what) => assert.ok(Math.abs(a - b) < 1e-6, what + ': ' + a + ' vs ' + b);

    // 1. A clock that stands still (dvr-seek-chrome.test.js freezes it: serverNowAt = Infinity) keeps the bar still,
    //    however much real time passes. The wall-clock tracker added the real time anyway: the bar outgrew the stream.
    {
        const edge = T.edgeTracker();
        for (let s = 0; s <= 120; s++) {
            const r = edge(600, { key, server: true, now: Infinity, t: T0 + s * 1000 });
            assert.strictEqual(r.smooth, 600, 'a frozen clock does not grow the bar (read ' + s + ')');
            assert.strictEqual(r.raw, 600);
        }
    }

    // 2. Elapsed growth: a read a second, a poll every 20 s whose answer agrees with the running clock, for ten minutes.
    //    The bar's end is the raw edge at every read: no growth is lost, so nothing builds up into a false reset.
    {
        const edge = T.edgeTracker();
        let base = 600; let at = T0;
        for (let s = 0; s <= 600; s++) {
            const t = T0 + s * 1000;
            if (s > 0 && s % 20 === 0) { base = running(base, at, t); at = t; }
            const raw = running(base, at, t);
            close(edge(raw, { key, server: true, now: at, t }).smooth, raw, 'growth passes through (second ' + s + ')');
        }
    }

    // 3. Positive and negative corrections, each on its own: the poll that brings one does not move the bar; then the bar
    //    moves 1 ± EDGE_SLEW s a second (never backward, never a jump) until it meets the raw edge, and stays on it.
    for (const corr of [25, -25, 8, -8]) {
        const edge = T.edgeTracker();
        let base = 600; let at = T0; let prev = null;
        const meets = 10 + Math.abs(corr) / T.EDGE_SLEW;
        for (let s = 0; s <= 900; s++) {
            const t = T0 + s * 1000;
            if (s === 10) { base = running(base, at, t) + corr; at = t; }        // the correcting poll
            else if (s > 10 && s % 20 === 10) { base = running(base, at, t); at = t; }   // later polls agree
            const raw = running(base, at, t);
            const r = edge(raw, { key, server: true, now: at, t });
            assert.strictEqual(r.raw, raw, 'the raw edge is never smoothed');
            if (prev != null) {
                const step = r.smooth - prev;
                assert.ok(step >= 1 - T.EDGE_SLEW - 1e-9 && step <= 1 + T.EDGE_SLEW + 1e-9, `correction ${corr}: a second moves the bar ${step} s (second ${s})`);
            }
            if (s === 10) close(r.smooth, raw - corr + Math.sign(corr) * T.EDGE_SLEW, `correction ${corr}: the poll itself does not move the bar`);
            if (s >= 10 && s < meets - 1) assert.ok(Math.abs(r.smooth - raw) > 0.04, `correction ${corr}: still being given back (second ${s})`);
            if (s >= meets + 1) close(r.smooth, raw, `correction ${corr}: the bar is back on the raw edge (second ${s})`);
            prev = r.smooth;
        }
    }

    // 4. The review's paused thumb (45.45% → 13.64%) and a recording that went backward: half an hour of 20-second polls
    //    that each disagree by up to 3 s. A paused moment's place on the bar only ever drifts as slowly as the bar grows,
    //    and the bar never resets, because the offset stays small.
    {
        const edge = T.edgeTracker();
        const jitter = [3, -2, 1, -3, 2, 0, -1, 3, -3, 2];
        let base = 600; let at = T0; let prevFrac = null; let maxOff = 0;
        for (let s = 0; s <= 1800; s++) {
            const t = T0 + s * 1000;
            if (s > 0 && s % 20 === 0) { base = running(base, at, t) + jitter[(s / 20) % jitter.length]; at = t; }
            const raw = running(base, at, t);
            const r = edge(raw, { key, server: true, now: at, t });
            maxOff = Math.max(maxOff, Math.abs(r.smooth - raw));
            const frac = T.model({ parts: [], recordingStart: 0, recorded: 600, liveEdge: raw, displayEdge: r.smooth }).fraction(300);
            if (prevFrac != null) assert.ok(frac <= prevFrac + 1e-12 && prevFrac - frac < 0.003, `the paused thumb steps ${(prevFrac - frac) * 100}% (second ${s})`);
            prevFrac = frac;
        }
        assert.ok(maxOff < 10, 'the offset stays small: ' + maxOff);
    }

    // 5. A genuine reset: a correction beyond EDGE_RESET (a restarted clock, another recording's) is adopted at once, either way.
    for (const jump of [300, -300, T.EDGE_RESET + 1]) {
        const edge = T.edgeTracker();
        edge(600, { key, server: true, now: T0, t: T0 });
        const r = edge(600 + 5 + jump, { key, server: true, now: T0 + 5000, t: T0 + 5000 });
        assert.strictEqual(r.smooth, 600 + 5 + jump, `a ${jump} s discontinuity is adopted`);
    }

    // 6. Re-anchors that are not polls follow the same rule: the first server clock after the uptime's is given in, not
    //    snapped; another part key carries the bar; a key with a far clock is a reset. (A new session drops the tracker:
    //    destroyDVR, player-dvr-parts.test.js.)
    {
        const edge = T.edgeTracker();
        assert.strictEqual(edge(100, { key: 'k', server: false, now: 0, t: T0 }).smooth, 100);
        assert.strictEqual(edge(100.25, { key: 'k', server: false, now: 0, t: T0 + 250 }).smooth, 100.25, 'the uptime\'s clock passes through');
        const adopted = edge(90, { key: 'k', server: true, now: T0 + 500, t: T0 + 500 });
        assert.strictEqual(adopted.raw, 90);
        close(adopted.smooth, 100.5 - 0.25 * T.EDGE_SLEW, 'the first server clock is given in, not snapped');
        const carried = edge(90.25, { key: 'k2', server: true, now: T0 + 500, t: T0 + 750 });
        close(carried.smooth, adopted.smooth + 0.25 - 0.25 * T.EDGE_SLEW, 'another part key carries the bar by its growth');
        assert.strictEqual(edge(5, { key: 'k3', server: true, now: T0 + 1000, t: T0 + 1000 }).smooth, 5, 'a far clock under a new key is a reset');
        assert.deepStrictEqual(edge(null, { key: 'k3', t: T0 + 2000 }), { raw: 5, smooth: 5 }, 'no reading: the last edge stands');
    }

    // 7. One ruler: preview (fraction) and commit (streamSec) are inverses on the display total; decisions read raw.
    const m = T.model({ parts: [], recordingStart: 0, recorded: 600, liveEdge: 605, displayEdge: 601 });
    assert.strictEqual(m.live, 605, 'model live edge is the raw one');
    assert.strictEqual(m.streamSec(1), 601, 'seek mapping rides the display total (the one ruler)');
    assert.strictEqual(m.fraction(300), 300 / 601);
    assert.strictEqual(m.streamSec(m.fraction(300)), 300, 'previewed second == committed second');
    assert.strictEqual(m.resolve(605).toLive, true, 'go-live classification reads the raw edge (gap 5s <= slack)');
    assert.strictEqual(m.gap, 5);
    assert.strictEqual(T.model({ parts: [], recordingStart: 0, recorded: 600, liveEdge: 700, displayEdge: 550 }).total, 600, 'the bar never ends before the newest playable moment');
}

console.log('dvr time: the bar shows what can be watched, a part with nothing to play stays on it, the part not in the recording is not landable, a seek lands where it was aimed — all checks passed');
