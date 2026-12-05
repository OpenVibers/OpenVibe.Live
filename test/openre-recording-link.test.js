'use strict';
// A robot's (or WHIP encoder's) stream on an OpenRestream slot is recorded by OpenRestream, into a Media VOD made before
// Live had a stream row for it (12-04: the owner's 2:22 Adeept stream read "Not recorded", VOD 6846 had no stream_id,
// and Live's own recorder tried and failed to tap its SFU every 90 s for the whole stream). Live files the VOD under its
// stream once, adopts it as the live stream's recording (Clip button, auto-clips, previews) without ever finalizing it,
// never starts its own, and backfills the earlier sessions.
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
        ses_01M8ZCH52SXA4PRHKZ8Z0978QM: { state: 'ended', recording: { state: 'finalized', media: { app: 'live', vod_id: '6845' } } },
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
    history.partStarted = async () => {};
    history.partEnded = async () => {};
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

    process.stdout.write('openre recording link: filed under the stream once, adopted while live, never tapped or finalized by Live, backfilled\n');
    process.exit(0);
})().catch((e) => { process.stderr.write(String(e && e.stack || e) + '\n'); process.exit(1); });
