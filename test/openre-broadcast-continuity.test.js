'use strict';

// The OpenRestream workers share the session event contract whether media arrives over RTMP,
// WebRTC/WHIP, or JSMPEG. Use real Live mirror transactions and broadcast claims, but no media
// network, recorder, chat server or external integrations.
const assert = require('node:assert/strict');

process.env.OPENRE_URL = 'http://127.0.0.1:9';
process.env.OV_OAUTH_CLIENT_SECRET = 'fixture-only';
const OWNER = 'usr_01J0000000000000000000000B';

(async () => {
    const db = require('../server/db/database');
    await db.initDb();
    require('../server/indexnow-notify').pingStreamStarted = () => {};
    require('../server/streaming/live-global').schedule = () => {};
    require('../server/streaming/first-media').note = async () => {};
    require('../server/openre/recording-link').linkSession = async () => {};
    db.computeAndCacheStreamAnalytics = async () => {};
    for (const name of ['robotstreamer-service', 'chat-relay-service', 'ai-chatbot-service']) {
        require(`../server/integrations/${name}`).stopForStream = () => {};
    }
    const delivery = require('../server/chat/chat-delivery');
    const lines = [], cards = [];
    delivery.message = (m) => { lines.push(m); return m; };
    delivery.event = (target, event, opts) => { cards.push({ target, event, opts }); return { ok: true }; };
    delivery.after = (_result, callback) => callback?.();

    const liveEvents = require('../server/streaming/live-events');
    const announce = liveEvents.announceGoLive;
    const announcements = [];
    liveEvents.announceGoLive = (...args) => {
        const result = announce(...args);
        announcements.push(result);
        return result;
    };
    const mirror = require('../server/openre/mirror');
    const openre = require('../server/openre/openre-client');
    await db.run("INSERT INTO users (id, username, display_name, stream_key) OVERRIDING SYSTEM VALUE VALUES (801, 'continuity', 'Continuity', 'fixture-personal')");
    const channel = await db.ensureChannel(801);
    const { lastInsertRowid: slot } = await db.createManagedStream({
        user_id: 801, channel_id: channel.id, title: 'Continuity', protocol: 'rtmp', stream_key: 'fixture-slot',
    });
    await db.run("UPDATE managed_streams SET ingest_authority = 'openre' WHERE id = ?", [slot]);
    const emit = (kind, sessionId, revision, payload) => db.getDb().tx(() => mirror.apply({
        source: 'openre', event_type: `openre.session.${kind}`, subject: { id: sessionId, revision },
        actor: { type: 'user', id: OWNER },
        payload: { session_id: sessionId, ...payload },
    }));
    let seq = 0;
    async function start(protocol, at) {
        const sessionId = 'ses_01J0000000000000000000000' + 'BCDEFGHJKMNPQ'[seq++];
        const out = await emit('started', sessionId, 1, {
            external_refs: [{ service: 'live', type: 'managed_stream', id: String(slot) }],
            mirror_to_live: true, protocol, started_at: new Date().toISOString(),
        });
        assert.equal(out.outcome, 'created');
        const { stream_id: id } = await db.get('SELECT stream_id FROM openre_sessions WHERE session_id = ?', [sessionId]);
        if (at) await db.run('UPDATE streams SET created_at = ?, started_at = ? WHERE id = ?', [at, at, id]);
        const before = announcements.length;
        await out.after();
        assert.equal(announcements.length, before + 1);
        await announcements.at(-1);
        const row = await db.getStreamById(id);
        return { sessionId, id, broadcastId: Number(row.broadcast_id) };
    }
    async function end(part, kind, reason) {
        const out = await emit(kind, part.sessionId, 2, {
            ...(kind === 'failed' ? { failure_reason: reason } : { end_reason: reason }),
            ended_at: new Date().toISOString(),
        });
        assert.equal(out.outcome, 'ended');
        return await db.getStreamById(part.id);
    }

    const rtmp = await start('rtmp');
    assert.equal(rtmp.broadcastId, rtmp.id);
    assert.equal((await end(rtmp, 'ended', 'publisher_disconnected')).deliberate_end, 0);
    const whip = await start('webrtc');
    assert.equal(whip.broadcastId, rtmp.id, 'WHIP/WebRTC continues the RTMP broadcast after an unexpected end');
    assert.equal((await end(whip, 'failed', 'lease_expired')).deliberate_end, 0);
    const jsmpeg = await start('jsmpeg');
    assert.equal(jsmpeg.broadcastId, rtmp.id, 'JSMPEG continues the broadcast after the WebRTC worker was lost');
    assert.equal(lines.length, 1, 'one channel live announcement across all three ingest types');
    assert.deepEqual(cards.map(({ opts }) => opts.key), [`live:resume:${rtmp.id}:${whip.id}`, `live:resume:${rtmp.id}:${jsmpeg.id}`]);

    await db.endStream(jsmpeg.id, 'heartbeat_lost');
    const swept = await end(jsmpeg, 'ended', 'end_requested');
    assert.equal(swept.deliberate_end, 1, 'upstream owner End survives even when Live already swept the row');
    assert.equal(swept.end_reason, 'heartbeat_lost', 'the original transport end record stays intact');
    const fresh = await start('rtmp');
    assert.equal(fresh.broadcastId, fresh.id, 'explicit End is not a resumable interruption');

    // Missed events use the same verified terminal reason from OpenRestream's session read.
    await db.endStream(fresh.id, 'heartbeat_lost');
    openre.getSession = async id => {
        assert.equal(id, fresh.sessionId);
        return { id, state: 'ended', end_reason: 'end_requested', revision: 2, ended_at: new Date().toISOString() };
    };
    assert.equal(await mirror.reconcileOnce(), 1);
    assert.equal((await db.getStreamById(fresh.id)).deliberate_end, 1);
    const boundary = await start('webrtc');
    assert.equal(boundary.broadcastId, boundary.id, 'reconciled explicit End also starts a fresh broadcast');

    await end(boundary, 'ended', 'publisher_disconnected');
    await db.run('UPDATE streams SET ended_at = ? WHERE id = ?', ['2026-01-10 12:00:00', boundary.id]);
    const expired = await start('jsmpeg', '2026-01-10 12:30:00');
    assert.equal(expired.broadcastId, expired.id, 'returning exactly at the 30-minute boundary starts a new broadcast');
    assert.equal(lines.length, 4, 'only real new broadcasts announce; not resumed parts');
    assert.equal(cards.length, 2, 'deliberate End and expiry did not create resume cards');

    // Source proof missed: the next part may play, but cannot receive an inherited or fresh ID yet.
    await end(expired, 'ended', 'end_requested');
    const awaiting = await start('rtmp');
    await db.endStream(awaiting.id);  // slot replacement can stop the row before the owner outcome arrives
    const awaitingRow = await db.getStreamById(awaiting.id);
    assert.equal(awaitingRow.end_reason, null);
    const originalEnd = awaitingRow.ended_at;
    const reports = new Map();
    openre.getSession = async id => {
        const reply = reports.get(id);
        if (reply instanceof Error) throw reply;
        return { id, state: 'live', revision: 1, ...reply };
    };
    const beforeNotification = lines.length;
    const beforeCards = cards.length;
    reports.set(awaiting.sessionId, Error('temporary unavailable'));
    assert.equal(await mirror.reconcileOnce(), 0);
    assert.equal((await mirror.sessionForStream(awaiting.id)).state, 'detached');
    assert.equal((await db.getStreamById(awaiting.id)).is_live, 0, 'an unproved outcome cannot revive the swept stream');
    const pending = await start('webrtc');
    assert.equal((await db.getStreamById(pending.id)).is_live, 1, 'playback is available while identity is deferred');
    assert.equal((await db.getStreamById(pending.id)).broadcast_id, null);
    assert.equal((await db.getStreamById(pending.id)).broadcast_announced_at, null);
    assert.equal(lines.length, beforeNotification, 'no fresh announcement while the End is unknown');
    assert.equal(cards.length, beforeCards, 'no false continuation while the End is unknown');

    reports.set(awaiting.sessionId, { state: 'ending', revision: 3, end_reason: 'publisher_disconnected' });
    assert.equal(await mirror.reconcileOnce(), 0, 'an ending snapshot is not terminal evidence');
    assert.equal((await mirror.sessionForStream(awaiting.id)).state, 'detached');
    assert.equal((await db.getStreamById(pending.id)).broadcast_id, null);

    reports.set(awaiting.sessionId, { id: pending.sessionId, state: 'ended', revision: 4, end_reason: 'end_requested' });
    assert.equal(await mirror.reconcileOnce(), 0, 'an answer for another session cannot close either binding');
    assert.equal((await db.getStreamById(pending.id)).is_live, 1);
    assert.equal((await mirror.sessionForStream(awaiting.id)).state, 'detached');

    async function until(predicate) {
        for (let attempt = 0; attempt < 150; attempt++) {
            if (await predicate()) return;
            await new Promise(resolve => setTimeout(resolve, 20));
        }
        throw new Error('current part did not announce after verified terminal outcome');
    }
    reports.set(awaiting.sessionId, { state: 'ended', revision: 4, end_reason: 'end_requested', ended_at: new Date().toISOString() });
    assert.equal(await mirror.reconcileOnce(), 1, 'detached lookup retries after the first temporary failure');
    await until(async () => Number((await db.getStreamById(pending.id)).broadcast_id) === pending.id && lines.length === beforeNotification + 1);
    const proved = await db.getStreamById(awaiting.id);
    assert.equal(proved.deliberate_end, 1);
    assert.equal(proved.end_reason, 'streamer', 'late proof may fill an otherwise missing stop reason');
    assert.deepEqual(proved.ended_at, originalEnd, 'late proof does not move the original stop');
    assert.equal(cards.length, beforeCards, 'a real End is never presented as a recovery');

    // The same uncertainty is not a permanent split: a genuine transport end still resumes once known.
    await db.endStream(pending.id, 'heartbeat_lost');
    reports.set(pending.sessionId, Error('temporary unavailable'));
    assert.equal(await mirror.reconcileOnce(), 0);
    const next = await start('jsmpeg');
    assert.equal((await db.getStreamById(next.id)).broadcast_id, null);
    assert.equal(lines.length, beforeNotification + 1);
    reports.set(pending.sessionId, { state: 'failed', revision: 3, failure_reason: 'lease_expired', ended_at: new Date().toISOString() });
    assert.equal(await mirror.reconcileOnce(), 1);
    await until(async () => Number((await db.getStreamById(next.id)).broadcast_id) === pending.id && cards.length === beforeCards + 1);
    assert.equal(lines.length, beforeNotification + 1, 'proof of interruption adds no second go-live announcement');
    assert.equal((await db.getStreamById(pending.id)).deliberate_end, 0);
    assert.equal((await emit('ended', pending.sessionId, 2, { end_reason: 'end_requested' })).outcome, 'stale');
    assert.equal(Number((await db.getStreamById(next.id)).broadcast_id), pending.id, 'late stale outcome never rewrites an issued ID');

    const obsolete = Number((await db.createStream({ user_id: 801, channel_id: channel.id, managed_stream_id: slot,
        title: 'Ended before proof', protocol: 'rtmp' })).lastInsertRowid);
    await db.endStream(obsolete, 'streamer');
    await liveEvents.announceGoLive({ id: obsolete, user_id: 801 }, { username: 'continuity' }, { onlyCurrent: true });
    const obsoleteRow = await db.getStreamById(obsolete);
    assert.equal(obsoleteRow.broadcast_id, null, 'post-proof first attempt cannot assign to a stopped binding');
    assert.equal(obsoleteRow.broadcast_announced_at, null);

    console.log('openre broadcast continuity: three ingest types, one broadcast, explicit End (event and reconcile), exact grace expiry, offline proof retry and live-but-unannounced successor');
    await globalThis.__ovLiveTestDbClose?.();
    process.exit(0);
})().catch(error => { console.error(error); process.exit(1); });
