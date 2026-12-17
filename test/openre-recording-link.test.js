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
        ses_01M8ZCJ918RTAZ34J82JTNE1EJ: { state: 'live', live_at: '2026-12-04T02:01:39Z', recording: { state: 'recording', media: { app: 'live', vod_id: '6846' } } },
        ses_01M8ZCH52SXA4PRHKZ8Z0978QM: { state: 'ended', live_at: '2026-12-03T10:00:00Z', ended_at: '2026-12-03T10:02:00Z', recording: { state: 'finalized', media: { app: 'live', vod_id: '6845' } } },
        ses_01M8ZCH52SXA4PRHKZ8Z0978QN: { state: 'ended', recording: { state: 'finalized', media: { app: 'media-hub', vod_id: '9' } } },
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
    media.finalizeVod = async () => { throw new Error('Live must never finalize OpenRestream\'s recording'); };
    media.ingestRtpStop = async () => { throw new Error('Live must never stop OpenRestream\'s ingest'); };

    const mirror = require('../server/openre/mirror');
    mirror.ownsStream = async (id) => sessions.some((s) => s.stream_id === Number(id));
    const history = require('../server/streaming/stream-history');
    // The stream's history as the table would hold it: a part row per partStarted, an end per partEnded.
    const parts = [];
    const ends = [];
    history.partStarted = async (stream, o) => { parts.push({ stream_id: stream.id, ...o }); return true; };
    history.partEnded = async (streamId, vodId, atMs) => { ends.push([streamId, vodId, atMs]); return true; };
    history.partForVod = async (vodId) => parts.find((p) => String(p.vodId) === String(vodId)) || null;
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
    assert.strictEqual(n, 1, 'one earlier session filed (the live one was done, media-hub\'s is not Live\'s)');
    assert.deepStrictEqual(puts.slice(1), [['6845', { stream_id: 3100 }]]);
    assert.strictEqual(recorder.getActiveRecording(3100), null, 'an ended stream is not adopted');
    assert.strictEqual(reads - before, 2, 'the done session is not asked again');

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

    // ── A recording adopted while live is not noted again when its session ends ──
    assert.ok(parts.some((p) => String(p.vodId) === '6846'), 'the adopted recording has its part');
    answers[sessions[0].session_id] = { state: 'ended', live_at: '2026-12-04T02:01:39Z', ended_at: '2026-12-04T02:03:00Z', recording: { state: 'finalized', media: { app: 'live', vod_id: '6846' } } };
    rows = parts.length;
    await link.linkSession(sessions[0]);
    assert.strictEqual(parts.length, rows, 'the part of a recording adopted while live is not written a second time');

    // ── A live session whose recording is only requested is neither adopted nor an ended part ──
    const requested = { session_id: 'ses_01M8ZCH52SXA4PRHKZ8Z0978QS', stream_id: 3223, state: 'live' };
    sessions.push(requested);
    streams[3223] = { id: 3223, is_live: 1, protocol: 'rtmp', user_id: 1, title: 'Mirror' };
    answers[requested.session_id] = { state: 'live', live_at: '2026-12-15T17:55:27Z', recording: { state: 'requested', media: { app: 'live', vod_id: '6850' } } };
    assert.strictEqual(await link.linkSession(requested), '6850');
    assert.strictEqual(recorder.getActiveRecording(3223), null, 'not adopted until OpenRestream says it is recording');
    assert.ok(!parts.some((p) => String(p.vodId) === '6850'), 'and a live session is never an ended part');

    // ── Clips-only, cancelled and failed recordings are not parts; a finalizing one is ──
    const more = [
        { row: { session_id: 'ses_01M8ZCH52SXA4PRHKZ8Z0978QP', stream_id: 3102, state: 'ended' }, answer: { state: 'ended', live_at: '2026-12-15T18:00:00Z', ended_at: '2026-12-15T18:01:00Z', recording: { state: 'finalized', mode: 'clips', media: { app: 'live', vod_id: '6847' } } } },
        { row: { session_id: 'ses_01M8ZCH52SXA4PRHKZ8Z0978QQ', stream_id: 3103, state: 'ended' }, answer: { state: 'ended', live_at: '2026-12-15T18:10:00Z', ended_at: '2026-12-15T18:10:04Z', recording: { state: 'cancelled', mode: 'vod', media: { app: 'live', vod_id: '6848' } } } },
        { row: { session_id: 'ses_01M8ZCH52SXA4PRHKZ8Z0978QR', stream_id: 3105, state: 'ended' }, answer: { state: 'ended', live_at: '2026-12-15T18:20:00Z', ended_at: '2026-12-15T18:20:30Z', recording: { state: 'failed', mode: 'vod', media: { app: 'live', vod_id: '6851' } } } },
        { row: { session_id: 'ses_01M8ZCH52SXA4PRHKZ8Z0978QU', stream_id: 3106, state: 'ended' }, answer: { state: 'ending', live_at: '2026-12-15T18:30:00Z', duration_seconds: 120, recording: { state: 'finalizing', media: { app: 'live', vod_id: '6852' } } } },
    ];
    for (const m of more) {
        sessions.push(m.row);
        streams[m.row.stream_id] = { id: m.row.stream_id, is_live: 0 };
        answers[m.row.session_id] = m.answer;
        assert.strictEqual(await link.linkSession(m.row), m.answer.recording.media.vod_id, 'still filed under the stream');
    }
    assert.ok(!parts.some((p) => ['6847', '6848', '6851'].includes(String(p.vodId))), 'a clips-only, a cancelled and a failed recording are not parts');
    assert.ok(parts.some((p) => String(p.vodId) === '6852' && p.stream_id === 3106 && p.atMs === Date.parse('2026-12-15T18:30:00Z')), 'a recording still finalizing is');
    assert.deepStrictEqual(ends.filter((e) => e[1] === '6852'), [[3106, '6852', Date.parse('2026-12-15T18:30:00Z') + 120000]], 'and ends when the session says it did');

    // ── A recording OpenRestream names after the session ended is linked by the next reconcile ──
    const late = { session_id: 'ses_01M8ZCH52SXA4PRHKZ8Z0978QT', stream_id: 3104, state: 'ended', recent: true };
    sessions.push(late);
    streams[3104] = { id: 3104, is_live: 0 };
    answers[late.session_id] = { state: 'ended', live_at: '2026-12-15T18:11:49Z', ended_at: '2026-12-15T18:11:53Z', recording: { state: 'finalized', media: { app: 'live', vod_id: '6849' } } };
    for (const s of sessions) s.state = 'ended';   // no live row is left by now
    db.all = async (sql) => {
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
