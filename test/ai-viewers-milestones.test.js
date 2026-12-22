'use strict';
// AI viewers stream milestone moments (plan-ai-viewers-1219 §1): going live, a new title and speech resuming
// after a long silence each become one `vision`-compatible milestone event; quiet streams, ordinary speech,
// case/space-only title edits, duplicate/out-of-order snapshots and speech, offline streams and malformed input
// emit nothing and never throw. Broadcast reconnects and delayed prior-session speech are covered too.
const assert = require('assert');
const M = require('../server/ai/viewers/milestones');

(async () => {
    let clock = 1000;
    const tracker = M.createMilestoneTracker({ now: () => clock, silenceMs: 90_000 });

    // Going live: first live snapshot emits once; repeated live snapshots are ignored while live.
    assert.strictEqual(tracker.observe({ id: 7, is_live: 0, title: 'Before' }), null, 'offline observation is quiet');
    clock = 2000;
    let ev = tracker.observe({ id: 7, is_live: 1, title: 'Speedrun night' });
    assert.deepStrictEqual(ev, { source: 'milestone', kind: 'milestone', streamId: 7, at: 2000, text: 'stream went live' });
    assert.deepStrictEqual(tracker.snapshot(7), { live: true, title: 'Speedrun night', lastSpeechAt: null, at: 2000 });
    clock = 2100;
    assert.strictEqual(tracker.observe({ id: 7, is_live: true, title: 'Speedrun night' }), null, 'same live snapshot does not repeat');
    clock = 2200;
    assert.strictEqual(tracker.observe({ id: 7, is_live: 1, title: '  speedrun   NIGHT ' }), null, 'case/space-only title edits are not a new title');
    clock = 2300;
    assert.strictEqual(tracker.observe({ id: 7, is_live: 1, title: '' }), null, 'an empty title is not a new title');
    assert.strictEqual(tracker.snapshot(7).title, 'Speedrun night', 'an empty title keeps the last known title');

    // New title while live emits the public title; going offline is quiet; going live again emits and resets speech.
    clock = 3000;
    ev = tracker.observe({ id: 7, is_live: 1, title: 'Final boss attempt' });
    assert.deepStrictEqual(ev, { source: 'milestone', kind: 'milestone', streamId: 7, at: 3000, text: 'new title: "Final boss attempt"' });
    clock = 3100;
    assert.strictEqual(tracker.observe({ id: 7, is_live: 0, title: 'Final boss attempt' }), null, 'going offline is quiet');
    clock = 4000;
    ev = tracker.observe({ id: 7, is_live: 1, title: 'Final boss attempt' });
    assert.deepStrictEqual([ev.text, ev.at], ['stream went live', 4000], 'going live again is a new milestone');
    assert.strictEqual(tracker.snapshot(7).lastSpeechAt, null, 'a new live session starts with no speech clock');

    // Speech: first speech is quiet; normal cadence is quiet; a gap of at least 90 s emits once.
    assert.strictEqual(tracker.speech(7, 5000), null, 'first speech is the baseline');
    assert.strictEqual(tracker.speech(7, 12000), null, 'ordinary speech is quiet');
    assert.strictEqual(tracker.speech(7, 70000), null, 'a 58 s gap is not a long silence');
    ev = tracker.speech(7, 165000);
    assert.deepStrictEqual(ev, { source: 'milestone', kind: 'milestone', streamId: 7, at: 165000, text: 'speaking again after 1m 35s of silence' });
    assert.strictEqual(tracker.speech(7, 166000), null, 'speech right after resuming is quiet');
    assert.strictEqual(tracker.speech(7, 165000), null, 'a duplicate timestamp is ignored');
    assert.strictEqual(tracker.speech(7, 10000), null, 'an older out-of-order timestamp is ignored');
    assert.strictEqual(tracker.snapshot(7).lastSpeechAt, 166000, 'ignored timestamps do not rewind the clock');
    ev = tracker.speech({ id: 7 }, 166000 + 120000);
    assert.strictEqual(ev.text, 'speaking again after 2m of silence', 'object stream references work too');
    assert.strictEqual(tracker.speech(7, 166000 + 120000 + 30_000), null, 'exactly the 30 s mark is below the 90 s default');
    ev = tracker.speech(7, 166000 + 120000 + 30_000 + 90_000);
    assert.strictEqual(ev.text, 'speaking again after 1m 30s of silence');

    // Offline speech never emits or moves the clock.
    tracker.observe({ id: 8, is_live: 0, title: 'Offline' });
    assert.strictEqual(tracker.speech(8, 10_000), null);
    assert.strictEqual(tracker.snapshot(8).lastSpeechAt, null);

    // Independent streams; offline title changes are stored but not announced; custom threshold and gap formatting.
    clock = 4100;
    assert.strictEqual(tracker.observe({ id: 8, is_live: 0, title: 'Changed offline' }), null);
    assert.strictEqual(tracker.snapshot(8).title, 'Changed offline');
    const fast = M.createMilestoneTracker({ now: () => 500, silenceMs: 30_000 });
    fast.observe({ id: 2, is_live: 1, title: 'A' });
    assert.strictEqual(fast.speech(2, 100_000), null);
    ev = fast.speech(2, 130_000);
    assert.deepStrictEqual([ev.at, ev.text], [130_000, 'speaking again after 30s of silence']);
    assert.strictEqual(fast.speech(2, 130_000 + 29_999), null, 'one millisecond short does not count');
    assert.strictEqual(fast.speech(2, 130_000 + 29_999 + 60_000).text, 'speaking again after 1m of silence');

    // Malformed input never throws; missing stream/speech state stays quiet.
    assert.strictEqual(tracker.observe(null), null);
    assert.strictEqual(tracker.observe({}), null);
    assert.strictEqual(tracker.observe({ id: 9, is_live: 1, title: null }).text, 'stream went live');
    assert.strictEqual(tracker.speech(null, 1), null);
    assert.strictEqual(tracker.speech(999, 1), null, 'speech for an unobserved stream is quiet');
    assert.strictEqual(tracker.speech(7, 'nope'), null);
    assert.strictEqual(M.formatGap(1), '1s');
    assert.strictEqual(M.formatGap(59_600), '1m');
    assert.strictEqual(M.formatGap(61_000), '1m 1s');

    // Bounded streams: the oldest is forgotten; forget and clear release state.
    const tiny = M.createMilestoneTracker({ maxStreams: 2 });
    tiny.observe({ id: 1, is_live: 1, title: 'One' });
    tiny.observe({ id: 2, is_live: 1, title: 'Two' });
    tiny.observe({ id: 3, is_live: 1, title: 'Three' });
    assert.strictEqual(tiny.size(), 2);
    assert.strictEqual(tiny.snapshot(1), null, 'oldest stream forgotten');
    assert.ok(tiny.snapshot(2) && tiny.snapshot(3));
    tiny.forget(2);
    assert.strictEqual(tiny.snapshot(2), null);
    tiny.clear();
    assert.strictEqual(tiny.size(), 0);

    // Snapshot ordering: duplicate/out-of-order/stale snapshots never change state or emit; snapshotAt is
    // separate from the speech clock.
    let orderClock = 10_000;
    const ordered = M.createMilestoneTracker({ now: () => orderClock, silenceMs: 60_000 });
    ev = ordered.observe({ id: 10, is_live: 1, title: 'Live title' });
    assert.strictEqual(ev.text, 'stream went live');
    orderClock = 11_000;
    ev = ordered.observe({ id: 10, is_live: 1, title: 'Title two' });
    assert.strictEqual(ev.text, 'new title: "Title two"');
    orderClock = 12_000;
    ev = ordered.observe({ id: 10, is_live: 1, title: 'Title three' });
    assert.strictEqual(ev.text, 'new title: "Title three"');
    const afterTitle = ordered.snapshot(10);
    assert.strictEqual(ordered.observe({ id: 10, is_live: 1, title: 'Title three' }, { at: 12_000 }), null, 'exact duplicate snapshot is rejected');
    assert.deepStrictEqual(ordered.snapshot(10), afterTitle);
    assert.strictEqual(ordered.observe({ id: 10, is_live: 0, title: 'Duplicate offline' }, { at: 12_000 }), null, 'duplicate timestamp with offline payload is rejected');
    assert.deepStrictEqual(ordered.snapshot(10), afterTitle);
    assert.strictEqual(ordered.observe({ id: 10, is_live: 0, title: 'Title three' }, { at: 11_500 }), null, 'stale offline snapshot is rejected');
    assert.deepStrictEqual(ordered.snapshot(10), afterTitle, 'stale offline snapshot does not rewind live state');
    assert.strictEqual(ordered.observe({ id: 10, is_live: 1, title: 'Stale title' }, { at: 11_500 }), null, 'stale title snapshot is rejected');
    assert.deepStrictEqual(ordered.snapshot(10), afterTitle, 'stale title snapshot does not change title or emit');
    orderClock = 12_500;
    ev = ordered.observe({ id: 10, is_live: 1, title: 'Title four' });
    assert.strictEqual(ev.text, 'new title: "Title four"');
    const afterFour = ordered.snapshot(10);
    assert.strictEqual(ordered.observe({ id: 10, is_live: 1, title: 'Older live' }, { at: 12_300 }), null, 'stale older live snapshot after newer is rejected');
    assert.deepStrictEqual(ordered.snapshot(10), afterFour);
    orderClock = 13_000;
    assert.strictEqual(ordered.observe({ id: 10, is_live: 0, title: 'Title four' }), null, 'going offline is quiet');
    const afterOffline = ordered.snapshot(10);
    assert.strictEqual(afterOffline.live, false);
    assert.strictEqual(ordered.observe({ id: 10, is_live: 1, title: 'Title four' }, { at: 12_900 }), null, 'stale live snapshot after offline is rejected');
    assert.deepStrictEqual(ordered.snapshot(10), afterOffline);

    let sepClock = 1000;
    const separated = M.createMilestoneTracker({ now: () => sepClock, silenceMs: 1000 });
    separated.observe({ id: 11, is_live: 1, title: 'Start' });
    assert.strictEqual(separated.speech(11, 50_000), null, 'baseline speech moves the speech clock far ahead');
    assert.strictEqual(separated.speech(11, 60_000).text, 'speaking again after 10s of silence');
    sepClock = 2000;
    ev = separated.observe({ id: 11, is_live: 1, title: 'After speech' });
    assert.deepStrictEqual(ev, { source: 'milestone', kind: 'milestone', streamId: 11, at: 2000, text: 'new title: "After speech"' }, 'snapshot ordering uses snapshotAt, not the speech clock');
    assert.strictEqual(separated.snapshot(11).lastSpeechAt, 60_000, 'accepted snapshot keeps the live speech clock');
    assert.strictEqual(separated.observe({ id: 11, is_live: 1, title: 'Stale after' }, { at: 1500 }), null, 'snapshot older than snapshotAt is rejected even though speech clock is later');
    assert.strictEqual(separated.snapshot(11).title, 'After speech');

    // Malformed timestamps are rejected without state changes or throwing; default now() only when omitted.
    let badClock = 10_000;
    const malformed = M.createMilestoneTracker({ now: () => badClock, silenceMs: 1000 });
    malformed.observe({ id: 20, is_live: 1, title: 'Base' });
    assert.strictEqual(malformed.speech(20, 11_000), null);
    const beforeMalformed = malformed.snapshot(20);
    const badTimes = [null, 'abc', '1000', '250000', NaN, Infinity, -Infinity, true, false, [], {}, Symbol('time')];
    for (const bad of badTimes) {
        let result;
        assert.doesNotThrow(() => { result = malformed.observe({ id: 20, is_live: 0, title: 'Changed offline' }, { at: bad }); }, 'malformed observe at must not throw');
        assert.strictEqual(result, null);
        assert.deepStrictEqual(malformed.snapshot(20), beforeMalformed, 'malformed observe at leaves state unchanged');
        assert.doesNotThrow(() => { result = malformed.observe({ id: 20, is_live: 1, title: 'Changed live' }, { at: bad }); }, 'malformed title observe at must not throw');
        assert.strictEqual(result, null);
        assert.deepStrictEqual(malformed.snapshot(20), beforeMalformed, 'malformed live observe at leaves state unchanged');
        assert.doesNotThrow(() => { result = malformed.speech(20, bad); }, 'malformed speech at must not throw');
        assert.strictEqual(result, null);
        assert.deepStrictEqual(malformed.snapshot(20), beforeMalformed, 'malformed speech at leaves state unchanged');
    }
    const badNow = M.createMilestoneTracker({ now: () => NaN });
    assert.strictEqual(badNow.observe({ id: 1, is_live: 1, title: 'X' }), null, 'non-finite default now is rejected on observe');
    assert.strictEqual(badNow.size(), 0);
    assert.strictEqual(badNow.speech(1), null, 'non-finite default now is rejected on speech');
    let defClock = 1000;
    const defaulted = M.createMilestoneTracker({ now: () => defClock });
    defaulted.observe({ id: 1, is_live: 1, title: 'A' });
    defClock = 2000;
    assert.strictEqual(defaulted.observe({ id: 1, is_live: 1, title: 'B' }, { at: undefined }).text, 'new title: "B"', 'omitted or undefined at uses now()');

    // Same-broadcast reconnect: a broadcast_id shares state across stream ids and suppresses a second going-live
    // cue, even after going offline, while starting a fresh speech session at the new part's started_at.
    let bcClock = 100_000;
    const bc = M.createMilestoneTracker({ now: () => bcClock, silenceMs: 10_000 });
    ev = bc.observe({ id: 100, is_live: 1, title: 'Broadcast', broadcast_id: 555, started_at: 99_000 });
    assert.deepStrictEqual([ev.streamId, ev.at, ev.text], [100, 100_000, 'stream went live']);
    assert.strictEqual(bc.speech(100, 98_999), null, 'speech before session started_at is rejected');
    assert.strictEqual(bc.speech(100, 101_000), null);
    ev = bc.speech(100, 120_000);
    assert.deepStrictEqual([ev.streamId, ev.at, ev.text], [100, 120_000, 'speaking again after 19s of silence']);
    bcClock = 130_000;
    ev = bc.observe({ id: 101, is_live: 1, title: 'Broadcast', broadcast_id: 555, started_at: 125_000 });
    assert.strictEqual(ev, null, 'new stream id of the same broadcast does not repeat stream went live');
    assert.deepStrictEqual(bc.snapshot(101), { live: true, title: 'Broadcast', lastSpeechAt: null, at: 130_000 });
    assert.deepStrictEqual(bc.snapshot(100), bc.snapshot(101), 'old stream id aliases the shared broadcast state');
    assert.strictEqual(bc.speech(100, 124_999), null, 'old-part speech before new started_at is rejected');
    assert.strictEqual(bc.speech(101, 124_999), null, 'new-part speech before started_at is rejected');
    assert.strictEqual(bc.snapshot(101).lastSpeechAt, null, 'rejected old-part speech leaves the new session clock empty');
    assert.strictEqual(bc.speech(100, 136_000), null, 'retired/old part speech is rejected even while its broadcast is live');
    assert.strictEqual(bc.snapshot(101).lastSpeechAt, null, 'old-part speech does not seed the current capture part clock');
    assert.strictEqual(bc.speech(101, 126_000), null, 'new session speech baseline is quiet');
    ev = bc.speech(101, 136_000);
    assert.deepStrictEqual([ev.streamId, ev.at, ev.text], [101, 136_000, 'speaking again after 10s of silence'], 'current capture part speech emits the gap cue');
    bcClock = 140_000;
    assert.strictEqual(bc.observe({ id: 101, is_live: 0, title: 'Broadcast', broadcast_id: 555 }), null);
    bcClock = 141_000;
    assert.strictEqual(bc.observe({ id: 101, is_live: 1, title: 'Broadcast', broadcast_id: 555, started_at: 140_500 }), null, 'same-broadcast relive after offline does not repeat went live');
    assert.strictEqual(bc.snapshot(101).lastSpeechAt, null, 'same-broadcast relive starts a fresh speech session');
    assert.strictEqual(bc.speech(101, 140_000), null, 'prior-part speech before relive started_at is rejected');
    assert.strictEqual(bc.speech(101, 140_500), null);
    assert.strictEqual(bc.speech(101, 150_500).text, 'speaking again after 10s of silence');
    bcClock = 160_000;
    assert.strictEqual(bc.observe({ id: 102, is_live: 0, title: 'Broadcast', broadcast_id: 555 }), null, 'new stream id offline for same broadcast is quiet');
    bcClock = 161_000;
    assert.strictEqual(bc.observe({ id: 102, is_live: 1, title: 'Broadcast', broadcast_id: 555, started_at: 160_500 }), null, 'new stream id relive of same broadcast does not repeat went live');
    assert.strictEqual(bc.speech(102, 160_499), null);
    assert.strictEqual(bc.speech(102, 160_500), null);

    // Broadcast id learned later migrates the stream-id state and still suppresses the duplicate cue.
    let lateClock = 200_000;
    const late = M.createMilestoneTracker({ now: () => lateClock, silenceMs: 5000 });
    ev = late.observe({ id: 200, is_live: 1, title: 'No id yet' });
    assert.strictEqual(ev.text, 'stream went live');
    lateClock = 201_000;
    assert.strictEqual(late.observe({ id: 200, is_live: 1, title: 'No id yet', broadcast_id: 777 }), null, 'learning broadcast_id on the same stream is quiet');
    lateClock = 202_000;
    assert.strictEqual(late.observe({ id: 201, is_live: 1, title: 'No id yet', broadcastId: 777 }), null, 'new stream id sharing the learned broadcast does not repeat went live');
    assert.strictEqual(late.snapshot(200).live, true);
    assert.strictEqual(late.snapshot(201).live, true);
    lateClock = 203_000;
    assert.strictEqual(late.observe({ id: 201, is_live: 0, title: 'No id yet', broadcast_id: 777 }), null);
    lateClock = 204_000;
    assert.strictEqual(late.observe({ id: 201, is_live: 1, title: 'No id yet', broadcast_id: 777 }), null, 'same learned broadcast relive does not repeat went live');
    let late2Clock = 210_000;
    const late2 = M.createMilestoneTracker({ now: () => late2Clock, silenceMs: 5000 });
    late2.observe({ id: 300, is_live: 1, title: 'X' });
    late2Clock = 211_000;
    late2.observe({ id: 300, is_live: 0, title: 'X' });
    late2Clock = 212_000;
    assert.strictEqual(late2.observe({ id: 300, is_live: 1, title: 'X', broadcast_id: 888 }), null, 'broadcast_id learned on relive proves same-broadcast reconnect');

    // True restarts: a different broadcast_id or an unaliased new stream id (without broadcast_id) is a fresh live
    // session and emits stream went live; same-id offline->live without broadcast_id also relives.
    let restartClock = 300_000;
    const restart = M.createMilestoneTracker({ now: () => restartClock, silenceMs: 5000 });
    restart.observe({ id: 400, is_live: 1, title: 'First', broadcast_id: 1000 });
    assert.strictEqual(restart.speech(400, 301_000), null);
    restartClock = 302_000;
    assert.strictEqual(restart.observe({ id: 400, is_live: 1, title: 'First', broadcast_id: 1000 }), null);
    restartClock = 303_000;
    ev = restart.observe({ id: 400, is_live: 1, title: 'Restart', broadcast_id: 2000 });
    assert.deepStrictEqual(ev, { source: 'milestone', kind: 'milestone', streamId: 400, at: 303_000, text: 'stream went live' }, 'new broadcast_id on same stream is a true restart');
    assert.deepStrictEqual(restart.snapshot(400), { live: true, title: 'Restart', lastSpeechAt: null, at: 303_000 }, 'true restart resets the speech clock');
    assert.strictEqual(restart.speech(400, 301_500), null, 'old-session speech after true restart is rejected');
    assert.strictEqual(restart.speech(400, 303_000), null, 'new-session speech baseline works');
    assert.strictEqual(restart.speech(400, 308_000).text, 'speaking again after 5s of silence');
    let idClock = 400_000;
    const byId = M.createMilestoneTracker({ now: () => idClock, silenceMs: 5000 });
    byId.observe({ id: 500, is_live: 1, title: 'One' });
    idClock = 401_000;
    ev = byId.observe({ id: 501, is_live: 1, title: 'One' });
    assert.deepStrictEqual([ev.streamId, ev.at, ev.text], [501, 401_000, 'stream went live'], 'unaliased new stream id without broadcast_id is a true restart');
    assert.strictEqual(byId.speech(501, 400_500), null, 'new stream restart rejects old session speech');
    let reliveClock = 410_000;
    const relive = M.createMilestoneTracker({ now: () => reliveClock, silenceMs: 5000 });
    relive.observe({ id: 600, is_live: 1, title: 'A' });
    reliveClock = 411_000;
    assert.strictEqual(relive.observe({ id: 600, is_live: 0, title: 'A' }), null);
    reliveClock = 412_000;
    ev = relive.observe({ id: 600, is_live: 1, title: 'A' });
    assert.deepStrictEqual([ev.text, ev.at], ['stream went live', 412_000], 'same-id offline->live without broadcast_id still emits went live');
    assert.strictEqual(relive.speech(600, 411_500), null, 'relive rejects prior-session speech');
    let trClock = 420_000;
    const tr = M.createMilestoneTracker({ now: () => trClock, silenceMs: 5000 });
    tr.observe({ id: 700, is_live: 1, title: 'Old', broadcast_id: 1 });
    trClock = 421_000;
    ev = tr.observe({ id: 701, is_live: 1, title: 'New', broadcast_id: 2 });
    assert.deepStrictEqual([ev.streamId, ev.at, ev.text], [701, 421_000, 'stream went live'], 'new stream id and new broadcast id is a true restart');
    assert.strictEqual(tr.snapshot(701).lastSpeechAt, null);

    // Delayed prior-session speech after relive: rejected without changing the new session clock, so it cannot
    // manufacture a false silence cue on the first speech of the new session.
    let spClock = 500_000;
    const session = M.createMilestoneTracker({ now: () => spClock, silenceMs: 10_000 });
    session.observe({ id: 800, is_live: 0, title: 'Later' });
    spClock = 501_000;
    ev = session.observe({ id: 800, is_live: 1, title: 'Later', started_at: new Date(500_500).toISOString() });
    assert.strictEqual(ev.text, 'stream went live');
    assert.strictEqual(session.speech(800, 500_000), null, 'speech before session started_at is rejected');
    assert.strictEqual(session.snapshot(800).lastSpeechAt, null);
    assert.strictEqual(session.speech(800, 500_500), null, 'speech at session start is the baseline');
    assert.strictEqual(session.speech(800, 520_500).text, 'speaking again after 20s of silence');
    spClock = 540_000;
    assert.strictEqual(session.observe({ id: 800, is_live: 0, title: 'Later' }), null);
    spClock = 541_000;
    ev = session.observe({ id: 800, is_live: 1, title: 'Later', started_at: 540_500 });
    assert.strictEqual(ev.text, 'stream went live');
    const afterRelive = session.snapshot(800);
    assert.deepStrictEqual(afterRelive, { live: true, title: 'Later', lastSpeechAt: null, at: 541_000 });
    assert.strictEqual(session.speech(800, 530_000), null, 'delayed prior-session speech after relive is rejected');
    assert.deepStrictEqual(session.snapshot(800), afterRelive, 'rejected delayed speech does not move the lastSpeechAt clock');
    assert.strictEqual(session.speech(800, 540_500), null, 'first new-session speech is a baseline, not a false silence cue');
    assert.strictEqual(session.snapshot(800).lastSpeechAt, 540_500);
    ev = session.speech(800, 550_500);
    assert.deepStrictEqual([ev.at, ev.text], [550_500, 'speaking again after 10s of silence'], 'new-session speech gaps work normally');

    // Malformed started_at falls back to snapshot time and never throws.
    let startedClock = 600_000;
    const started = M.createMilestoneTracker({ now: () => startedClock, silenceMs: 5000 });
    ev = started.observe({ id: 900, is_live: 1, title: 'Bad date', started_at: 'not-a-date' });
    assert.strictEqual(ev.text, 'stream went live');
    assert.strictEqual(started.speech(900, 599_999), null);
    assert.strictEqual(started.snapshot(900).lastSpeechAt, null);
    assert.strictEqual(started.speech(900, 600_000), null);
    const badStarted = [Symbol('start'), {}, [], true, false, NaN, Infinity, 'nope', ''];
    let badStartedAt = 610_000;
    for (let i = 0; i < badStarted.length; i++) {
        const id = 901 + i;
        let result;
        assert.doesNotThrow(() => {
            result = started.observe({ id, is_live: 1, title: 'Bad start', started_at: badStarted[i] }, { at: badStartedAt });
        }, 'malformed started_at must not throw');
        assert.strictEqual(result.text, 'stream went live');
        assert.strictEqual(started.speech(id, badStartedAt - 1), null, 'fallback session start rejects earlier speech');
        assert.strictEqual(started.snapshot(id).lastSpeechAt, null);
        assert.strictEqual(started.speech(id, badStartedAt), null, 'fallback session start accepts speech at snapshot time');
        assert.strictEqual(started.snapshot(id).lastSpeechAt, badStartedAt);
        badStartedAt += 1000;
    }

    // Full title comparison before clipping and blank-to-published titles while live.
    let titleClock = 700_000;
    const titles = M.createMilestoneTracker({ now: () => titleClock, silenceMs: 60_000 });
    ev = titles.observe({ id: 950, is_live: 1, title: '   ' });
    assert.deepStrictEqual([ev.text, ev.at], ['stream went live', 700_000]);
    assert.strictEqual(titles.snapshot(950).title, '');
    titleClock = 701_000;
    ev = titles.observe({ id: 950, is_live: 1, title: 'Published title' });
    assert.deepStrictEqual(ev, { source: 'milestone', kind: 'milestone', streamId: 950, at: 701_000, text: 'new title: "Published title"' }, 'blank-to-published while live emits a new title');
    assert.strictEqual(titles.snapshot(950).title, 'Published title');
    titleClock = 702_000;
    assert.strictEqual(titles.observe({ id: 950, is_live: 1, title: '' }), null);
    assert.strictEqual(titles.snapshot(950).title, 'Published title', 'blank title does not erase the stored title');
    titleClock = 703_000;
    ev = titles.observe({ id: 950, is_live: 1, title: 'Different title' });
    assert.strictEqual(ev.text, 'new title: "Different title"', 'title -> blank -> different published title emits');
    titleClock = 704_000;
    assert.strictEqual(titles.observe({ id: 950, is_live: 1, title: '   ' }), null);
    titleClock = 705_000;
    assert.strictEqual(titles.observe({ id: 950, is_live: 1, title: '  different   TITLE ' }), null, 'title -> blank -> same old title emits nothing');
    assert.strictEqual(titles.snapshot(950).title, 'Different title', 'same-key edits keep the stored display title');
    const longTailOne = 'L'.repeat(150) + 'one';
    const longTailTwo = 'L'.repeat(150) + 'two';
    titleClock = 706_000;
    ev = titles.observe({ id: 950, is_live: 1, title: longTailOne });
    assert.strictEqual(ev.text, `new title: "${longTailOne.slice(0, 140)}"`, 'long title event text is clipped to 140');
    assert.strictEqual(titles.snapshot(950).title, longTailOne.slice(0, 140), 'stored display title is clipped to 140');
    titleClock = 707_000;
    ev = titles.observe({ id: 950, is_live: 1, title: longTailTwo });
    assert.ok(ev && ev.text === `new title: "${longTailTwo.slice(0, 140)}"`, 'edit differing only after character 140 emits a new title');
    const longWords = ('hello world '.repeat(20)).trim();
    const longWordsEdited = ('HELLO   WORLD '.repeat(20)).trim();
    titleClock = 708_000;
    ev = titles.observe({ id: 950, is_live: 1, title: longWords });
    assert.strictEqual(ev.text, `new title: "${longWords.slice(0, 140)}"`);
    titleClock = 709_000;
    assert.strictEqual(titles.observe({ id: 950, is_live: 1, title: longWordsEdited }), null, 'case/space-only long title edit is ignored');
    assert.strictEqual(titles.snapshot(950).title, longWords.slice(0, 140));
    titleClock = 710_000;
    ev = titles.observe({ id: 950, is_live: 1, title: 'Line\nBreak\tTitle' });
    assert.strictEqual(ev.text, 'new title: "Line Break Title"', 'title whitespace and control characters are collapsed');

    // Known root, late root learned after Go Live, provisional/self root reconciled to an older root, and late root
    // learned on a new part id: one state, one Go Live, preserving title/speech until a new capture part resets it.
    let rootClock = 800_000;
    const roots = M.createMilestoneTracker({ now: () => rootClock, silenceMs: 5_000 });
    ev = roots.observe({ id: 1101, is_live: 1, title: 'Known root', broadcast_id: 1100, started_at: 800_000, published: true });
    assert.deepStrictEqual([ev.streamId, ev.at, ev.text], [1101, 800_000, 'stream went live'], 'known root first live emits once');
    rootClock = 800_500;
    assert.strictEqual(roots.observe({ id: 1102, is_live: 1, title: 'Known root', broadcast_id: 1100, started_at: 800_500, published: true }), null, 'known root new part does not repeat Go Live');
    assert.strictEqual(roots.snapshot(1101).live, true);
    assert.strictEqual(roots.snapshot(1102).live, true);

    rootClock = 810_000;
    const lateRoot = M.createMilestoneTracker({ now: () => rootClock, silenceMs: 5_000 });
    ev = lateRoot.observe({ id: 1201, is_live: 1, title: 'Late root', started_at: 810_000 });
    assert.strictEqual(ev.text, 'stream went live');
    assert.strictEqual(lateRoot.speech(1201, 810_500), null, 'speech baseline before root is learned');
    rootClock = 811_000;
    assert.strictEqual(lateRoot.observe({ id: 1201, is_live: 1, title: 'Late root', broadcast_id: 1200, started_at: 810_000 }), null, 'late root after Go Live does not repeat Go Live');
    assert.strictEqual(lateRoot.snapshot(1201).live, true);
    assert.strictEqual(lateRoot.snapshot(1200).live, true, 'root alias resolves the same broadcast state');
    ev = lateRoot.speech({ id: 1201, broadcast_id: 1200 }, 820_500);
    assert.deepStrictEqual([ev.streamId, ev.at, ev.text], [1201, 820_500, 'speaking again after 10s of silence'], 'root reconciliation preserves the speech session boundary');

    rootClock = 830_000;
    const provisional = M.createMilestoneTracker({ now: () => rootClock, silenceMs: 5_000 });
    ev = provisional.observe({ id: 1301, is_live: 1, title: 'Provisional', broadcast_id: 1301, started_at: 830_000 });
    assert.strictEqual(ev.text, 'stream went live');
    rootClock = 830_500;
    assert.strictEqual(provisional.observe({ id: 1301, is_live: 1, title: 'Provisional', broadcast_id: 1300, started_at: 830_000 }), null, 'provisional/self root reconciled to an older root does not emit Go Live twice');
    assert.strictEqual(provisional.snapshot(1301).live, true);
    assert.strictEqual(provisional.snapshot(1300).live, true, 'older root alias resolves the reconciled state');
    rootClock = 831_000;
    assert.strictEqual(provisional.observe({ id: 1302, is_live: 1, title: 'Provisional', broadcast_id: 1300, started_at: 831_000 }), null, 'new part on the reconciled root is the same broadcast');
    assert.strictEqual(provisional.snapshot(1302).live, true);
    assert.strictEqual(provisional.speech(1301, 835_000), null, 'retired part speech rejected after new part on reconciled root');
    assert.strictEqual(provisional.speech({ id: 1302, broadcast_id: 1300 }, 831_500), null, 'new part speech baseline');
    ev = provisional.speech({ id: 1302, broadcast_id: 1300 }, 841_500);
    assert.strictEqual(ev.text, 'speaking again after 10s of silence');

    rootClock = 840_000;
    const latePart = M.createMilestoneTracker({ now: () => rootClock, silenceMs: 5_000 });
    ev = latePart.observe({ id: 1401, is_live: 1, title: 'Late part', started_at: 840_000 });
    assert.strictEqual(ev.text, 'stream went live');
    assert.strictEqual(latePart.speech(1401, 840_500), null);
    rootClock = 840_200;
    assert.strictEqual(latePart.observe({ id: 1402, is_live: 1, title: 'Late part', broadcast_id: 1401, started_at: 840_200 }), null, 'late root learned with a new part id does not repeat Go Live');
    assert.strictEqual(latePart.snapshot(1402).live, true);
    assert.strictEqual(latePart.snapshot(1402).lastSpeechAt, null, 'new capture part resets the speech session');
    assert.strictEqual(latePart.speech(1401, 845_000), null, 'old part speech rejected after late root with new part');
    assert.strictEqual(latePart.speech(1402, 840_100), null, 'new part rejects speech before its started_at');
    assert.strictEqual(latePart.speech(1402, 840_200), null, 'new part speech at boundary is baseline');
    ev = latePart.speech({ id: 1402, broadcast_id: 1401 }, 855_200);
    assert.deepStrictEqual([ev.streamId, ev.at, ev.text], [1402, 855_200, 'speaking again after 15s of silence'], 'new part gap after late root works');

    // Cross-broadcast order: a distinct new broadcast after the old ends emits fresh Go Live; stale old broadcast
    // snapshots and speech cannot rebind, rewind or seed the active broadcast.
    let crossClock = 860_000;
    const cross = M.createMilestoneTracker({ now: () => crossClock, silenceMs: 5_000 });
    ev = cross.observe({ id: 1700, is_live: 1, title: 'Old broadcast', broadcast_id: 1700, started_at: 860_000 });
    assert.strictEqual(ev.text, 'stream went live');
    assert.strictEqual(cross.speech(1700, 861_000), null);
    crossClock = 862_000;
    assert.strictEqual(cross.observe({ id: 1700, is_live: 0, title: 'Old broadcast', broadcast_id: 1700 }), null, 'old broadcast going offline is quiet');
    crossClock = 863_000;
    ev = cross.observe({ id: 1700, is_live: 1, title: 'New broadcast', broadcast_id: 1701, started_at: 863_000 });
    assert.deepStrictEqual([ev.streamId, ev.at, ev.text], [1700, 863_000, 'stream went live'], 'new distinct broadcast after old ends emits fresh Go Live');
    assert.strictEqual(cross.snapshot(1700).lastSpeechAt, null);
    assert.strictEqual(cross.speech({ id: 1700, broadcast_id: 1700 }, 866_000), null, 'old broadcast speech after relive is rejected');
    assert.strictEqual(cross.speech({ broadcast_id: 1700 }, 866_000), null, 'old broadcast-only speech after relive is rejected');
    assert.strictEqual(cross.snapshot(1700).lastSpeechAt, null, 'old broadcast speech cannot seed the new broadcast');
    crossClock = 870_000;
    const beforeStaleCross = cross.snapshot(1700);
    assert.strictEqual(cross.observe({ id: 1700, is_live: 0, title: 'Old stale title', broadcast_id: 1700 }), null, 'stale old broadcast snapshot after new broadcast is rejected');
    assert.deepStrictEqual(cross.snapshot(1700), beforeStaleCross, 'stale old broadcast snapshot does not rebind or rewind the active broadcast');
    assert.strictEqual(cross.speech(1700, 870_000), null, 'new broadcast current part speech baseline');
    ev = cross.speech(1700, 890_000);
    assert.deepStrictEqual([ev.streamId, ev.at, ev.text], [1700, 890_000, 'speaking again after 20s of silence'], 'new broadcast current part speech gap works');

    // Stale parts: an old part snapshot/title/teardown cannot rebind the current capture part, emit a title edit or
    // tear down the newer active part even with a later wall timestamp; retired part speech is rejected.
    let partClock = 900_000;
    const parts = M.createMilestoneTracker({ now: () => partClock, silenceMs: 5_000 });
    ev = parts.observe({ id: 1901, is_live: 1, title: 'Part one', broadcast_id: 1900, started_at: 900_000 });
    assert.strictEqual(ev.text, 'stream went live');
    partClock = 900_500;
    assert.strictEqual(parts.observe({ id: 1902, is_live: 1, title: 'Part one', broadcast_id: 1900, started_at: 900_500 }), null, 'new part of the same broadcast is quiet');
    assert.deepStrictEqual([parts.snapshot(1902).live, parts.snapshot(1902).title], [true, 'Part one']);
    assert.deepStrictEqual(parts.snapshot(1901), parts.snapshot(1902), 'old part id aliases current broadcast state');
    const currentPart = parts.snapshot(1902);
    partClock = 910_000;
    assert.strictEqual(parts.observe({ id: 1901, is_live: 1, title: 'Old stale title', broadcast_id: 1900, started_at: 900_000 }, { at: 910_000 }), null, 'stale old part snapshot with a later wall timestamp is rejected');
    assert.deepStrictEqual(parts.snapshot(1902), currentPart, 'stale old part snapshot does not rebind current part, title or timestamps');
    partClock = 911_000;
    assert.strictEqual(parts.observe({ id: 1901, is_live: 0, title: 'Old part offline', broadcast_id: 1900, started_at: 900_000 }, { at: 911_000 }), null, 'old part teardown after new part live is rejected');
    assert.deepStrictEqual(parts.snapshot(1902), currentPart, 'old part offline snapshot cannot tear down the newer active part');
    partClock = 912_000;
    assert.strictEqual(parts.observe({ id: 1901, is_live: 1, title: 'Earlier stale', broadcast_id: 1900, started_at: 900_000 }, { at: 900_400 }), null, 'stale old part older than current part state is rejected');
    assert.deepStrictEqual(parts.snapshot(1902), currentPart);
    assert.strictEqual(parts.speech({ id: 1901, broadcast_id: 1900 }, 915_000), null, 'retired part speech object rejected');
    assert.strictEqual(parts.speech(1901, 915_000), null, 'retired part speech by id rejected');
    assert.strictEqual(parts.snapshot(1902).lastSpeechAt, null, 'retired part speech leaves active clock empty');
    assert.strictEqual(parts.speech(1902, 900_499), null, 'current part speech before new started_at rejected');
    assert.strictEqual(parts.speech(1902, 910_000), null, 'current part speech baseline');
    ev = parts.speech({ id: 1902, broadcast_id: 1900 }, 930_000);
    assert.deepStrictEqual([ev.streamId, ev.at, ev.text], [1902, 930_000, 'speaking again after 20s of silence']);
    partClock = 931_000;
    assert.strictEqual(parts.observe({ id: 1902, is_live: 0, title: 'Part one', broadcast_id: 1900 }), null);
    assert.strictEqual(parts.snapshot(1902).live, false);
    assert.strictEqual(parts.snapshot(1902).lastSpeechAt, null);

    // Forget semantics: forgetting an old part alias leaves the active broadcast live/title/speech intact; forgetting
    // the current part tears down the broadcast state and all aliases; cross-broadcast forget is isolated.
    let forgetClock = 950_000;
    const forgotten = M.createMilestoneTracker({ now: () => forgetClock, silenceMs: 5_000 });
    forgotten.observe({ id: 2001, is_live: 1, title: 'Forget title', broadcast_id: 2000, started_at: 950_000 });
    forgetClock = 950_500;
    assert.strictEqual(forgotten.observe({ id: 2002, is_live: 1, title: 'Forget title', broadcast_id: 2000, started_at: 950_500 }), null);
    assert.strictEqual(forgotten.speech(2002, 951_000), null);
    forgotten.forget(2001);
    assert.strictEqual(forgotten.snapshot(2001), null, 'forgotten old part alias is detached');
    assert.deepStrictEqual(forgotten.snapshot(2002), { live: true, title: 'Forget title', lastSpeechAt: 951_000, at: 951_000 }, 'forgetting an old part keeps active broadcast live/title/speech');
    assert.strictEqual(forgotten.size(), 1);
    assert.strictEqual(forgotten.observe({ id: 2001, is_live: 0, title: 'Stale after forget', broadcast_id: 2000, started_at: 950_000 }, { at: 960_000 }), null, 'stale forgotten old part snapshot is still rejected');
    assert.deepStrictEqual(forgotten.snapshot(2002), { live: true, title: 'Forget title', lastSpeechAt: 951_000, at: 951_000 });
    ev = forgotten.speech(2002, 971_000);
    assert.strictEqual(ev.text, 'speaking again after 20s of silence', 'active speech still works after forgetting old part');
    forgotten.forget(2002);
    assert.strictEqual(forgotten.snapshot(2002), null, 'forgetting current part clears state');
    assert.strictEqual(forgotten.snapshot(2000), null, 'forgetting current part clears broadcast alias');
    assert.strictEqual(forgotten.snapshot(2001), null);
    assert.strictEqual(forgotten.size(), 0);
    assert.strictEqual(forgotten.speech(2002, 980_000), null, 'forgotten state rejects speech');
    forgetClock = 990_000;
    ev = forgotten.observe({ id: 2002, is_live: 1, title: 'Forget title', broadcast_id: 2000, started_at: 990_000 });
    assert.deepStrictEqual([ev.at, ev.text], [990_000, 'stream went live'], 'observing again after forgetting current part is a fresh Go Live');

    let crossForgetClock = 995_000;
    const crossForget = M.createMilestoneTracker({ now: () => crossForgetClock, silenceMs: 5_000 });
    crossForget.observe({ id: 2101, is_live: 1, title: 'Old fg', broadcast_id: 2100, started_at: 995_000 });
    crossForget.observe({ id: 2201, is_live: 1, title: 'New fg', broadcast_id: 2200, started_at: 995_000 });
    assert.strictEqual(crossForget.speech(2201, 996_000), null);
    crossForget.forget(2101);
    assert.strictEqual(crossForget.snapshot(2101), null);
    assert.strictEqual(crossForget.snapshot(2100), null, 'old broadcast alias cleared with its active part');
    assert.deepStrictEqual(crossForget.snapshot(2201), { live: true, title: 'New fg', lastSpeechAt: 996_000, at: 996_000 }, 'cross-broadcast forget leaves the other active broadcast intact');
    crossForget.forget(2100);
    assert.strictEqual(crossForget.snapshot(2201).live, true);
    crossForget.forget(2201);
    assert.strictEqual(crossForget.snapshot(2201), null);
    assert.strictEqual(crossForget.snapshot(2200), null);
    assert.strictEqual(crossForget.size(), 0);

    // Reservations versus real publication: unpublished Go Live reservation rows (is_live=1 but pending) are ignored
    // and create no state; confirmed publication emits Go Live once; a pending replay cannot rewind state.
    let pubClock = 1_000_000;
    const pub = M.createMilestoneTracker({ now: () => pubClock, silenceMs: 10_000 });
    const pendingShapes = [
        { id: 5001, is_live: 1, title: 'Reserved', broadcast_id: 5000, started_at: 990_000, reservation_pending: true },
        { id: 5001, is_live: 1, title: 'Reserved', broadcast_id: 5000, reservation_pending: 1 },
        { id: 5001, is_live: 1, title: 'Reserved', published: false },
        { id: 5001, is_live: 1, title: 'Reserved', published: 0 },
        { id: 5001, is_live: 1, title: 'Reserved', published_at: null },
        { id: 5001, is_live: 1, title: 'Reserved', openre: { reservation_pending: true } },
        { id: 5001, is_live: 1, title: 'Reserved', openre: { reservation: true } },
        { id: 5001, is_live: 1, title: 'Reserved', openre: 'pending' },
        { id: 5001, is_live: 1, title: 'Reserved', openre: true },
    ];
    for (const snapshot of pendingShapes) {
        pubClock += 100;
        assert.strictEqual(pub.observe(snapshot), null, 'unpublished Go Live reservation snapshot is ignored');
    }
    assert.strictEqual(pub.snapshot(5001), null);
    assert.strictEqual(pub.snapshot(5000), null);
    assert.strictEqual(pub.size(), 0, 'ignored reservations create no milestone state');
    pubClock = 1_002_000;
    ev = pub.observe({ id: 5001, is_live: 1, title: 'Reserved', broadcast_id: 5000, started_at: 990_000, published: true, reservation_pending: false });
    assert.deepStrictEqual([ev.streamId, ev.at, ev.text], [5001, 1_002_000, 'stream went live'], 'confirmed publication emits Go Live once');
    pubClock = 1_002_100;
    assert.strictEqual(pub.observe({ id: 5001, is_live: 1, title: 'Reserved', broadcast_id: 5000, started_at: 990_000, published: true, reservation_pending: false }), null, 'published duplicate is quiet');
    const beforePendingReplay = pub.snapshot(5001);
    pubClock = 1_002_200;
    assert.strictEqual(pub.observe({ id: 5001, is_live: 0, title: 'Reservation stale', broadcast_id: 5000, reservation_pending: true }), null, 'stale pending reservation snapshot after publication is ignored');
    assert.deepStrictEqual(pub.snapshot(5001), beforePendingReplay, 'pending snapshot after publication cannot rewind or tear down state');
    pubClock = 1_002_300;
    ev = pub.observe({ id: 5002, is_live: 1, title: 'Openre live', broadcast_id: 5002, started_at: 1_002_300, openre: { published: true, reservation_pending: false } });
    assert.strictEqual(ev.text, 'stream went live', 'openre published proof emits once');

    // Native reservation started_at adjustment: pending reservation with the old start is ignored, publication emits
    // once using the adjusted media start, and a stale pre-adjustment snapshot cannot duplicate or rewind.
    let nativePubClock = 1_010_000;
    const nativePub = M.createMilestoneTracker({ now: () => nativePubClock, silenceMs: 5_000 });
    assert.strictEqual(nativePub.observe({
        id: 5101, is_live: 1, title: 'Native reserved', broadcast_id: 5100,
        started_at: '2026-03-01 00:00:00', reservation_pending: true,
    }), null, 'pending native reservation with reservation start time is ignored');
    nativePubClock = 1_010_500;
    ev = nativePub.observe({
        id: 5101, is_live: 1, title: 'Native reserved', broadcast_id: 5100,
        started_at: '2026-03-01 00:05:00', published: true, reservation_pending: false,
    });
    assert.deepStrictEqual([ev.at, ev.text], [1_010_500, 'stream went live'], 'published native reservation emits once after started_at adjustment');
    const adjustedStart = Date.UTC(2026, 2, 1, 0, 5, 0);
    assert.strictEqual(nativePub.speech(5101, adjustedStart - 1), null, 'speech before the adjusted media start is rejected');
    assert.strictEqual(nativePub.snapshot(5101).lastSpeechAt, null);
    nativePubClock = 1_010_600;
    assert.strictEqual(nativePub.observe({
        id: 5101, is_live: 1, title: 'Native reserved', broadcast_id: 5100,
        started_at: '2026-03-01 00:00:00', published: true, reservation_pending: false,
    }), null, 'stale pre-adjustment started_at snapshot does not duplicate Go Live');
    assert.strictEqual(nativePub.speech(5101, adjustedStart - 1), null, 'stale snapshot does not rewind the adjusted session boundary');
    assert.strictEqual(nativePub.speech(5101, adjustedStart), null, 'adjusted session start speech baseline');
    ev = nativePub.speech(5101, adjustedStart + 20_000);
    assert.deepStrictEqual([ev.at, ev.text], [adjustedStart + 20_000, 'speaking again after 20s of silence'], 'speech after adjusted start works');

    // Known/late roots after publication, reserved resume after teardown, and a new broadcast after teardown.
    let pubRootClock = 1_020_000;
    const pubRoot = M.createMilestoneTracker({ now: () => pubRootClock, silenceMs: 5_000 });
    ev = pubRoot.observe({ id: 5201, is_live: 1, title: 'Pub late', started_at: 1_020_000, published: true });
    assert.strictEqual(ev.text, 'stream went live');
    assert.strictEqual(pubRoot.speech(5201, 1_020_500), null);
    pubRootClock = 1_021_000;
    assert.strictEqual(pubRoot.observe({ id: 5201, is_live: 1, title: 'Pub late', broadcast_id: 5200, started_at: 1_020_000, published: true }), null, 'late root after publication does not repeat Go Live');
    ev = pubRoot.speech({ id: 5201, broadcast_id: 5200 }, 1_030_500);
    assert.deepStrictEqual([ev.streamId, ev.at, ev.text], [5201, 1_030_500, 'speaking again after 10s of silence']);
    pubRootClock = 1_040_000;
    assert.strictEqual(pubRoot.observe({ id: 5201, is_live: 0, title: 'Pub late', broadcast_id: 5200, published: true }), null, 'published broadcast teardown offline is quiet');
    assert.strictEqual(pubRoot.snapshot(5201).live, false);
    pubRootClock = 1_041_000;
    assert.strictEqual(pubRoot.observe({ id: 5202, is_live: 1, title: 'Reserved resume', broadcast_id: 5200, started_at: 1_041_000, reservation_pending: true }), null, 'reserved next part is ignored before publication');
    assert.strictEqual(pubRoot.snapshot(5202), null, 'pending next part is ignored and creates no state');
    assert.strictEqual(pubRoot.snapshot(5201).live, false, 'pending next part does not revive the ended broadcast');
    pubRootClock = 1_042_000;
    assert.strictEqual(pubRoot.observe({ id: 5202, is_live: 1, title: 'Reserved resume', broadcast_id: 5200, started_at: 1_041_000, published: true, reservation_pending: false }), null, 'known root publication after teardown resumes without a second Go Live');
    assert.strictEqual(pubRoot.snapshot(5202).live, true);
    assert.strictEqual(pubRoot.snapshot(5202).lastSpeechAt, null, 'resumed published part starts a new speech session');
    pubRootClock = 1_050_000;
    assert.strictEqual(pubRoot.observe({ id: 5202, is_live: 0, title: 'Reserved resume', broadcast_id: 5200, published: true }), null);
    pubRootClock = 1_051_000;
    ev = pubRoot.observe({ id: 5203, is_live: 1, title: 'Brand new', broadcast_id: 5203, started_at: 1_051_000, published: true });
    assert.deepStrictEqual([ev.streamId, ev.at, ev.text], [5203, 1_051_000, 'stream went live'], 'publication after teardown of a new distinct broadcast emits fresh Go Live');
    pubRootClock = 1_052_000;
    assert.strictEqual(pubRoot.observe({ id: 5202, is_live: 0, title: 'Stale old broadcast', broadcast_id: 5200, published: true }), null, 'stale old broadcast snapshot after a new published broadcast is rejected');
    assert.strictEqual(pubRoot.snapshot(5203).live, true, 'stale old broadcast snapshot does not change active published broadcast');

    let pubKnownClock = 1_060_000;
    const pubKnown = M.createMilestoneTracker({ now: () => pubKnownClock, silenceMs: 5_000 });
    assert.strictEqual(pubKnown.observe({ id: 5301, is_live: 1, title: 'Pub known', broadcast_id: 5300, started_at: 1_060_000, reservation_pending: true }), null);
    pubKnownClock = 1_060_500;
    ev = pubKnown.observe({ id: 5301, is_live: 1, title: 'Pub known', broadcast_id: 5300, started_at: 1_060_000, published: true, reservation_pending: false });
    assert.strictEqual(ev.text, 'stream went live', 'known root published after pending reservation emits once');
    pubKnownClock = 1_060_600;
    assert.strictEqual(pubKnown.observe({ id: 5302, is_live: 1, title: 'Pub known', broadcast_id: 5300, started_at: 1_060_600, published: true }), null, 'known root new published part is quiet');

    // Current capture part speech binding, relink updates, retired part rejection and broadcast-only speech.
    let relinkClock = 1_100_000;
    const relink = M.createMilestoneTracker({ now: () => relinkClock, silenceMs: 10_000 });
    ev = relink.observe({ id: 6101, is_live: 1, title: 'Relink', started_at: 1_100_000 });
    assert.strictEqual(ev.text, 'stream went live');
    assert.strictEqual(relink.speech(6101, 1_101_000), null, 'current part speech baseline before relink');
    relinkClock = 1_102_000;
    assert.strictEqual(relink.observe({ id: 6101, is_live: 1, title: 'Relink', broadcast_id: 6100, started_at: 1_100_000 }), null, 'late root relink on current part is quiet');
    ev = relink.speech({ id: 6101, broadcast_id: 6100 }, 1_121_000);
    assert.deepStrictEqual([ev.streamId, ev.at, ev.text], [6101, 1_121_000, 'speaking again after 20s of silence'], 'current part relink preserves the speech clock');
    relinkClock = 1_122_000;
    assert.strictEqual(relink.observe({ id: '6101', is_live: 1, title: 'Relink', broadcast_id: 6100, started_at: 1_100_000 }), null, 'same current part id in string form is not a new part');
    assert.strictEqual(relink.snapshot(6101).lastSpeechAt, 1_121_000);
    relinkClock = 1_122_500;
    assert.strictEqual(relink.observe({ id: 6102, is_live: 1, title: 'Relink', broadcast_id: 6100, started_at: 1_122_500 }), null, 'part switch rebinds current capture part');
    assert.strictEqual(relink.snapshot(6102).lastSpeechAt, null, 'part switch resets speech session');
    assert.strictEqual(relink.speech(6101, 1_123_000), null, 'previous part speech after part switch is rejected');
    assert.strictEqual(relink.speech({ id: 6101, broadcast_id: 6100 }, 1_130_000), null, 'previous part speech object after part switch is rejected');
    assert.strictEqual(relink.speech({ id: 6102, broadcast_id: 6101 }, 1_123_000), null, 'speech with an unknown/mismatched broadcast id is rejected');
    assert.strictEqual(relink.snapshot(6102).lastSpeechAt, null);
    assert.strictEqual(relink.speech({ id: 6102, broadcast_id: 6100 }, 1_123_000), null, 'new current part speech baseline');
    assert.strictEqual(relink.speech({ broadcast_id: 6100 }, 1_143_000), null, 'broadcast-only speech does not prove a current part');
    assert.strictEqual(relink.snapshot(6102).lastSpeechAt, 1_123_000, 'partless speech cannot overwrite the current part clock');
    ev = relink.speech({ id: 6102, broadcast_id: 6100 }, 1_143_000);
    assert.deepStrictEqual([ev.streamId, ev.at, ev.text], [6102, 1_143_000, 'speaking again after 20s of silence']);

    // UTC parsing: SQL naive UTC, ISO Z, ISO offsets and naive ISO all resolve to UTC without local timezone/DST
    // drift; SQL/ISO mixed around UTC midnight and a month boundary agree with numeric speech timestamps.
    const previousTz = process.env.TZ;
    try {
        process.env.TZ = 'America/Los_Angeles';
        const utcStartMs = Date.UTC(2026, 2, 1, 0, 0, 0); // 2026-03-01T00:00:00Z
        let utcClock = 1_200_000;
        const utc = M.createMilestoneTracker({ now: () => utcClock, silenceMs: 30_000 });
        ev = utc.observe({ id: 7001, is_live: 1, title: 'SQL UTC', broadcast_id: 7000, started_at: '2026-03-01 00:00:00' });
        assert.strictEqual(ev.text, 'stream went live');
        assert.strictEqual(utc.speech(7001, utcStartMs - 1), null, 'speech before SQL naive UTC started_at rejected under non-UTC TZ');
        assert.strictEqual(utc.speech(7001, utcStartMs), null, 'speech at SQL naive UTC boundary accepted as UTC');
        assert.strictEqual(utc.snapshot(7001).lastSpeechAt, utcStartMs);
        utcClock = 1_200_500;
        utc.observe({ id: 7002, is_live: 1, title: 'ISO Z', broadcast_id: 7002, started_at: '2026-03-01T00:00:00Z' });
        assert.strictEqual(utc.speech(7002, utcStartMs - 1), null, 'speech before ISO Z boundary rejected');
        assert.strictEqual(utc.snapshot(7002).lastSpeechAt, null);
        assert.strictEqual(utc.speech(7002, utcStartMs), null, 'speech at ISO Z boundary accepted');
        assert.strictEqual(utc.snapshot(7002).lastSpeechAt, utcStartMs);
        utcClock = 1_201_000;
        utc.observe({ id: 7003, is_live: 1, title: 'ISO plus', broadcast_id: 7003, started_at: '2026-03-01T01:00:00+01:00' });
        assert.strictEqual(utc.speech(7003, utcStartMs - 1), null, 'speech before +01:00 boundary rejected');
        assert.strictEqual(utc.snapshot(7003).lastSpeechAt, null);
        assert.strictEqual(utc.speech(7003, utcStartMs), null, 'speech at +01:00 boundary accepted as UTC');
        assert.strictEqual(utc.snapshot(7003).lastSpeechAt, utcStartMs);
        utcClock = 1_201_500;
        utc.observe({ id: 7004, is_live: 1, title: 'ISO minus', broadcast_id: 7004, started_at: '2026-02-28T19:00:00-05:00' });
        assert.strictEqual(utc.speech(7004, utcStartMs - 1), null, 'speech before -05:00 boundary rejected');
        assert.strictEqual(utc.snapshot(7004).lastSpeechAt, null);
        assert.strictEqual(utc.speech(7004, utcStartMs), null, 'speech at -05:00 boundary accepted as UTC');
        assert.strictEqual(utc.snapshot(7004).lastSpeechAt, utcStartMs);
        utcClock = 1_202_000;
        utc.observe({ id: 7005, is_live: 1, title: 'ISO naive', broadcast_id: 7005, started_at: '2026-03-01T00:00:00' });
        assert.strictEqual(utc.speech(7005, utcStartMs - 1), null, 'speech before naive ISO started_at rejected under non-UTC TZ');
        assert.strictEqual(utc.snapshot(7005).lastSpeechAt, null);
        assert.strictEqual(utc.speech(7005, utcStartMs), null, 'naive ISO started_at is treated as UTC, not local time');
        assert.strictEqual(utc.snapshot(7005).lastSpeechAt, utcStartMs);
        utcClock = 1_202_500;
        utc.observe({ id: 7006, is_live: 1, title: 'Created UTC', broadcast_id: 7006, created_at: '2026-03-01 00:00:00' });
        assert.strictEqual(utc.speech(7006, utcStartMs - 1), null, 'created_at SQL naive UTC fallback rejects earlier speech');
        assert.strictEqual(utc.snapshot(7006).lastSpeechAt, null);
        assert.strictEqual(utc.speech(7006, utcStartMs), null, 'created_at SQL naive UTC fallback works');
        assert.strictEqual(utc.snapshot(7006).lastSpeechAt, utcStartMs);
        const monthStartIsoAt = Date.parse('2026-04-01T00:59:30+01:00'); // 2026-03-31T23:59:30Z
        const monthBeforeMs = Date.parse('2026-03-31T18:59:29-05:00'); // 2026-03-31T23:59:29Z
        let monthClock = 1_210_000;
        const month = M.createMilestoneTracker({ now: () => monthClock, silenceMs: 30_000 });
        ev = month.observe({ id: 7101, is_live: 1, title: 'Month boundary', broadcast_id: 7100, started_at: '2026-03-31 23:59:30' });
        assert.strictEqual(ev.text, 'stream went live');
        assert.strictEqual(month.speech(7101, monthBeforeMs), null, 'mixed SQL started_at rejects ISO-offset speech before UTC start across month boundary');
        assert.strictEqual(month.snapshot(7101).lastSpeechAt, null);
        assert.strictEqual(month.speech(7101, monthStartIsoAt), null, 'mixed SQL started_at accepts ISO-offset speech at UTC boundary');
        assert.strictEqual(month.speech(7101, monthStartIsoAt + 10_000), null, 'ordinary speech inside threshold is quiet');
        const monthCueAt = Date.parse('2026-04-01T00:00:15Z');
        ev = month.speech(7101, monthCueAt);
        assert.deepStrictEqual([ev.at, ev.text], [monthCueAt, 'speaking again after 35s of silence'], 'speech gap crossing UTC month boundary emits once');
        assert.strictEqual(month.speech(7101, '2026-04-01T00:00:15Z'), null, 'ISO string speech at remains rejected (strict numeric speech timestamps)');
        assert.strictEqual(month.snapshot(7101).lastSpeechAt, monthCueAt, 'rejected string timestamp leaves the speech clock unchanged');
    } finally {
        if (previousTz === undefined) delete process.env.TZ;
        else process.env.TZ = previousTz;
    }

    // Reset fencing versus End: queued/overlapping database reads started before forget cannot revive state
    // (seen or unseen parts, including an older broadcast root in the same slot), a fresh read token for the
    // current part is not blocked permanently, and an adjacent slot is independent.
    const dbmod = require('../server/db/database');
    const realGetStream = dbmod.getViewerMilestoneStream;
    try {
        const persistedRow = (id, { broadcast_id, slot, started, live = 1, title = 'Reset title' }) => ({
            id, user_id: 8000, managed_stream_id: slot, protocol: 'rtmp',
            current_capture: true, published: true, is_live: live, title,
            broadcast_id, capture_started_at: started, started_at: started, created_at: started,
        });
        let resetClock = 1_300_000;
        const rows = new Map();
        const queuedReads = new Map();
        const queueRead = (id) => {
            let resolve;
            const promise = new Promise((r) => { resolve = r; });
            if (!queuedReads.has(Number(id))) queuedReads.set(Number(id), []);
            queuedReads.get(Number(id)).push(promise);
            return (row) => resolve(row);
        };
        dbmod.getViewerMilestoneStream = (id) => {
            const q = queuedReads.get(Number(id));
            if (q && q.length) return q.shift();
            return Promise.resolve(rows.get(Number(id)) || null);
        };
        const trackerReset = M.createMilestoneTracker({ now: () => resetClock, silenceMs: 1000 });
        rows.set(8101, persistedRow(8101, { broadcast_id: 8100, slot: 801, started: new Date(resetClock).toISOString() }));
        let resetEv = await trackerReset.observeStream(8101);
        assert.strictEqual(resetEv && resetEv.text, 'stream went live');

        // An unseen successor part in the same slot whose queued read learns an older broadcast root (not known
        // to the forgotten state) must not revive it.
        const resolveUnseen = queueRead(8102);
        const unseen = trackerReset.observeStream(8102, { at: resetClock + 1000 });
        resetClock += 500;
        trackerReset.forget(8101);
        assert.strictEqual(trackerReset.size(), 0, 'forget clears state before queued read resolves');
        resolveUnseen(persistedRow(8102, { broadcast_id: 8000, slot: 801, started: new Date(resetClock).toISOString(), title: 'Unseen successor' }));
        assert.strictEqual(await unseen, null, 'queued unseen-part read with an older root cannot revive after forget');
        assert.strictEqual(trackerReset.size(), 0);
        assert.strictEqual(trackerReset.snapshot(8102), null);

        // A fresh read of the current part after forget is allowed (not blocked forever by End fencing).
        resetClock += 1000;
        const fresh = persistedRow(8101, { broadcast_id: 8100, slot: 801, started: new Date(resetClock).toISOString(), title: 'Fresh after reset' });
        rows.set(8101, fresh);
        resetEv = await trackerReset.observeStream(8101);
        assert.deepStrictEqual([resetEv && resetEv.streamId, resetEv && resetEv.text], [8101, 'stream went live'], 'fresh read after forget emits a fresh Go Live');
        assert.strictEqual(trackerReset.snapshot(8101).live, true);

        // Overlapping reads: a stale read resolving after a fresh read is dropped and leaves the fresh state intact.
        const resolveStaleOverlap = queueRead(8101);
        const staleOverlap = trackerReset.observeStream(8101, { at: resetClock + 100 });
        resetClock += 500;
        trackerReset.forget(8101);
        resetClock += 1000;
        const fresher = persistedRow(8101, { broadcast_id: 8100, slot: 801, started: new Date(resetClock).toISOString(), title: 'Fresher state' });
        rows.set(8101, fresher);
        resetEv = await trackerReset.observeStream(8101);
        assert.strictEqual(resetEv && resetEv.text, 'stream went live');
        const beforeStale = trackerReset.snapshot(8101);
        resolveStaleOverlap(persistedRow(8101, { broadcast_id: 8100, slot: 801, started: new Date(resetClock - 9000).toISOString(), title: 'Stale overlap' }));
        assert.strictEqual(await staleOverlap, null, 'stale overlapping read cannot revive or overwrite after reset');
        assert.deepStrictEqual(trackerReset.snapshot(8101), beforeStale);

        // Same-slot queued read is fenced while an adjacent slot's queued read still proceeds independently.
        const resolveSameSlot = queueRead(8103);
        const sameSlot = trackerReset.observeStream(8103, { at: resetClock + 200 });
        const resolveAdjacent = queueRead(8201);
        const adjacent = trackerReset.observeStream(8201, { at: resetClock + 300 });
        resetClock += 500;
        trackerReset.forget(8101);
        resolveSameSlot(persistedRow(8103, { broadcast_id: 8000, slot: 801, started: new Date(resetClock).toISOString() }));
        resolveAdjacent(persistedRow(8201, { broadcast_id: 8200, slot: 802, started: new Date(resetClock).toISOString(), title: 'Adjacent slot' }));
        const [sameEv, adjEv] = await Promise.all([sameSlot, adjacent]);
        assert.strictEqual(sameEv, null, 'queued same-slot read is fenced by the forgotten part reset');
        assert.strictEqual(trackerReset.snapshot(8103), null);
        assert.deepStrictEqual([adjEv && adjEv.streamId, adjEv && adjEv.text], [8201, 'stream went live'], 'adjacent slot queued read is unaffected by another slot reset');
        assert.strictEqual(trackerReset.snapshot(8201).live, true);
    } finally {
        dbmod.getViewerMilestoneStream = realGetStream;
    }

    console.log('ai-viewers-milestones: going live, new title and long-silence-ending events are bounded and quiet otherwise');
})().catch((e) => { console.error(e); process.exit(1); });
