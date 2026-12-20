'use strict';
// A robot's (or WHIP encoder's) stream on an OpenRestream slot is recorded by OpenRestream, into a Media VOD made before
// Live had a stream row for it (12-04: the owner's 2:22 Adeept stream read "Not recorded", VOD 6846 had no stream_id,
// and Live's own recorder tried and failed to tap its SFU every 90 s for the whole stream). Live files the VOD under its
// stream once, adopts it as the live stream's recording (Clip button, auto-clips, previews) without ever finalizing it,
// never starts its own, and backfills the earlier sessions. A session that ended before a live pass could adopt it
// (12-15, stream 3371: four seconds, its 2 s recording fine) still gets its part in the stream's history, and a session
// whose recording OpenRestream names only after the end is asked again for a while.
const assert = require('assert');

process.env.NODE_ENV = 'test';
const logs = [];
console.log = (...a) => logs.push(a.join(' '));
console.warn = () => {};

(async () => {
    const db = require('../server/db/database');
    const streams = { 3222: { id: 3222, is_live: 1, protocol: 'webrtc', user_id: 1, title: 'Adeept' }, 3100: { id: 3100, is_live: 0 } };
    const sessions = [
        { session_id: 'ses_01M8ZCJ918RTAZ34J82JTNE1EJ', stream_id: 3222, state: 'live' },
        { session_id: 'ses_01M8ZCH52SXA4PRHKZ8Z0978QM', stream_id: 3100, state: 'ended' },
        { session_id: 'ses_01M8ZCH52SXA4PRHKZ8Z0978QN', stream_id: 3101, state: 'ended' },
    ];
    db.getStreamById = async (id) => streams[id] || null;
    db.all = async (sql) => (/FROM openre_sessions/.test(sql) ? sessions.filter((s) => s.stream_id) : []);
    db.get = async () => null;
    db.run = async () => ({ changes: 1 });
    db.resolveStreamRecordingMode = async () => 'vod';

    const client = require('../server/openre/openre-client');
    client.enabled = () => true;
    const answers = {
        ses_01M8ZCJ918RTAZ34J82JTNE1EJ: { state: 'live', live_at: '2026-12-04T02:01:39Z', recording: { state: 'recording', mode: 'vod', media: { app: 'live', vod_id: '6846' } } },
        ses_01M8ZCH52SXA4PRHKZ8Z0978QM: { state: 'ended', live_at: '2026-12-03T10:00:00Z', ended_at: '2026-12-03T10:02:00Z', recording: { state: 'finalized', mode: 'vod', media: { app: 'live', vod_id: '6845' } } },
        ses_01M8ZCH52SXA4PRHKZ8Z0978QN: { state: 'ended', recording: { state: 'finalized', mode: 'vod', media: { app: 'media-hub', vod_id: '9' } } },
    };
    let reads = 0;
    client.getSession = async (id) => { reads++; return answers[id] || null; };

    const media = require('../server/media-client');
    const puts = [];
    const filed = {};
    media.updateVod = async (id, fields) => {
        puts.push([id, fields]);
        if (filed[id] != null && filed[id] !== fields.stream_id) { const e = new Error('VOD is already filed under another stream'); e.status = 409; throw e; }
        filed[id] = fields.stream_id;
        return { vod: { id } };
    };
    const mediaStatus = {};
    const mediaPlayable = {};
    media.getVod = async (id) => ({ id, stream_id: filed[id], status: mediaStatus[id] || 'ready', readiness: { playable: mediaPlayable[id] !== false } });
    media.finalizeVod = async () => { throw new Error('Live must never finalize OpenRestream\'s recording'); };
    media.ingestRtpStop = async () => { throw new Error('Live must never stop OpenRestream\'s ingest'); };

    const mirror = require('../server/openre/mirror');
    mirror.ownsStream = async (id) => sessions.some((s) => s.stream_id === Number(id));
    const history = require('../server/streaming/stream-history');
    const parts = [];
    const ends = [];
    let historyBusy = false;
    history.partStarted = async () => { assert.fail('External recordings do not announce live history parts'); };
    history.partEnded = async () => { assert.fail('External recordings do not close native history parts'); };
    history.partRecorded = async (streamId, { vodId, startMs, endMs }) => {
        if (historyBusy) return false;
        if (!parts.some(p => p.stream_id === streamId && p.vodId === vodId)) {
            parts.push({ stream_id: streamId, vodId, atMs: startMs });
            ends.push([streamId, vodId, endMs]);
        }
        return true;
    };
    const recorder = require('../server/streaming/recorder');
    const link = require('../server/openre/recording-link');

    // ── Live never starts its own recording of a stream OpenRestream ingests ──
    let tapped = 0;
    recorder._startRtpRecording = async () => { tapped++; };
    recorder._createVod = async () => { tapped++; return '1'; };
    await recorder.startRecording(3222, 'webrtc', {}, { mode: 'vod' });
    await recorder.reconcileLiveRecordings();
    assert.strictEqual(tapped, 0, 'no SFU tap for an OpenRestream stream');
    assert.ok(!logs.some((l) => /Auto-healing recording for live webrtc stream 3222/.test(l)), 'and no heal attempt every 90 s');

    // ── A live session: filed once, adopted as the stream's recording ──
    const vod = await link.linkSession(sessions[0]);
    assert.strictEqual(vod, '6846');
    assert.deepStrictEqual(puts, [['6846', { stream_id: 3222 }]], 'the VOD is filed under Live\'s stream');
    const rec = recorder.getActiveRecording(3222);
    assert.ok(rec && rec.vodId === '6846' && rec.type === 'external', 'the live stream has a recording the Clip button finds');
    assert.strictEqual(rec.startedAt, Date.parse('2026-12-04T02:01:39Z'), 'timed from when the session went live');
    await link.linkSession(sessions[0]);
    assert.strictEqual(puts.length, 1, 'the next reconcile files nothing again');
    assert.strictEqual(recorder.getActiveRecording(3222), rec, 'and keeps the same recording');

    // ── The stream ends: Live lets go, OpenRestream finalizes ──
    recorder.stopRecording(3222);
    await new Promise((r) => setImmediate(r));
    assert.strictEqual(recorder.getActiveRecording(3222), null);

    // ── Backfill: earlier sessions, once; another app's VOD is not Live's to file ──
    const before = reads;
    const n = await link.backfill();
    assert.strictEqual(n, 2, 'reattach active recording state and import the ended recording; the other app is untouched');
    assert.deepStrictEqual(puts.slice(1), [['6845', { stream_id: 3100 }]]);
    assert.strictEqual(recorder.getActiveRecording(3100), null, 'an ended stream is not adopted');
    assert.strictEqual(reads - before, 3, 'history for an adopted live session has not been acknowledged');

    // ── The recording of a session that ended before it was adopted is the stream's part ──
    const endedPart = parts.filter((p) => String(p.vodId) === '6845');
    assert.strictEqual(endedPart.length, 1, 'one part, in the stream the session was mirrored into');
    assert.strictEqual(endedPart[0].stream_id, 3100);
    assert.strictEqual(endedPart[0].atMs, Date.parse('2026-12-03T10:00:00Z'), 'starting when the session went live');
    assert.deepStrictEqual(ends.filter((e) => e[1] === '6845'), [[3100, '6845', Date.parse('2026-12-03T10:02:00Z')]], 'and ending when it ended');
    assert.ok(logs.some((l) => /recording 6845 of ended session .* is stream 3100's part/.test(l)), 'and it is said in the log');
    let rows = parts.length;
    await link.linkSession(sessions[1]);
    assert.strictEqual(parts.length, rows, 'asked again, it is not noted twice');

    // Adoption is for clips and previews. It must not make full replay promises before the file is ready.
    assert.ok(!parts.some(p => p.vodId === '6846'));
    answers[sessions[0].session_id] = {
        state: 'ended', live_at: '2026-12-04T02:01:39Z', ended_at: '2026-12-04T02:03:00Z',
        recording: { state: 'requested', mode: 'vod', media: { app: 'live', vod_id: '6846' } },
    };
    assert.strictEqual(await link.linkSession(sessions[0]), null);
    assert.strictEqual(link.linked(sessions[0].session_id), false);
    assert.ok(!parts.some(p => p.vodId === '6846'));
    answers[sessions[0].session_id].recording.state = 'finalizing';
    assert.strictEqual(await link.linkSession(sessions[0]), null);
    assert.ok(!parts.some(p => p.vodId === '6846'));
    answers[sessions[0].session_id].recording.state = 'finalized';
    mediaStatus['6846'] = 'processing';
    assert.strictEqual(await link.linkSession(sessions[0]), '6846');
    assert.strictEqual(link.linked(sessions[0].session_id), false);
    assert.ok(!parts.some(p => p.vodId === '6846'));
    mediaStatus['6846'] = 'ready';
    mediaPlayable['6846'] = false;
    assert.strictEqual(await link.linkSession(sessions[0]), '6846');
    assert.strictEqual(link.linked(sessions[0].session_id), false, 'ready metadata does not prove playable bytes');
    assert.ok(!parts.some(p => p.vodId === '6846'));
    mediaPlayable['6846'] = true;
    historyBusy = true;
    assert.strictEqual(await link.linkSession(sessions[0]), '6846');
    assert.strictEqual(link.linked(sessions[0].session_id), false, 'Media put is not a history receipt');
    historyBusy = false;
    const putBefore = puts.length;
    assert.deepStrictEqual(await Promise.all([link.linkSession(sessions[0]), link.linkSession(sessions[0])]), ['6846', '6846']);
    assert.strictEqual(puts.length, putBefore, 'no duplicate attachment on history retry');
    assert.strictEqual(parts.filter(p => p.vodId === '6846').length, 1, 'both callers share the complete write');
    assert.ok(link.linked(sessions[0].session_id));

    const clips = { session_id: 'clips-only', stream_id: 3223 };
    streams[3223] = { id: 3223, is_live: 1, protocol: 'rtmp' };
    const clipSession = { state: 'live', protocol: 'rtmp', live_at: '2026-12-15T18:00:00Z',
        recording: { state: 'recording', mode: 'clips', media: { app: 'live', vod_id: '6847' } } };
    assert.strictEqual(await link.linkSession(clips, clipSession), '6847');
    assert.ok(recorder.canServerClip(3223), 'the external clips-only source is still available while live');
    assert.ok(recorder.getActiveRecording(3223).clipsOnly);
    recorder.stopRecording(3223);
    const clipEnd = { ...clipSession, state: 'ended', recording: { ...clipSession.recording, state: 'finalized' } };
    assert.strictEqual(await link.linkSession(clips, clipEnd), null);
    assert.ok(link.linked(clips.session_id), 'clips-only has no pending replay');
    assert.ok(!parts.some(p => p.vodId === '6847'));

    for (const state of ['cancelled', 'failed']) {
        const row = { session_id: state, stream_id: 3223 };
        assert.strictEqual(await link.linkSession(row, { ...clipEnd, recording: { ...clipEnd.recording, mode: 'vod', state } }), null);
        assert.ok(link.linked(row.session_id));
        assert.ok(!parts.some(p => p.vodId === '6847'));
    }

    // ── A recording OpenRestream names after the session ended is linked by the next reconcile ──
    const late = { session_id: 'ses_01M8ZCH52SXA4PRHKZ8Z0978QT', stream_id: 3104, state: 'ended', recent: true };
    sessions.push(late);
    streams[3104] = { id: 3104, is_live: 0 };
    answers[late.session_id] = { state: 'ended', live_at: '2026-12-15T18:11:49Z', ended_at: '2026-12-15T18:11:53Z', recording: { state: 'finalized', mode: 'vod', media: { app: 'live', vod_id: '6849' } } };
    for (const s of sessions) s.state = 'ended';   // no live row is left by now
    db.all = async (sql) => {
        if (/o\.state = 'detached'/.test(sql)) return sessions.filter((s) => s.state === 'detached' && s.stream_id && s.recent);
        if (/state = 'live'/.test(sql)) return sessions.filter((s) => s.state === 'live' && s.stream_id);
        if (/state IN/.test(sql)) return sessions.filter((s) => s.stream_id && s.recent);   // the reconcile's recently ended rows
        if (/FROM openre_sessions/.test(sql)) return sessions.filter((s) => s.stream_id);   // the backfill's
        return [];
    };
    assert.strictEqual(link.linked(late.session_id), false, 'nothing is linked before the reconcile');
    const asked = reads;
    assert.strictEqual(await mirror.reconcileOnce(), 0);
    assert.strictEqual(reads - asked, 1, 'only the session whose recording is not linked yet is asked');
    assert.deepStrictEqual(puts[puts.length - 1], ['6849', { stream_id: 3104 }], 'the late recording is filed under its stream');
    assert.ok(parts.some((p) => String(p.vodId) === '6849' && p.stream_id === 3104 && p.atMs === Date.parse('2026-12-15T18:11:49Z')), 'and is its part');
    assert.strictEqual(link.linked(late.session_id), true);
    await mirror.reconcileOnce();
    assert.strictEqual(reads - asked, 1, 'linked: the next pass asks nothing more');

    // ── A VOD filed under another stream is never retried ──
    link._reset();
    filed['6846'] = 4000;
    assert.strictEqual(await link.linkSession(sessions[0]), null);
    const tries = puts.length;
    await link.linkSession(sessions[0]);
    assert.strictEqual(puts.length, tries, 'a 409 is remembered');

    // ── OpenRestream unreachable or no recording yet: nothing, and no throw ──
    link._reset();
    client.getSession = async () => { throw new Error('down'); };
    assert.strictEqual(await link.linkSession(sessions[0]), null);
    assert.strictEqual(await link.linkSession({ session_id: 'x', stream_id: 0 }), null);
    assert.strictEqual(link.vodOf({ recording: { state: 'pending', media: null } }), null);
    assert.deepStrictEqual(link.vodOf({ recording: { state: 'recording', mode: 'clips', media: { app: 'live', vod_id: 7 } } }), { vodId: '7', state: 'recording', mode: 'clips' });

    process.stdout.write('openre recording link: filed under the stream once, adopted while live, noted as the part of an ended session, never tapped or finalized by Live, backfilled\n');
    process.exit(0);
})().catch((e) => { process.stderr.write(String(e && e.stack || e) + '\n'); process.exit(1); });
