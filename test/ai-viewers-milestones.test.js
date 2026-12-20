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
    assert.strictEqual(bc.speech(101, 126_000), null, 'new session speech baseline is quiet');
    ev = bc.speech(100, 136_000);
    assert.deepStrictEqual([ev.streamId, ev.at, ev.text], [101, 136_000, 'speaking again after 10s of silence'], 'prior stream id speech resolves the shared state');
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

    console.log('ai-viewers-milestones: going live, new title and long-silence-ending events are bounded and quiet otherwise');
})().catch((e) => { console.error(e); process.exit(1); });
