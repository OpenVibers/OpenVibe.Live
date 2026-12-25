'use strict';
// Task AA — the last device is persisted server-side by logical broadcast id, so a studio on another
// device (or another part of the same slot) can see the desktop's last device.
const assert = require('assert');
process.env.NODE_ENV = 'test';
const quiet = console.log;
console.log = (...a) => { if (!/^\[/.test(String(a[0]))) quiet(...a); };
console.warn = () => {};
(async () => {
    const db = require('../server/db/database');
    const events = require('../server/streaming/broadcast-events');
    // The route test below signs in by header: the stub goes on before anything loads server/streaming/routes.js,
    // which binds requireAuth when it is first required.
    const auth = require('../server/auth/auth');
    auth.requireAuth = async (req, res, next) => { const u = await db.getUserById(Number(req.headers['x-test-user'] || 0)); if (!u) return res.status(401).json({ error: 'Authentication required' }); req.user = u; next(); };
    await db.initDb();
    const raw = db.getDb();
    const uniq = require('crypto').randomBytes(4).toString('hex');
    const userId = Number((await db.createUser({ username: `devicestreamer${uniq}`, display_name: 'Device', email: `d-${uniq}@x`, password_hash: 'x', stream_key: `dev${uniq}`.padEnd(32, '0') })).lastInsertRowid);
    await raw.prepare('UPDATE users SET role = ? WHERE id = ?').run('streamer', userId);
    await db.ensureChannel(userId);
    const ch = await db.getChannelByUserId(userId);
    const ms = Number((await db.createManagedStream({ user_id: userId, channel_id: ch.id, slug: `device-slot-${uniq}`, title: 'Device slot', description: '', category: 'irl', protocol: 'webrtc', streaming_method: 'browser', stream_key: `slot${uniq}`.padEnd(32, '0'), is_nsfw: 0 })).lastInsertRowid);
    const a = Number((await db.createStream({ user_id: userId, channel_id: ch.id, managed_stream_id: ms, title: 'Show one', protocol: 'webrtc' })).lastInsertRowid);
    const b = Number((await db.createStream({ user_id: userId, channel_id: ch.id, managed_stream_id: ms, title: 'Show two', protocol: 'webrtc' })).lastInsertRowid);
    const showOne = await db.getStreamById(a);
    const showTwo = await db.getStreamById(b);
    assert.strictEqual(events.broadcastKey(showOne), `s:${a}`, 'the live stream id is the logical broadcast key');
    assert.strictEqual(events.broadcastKey(showTwo), `s:${b}`, 'a new show on the same slot has its own logical broadcast key');
    assert.notStrictEqual(events.broadcastKey(showOne), events.broadcastKey(showTwo));
    assert.strictEqual(await db.getBroadcastDevice(events.broadcastKey(showOne)), null);
    assert.strictEqual(await db.setBroadcastDevice(events.broadcastKey(showOne), 'desktop'), true);
    assert.strictEqual(await db.getBroadcastDevice(events.broadcastKey(showOne)), 'desktop');
    assert.strictEqual(await db.getBroadcastDevice(events.broadcastKey(showTwo)), null, 'a new show on the same slot does not inherit the last show device');
    assert.strictEqual(await db.setBroadcastDevice(events.broadcastKey(showTwo), 'phone'), true);
    assert.strictEqual(await db.getBroadcastDevice(events.broadcastKey(showOne)), 'desktop', 'show one device is untouched by show two');
    const c = Number((await db.createStream({ user_id: userId, channel_id: ch.id, title: 'Legacy no slot', protocol: 'webrtc' })).lastInsertRowid);
    const legacy = await db.getStreamById(c);
    assert.strictEqual(events.broadcastKey(legacy), `s:${c}`, 'without a slot the live stream id is the logical broadcast key');
    assert.strictEqual(await db.getBroadcastDevice(events.broadcastKey(legacy)), null);
    assert.strictEqual(await db.setBroadcastDevice(events.broadcastKey(legacy), 'tablet'), true);
    assert.strictEqual(await db.getBroadcastDevice(events.broadcastKey(legacy)), 'tablet');
    assert.strictEqual(await db.setBroadcastDevice(events.broadcastKey(legacy), 'toaster'), false, 'only the closed device vocabulary is stored');
    // A resumed part (unexpected end then a new stream row within the 30-minute grace) joins its predecessor's
    // broadcast, so the remembered device and the one-card-a-minute limit carry over instead of resetting.
    const resumedSlot = Number((await db.createManagedStream({ user_id: userId, channel_id: ch.id, slug: `device-resume-${uniq}`, title: 'Resume slot', description: '', category: 'irl', protocol: 'webrtc', streaming_method: 'browser', stream_key: `resm${uniq}`.padEnd(32, '0'), is_nsfw: 0 })).lastInsertRowid);
    const beforeDrop = Number((await db.createStream({ user_id: userId, channel_id: ch.id, managed_stream_id: resumedSlot, title: 'Before drop', protocol: 'webrtc' })).lastInsertRowid);
    await db.endStream(beforeDrop, 'heartbeat_lost');
    const afterDrop = Number((await db.createStream({ user_id: userId, channel_id: ch.id, managed_stream_id: resumedSlot, title: 'After drop', protocol: 'webrtc' })).lastInsertRowid);
    const resumed = await db.getStreamById(afterDrop);
    const durable = await db.resolveStreamBroadcastId(resumed);
    assert.strictEqual(durable, beforeDrop, 'the resumed part resolves to its predecessor broadcast');
    assert.strictEqual(events.broadcastKey({ ...resumed, broadcast_id: durable }), `s:${beforeDrop}`, 'device state is keyed by the durable broadcast chain, not the new stream row');
    assert.strictEqual(events.broadcastKey({ ...resumed, broadcast_id: beforeDrop }), events.broadcastKey(await db.getStreamById(beforeDrop)), 'the resumed part and its predecessor share one device key');
    assert.strictEqual(events.broadcastKey({ ...resumed, broadcast_id: null }), `s:${afterDrop}`, 'an unresolved stream still has its own row key');
    await db.setBroadcastDevice(`s:${beforeDrop}`, 'desktop');
    assert.strictEqual(await db.getBroadcastDevice(events.broadcastKey({ ...resumed, broadcast_id: durable })), 'desktop', 'the fresh studio on the resumed part sees the last device');
    events._reset();
    assert.strictEqual(events.allow(`s:${beforeDrop}`, 'source', 500000), true);
    assert.strictEqual(events.allow(`s:${afterDrop}`, 'source', 510000), true, 'another broadcast has its own bucket');
    assert.strictEqual(events.allow(`s:${beforeDrop}`, 'source', 530000), false, 'the durable broadcast key is rate-limited across parts');
    events._reset();
    // A legacy row stored under the stream row key stays visible beside the durable broadcast key, newest valid wins.
    await raw.prepare("UPDATE broadcast_device_state SET updated_at = '2026-12-19 01:00:00' WHERE broadcast_key = ?").run(`s:${beforeDrop}`);
    await db.setBroadcastDevice(`s:${afterDrop}`, 'phone');
    await raw.prepare("UPDATE broadcast_device_state SET updated_at = '2026-12-19 02:00:00' WHERE broadcast_key = ?").run(`s:${afterDrop}`);
    assert.strictEqual(await db.getBroadcastDevice(`s:${beforeDrop}`, `s:${afterDrop}`), 'phone', 'the latest valid legacy device is preserved');
    await raw.prepare("UPDATE broadcast_device_state SET updated_at = '2026-12-19 03:00:00' WHERE broadcast_key = ?").run(`s:${beforeDrop}`);
    assert.strictEqual(await db.getBroadcastDevice(`s:${beforeDrop}`, `s:${afterDrop}`), 'desktop', 'a newer broadcast-key device wins over an older legacy row');
    await raw.prepare('DELETE FROM broadcast_device_state WHERE broadcast_key = ?').run(`s:${beforeDrop}`);
    assert.strictEqual(await db.getBroadcastDevice(`s:${beforeDrop}`, `s:${afterDrop}`), 'phone', 'a missing broadcast-key row falls back to the stream-row legacy device');
    // A later resumed part in the same chain also sees the middle part's legacy row-keyed device.
    await db.endStream(afterDrop, 'heartbeat_lost');
    const third = Number((await db.createStream({ user_id: userId, channel_id: ch.id, managed_stream_id: resumedSlot, title: 'Second resume', protocol: 'webrtc' })).lastInsertRowid);
    const thirdRow = await db.getStreamById(third);
    const thirdDurable = await db.resolveStreamBroadcastId(thirdRow);
    assert.strictEqual(thirdDurable, beforeDrop, 'the next resumed part keeps the same durable broadcast');
    assert.strictEqual(await db.getBroadcastDevice(`s:${beforeDrop}`, `s:${third}`), 'phone', 'a middle resumed legacy part keeps its saved device across the chain');
    // The active ownership check and device write are one atomic operation; ended or foreign callers cannot take the baseline.
    assert.strictEqual(await db.isActiveBroadcastPart(third, userId), true, 'the live resumed part is the active owner');
    assert.strictEqual(await db.setBroadcastDeviceIfActive(third, userId, `s:${beforeDrop}`, 'tablet'), true, 'the active part writes its baseline');
    assert.strictEqual(await db.setBroadcastDeviceIfActive(beforeDrop, userId, `s:${beforeDrop}`, 'desktop'), false, 'an ended part cannot write the successor baseline');
    assert.strictEqual(await db.setBroadcastDeviceIfActive(third, userId + 1, `s:${beforeDrop}`, 'desktop'), false, 'another user cannot write the active part baseline');
    assert.strictEqual(await db.getBroadcastDevice(`s:${beforeDrop}`), 'tablet', 'the active baseline is preserved');
    await db.endStream(third, 'heartbeat_lost');
    assert.strictEqual(await db.setBroadcastDeviceIfActive(third, userId, `s:${beforeDrop}`, 'desktop'), false, 'an ended part cannot write the shared baseline after ending');
    assert.strictEqual(await db.isActiveBroadcastPart(third, userId), false, 'an ended part cannot claim a quota bucket');
    assert.strictEqual(await db.getBroadcastDevice(`s:${beforeDrop}`), 'tablet', 'the saved successor baseline survives the ended part');
    // Serialize against the broadcast lifecycle: an ending part waits for the in-flight active-part transaction; a
    // successor's creation waits too, and after the transition a late request is rejected without writing or claiming.
    const overlapSlot = Number((await db.createManagedStream({ user_id: userId, channel_id: ch.id, slug: `device-overlap-${uniq}`, title: 'Overlap slot', description: '', category: 'irl', protocol: 'webrtc', streaming_method: 'browser', stream_key: `ovlp${uniq}`.padEnd(32, '0'), is_nsfw: 0 })).lastInsertRowid);
    const overlapPart = Number((await db.createStream({ user_id: userId, channel_id: ch.id, managed_stream_id: overlapSlot, title: 'Overlap part', protocol: 'webrtc' })).lastInsertRowid);
    events._reset();
    let enteredResolve, releaseResolve;
    const entered = new Promise((r) => { enteredResolve = r; });
    const release = new Promise((r) => { releaseResolve = r; });
    let claimed = null;
    const holding = db.withActiveBroadcastPart(overlapPart, userId, async () => {
        enteredResolve();
        await release;
        await db.setBroadcastDevice(`s:${overlapPart}`, 'phone');
        claimed = events.allow(`s:${overlapPart}`, 'source', 600000);
        return true;
    });
    await entered;
    let endedDone = false;
    const ending = db.endStream(overlapPart, 'heartbeat_lost').then((r) => { endedDone = true; return r; });
    await new Promise((r) => setTimeout(r, 30));
    assert.strictEqual(endedDone, false, 'ending the part waits for the active-part write and quota claim to finish');
    releaseResolve();
    assert.strictEqual(await holding, true, 'the active part completed its write and claim first');
    await ending;
    assert.strictEqual(endedDone, true, 'the end commits once the active-part transaction releases the lifecycle lock');
    assert.strictEqual(claimed, true, 'the active part claimed its own bucket');
    assert.strictEqual(await db.getBroadcastDevice(`s:${overlapPart}`), 'phone', 'its baseline was written before the end');
    events._reset();
    let lateRan = false;
    const late = await db.withActiveBroadcastPart(overlapPart, userId, async () => {
        lateRan = true;
        await db.setBroadcastDevice(`s:${overlapPart}`, 'desktop');
        events.allow(`s:${overlapPart}`, 'source', 601000);
        return true;
    });
    assert.strictEqual(late, null, 'an ended part cannot enter the active-part transaction');
    assert.strictEqual(lateRan, false, 'its write/claim callback never runs');
    assert.strictEqual(await db.getBroadcastDevice(`s:${overlapPart}`), 'phone', 'the ended part cannot overwrite the baseline');
    assert.strictEqual(events.allow(`s:${overlapPart}`, 'source', 601000), true, 'the ended part did not consume the quota bucket');

    // A successor created on the same slot also waits for the active-part transaction; after it commits the old part
    // is superseded and cannot write or claim through the active-part gate.
    const successorSlot = Number((await db.createManagedStream({ user_id: userId, channel_id: ch.id, slug: `device-succ-${uniq}`, title: 'Successor slot', description: '', category: 'irl', protocol: 'webrtc', streaming_method: 'browser', stream_key: `succ${uniq}`.padEnd(32, '0'), is_nsfw: 0 })).lastInsertRowid);
    const partTwo = Number((await db.createStream({ user_id: userId, channel_id: ch.id, managed_stream_id: successorSlot, title: 'Before successor', protocol: 'webrtc' })).lastInsertRowid);
    let entered2Resolve, release2Resolve;
    const entered2 = new Promise((r) => { entered2Resolve = r; });
    const release2 = new Promise((r) => { release2Resolve = r; });
    const holding2 = db.withActiveBroadcastPart(partTwo, userId, async () => {
        entered2Resolve();
        await release2;
        await db.setBroadcastDevice(`s:${partTwo}`, 'tablet');
        return true;
    });
    await entered2;
    let createdDone = false;
    const creating = db.createStream({ user_id: userId, channel_id: ch.id, managed_stream_id: successorSlot, title: 'Successor part', protocol: 'webrtc' }).then((r) => { createdDone = true; return r; });
    await new Promise((r) => setTimeout(r, 30));
    assert.strictEqual(createdDone, false, 'creating the successor waits for the active-part transaction');
    release2Resolve();
    assert.strictEqual(await holding2, true);
    const successor = await creating;
    assert.strictEqual(createdDone, true);
    assert.ok(successor && Number(successor.lastInsertRowid) > partTwo);
    assert.strictEqual(await db.getBroadcastDevice(`s:${partTwo}`), 'tablet', 'the old part wrote before the successor appeared');
    assert.strictEqual(await db.withActiveBroadcastPart(partTwo, userId, async () => true), null, 'the superseded part is no longer the active owner');
    // Two encoders selected the same slot at different times. Only the current
    // RTMP part can preserve/reset its start or retire older duplicates.
    const rtmpSlot = Number((await db.createManagedStream({ user_id: userId, channel_id: ch.id, slug: `device-rtmp-${uniq}`, title: 'RTMP slot', protocol: 'rtmp', streaming_method: 'obs', stream_key: `rtmp${uniq}`.padEnd(32, '0') })).lastInsertRowid);
    const madeRtmp = async (title) => Number((await db.createStream({ user_id: userId, channel_id: ch.id, managed_stream_id: rtmpSlot, title, protocol: 'rtmp' })).lastInsertRowid);
    const staleRtmp = await madeRtmp('Older waiting RTMP');
    const keeper = await madeRtmp('Newer waiting RTMP');
    await raw.prepare("UPDATE streams SET started_at = '2026-01-01 00:00:00' WHERE id = ?").run(keeper);
    assert.strictEqual(await db.reuseRtmpStreamIfActive(staleRtmp, userId, rtmpSlot, { resetStart: true }), false, 'superseded live row cannot be reused');
    assert.deepStrictEqual(await db.endOtherLiveStreamsForSlot(rtmpSlot, staleRtmp), [], 'stale cleaner cannot end the newer slot part');
    assert.strictEqual((await db.getStreamById(keeper)).is_live, 1);
    assert.strictEqual(await db.reuseRtmpStreamIfActive(keeper, userId, successorSlot), false, 'slot mismatch cannot stamp the start');
    assert.strictEqual(await db.reuseRtmpStreamIfActive(keeper, userId, rtmpSlot), true, 'live RTMP reconnect is admitted');
    assert.strictEqual((await db.getStreamById(keeper)).started_at, '2026-01-01 00:00:00', 'reconnect keeps its start');
    assert.strictEqual(await db.reuseRtmpStreamIfActive(keeper, userId, rtmpSlot, { resetStart: true }), true, 'first encoder can stamp the live waiting row');
    assert.notStrictEqual((await db.getStreamById(keeper)).started_at, '2026-01-01 00:00:00');
    const retired = await db.endOtherLiveStreamsForSlot(rtmpSlot, keeper);
    assert.deepStrictEqual(retired.map(Number), [staleRtmp], 'only the older duplicate was retired');
    await db.endStream(keeper, 'streamer');
    assert.strictEqual(await db.reuseRtmpStreamIfActive(keeper, userId, rtmpSlot), false, 'a deliberately ended part cannot be revived');
    const endedRtmp = await db.getStreamById(keeper);
    assert.strictEqual(endedRtmp.is_live, 0);
    assert.ok(endedRtmp.ended_at);

    // Native RTMP rollback can reuse a Go Live waiting row whose OpenRestream reservation never published.
    // The shared active-part device/event gate still rejects an unpublished reservation, but native ingest admits it.
    const rollbackSlot = Number((await db.createManagedStream({ user_id: userId, channel_id: ch.id, slug: `device-rollback-${uniq}`, title: 'Rollback slot', protocol: 'rtmp', streaming_method: 'obs', stream_key: `rllb${uniq}`.padEnd(32, '0') })).lastInsertRowid);
    await db.run("UPDATE managed_streams SET ingest_authority = 'openre', openre_stream_id = ? WHERE id = ?", [`std_${uniq}`, rollbackSlot]);
    const olderLive = Number((await db.createStream({ user_id: userId, channel_id: ch.id, managed_stream_id: rollbackSlot, title: 'Older live duplicate', protocol: 'rtmp' })).lastInsertRowid);
    const waitingReservation = Number((await db.createStream({ user_id: userId, channel_id: ch.id, managed_stream_id: rollbackSlot, title: 'Waiting reservation', protocol: 'rtmp', awaitOpenrePublication: true })).lastInsertRowid);
    // Roll back to native while preserving the OpenRestream definition id, as the switch does.
    await db.run("UPDATE managed_streams SET ingest_authority = 'live' WHERE id = ?", [rollbackSlot]);
    assert.ok(await db.get('SELECT 1 FROM stream_openre_reservations WHERE stream_id = ? AND published_at IS NULL', [waitingReservation]), 'the Go Live row is still an unpublished reservation');
    assert.strictEqual(await db.isActiveBroadcastPart(waitingReservation, userId), false, 'device/event writes wait for publication');
    await raw.prepare("UPDATE streams SET started_at = '2026-01-02 00:00:00' WHERE id = ?").run(waitingReservation);
    assert.strictEqual(await db.reuseRtmpStreamIfActive(waitingReservation, userId, rollbackSlot, { resetStart: true }), true, 'native RTMP rollback admits the eligible waiting reservation');
    assert.notStrictEqual((await db.getStreamById(waitingReservation)).started_at, '2026-01-02 00:00:00', 'the first encoder stamps the waiting reservation start');
    assert.deepStrictEqual((await db.endOtherLiveStreamsForSlot(rollbackSlot, waitingReservation)).map(Number), [olderLive], 'the rollback keeper can retire older live duplicates');
    assert.strictEqual((await db.getStreamById(olderLive)).is_live, 0);
    // A newer published part still fences an older unpublished reservation.
    const staleReservation = Number((await db.createStream({ user_id: userId, channel_id: ch.id, managed_stream_id: rollbackSlot, title: 'Stale reservation', protocol: 'rtmp', awaitOpenrePublication: true })).lastInsertRowid);
    const newerPublished = Number((await db.createStream({ user_id: userId, channel_id: ch.id, managed_stream_id: rollbackSlot, title: 'Newer published', protocol: 'rtmp' })).lastInsertRowid);
    await db.noteStreamMedia(newerPublished);
    assert.strictEqual(await db.reuseRtmpStreamIfActive(staleReservation, userId, rollbackSlot), false, 'a newer published part still rejects the stale reservation');
    await db.endStream(waitingReservation, 'streamer');
    await db.endStream(newerPublished, 'streamer');
    // A slot with OpenRestream history still lets a newer unpublished native Go Live row supersede an older held part.
    const historySlot = Number((await db.createManagedStream({ user_id: userId, channel_id: ch.id, slug: `device-history-${uniq}`, title: 'History slot', protocol: 'rtmp', streaming_method: 'obs', stream_key: `hist${uniq}`.padEnd(32, '0') })).lastInsertRowid);
    await db.run("UPDATE managed_streams SET ingest_authority = 'openre', openre_stream_id = ? WHERE id = ?", [`std_hist_${uniq}`, historySlot]);
    const historyOld = Number((await db.createStream({ user_id: userId, channel_id: ch.id, managed_stream_id: historySlot, title: 'Old held native', protocol: 'rtmp' })).lastInsertRowid);
    const historyNewNative = Number((await db.createStream({ user_id: userId, channel_id: ch.id, managed_stream_id: historySlot, title: 'Newer native reservation', protocol: 'rtmp' })).lastInsertRowid);
    await db.run("UPDATE managed_streams SET ingest_authority = 'live' WHERE id = ?", [historySlot]);
    assert.strictEqual(await db.reuseRtmpStreamIfActive(historyOld, userId, historySlot), false, 'a newer unpublished native reservation supersedes the older held part after OpenRestream history');
    assert.strictEqual(await db.reuseRtmpStreamIfActive(historyNewNative, userId, historySlot, { resetStart: true }), true, 'the newer native reservation is the eligible ingress part');
    await db.endStream(historyOld, 'streamer');
    await db.endStream(historyNewNative, 'streamer');

    // First native media on a newer waiting part takes the same lifecycle lock as device/event writes and quota
    // claims, so a prior part that passed the active check cannot write after first media superseded it.
    const mediaSlot = Number((await db.createManagedStream({ user_id: userId, channel_id: ch.id, slug: `device-media-${uniq}`, title: 'Media slot', protocol: 'rtmp', streaming_method: 'obs', stream_key: `mdia${uniq}`.padEnd(32, '0') })).lastInsertRowid);
    const priorPart = Number((await db.createStream({ user_id: userId, channel_id: ch.id, managed_stream_id: mediaSlot, title: 'Prior part', protocol: 'rtmp' })).lastInsertRowid);
    await db.noteStreamMedia(priorPart);
    const nextWaiting = Number((await db.createStream({ user_id: userId, channel_id: ch.id, managed_stream_id: mediaSlot, title: 'Next waiting', protocol: 'rtmp', awaitOpenrePublication: true })).lastInsertRowid);
    events._reset();
    let enteredMediaResolve, releaseMediaResolve;
    const enteredMedia = new Promise((r) => { enteredMediaResolve = r; });
    const releaseMedia = new Promise((r) => { releaseMediaResolve = r; });
    let oldClaimed = null;
    const activeHold = db.withActiveBroadcastPart(priorPart, userId, async () => {
        enteredMediaResolve();
        await releaseMedia;
        await db.setBroadcastDevice(`s:${priorPart}`, 'phone');
        oldClaimed = events.allow(`s:${priorPart}`, 'source', 620000);
        return true;
    });
    await enteredMedia;
    let mediaNoted = false;
    const notingNext = db.noteStreamMedia(nextWaiting).then((result) => { mediaNoted = true; return result; });
    await new Promise((r) => setTimeout(r, 30));
    assert.strictEqual(mediaNoted, false, 'first native media waits for the active-part transaction');
    releaseMediaResolve();
    assert.strictEqual(await activeHold, true);
    assert.strictEqual(await notingNext, true);
    assert.strictEqual(mediaNoted, true);
    assert.strictEqual(oldClaimed, true, 'the prior transaction wrote its baseline and claimed before first media committed');
    assert.ok((await db.getStreamById(nextWaiting)).media_seen_at, 'the newer part has first media');
    assert.ok(await db.get('SELECT 1 FROM stream_openre_reservations WHERE stream_id = ? AND published_at IS NOT NULL', [nextWaiting]), 'first media published the waiting reservation');
    assert.strictEqual(await db.isActiveBroadcastPart(priorPart, userId), false, 'the newer published part supersedes the old one once the lock releases');
    assert.strictEqual(await db.isActiveBroadcastPart(nextWaiting, userId), true, 'the newer part is now the active owner');
    events._reset();
    let lateMediaWrite = false;
    const lateMedia = await db.withActiveBroadcastPart(priorPart, userId, async () => {
        lateMediaWrite = true;
        await db.setBroadcastDevice(`s:${priorPart}`, 'desktop');
        events.allow(`s:${priorPart}`, 'source', 620000);
        return true;
    });
    assert.strictEqual(lateMedia, null);
    assert.strictEqual(lateMediaWrite, false, 'a late prior-part device/event callback cannot run after first media');
    assert.strictEqual(await db.getBroadcastDevice(`s:${priorPart}`), 'phone');
    await db.endStream(priorPart, 'streamer');
    await db.endStream(nextWaiting, 'streamer');

    // A fresh studio on a resumed part while its OpenRestream predecessor still awaits terminal proof:
    // the stream snapshot marks the device baseline pending (no empty-state priming); once proof arrives the
    // same read-only chain resolves the predecessor's remembered device for the cross-resume switch.
    const attachBroadcastDevice = require('../server/streaming/routes')._attachBroadcastDevice;
    const pendingSlot = Number((await db.createManagedStream({ user_id: userId, channel_id: ch.id, slug: `device-pending-${uniq}`, title: 'Pending proof slot', protocol: 'rtmp', streaming_method: 'obs', stream_key: `pndg${uniq}`.padEnd(32, '0') })).lastInsertRowid);
    await db.run("UPDATE managed_streams SET ingest_authority = 'openre', openre_stream_id = ? WHERE id = ?", [`std_pending_${uniq}`, pendingSlot]);
    const predecessor = Number((await db.createStream({ user_id: userId, channel_id: ch.id, managed_stream_id: pendingSlot, title: 'OpenRe predecessor', protocol: 'rtmp' })).lastInsertRowid);
    await db.endStream(predecessor, 'ingest_ended');
    await raw.prepare("UPDATE streams SET broadcast_id = id, created_at = '2026-12-21 00:00:00', started_at = '2026-12-20 23:50:00', ended_at = '2026-12-21 00:00:00' WHERE id = ?").run(predecessor);
    await db.setBroadcastDevice(`s:${predecessor}`, 'desktop');
    const pendingSession = `ses_01J${uniq.toUpperCase().replace(/[^A-Z0-9]/g, 'X').padEnd(22, 'X').slice(0, 22)}`;
    await raw.prepare(`INSERT INTO openre_sessions (session_id, managed_stream_id, stream_id, state, revision, started_at, updated_at)
        VALUES (?, ?, ?, 'detached', 2, '2026-12-20 23:50:00', '2026-12-21 00:00:00')`).run(pendingSession, pendingSlot, predecessor);
    const resumedPart = Number((await db.createStream({ user_id: userId, channel_id: ch.id, managed_stream_id: pendingSlot, title: 'Resumed waiting proof', protocol: 'rtmp' })).lastInsertRowid);
    await raw.prepare("UPDATE streams SET created_at = '2026-12-21 00:05:00', started_at = '2026-12-21 00:05:00' WHERE id = ?").run(resumedPart);
    assert.strictEqual(await db.resolveStreamBroadcastId(await db.getStreamById(resumedPart), { persist: false }), null, 'the chain cannot resolve before terminal proof');
    const pendingSnapshot = await attachBroadcastDevice(await db.getStreamById(resumedPart));
    assert.strictEqual(pendingSnapshot.broadcast_device_pending, true, 'the studio snapshot marks the device baseline pending while proof awaits');
    assert.strictEqual(pendingSnapshot.broadcast_device, null, 'it never primes from an empty row key while the predecessor is unproved');
    // Terminal proof arrives between the identity read and the proof read: the snapshot must still find the
    // predecessor's remembered device instead of returning an empty baseline with no pending flag.
    const realProofRead = db.streamBroadcastProof;
    let proofReads = 0;
    db.streamBroadcastProof = async (id) => {
        proofReads++;
        await raw.prepare("UPDATE openre_sessions SET state = 'ended', ended_at = '2026-12-21 00:00:00', revision = 3 WHERE session_id = ?").run(pendingSession);
        return realProofRead(id);
    };
    try {
        const racedSnapshot = await attachBroadcastDevice(await db.getStreamById(resumedPart));
        assert.strictEqual(proofReads, 1);
        assert.strictEqual(racedSnapshot.broadcast_device_pending, false, 'proof between the reads is not reported pending');
        assert.strictEqual(racedSnapshot.broadcast_device, 'desktop', 'proof between the reads re-resolves the predecessor device');
    } finally { db.streamBroadcastProof = realProofRead; }
    const resolvedSnapshot = await attachBroadcastDevice(await db.getStreamById(resumedPart));
    assert.strictEqual(resolvedSnapshot.broadcast_device_pending, false, 'terminal proof clears the pending baseline');
    assert.strictEqual(resolvedSnapshot.broadcast_device, 'desktop', 'the resolved database chain yields the predecessor remembered device');
    await db.endStream(resumedPart, 'streamer');

    const routes = require('fs').readFileSync(require('path').join(__dirname, '../server/streaming/routes.js'), 'utf8');
    const database = require('fs').readFileSync(require('path').join(__dirname, '../server/db/database.js'), 'utf8');
    assert.ok(/router\.post\('\/:id\/broadcast-device'/.test(routes) && /db\.withActiveBroadcastPart\(stream\.id, stream\.user_id/.test(routes), 'the broadcast-device route checks ownership and writes inside the lifecycle-serialized transaction');
    assert.ok(/attachBroadcastDevice\(stream\)/.test(routes), 'stream responses attach the remembered device for the owner');
    assert.ok(/getBroadcastDevice\(key \|\| legacyKey, key \? legacyKey : null\)/.test(routes), 'device reads preserve the legacy stream-row device beside the broadcast key');
    assert.ok(/db\.withActiveBroadcastPart\(stream\.id, stream\.user_id/.test(routes) && /broadcastEvents\.allow\(broadcastKey, event\.kind\)/.test(routes), 'event ownership, device write and quota claim run under the active-part transaction');
    assert.ok(!/setBroadcastDeviceIfActive\(|isActiveBroadcastPart\(/.test(routes), 'no separate active-part check or device write remains in the routes');
    assert.ok(/lockBroadcastLifecycle\(user_id\)/.test(database) && /lockBroadcastLifecycle\(owner\.user_id\)/.test(database), 'stream start and end take the same lifecycle lock as active-part writes');
    assert.ok(/const owner = await get\('SELECT user_id(, [a-z_]+)* FROM streams WHERE id = \?', \[id\]\);/.test(database.slice(database.indexOf('async function noteStreamMedia'), database.indexOf('async function endStream')))
        && /lockBroadcastLifecycle\(owner\.user_id\)/.test(database.slice(database.indexOf('async function noteStreamMedia'), database.indexOf('async function endStream'))), 'first native media takes the lifecycle lock before publishing or superseding a part');
    {
        // The slot row lock (scene fence) and the lifecycle lock are taken in one order everywhere: slot first, as the
        // OpenRestream mirror's started path does. A native start or first media taking them the other way round could
        // deadlock against a mirrored publication on the same slot (PGlite serializes, so only the order shows it here).
        const mirrorSrc = require('fs').readFileSync(require('path').join(__dirname, '../server/openre/mirror.js'), 'utf8');
        const body = (src, from, to) => src.slice(src.indexOf(from), src.indexOf(to, src.indexOf(from)));
        const slotFirst = (src) => src.indexOf('lockManagedStreamPublication(') >= 0
            && src.indexOf('lockManagedStreamPublication(') < src.search(/lockBroadcastLifecycle\(|withBroadcastLifecycle\(/);
        assert.ok(slotFirst(body(database, 'async function createStream', 'function pingStreamStarted')), 'stream start locks the slot before the lifecycle');
        assert.ok(slotFirst(body(database, 'async function noteStreamMedia', 'async function endStream')), 'first native media locks the slot before the lifecycle');
        assert.ok(slotFirst(body(mirrorSrc, "if (type === 'openre.session.started')", 'const rowProtocol')), 'a mirrored start locks the slot before the lifecycle');
    }
    assert.ok(/const CURRENT_INGEST = CURRENT_SLOT_PART;/.test(database) && /const CURRENT_ANNOUNCE = `\$\{CURRENT_SLOT_PART\}/.test(database), 'native ingest admits an eligible waiting reservation while announcements still wait for publication');
    assert.ok(/resolveStreamBroadcastId\(stream/.test(routes) && !/fall back to the stream row/.test(routes), 'a transient identity lookup does not fall back to a row key for writes');
    assert.ok(/broadcast_device_pending/.test(routes) && /proof && proof\.awaiting/.test(routes), 'attachBroadcastDevice marks an awaiting OpenRestream predecessor as a pending device baseline');
    // The forwarded Chat event carries the durable chain key when the stream row has one resolved.
    assert.strictEqual(events.chainIdOf({ broadcast_id: a }), a, 'the chain key is the durable broadcast_id');
    assert.strictEqual(events.chainIdOf({ broadcast_id: null, id: b }), null, 'an unresolved stream stamps nothing');
    assert.strictEqual(events.chainIdOf({}), null);
    // Route level: the frame POST /:id/broadcast-event hands to chat-client.event. Chat (server/chat/stream-events.js
    // FRAME_FIELDS) drops a frame with any other field, so the chain key goes on only behind LIVE_CHAT_EVENT_CHAIN=1.
    const CHAT_FRAME_FIELDS = ['type', 'kind', 'name', 'device', 'from_device', 'to_device', 'orientation', 'from_source', 'to_source', 'gap_s', 'timestamp'];
    const chat = require('../server/chat/chat-client');
    const sentEvents = [];
    chat.event = async (body) => { sentEvents.push(body); return { ok: true }; };
    // Since #1573 only the active part may post (409 otherwise), so the route runs on a live part of its own; its
    // broadcast_id names an earlier part, as a resumed broadcast's does, so the stamp is the chain, not the row.
    const chainPart = Number((await db.createStream({ user_id: userId, channel_id: ch.id, title: 'Chain stamp part', protocol: 'webrtc' })).lastInsertRowid);
    await raw.prepare('UPDATE streams SET is_live = 1, ended_at = NULL, broadcast_id = ? WHERE id = ?').run(beforeDrop, chainPart);
    const express = require('express');
    const app = express();
    app.use(express.json());
    app.use('/api/streams', require('../server/streaming/routes'));
    const server = require('http').createServer(app).listen(0, '127.0.0.1');
    await new Promise((r) => server.once('listening', r));
    const post = (body) => fetch(`http://127.0.0.1:${server.address().port}/api/streams/${chainPart}/broadcast-event`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-test-user': String(userId) }, body: JSON.stringify(body) })
        .then(async (r) => ({ status: r.status, body: await r.json() }));
    const prior = process.env.LIVE_CHAT_EVENT_CHAIN;
    try {
        delete process.env.LIVE_CHAT_EVENT_CHAIN;
        events._reset();
        let r = await post({ kind: 'device', device: 'phone', from_device: 'desktop', orientation: 'portrait' });
        assert.deepStrictEqual([r.status, r.body.sent], [200, true], JSON.stringify(r.body));
        let frame = sentEvents.at(-1).frame;
        assert.deepStrictEqual(Object.keys(frame).filter((k) => !CHAT_FRAME_FIELDS.includes(k)), [], 'switch off (the default): every frame field is one Chat accepts');
        assert.strictEqual(frame.broadcast_id, undefined, 'switch off: a stream with a resolved chain key still forwards no broadcast_id');
        assert.deepStrictEqual([frame.type, frame.kind, frame.device], ['stream-event', 'device', 'phone']);
        process.env.LIVE_CHAT_EVENT_CHAIN = '1';
        r = await post({ kind: 'source', from_source: 'camera', to_source: 'screen' });
        assert.strictEqual(r.status, 200, JSON.stringify(r.body));
        frame = sentEvents.at(-1).frame;
        assert.strictEqual(frame.broadcast_id, beforeDrop, 'switch on: the forwarded frame carries the durable chain key');
        // A row with no broadcast_id yet: the route resolves the chain under the active-part lock (#1573) before it
        // forwards, so the stamp is the key the event was rate-limited and stored under (here a fresh show: its own id).
        await raw.prepare('UPDATE streams SET broadcast_id = NULL WHERE id = ?').run(chainPart);
        r = await post({ kind: 'orientation', orientation: 'landscape' });
        assert.strictEqual(r.status, 200, JSON.stringify(r.body));
        assert.strictEqual(sentEvents.at(-1).frame.broadcast_id, chainPart, 'switch on, row not yet resolved: the chain resolved under the lock is stamped');
        assert.strictEqual(Number((await db.getStreamById(chainPart)).broadcast_id), chainPart, 'the resolved chain key is the one persisted on the row');
        assert.strictEqual(sentEvents.length, 3);
    } finally {
        if (prior === undefined) delete process.env.LIVE_CHAT_EVENT_CHAIN; else process.env.LIVE_CHAT_EVENT_CHAIN = prior;
        server.close();
        await db.endStream(chainPart, 'streamer');
    }
    console.log('broadcast-device-state: device state is keyed per broadcast (durable chain), never shared across shows on one slot');
    try { await db.close(); } catch { /* */ }
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
