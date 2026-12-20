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
    const authority = require('../server/openre/authority');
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
    const toIso = sql => new Date(sql.replace(' ', 'T') + 'Z').toISOString();
    async function start(protocol, at) {
        const sessionId = 'ses_01J0000000000000000000000' + 'BCDEFGHJKMNPQRST'[seq++];
        const out = await emit('started', sessionId, 1, {
            external_refs: [{ service: 'live', type: 'managed_stream', id: String(slot) }],
            mirror_to_live: true, protocol, started_at: at ? toIso(at) : new Date().toISOString(),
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
    async function end(part, kind, reason, endedAt = new Date().toISOString()) {
        const out = await emit(kind, part.sessionId, 2, {
            ...(kind === 'failed' ? { failure_reason: reason } : { end_reason: reason }),
            ended_at: endedAt,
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

    await end(boundary, 'ended', 'publisher_disconnected', '2026-01-10T12:00:00Z');
    await db.run('UPDATE streams SET ended_at = ? WHERE id = ?', ['2026-01-10 12:00:00', boundary.id]);
    const expired = await start('jsmpeg', '2026-01-10 12:30:00');
    assert.equal(expired.broadcastId, expired.id, 'returning exactly at the 30-minute boundary starts a new broadcast');
    assert.equal(lines.length, 4, 'only real new broadcasts announce; not resumed parts');
    assert.equal(cards.length, 2, 'deliberate End and expiry did not create resume cards');

    // Source proof missed: the next part may play, but cannot receive an inherited or fresh ID yet.
    await end(expired, 'ended', 'end_requested');
    // Use one ordered source clock for this delayed-proof sequence. Local projection
    // deliberately still stops 'awaiting' at receipt time, after the successor started.
    const chainTime = Date.now();
    const sqlAt = (back) => new Date(chainTime - back).toISOString().replace('T', ' ').slice(0, 19);
    const awaiting = await start('rtmp', sqlAt(120000));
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
    const pending = await start('webrtc', sqlAt(90000));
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
    reports.set(awaiting.sessionId, { state: 'ended', revision: 4, end_reason: 'end_requested', ended_at: toIso(sqlAt(100000)) });
    assert.equal(await mirror.reconcileOnce(), 1, 'detached lookup retries after the first temporary failure');
    await until(async () => Number((await db.getStreamById(pending.id)).broadcast_id) === pending.id && lines.length === beforeNotification + 1);
    const proved = await db.getStreamById(awaiting.id);
    assert.equal(proved.deliberate_end, 1);
    assert.equal(proved.end_reason, 'streamer', 'late proof may fill an otherwise missing stop reason');
    assert.deepEqual(proved.ended_at, originalEnd, 'late proof does not move the original stop');
    assert.equal(cards.length, beforeCards, 'a real End is never presented as a recovery');

    // The same uncertainty is not a permanent split: a genuine transport end still resumes once known.
    await db.endStream(pending.id, 'heartbeat_lost');
    await db.run('UPDATE streams SET ended_at = ? WHERE id = ?', [sqlAt(70000), pending.id]);
    reports.set(pending.sessionId, Error('temporary unavailable'));
    assert.equal(await mirror.reconcileOnce(), 0);
    const next = await start('jsmpeg', sqlAt(60000));
    assert.equal((await db.getStreamById(next.id)).broadcast_id, null);
    assert.equal(lines.length, beforeNotification + 1);
    reports.set(pending.sessionId, { state: 'failed', revision: 3, failure_reason: 'lease_expired', ended_at: toIso((await db.getStreamById(pending.id)).ended_at) });
    assert.equal(await mirror.reconcileOnce(), 1);
    await until(async () => Number((await db.getStreamById(next.id)).broadcast_id) === pending.id && cards.length === beforeCards + 1);
    assert.equal(lines.length, beforeNotification + 1, 'proof of interruption adds no second go-live announcement');
    assert.equal((await db.getStreamById(pending.id)).deliberate_end, 0);
    assert.equal((await emit('ended', pending.sessionId, 2, { end_reason: 'end_requested' })).outcome, 'stale');
    assert.equal(Number((await db.getStreamById(next.id)).broadcast_id), pending.id, 'late stale outcome never rewrites an issued ID');

    // Another interruption before proof must not turn the ended, unassigned middle part into the root.
    // The newest part is native this time; once it has media, late proof must wake it above the transient retries.
    await db.endStream(next.id, 'heartbeat_lost');
    await db.run('UPDATE streams SET ended_at = ? WHERE id = ?', [sqlAt(30000), next.id]);
    reports.set(next.sessionId, Error('unavailable for the first part'));
    assert.equal(await mirror.reconcileOnce(), 0);
    const middle = await start('webrtc', sqlAt(20000));
    assert.equal((await db.getStreamById(middle.id)).broadcast_id, null);
    await end(middle, 'ended', 'publisher_disconnected', toIso(sqlAt(7000)));
    await db.run('UPDATE streams SET ended_at = ? WHERE id = ?', [sqlAt(7000), middle.id]);
    const native = Number((await db.createStream({ user_id: 801, channel_id: channel.id, managed_stream_id: slot,
        title: 'Native successor', protocol: 'rtmp' })).lastInsertRowid);
    await db.noteStreamMedia(native);
    const quiet = lines.length;
    await liveEvents.announceGoLive(await db.getStreamById(native), { username: 'continuity' });
    assert.equal((await db.getStreamById(native)).broadcast_id, null, 'an older unproved end blocks all later unassigned parts');
    assert.equal((await db.getStreamById(native)).broadcast_announced_at, null);
    reports.set(next.sessionId, { state: 'ended', revision: 2, end_reason: 'publisher_disconnected', ended_at: toIso(sqlAt(30000)) });
    assert.equal(await mirror.reconcileOnce(), 1);
    await until(async () => Number((await db.getStreamById(native)).broadcast_id) === pending.id
        && Boolean((await db.getStreamById(native)).broadcast_announced_at));
    assert.equal(lines.length, quiet, 'the native continuation does not announce a second go-live');
    await until(async () => cards.some(({ opts }) => opts.key === `live:resume:${pending.id}:${native}`));
    const resumed = cards.find(({ opts }) => opts.key === `live:resume:${pending.id}:${native}`);
    const nativeRow = await db.getStreamById(native);
    const renderedGap = Math.max(1, Math.round((Date.parse(nativeRow.started_at.replace(' ', 'T') + 'Z') - Date.parse(sqlAt(7000).replace(' ', 'T') + 'Z')) / 1000));
    assert.equal(resumed.event.gap_s, renderedGap, 'the card measures from the immediate middle part, not the root');

    // A process can stop after assigning the ID but before claiming its announcement. Resume it, once.
    await db.endStream(native, 'streamer');
    const crashSession = 'ses_01J0000000000000000000000P';
    const crashStart = await emit('started', crashSession, 1, {
        external_refs: [{ service: 'live', type: 'managed_stream', id: String(slot) }],
        mirror_to_live: true, protocol: 'webrtc', started_at: new Date().toISOString(),
    });
    assert.equal(crashStart.outcome, 'created');
    const { stream_id: crashId } = await db.get('SELECT stream_id FROM openre_sessions WHERE session_id = ?', [crashSession]);
    assert.equal(await db.resolveStreamBroadcastId(await db.getStreamById(crashId), { onlyCurrent: true }), Number(crashId));
    assert.equal((await db.getStreamById(crashId)).broadcast_announced_at, null);
    await mirror.reconcileOnce();
    await until(async () => Boolean((await db.getStreamById(crashId)).broadcast_announced_at));
    assert.equal(lines.length, quiet + 1, 'a new broadcast still announces after its process stops between ID and claim');
    await db.endStream(crashId, 'streamer');

    // A mirrored start can be delivered before the old end; Live then creates the successor
    // before putting a local end on the old part. A reserved RTMP row is even older than that.
    async function occurrenceFixture(tag, { attached, proofBefore, deliberate, elapsed, nativeSuccessor, rollback, sourceClock, reservationBeforeEnd, between, later, legacyReservation }) {
        const { lastInsertRowid: freshSlot } = await db.createManagedStream({
            user_id: 801, channel_id: channel.id, title: 'Clock ' + tag, protocol: 'rtmp', stream_key: 'fixture-clock-' + tag,
        });
        await db.run("UPDATE managed_streams SET ingest_authority = 'openre' WHERE id = ?", [freshSlot]);
        const refs = [{ service: 'live', type: 'managed_stream', id: String(freshSlot) }];
        const first = 'ses_01J00000000000000000000' + tag + '0';
        const second = 'ses_01J00000000000000000000' + tag + '1';
        const sourceStart = sourceClock ? new Date(sourceClock) : new Date(Math.floor((Date.now() - 90000) / 1000) * 1000 + 900);
        const sourceEnd = new Date(sourceStart.getTime() - elapsed);
        const projectedBeforeEnd = new Date(sourceStart.getTime() - 10000).toISOString();
        const projectStop = new Date(sourceStart.getTime() + 15000).toISOString();
        const oldResult = await emit('started', first, 1, {
            external_refs: refs, protocol: 'rtmp', mirror_to_live: true,
            started_at: new Date(sourceEnd.getTime() - 60000).toISOString(),
        });
        assert.equal(oldResult.outcome, 'created');
        const old = (await db.get('SELECT stream_id FROM openre_sessions WHERE session_id = ?', [first])).stream_id;
        await oldResult.after();
        await announcements.at(-1);
        assert.equal(Number((await db.getStreamById(old)).broadcast_id), Number(old));
        let reserved = null;
        if (attached) {
            reserved = Number((await db.createStream({ user_id: 801, channel_id: channel.id, managed_stream_id: freshSlot,
                protocol: 'rtmp', title: 'RTMP reservation', awaitOpenrePublication: true })).lastInsertRowid);
            await db.run('UPDATE streams SET created_at = ? WHERE id = ?', [projectedBeforeEnd, reserved]);
        }
        const endOld = async () => await emit('ended', first, 2, {
            end_reason: deliberate ? 'end_requested' : 'publisher_disconnected', ended_at: sourceEnd.toISOString(),
        });
        if (proofBefore) {
            await endOld();
            await db.run('UPDATE streams SET ended_at = ? WHERE id = ?', [projectStop, old]);
        }
        // A Go Live reservation already looks live and has a heartbeat but may never carry media.
        async function reserve(at, publication) {
            const id = Number((await db.createStream({
                user_id: 801, channel_id: channel.id, managed_stream_id: freshSlot,
                protocol: 'rtmp', title: 'RTMP reservation', awaitOpenrePublication: !legacyReservation,
            })).lastInsertRowid);
            await db.run('UPDATE streams SET created_at = ?, started_at = ?, last_heartbeat = ? WHERE id = ?', [at, at, at, id]);
            if (publication === 'native') {
                // The fixture models an already-observed publisher at its fixed clock, not a
                // packet arriving at today's clock (the native WHIP test exercises that entry point).
                await db.run('UPDATE streams SET media_seen_at = ? WHERE id = ?', [at, id]);
                await db.run('UPDATE stream_openre_reservations SET published_at = ? WHERE stream_id = ?', [at, id]);
            }
            if (publication === 'mirrored') {
                await db.run(`INSERT INTO openre_sessions (session_id, managed_stream_id, stream_id, state, revision, started_at, confirmed_at)
                    VALUES (?, ?, ?, 'live', 1, ?, ov_now())`, ['ses_01J00000000000000000000' + tag + '2', freshSlot, id, at]);
            }
            return id;
        }
        if (between) {
            const reservationStart = reservationBeforeEnd ? sourceEnd.getTime() - 1000 : sourceStart.getTime() - 5000;
            const intervening = await reserve(new Date(reservationStart).toISOString(), between);
            if (between === 'expired') {
                await db.endStream(intervening, 'heartbeat_lost');
                await db.run('UPDATE streams SET ended_at = ? WHERE id = ?', [new Date(sourceStart.getTime() - 4000).toISOString(), intervening]);
            }
            if (between === 'mirrored') {
                const ended = await emit('ended', 'ses_01J00000000000000000000' + tag + '2', 2, {
                    end_reason: 'end_requested', ended_at: new Date(sourceStart.getTime() - 4000).toISOString(),
                });
                assert.equal(ended.outcome, 'ended');
            }
        }
        if (nativeSuccessor) {
            if (rollback) assert.equal((await authority.setAuthority(freshSlot, 'live')).status, 200);
            const { lastInsertRowid: nativePart } = await db.createStream({ user_id: 801, channel_id: channel.id,
                managed_stream_id: freshSlot, protocol: nativeSuccessor, title: 'Native clock fixture' });
            const nativeStart = sourceStart.toISOString().slice(0, 19) + 'Z';
            // Native stores ov_now() text without a zone; OpenRestream keeps the source ISO value.
            const nativeSql = nativeStart.slice(0, -1).replace('T', ' ');
            await db.run('UPDATE streams SET created_at = ?, started_at = ? WHERE id = ?', [nativeSql, nativeSql, nativePart]);
            await db.noteStreamMedia(nativePart);
            const before = lines.length;
            await liveEvents.announceGoLive(await db.getStreamById(nativePart), { username: 'continuity' });
            const fresh = deliberate || elapsed >= 30 * 60 * 1000;
            assert.equal(Number((await db.getStreamById(nativePart)).broadcast_id), Number(fresh ? nativePart : old),
                'native publication uses the last real part, never an expired reservation as its broadcast root');
            assert.equal(lines.length, before + Number(fresh), 'explicit End and grace expiry still produce a fresh go-live');
            if (!fresh) {
                const timing = await db.verifiedBroadcastTiming(nativePart, old);
                assert.equal(Number(timing.id), Number(old));
                assert.equal(timing.ended_at, sourceEnd.toISOString(), 'the resume uses the original source proof timestamp');
                assert.equal(timing.resumed_at, nativeSql, 'keep the native publication clock unchanged');
            }
            assert.equal((await db.getStreamById(old)).ended_at, projectStop, 'local analytics times remain unchanged');
            await db.endStream(nativePart, 'streamer');
            return;
        }
        const nextResult = await emit('started', second, 1, {
            external_refs: refs, protocol: between || later ? 'webrtc' : 'rtmp', mirror_to_live: true, started_at: sourceStart.toISOString(),
        });
        assert.equal(nextResult.outcome, attached ? 'attached' : 'created');
        const following = (await db.get('SELECT stream_id FROM openre_sessions WHERE session_id = ?', [second])).stream_id;
        if (attached) assert.equal(Number(following), reserved);
        else await db.run('UPDATE streams SET created_at = ? WHERE id = ?', [sourceStart.toISOString(), following]);
        if (!proofBefore) {
            await db.run('UPDATE streams SET ended_at = ? WHERE id = ?', [projectStop, old]);
            reports.set(first, Error('proof still unavailable'));
        }
        const before = lines.length;
        await nextResult.after();
        await announcements.at(-1);
        if (!proofBefore) {
            assert.equal((await db.getStreamById(following)).broadcast_id, null,
                'a clock skew in the Live projection must not bypass missing End proof');
            assert.equal(lines.length, before);
            if (later) {
                const newer = await reserve(new Date(sourceStart.getTime() + 5000).toISOString(), later);
                if (later !== 'reserved') {
                    // An actual replacement already announced. Even when that replacement ends,
                    // no delayed proof may revive the older part's announcement.
                    await db.claimBroadcastAnnounce(newer);
                    await db.endStream(newer, 'streamer');
                    assert.ok(!(await db.getCurrentBroadcastAnnounceStream(following)));
                    const terminal = await endOld();
                    await terminal.after();
                    await liveEvents.announceGoLive(await db.getStreamById(following), { username: 'continuity' }, { onlyCurrent: true });
                    const obsolete = await db.getStreamById(following);
                    assert.equal(obsolete.broadcast_id, null, 'a real replacement fences the delayed identity');
                    assert.equal(obsolete.broadcast_announced_at, null);
                    assert.equal(lines.length, before, 'a real replacement fences the delayed announcement');
                    await db.endStream(following, 'streamer');
                    return;
                }
                assert.equal(Number((await db.getCurrentBroadcastAnnounceStream(following))?.id), Number(following),
                    'a later unbound reservation does not fence the playing part');
            }
            const terminal = await endOld();
            assert.equal(terminal.outcome, 'ended');
            await terminal.after();
        }
        if (between === 'reserved' || between === 'expired') {
            assert.equal(Number((await db.getStreamById(following)).broadcast_id), Number(old),
                'an unused reservation cannot split the RTMP → WHIP broadcast');
        }
        const fresh = between === 'native' || between === 'mirrored' || deliberate || elapsed >= 30 * 60 * 1000;
        await until(async () => Number((await db.getStreamById(following)).broadcast_id) === Number(fresh ? following : old)
            && (fresh ? lines.length === before + 1 : cards.some(({ opts }) => opts.key === `live:resume:${old}:${following}`)));
        assert.equal(lines.length, before + Number(fresh), 'only a distinct publication, deliberate End or elapsed grace creates a new go-live');
        assert.equal((await db.getStreamById(old)).ended_at, projectStop, 'local analytics end accounting is untouched');
        const card = cards.find(({ opts }) => opts.key === `live:resume:${old}:${following}`);
        if (fresh) assert.equal(card, undefined, 'a real fresh broadcast is not a resume');
        else assert.equal(card.event.gap_s, Math.max(1, Math.round(elapsed / 1000)), 'the card uses source clock, not receipt clock');
        await db.endStream(following, 'streamer');
    }
    await occurrenceFixture('QA', { attached: false, proofBefore: false, deliberate: false, elapsed: 12000 });
    await occurrenceFixture('QB', { attached: true, proofBefore: false, deliberate: false, elapsed: 18000 });
    await occurrenceFixture('QC', { attached: false, proofBefore: true, deliberate: false, elapsed: 1799999 });
    await occurrenceFixture('QD', { attached: true, proofBefore: true, deliberate: false, elapsed: 1800000 });
    await occurrenceFixture('QE', { attached: true, proofBefore: false, deliberate: true, elapsed: 12000 });
    await occurrenceFixture('QF', { nativeSuccessor: 'rtmp', proofBefore: true, elapsed: 400 });

    await occurrenceFixture('QG', { proofBefore: true, deliberate: false, elapsed: 12000, between: 'reserved' });
    await occurrenceFixture('QH', { proofBefore: true, deliberate: false, elapsed: 12000, between: 'native' });
    await occurrenceFixture('QJ', { proofBefore: false, deliberate: true, elapsed: 12000, later: 'reserved' });
    await occurrenceFixture('QK', { proofBefore: false, deliberate: true, elapsed: 12000, later: 'native' });
    await occurrenceFixture('QM', { proofBefore: false, deliberate: true, elapsed: 12000, later: 'mirrored' });
    await occurrenceFixture('QN', { proofBefore: true, deliberate: false, elapsed: 12000, between: 'mirrored' });

    await occurrenceFixture('QP', { proofBefore: true, deliberate: false, elapsed: 12000, between: 'expired' });
    const rollbackExpired = { proofBefore: true, rollback: true, between: 'expired', reservationBeforeEnd: true };
    await occurrenceFixture('QQ', { ...rollbackExpired, nativeSuccessor: 'rtmp', elapsed: 360000 });
    await occurrenceFixture('QR', { ...rollbackExpired, nativeSuccessor: 'webrtc', elapsed: 360000, sourceClock: '2026-12-19T00:01:00.900Z' });
    await occurrenceFixture('QS', { ...rollbackExpired, nativeSuccessor: 'rtmp', elapsed: 360000, deliberate: true });
    await occurrenceFixture('QT', { ...rollbackExpired, nativeSuccessor: 'webrtc', elapsed: 1800000 });
    await occurrenceFixture('QW', { ...rollbackExpired, nativeSuccessor: 'rtmp', elapsed: 360000, legacyReservation: true });
    await occurrenceFixture('QX', { ...rollbackExpired, nativeSuccessor: 'webrtc', elapsed: 360000, legacyReservation: true });

    // Sort proven ends chronologically even when the older mirror uses ISO
    // text and the more recent independent native publication uses ov_now text.
    const { lastInsertRowid: orderingSlot } = await db.createManagedStream({
        user_id: 801, channel_id: channel.id, title: 'Mixed proof ordering', protocol: 'rtmp', stream_key: 'mixed-proof-ordering-fixture',
    });
    await db.run("UPDATE managed_streams SET ingest_authority = 'openre' WHERE id = ?", [orderingSlot]);
    const orderingSid = 'ses_01J00000000000000000000QV0';
    const orderingStart = await emit('started', orderingSid, 1, {
        external_refs: [{ service: 'live', type: 'managed_stream', id: String(orderingSlot) }],
        mirror_to_live: true, protocol: 'rtmp', started_at: '2026-12-19T12:00:00.117Z',
    });
    assert.equal(orderingStart.outcome, 'created');
    const orderingMirror = Number((await db.get('SELECT stream_id FROM openre_sessions WHERE session_id = ?', [orderingSid])).stream_id);
    assert.equal(await db.resolveStreamBroadcastId(await db.getStreamById(orderingMirror)), orderingMirror);
    assert.equal((await authority.setAuthority(orderingSlot, 'live')).status, 200);
    const newNative = async (start, { awaits = false } = {}) => {
        const id = Number((await db.createStream({ user_id: 801, channel_id: channel.id, managed_stream_id: orderingSlot,
            protocol: 'rtmp', title: 'Mixed order fixture', awaitOpenrePublication: awaits })).lastInsertRowid);
        await db.run('UPDATE streams SET created_at = ?, started_at = ? WHERE id = ?', [start, start, id]);
        if (!awaits) await db.noteStreamMedia(id);
        return id;
    };
    // Native starts before the old source ends, so the two overlap instead of forming a resume edge.
    const nativeFirst = await newNative('2026-12-19 12:07:00');
    assert.equal(await db.resolveStreamBroadcastId(await db.getStreamById(nativeFirst)), nativeFirst);
    assert.equal((await emit('ended', orderingSid, 2, {
        end_reason: 'publisher_disconnected', ended_at: '2026-12-19T12:08:00.499Z',
    })).outcome, 'ended');
    await db.endStream(nativeFirst, 'ingest_ended');
    await db.run("UPDATE streams SET ended_at = '2026-12-19 12:09:00' WHERE id = ?", [nativeFirst]);
    const followingNative = await newNative('2026-12-19 12:10:00');
    assert.equal(await db.resolveStreamBroadcastId(await db.getStreamById(followingNative)), nativeFirst,
        'a later real native end ranks above an earlier mirror end in another text format');
    const historicalReservation = await newNative('2026-12-19 12:11:00', { awaits: true });
    assert.ok(await db.getCurrentBroadcastAnnounceStream(followingNative), 'an unused marked reservation never fences current native playback');
    assert.equal(await db.noteStreamMedia(historicalReservation), true);
    assert.ok(!(await db.getCurrentBroadcastAnnounceStream(followingNative)), 'actual native media still fences the preceding row');
    await db.endStream(historicalReservation, 'streamer');
    await db.endStream(followingNative, 'streamer');

    // A hard traversal cap fails closed rather than choosing a new root from partial ancestry.
    const { lastInsertRowid: cappedSlot } = await db.createManagedStream({
        user_id: 801, channel_id: channel.id, title: 'Long chain', protocol: 'rtmp', stream_key: 'other-fixture-slot',
    });
    const long = await db.all(`INSERT INTO streams (user_id, channel_id, managed_stream_id, title, protocol,
          created_at, started_at, ended_at, is_live, end_reason)
        SELECT 801, ?, ?, 'Long chain', 'rtmp',
             to_char(timestamp '2026-01-10 12:00:00' + (n * 2) * interval '1 second', 'YYYY-MM-DD HH24:MI:SS'),
             to_char(timestamp '2026-01-10 12:00:00' + (n * 2) * interval '1 second', 'YYYY-MM-DD HH24:MI:SS'),
             CASE WHEN n < 65 THEN to_char(timestamp '2026-01-10 12:00:00' + (n * 2 + 1) * interval '1 second', 'YYYY-MM-DD HH24:MI:SS') END,
             CASE WHEN n < 65 THEN 0 ELSE 1 END, CASE WHEN n < 65 THEN 'ingest_ended' END
        FROM generate_series(0, 65) AS series(n) ORDER BY n RETURNING id`, [channel.id, cappedSlot]);
    const last = await db.getStreamById(long.at(-1).id);
    assert.equal((await db.streamBroadcastProof(last.id)).capped, true);
    assert.equal(await db.resolveStreamBroadcastId(last, { onlyCurrent: true }), null);
    assert.equal((await db.getStreamById(last.id)).broadcast_announced_at, null);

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
