'use strict';

// Always on (OpenRestream #727): OpenRestream plays a channel's recordings again while nobody is live and says
// `rerun: true` in its openre.session.* events. Live must never take that for the streamer going live: no `streams`
// row (so no went-live mail, push, post, XP, Rundown, live count or "live now"), nothing to announce after the commit.
// With LIVE_RERUNS off nothing is written; on, the rerun is kept apart, shown on the channel only while the streamer is
// not live, closed by its end event or by reconcile when OpenRestream no longer plays it.

const assert = require('assert');

process.env.OPENRE_URL = 'http://127.0.0.1:9';   // configured; every call below is stubbed
process.env.OV_OAUTH_CLIENT_SECRET = 'test-secret';
delete process.env.LIVE_RERUNS;

const SES = (n) => `ses_01J0000000000000000000R${String(n).padStart(3, '0')}`;

(async () => {
    const db = require('../server/db/database');
    await db.initDb();
    const d = db.getDb();
    await d.prepare("INSERT INTO users (id, username, display_name, password_hash) OVERRIDING SYSTEM VALUE VALUES (811, 'looper', 'Looper', 'x')").run();
    const slot = Number((await db.createManagedStream({ user_id: 811, title: 'Main', protocol: 'rtmp', streaming_method: 'obs', stream_key: 'k'.repeat(32) })).lastInsertRowid);
    await db.run("UPDATE managed_streams SET ingest_authority = 'openre', openre_stream_id = 'std_01J0000000000000000000000R' WHERE id = ?", [slot]);

    const mirror = require('../server/openre/mirror');
    const reruns = require('../server/openre/reruns');
    const client = require('../server/openre/openre-client');
    const event = (type, n, revision, extra = {}) => ({
        event_id: `evt_rerun_${type}_${n}_${revision}`, event_type: `openre.session.${type}`, version: 1, source: 'openre',
        subject: { type: 'ingest_session', id: SES(n), revision },
        payload: { session_id: SES(n), external_refs: [{ service: 'live', type: 'managed_stream', id: String(slot) }],
            mirror_to_live: true, protocol: 'rtmp', started_at: new Date().toISOString(), ...extra },
    });
    const apply = (e) => d.tx(() => mirror.apply(e));
    const liveRows = async () => (await d.prepare('SELECT count(*)::int AS n FROM streams WHERE user_id = 811 AND is_live = 1').get()).n;
    const stateOf = async (n) => (await d.prepare('SELECT state FROM openre_sessions WHERE session_id = ?').get(SES(n)))?.state || null;

    // Off: taken, nothing written, never a live stream.
    const off = await apply(event('started', 1, 1, { rerun: true }));
    assert.strictEqual(off.outcome, 'rerun_off');
    assert.strictEqual(off.after, undefined, 'nothing runs after the commit: nobody is told');
    assert.strictEqual(await liveRows(), 0, 'a rerun is no live stream');
    assert.strictEqual(await stateOf(1), null, 'nothing is kept while LIVE_RERUNS is off');
    assert.strictEqual(await reruns.forChannel(811), null);
    console.log('  ✓ off: a rerun\'s start writes nothing and is never a live stream');

    process.env.LIVE_RERUNS = '1';
    // On: kept apart as a rerun, no stream row, nothing to announce; the channel says a rerun plays.
    const on = await apply(event('started', 2, 1, { rerun: true }));
    assert.strictEqual(on.outcome, 'rerun');
    assert.strictEqual(on.after, undefined, 'no went-live mail, push or post');
    assert.strictEqual(await liveRows(), 0, 'not counted as live, not in "live now"');
    assert.strictEqual(await stateOf(2), 'rerun');
    assert.strictEqual((await d.prepare('SELECT stream_id FROM openre_sessions WHERE session_id = ?').get(SES(2))).stream_id, null);
    assert.strictEqual((await db.getLiveStreams()).filter((s) => Number(s.user_id) === 811).length, 0);
    const shown = await reruns.forChannel(811);
    assert.deepStrictEqual({ rerun: shown.rerun, slot: shown.managed_stream_id }, { rerun: true, slot });
    assert.strictEqual('session_id' in shown, false, 'the public answer names no OpenRestream session');
    assert.strictEqual((await apply(event('started', 2, 1, { rerun: true }))).outcome, 'stale', 'a redelivery changes nothing');
    assert.deepStrictEqual((await reruns.list()).map((r) => r.session_id), [SES(2)], 'the operator sees it apart');
    console.log('  ✓ on: a rerun is kept apart, no stream and nobody told; the channel says a rerun plays');

    // Not the streamer's to show: switched off on OpenRestream's side, or an unlisted slot.
    assert.strictEqual((await apply(event('started', 3, 1, { rerun: true, mirror_to_live: false }))).outcome, 'not_mirrored');
    await db.run('UPDATE managed_streams SET unlisted = true WHERE id = ?', [slot]);
    assert.strictEqual(await reruns.forChannel(811), null, 'an unlisted slot\'s rerun is on no channel page');
    await db.run('UPDATE managed_streams SET unlisted = false WHERE id = ?', [slot]);
    console.log('  ✓ without mirror_to_live, or on an unlisted slot, the rerun is not shown');

    // The streamer goes live: the real stream is a stream as always, and the rerun is not shown beside it, also before
    // OpenRestream's end of the rerun arrives.
    const real = await apply(event('started', 4, 1));
    assert.strictEqual(real.outcome, 'created');
    assert.strictEqual(typeof real.after, 'function', 'a real start is announced');
    assert.strictEqual(await liveRows(), 1);
    assert.strictEqual(await reruns.forChannel(811), null, 'a real stream always wins');
    const ended = await apply(event('ended', 2, 2, { rerun: true, end_reason: 'streamer_live', ended_at: new Date().toISOString() }));
    assert.strictEqual(ended.outcome, 'recorded');
    assert.strictEqual(ended.after, undefined);
    assert.strictEqual(await stateOf(2), 'ended');
    assert.strictEqual(await liveRows(), 1, 'the rerun\'s end does not end the real stream');
    const realStream = (await d.prepare('SELECT stream_id FROM openre_sessions WHERE session_id = ?').get(SES(4))).stream_id;
    await db.endStream(realStream, 'streamer');
    console.log('  ✓ a real stream takes over; the rerun\'s end touches only the rerun');

    // Reconcile: OpenRestream still plays it → confirmed; it does not know it any more → closed. An outage changes
    // nothing, and a rerun nobody confirmed for FRESH_MIN is not shown.
    assert.strictEqual((await apply(event('started', 5, 1, { rerun: true }))).outcome, 'rerun');
    const realGet = client.getSession;
    let answer;
    client.getSession = async (id) => { if (answer instanceof Error) throw answer; return answer && { id, ...answer }; };
    try {
        await db.run("UPDATE openre_sessions SET confirmed_at = datetime('now', '-10 minutes') WHERE session_id = ?", [SES(5)]);
        assert.strictEqual(await reruns.forChannel(811), null, 'an unconfirmed rerun fades');
        answer = { state: 'live', revision: 1, rerun: true };
        assert.strictEqual(await reruns.reconcile(), 0);
        assert.ok(await reruns.forChannel(811), 'confirmed again, shown again');
        answer = Object.assign(new Error('down'), { status: 503 });
        assert.strictEqual(await reruns.reconcile(), 0);
        assert.strictEqual(await stateOf(5), 'rerun', 'an outage is no end');
        answer = Object.assign(new Error('gone'), { status: 404 });
        await mirror.reconcileOnce();
        assert.strictEqual(await stateOf(5), 'ended', 'a lost end event never leaves a rerun on the channel');
        assert.strictEqual(await reruns.forChannel(811), null);
        assert.strictEqual(await liveRows(), 0);
    } finally { client.getSession = realGet; }
    console.log('  ✓ reconcile confirms a rerun that plays and closes one OpenRestream no longer has');

    console.log('openre reruns: all checks passed');
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
