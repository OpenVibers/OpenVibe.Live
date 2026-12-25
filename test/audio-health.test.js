'use strict';
/**
 * Is a stream's sound reaching OpenVibe? (12-11: AlaBen's WHIP stream ran 22 minutes in digital silence and nobody was
 * told.) The peak of a spooled WAV segment, silence for a minute tells the streamer once, sound coming back resets it,
 * and the state the player's Stream stats show.
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
// Its "told already" memory lives in DATA_DIR: a fresh one for this test.
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-audio-health-data-'));
const health = require('../server/streaming/audio-health');

function wav(samples) {
    const data = Buffer.alloc(samples.length * 2);
    samples.forEach((v, i) => data.writeInt16LE(v, i * 2));
    const h = Buffer.alloc(44);
    h.write('RIFF', 0); h.writeUInt32LE(36 + data.length, 4); h.write('WAVE', 8);
    h.write('fmt ', 12); h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22); h.writeUInt32LE(16000, 24);
    h.writeUInt32LE(32000, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34);
    h.write('data', 36); h.writeUInt32LE(data.length, 40);
    const f = path.join(os.tmpdir(), `ov-audio-health-${process.pid}-${Math.random().toString(36).slice(2)}.wav`);
    fs.writeFileSync(f, Buffer.concat([h, data]));
    return f;
}

const silent = wav(new Array(1600).fill(0));
const loud = wav(Array.from({ length: 1600 }, (_, i) => Math.round(Math.sin(i / 5) * 16000)));
const hiss = wav(Array.from({ length: 1600 }, (_, i) => (i % 2 ? 3 : -3)));
const resolved = [];
const resolveLog = (payload) => resolved.push(payload);
const segments = (from, to, file, t0, stream, notify) => {
    let i = from;
    while (i <= to) { health.noteSegment(stream, { path: file, endedAtMs: t0 + i * 10000 }, { notify, resolve: resolveLog }); i++; }
};
(async () => { try {
    assert.strictEqual(health.peakDbOfWav(silent), -96, 'digital silence');
    assert.ok(health.peakDbOfWav(loud) > -7, 'a loud tone');
    assert.ok(health.peakDbOfWav(hiss) < health.SILENT_DB, 'a few bits of noise is still silence');
    assert.strictEqual(health.peakDbOfWav(path.join(os.tmpdir(), 'nope.wav')), null);

    // A minute of silence tells the streamer once (OBS advice for an RTMP stream); never twice for the same silence.
    health._reset();
    const told = [];
    const notify = (p) => told.push(p);
    const stream = { id: 3291, user_id: 424, protocol: 'rtmp' };
    const t0 = Date.parse('2026-12-11T15:12:00Z');
    segments(0, 6, silent, t0, stream, notify);
    assert.strictEqual(told.length, 1, 'after a minute, once');
    assert.strictEqual(told[0].user_id, 424);
    assert.ok(/no sound/i.test(told[0].title) && /OBS/.test(told[0].message) && /on purpose/.test(told[0].message));
    // M28: the alert is keyed per channel (one row on Network, updated in place), with a studio action.
    assert.strictEqual(told[0].key, 'stream-no-sound:424', 'the no-sound alert carries its per-channel key');
    assert.strictEqual(told[0].severity, 'warning');
    assert.deepStrictEqual(told[0].actions, [{ label: 'Open your studio', url: 'https://openvibe.live/broadcast' }]);
    segments(7, 12, silent, t0, stream, notify);
    assert.strictEqual(told.length, 1, 'never twice for the same silence');
    let st = health.stateOf(3291, t0 + 120000);
    assert.deepStrictEqual([st.state, st.silent_for_s], ['silent', 120]);
    // One blip of sound (12-17: a quiet room, a muted mic) does not re-arm it.
    health.noteSegment(stream, { path: loud, endedAtMs: t0 + 130000 }, { notify, resolve: resolveLog });
    st = health.stateOf(3291);
    assert.strictEqual(st.state, 'sound');
    assert.ok(st.last_sound_at);
    segments(14, 20, silent, t0, stream, notify);
    assert.strictEqual(told.length, 1, 'a blip of sound then silence again: not told again');
    assert.strictEqual(resolved.length, 0, 'a blip of sound does not resolve the alert');
    // Real sound for a minute re-arms it (and resolves the keyed alert), but the same streamer is told
    // at most once in USER_COOLDOWN_MS.
    segments(21, 28, loud, t0, stream, notify);
    assert.strictEqual(resolved.length, 1, 'real sound back resolves the keyed alert once');
    assert.strictEqual(resolved[0].key, 'stream-no-sound:424');
    assert.strictEqual(resolved[0].user_id, 424);
    assert.ok(/T.*Z$/.test(resolved[0].expires_at || ''), 'the resolved row fades out on an expiry');
    segments(29, 36, silent, t0, stream, notify);
    assert.strictEqual(told.length, 1, 'within the cooldown: not told again');
    // A restart (and a new stream part) remembers who was told.
    health._reset();
    segments(0, 7, silent, t0 + 600000, { id: 3292, user_id: 424, protocol: 'rtmp' }, notify);
    assert.strictEqual(told.length, 1, 'after a restart, still remembered');
    // After the cooldown, a new silence tells them again.
    segments(0, 7, silent, t0 + health.USER_COOLDOWN_MS + 60000, { id: 3293, user_id: 424, protocol: 'rtmp' }, notify);
    assert.strictEqual(told.length, 2, 'after the cooldown: told again');
    // The studio's mic switched off on purpose: never told.
    health.setMic(4001, 'off', 500);
    segments(0, 8, silent, t0, { id: 4001, user_id: 500, protocol: 'webrtc' }, notify);
    assert.strictEqual(told.length, 2, 'mic off on purpose: not told');
    // A browser stream with its mic on gets the studio's advice, not OBS's.
    health.setMic(4002, 'on', 501);
    segments(0, 7, silent, t0, { id: 4002, user_id: 501, protocol: 'webrtc' }, notify);
    assert.strictEqual(told.length, 3);
    assert.ok(/studio/.test(told[2].message) && !/OBS/.test(told[2].message), 'browser advice');
    // The key is the channel's immutable id, never the (renameable) username.
    assert.strictEqual(health.keyOf({ user_id: 77, username: 'alaben' }, null), 'stream-no-sound:77');
    assert.strictEqual(health.keyOf({ user_id: 77, username: 'renamed' }, null), health.keyOf({ user_id: 77, username: 'alaben' }, null), 'a rename cannot move the key');
    // Stream end settles a told alert and forgets the state; an untold stream resolves nothing.
    health._reset();
    segments(0, 7, silent, t0, { id: 7001, user_id: 900, username: 'endedchan', protocol: 'webrtc' }, notify);
    const beforeEnd = resolved.length;
    assert.strictEqual(health.streamEnded(7001, { resolve: resolveLog }), true);
    assert.strictEqual(resolved.length, beforeEnd + 1, 'stream end resolves the keyed alert');
    assert.strictEqual(resolved[resolved.length - 1].key, 'stream-no-sound:900', 'stream end resolves the id-keyed row, whatever the channel is now called');
    assert.deepStrictEqual(health.stateOf(7001), { state: 'unknown' }, 'the ended stream state is forgotten');
    assert.strictEqual(health.streamEnded(7001, { resolve: resolveLog }), false, 'ending twice resolves nothing more');
    assert.strictEqual(resolved.length, beforeEnd + 1);
    assert.deepStrictEqual(health.stateOf(9999), { state: 'unknown' });
    // Delayed upsert (M28 review): writes serialize per key, so the resolve issued after recovery
    // waits for the slow upsert instead of racing it — no active warning survives the recovery.
    health._reset();
    const order = [];
    const slowUpsert = () => new Promise((done) => setTimeout(() => { order.push('upsert'); done(); }, 60));
    const recordingResolve = () => { order.push('resolve'); };
    const dstream = { id: 8001, user_id: 321, protocol: 'rtmp' };
    const dt0 = Date.parse('2026-12-11T16:00:00Z');
    for (let i = 0; i <= 7; i++) health.noteSegment(dstream, { path: silent, endedAtMs: dt0 + i * 10000 }, { upsert: slowUpsert, resolve: recordingResolve });
    for (let i = 8; i <= 15; i++) health.noteSegment(dstream, { path: loud, endedAtMs: dt0 + i * 10000 }, { upsert: slowUpsert, resolve: recordingResolve });
    assert.deepStrictEqual(order, [], 'the resolve is queued behind the in-flight upsert');
    await new Promise((r) => setTimeout(r, 200));
    assert.deepStrictEqual(order, ['upsert', 'resolve'], 'the upsert lands first, then its resolve');

    // Delivery-gated cooldown (02:47): a keyed write Network did not take falls back to the
    // legacy immediate alert and burns the cooldown; if that also fails, the episode
    // re-arms and the next segment retries (no 6 h silence for an undelivered warning).
    const flush = async () => { await Promise.resolve(); await new Promise((r) => setImmediate(r)); };
    const silentRun = async (stream, opts, t0) => { for (let i = 0; i <= 7; i++) health.noteSegment(stream, { path: silent, endedAtMs: t0 + i * 10000 }, opts); await flush(); };
    {
        health._reset();
        let attempts = 0; const legacy = [];
        const opts = { upsert: async () => { attempts++; return false; }, legacyNotify: (pl) => legacy.push(pl), resolve: resolveLog };
        await silentRun({ id: 9101, user_id: 700, protocol: 'rtmp' }, opts, t0);
        assert.strictEqual(attempts, 1, 'one keyed attempt for the episode');
        assert.strictEqual(legacy.length, 1, 'the legacy immediate alert is preserved when Network does not take the keyed write');
        assert.ok(/no sound/i.test(legacy[0].title));
        await silentRun({ id: 9102, user_id: 700, protocol: 'rtmp' }, opts, t0 + 120000);
        assert.strictEqual(attempts, 1, 'a delivered legacy alert still earns the cooldown');
    }
    {
        health._reset();
        let attempts = 0;
        const opts = { upsert: async () => { attempts++; return false; }, legacyNotify: () => { throw new Error('legacy down'); }, resolve: resolveLog };
        await silentRun({ id: 9201, user_id: 701, protocol: 'rtmp' }, opts, t0);
        for (let i = 8; i <= 14; i++) health.noteSegment({ id: 9201, user_id: 701, protocol: 'rtmp' }, { path: silent, endedAtMs: t0 + i * 10000 }, opts);
        await flush();
        assert.ok(attempts >= 2, `an undelivered warning retries on later segments (got ${attempts} attempts)`);
        await silentRun({ id: 9202, user_id: 701, protocol: 'rtmp' }, opts, t0 + 120000);
        assert.ok(attempts >= 3, 'the failed delivery did not burn the 6 h cooldown');
    }
    // Both delivery paths failing burns nothing (03:10): keyed false + legacy false re-arms.
    {
        health._reset();
        let attempts = 0;
        const opts = { upsert: async () => { attempts++; return false; }, legacyNotify: async () => false, resolve: resolveLog };
        await silentRun({ id: 9251, user_id: 702, protocol: 'rtmp' }, opts, t0);
        for (let i = 8; i <= 14; i++) health.noteSegment({ id: 9251, user_id: 702, protocol: 'rtmp' }, { path: silent, endedAtMs: t0 + i * 10000 }, opts);
        await flush();
        assert.ok(attempts >= 2, `keyed+legacy both failing re-arms the episode (got ${attempts} attempts)`);
        await silentRun({ id: 9252, user_id: 702, protocol: 'rtmp' }, opts, t0 + 120000);
        assert.ok(attempts >= 3, 'neither failure burned the 6 h cooldown');
    }
    {
        health._reset();
        let attempts = 0;
        const opts = { upsert: async () => { attempts++; return false; }, legacyNotify: async () => { throw new Error('legacy down'); }, resolve: resolveLog };
        await silentRun({ id: 9261, user_id: 703, protocol: 'rtmp' }, opts, t0);
        await silentRun({ id: 9262, user_id: 703, protocol: 'rtmp' }, opts, t0 + 120000);
        assert.ok(attempts >= 2, 'a rejecting legacy path also re-arms (no burned cooldown)');
    }
    // A synchronous throw from the keyed write is a failed delivery (03:48), not a
    // success: it falls back and, with legacy down too, re-arms instead of burning.
    {
        health._reset();
        let attempts = 0;
        const opts = { upsert: () => { attempts++; throw new Error('keyed down'); }, legacyNotify: () => { throw new Error('legacy down'); }, resolve: resolveLog };
        await silentRun({ id: 9271, user_id: 704, protocol: 'rtmp' }, opts, t0);
        for (let i = 8; i <= 14; i++) health.noteSegment({ id: 9271, user_id: 704, protocol: 'rtmp' }, { path: silent, endedAtMs: t0 + i * 10000 }, opts);
        await flush();
        assert.ok(attempts >= 2, `a sync-throwing keyed write re-arms (got ${attempts} attempts)`);
    }
    // A REJECTED keyed write is AMBIGUOUS (07:52, superseding 04:46): it may have landed,
    // so no legacy bell beside it -- the outcome stays pending (stamp kept) instead.
    {
        health._reset();
        let attempts = 0; const legacy = [];
        const opts = { upsert: async () => { attempts++; throw new Error('keyed down'); }, legacyNotify: (pl) => { legacy.push(pl); return true; }, resolve: resolveLog };
        await silentRun({ id: 9291, user_id: 706, protocol: 'rtmp' }, opts, t0);
        assert.strictEqual(attempts, 1, 'one keyed attempt for the episode');
        assert.strictEqual(legacy.length, 0, 'no legacy bell on an ambiguous rejection (07:52)');
        const store9291 = JSON.parse(fs.readFileSync(require('../server/paths').data('audio-health-alerts.json'), 'utf8'));
        assert.ok(store9291.warned && store9291.warned[9291], 'the outcome stays pending, warned marker kept');
    }
    // A settle that LANDED false keeps the marker too (04:46): the real helper now
    // reports delivery explicitly, so false means Network did not take the resolve.
    {
        health._reset();
        let settleAttempts = 0;
        const falseResolve = async () => { settleAttempts++; return false; };
        await silentRun({ id: 9295, user_id: 707, protocol: 'rtmp' }, { upsert: async () => true, resolve: falseResolve }, t0);
        assert.strictEqual(health.streamEnded(9295, { resolve: falseResolve }), true, 'first end issues the settle');
        await flush();
        assert.strictEqual(health.streamEnded(9295, { resolve: falseResolve }), true, 'a false settle keeps the marker for a retry');
        await flush();
        assert.strictEqual(settleAttempts, 2, 'the false settle was retried');
    }
    // A failed settle keeps the warned marker (03:48): the next end retries it.
    {
        health._reset();
        let settleAttempts = 0;
        const flakyResolve = () => { settleAttempts++; return settleAttempts === 1 ? Promise.reject(new Error('resolve down')) : Promise.resolve(true); };
        await silentRun({ id: 9281, user_id: 705, protocol: 'rtmp' }, { upsert: async () => true, resolve: flakyResolve }, t0);
        assert.strictEqual(health.streamEnded(9281, { resolve: flakyResolve }), true, 'first end issues the settle');
        await flush();
        assert.strictEqual(health.streamEnded(9281, { resolve: flakyResolve }), true, 'the kept marker lets a later end retry the settle');
        await flush();
        assert.strictEqual(settleAttempts, 2, 'the settle was retried after its failure');
        assert.strictEqual(health.streamEnded(9281, { resolve: flakyResolve }), false, 'a landed settle forgets the marker');
    }
    // Failed recovery resolve retries while sound stays healthy (04:55).
    {
        health._reset();
        let settleAttempts = 0;
        const falseResolve = async () => { settleAttempts++; return false; };
        const loudRun = async (stream, opts, t0, n) => { for (let i = 0; i <= n; i++) health.noteSegment(stream, { path: loud, endedAtMs: t0 + i * 10000 }, opts); await flush(); };
        await silentRun({ id: 9310, user_id: 778, protocol: 'rtmp' }, { upsert: async () => true, resolve: falseResolve }, t0);
        await loudRun({ id: 9310, user_id: 778, protocol: 'rtmp' }, { upsert: async () => true, resolve: falseResolve }, t0 + 120000, 7);
        await loudRun({ id: 9310, user_id: 778, protocol: 'rtmp' }, { upsert: async () => true, resolve: falseResolve }, t0 + 210000, 4);
        assert.ok(settleAttempts >= 2, `a failed recovery settle retries on healthy notes (got ${settleAttempts})`);
    }
    // An aged-out slot must not resolve the shared warning while a sibling is still
    // told (04:55): expiry goes through the same sibling-aware settle.
    {
        health._reset();
        let settleAttempts = 0;
        const countingResolve = async () => { settleAttempts++; return true; };
        const opts = { upsert: async () => true, resolve: countingResolve };
        await silentRun({ id: 9320, user_id: 780, protocol: 'rtmp' }, opts, t0);
        await silentRun({ id: 9321, user_id: 780, protocol: 'rtmp' }, opts, t0 + 7 * 3600 * 1000);
        const beforeExpiry = settleAttempts;
        health.noteSegment({ id: 9322, user_id: 780, protocol: 'rtmp' }, { path: loud, endedAtMs: t0 + 7 * 3600 * 1000 + 71000 }, opts);
        await flush();
        assert.strictEqual(settleAttempts, beforeExpiry, 'the aged-out slot does not resolve while its sibling is still told');
    }
    // A failed end-of-stream settle retries from later notes (05:19): the job's
    // spool is already gone, so the pending queue is the production trigger.
    {
        health._reset();
        let settleAttempts = 0;
        const falseResolve = async () => { settleAttempts++; return false; };
        await silentRun({ id: 9330, user_id: 781, protocol: 'rtmp' }, { upsert: async () => true, resolve: falseResolve }, t0);
        assert.strictEqual(health.streamEnded(9330, { resolve: falseResolve }), true, 'end issues the settle');
        await flush();
        assert.strictEqual(settleAttempts, 1, 'the failed settle is parked, not forgotten');
        health.noteSegment({ id: 9331, user_id: 782, protocol: 'rtmp' }, { path: loud, endedAtMs: t0 + 300000 }, { upsert: async () => true, resolve: falseResolve });
        await flush();
        assert.ok(settleAttempts >= 2, `a later note retries the parked settle (got ${settleAttempts})`);
    }
    // Parked settles persist and drain idle (05:27): no note needed, and the
    // store file carries the entry across a restart.
    {
        health._reset();
        let settleAttempts = 0;
        const falseResolve = async () => { settleAttempts++; return false; };
        await silentRun({ id: 9340, user_id: 783, protocol: 'rtmp' }, { upsert: async () => true, resolve: falseResolve }, t0);
        assert.strictEqual(health.streamEnded(9340, { resolve: falseResolve }), true, 'end issues the settle');
        await flush();
        assert.strictEqual(settleAttempts, 1, 'the failed settle parked');
        const store = JSON.parse(fs.readFileSync(require('../server/paths').data('audio-health-alerts.json'), 'utf8'));
        assert.ok(store.pending && store.pending[783], 'the parked settle persisted to the store');
        const okResolve = async () => { settleAttempts++; return true; };
        health.drainPendingSettles({ resolve: okResolve });
        await flush();
        assert.strictEqual(settleAttempts, 2, 'the idle drain retried the parked settle');
        health.drainPendingSettles({ resolve: okResolve });
        await flush();
        assert.strictEqual(settleAttempts, 2, 'a landed settle leaves the queue');
    }
    // Restart-idle (05:46): a fresh process (module reloaded, memory empty) drains
    // the persisted queue on the periodic tick alone -- no new stream, no note.
    {
        health._reset();
        let settleAttempts = 0;
        const falseResolve = async () => { settleAttempts++; return false; };
        await silentRun({ id: 9350, user_id: 784, protocol: 'rtmp' }, { upsert: async () => true, resolve: falseResolve }, t0);
        assert.strictEqual(health.streamEnded(9350, { resolve: falseResolve }), true, 'end issues the settle');
        await flush();
        assert.strictEqual(settleAttempts, 1, 'the failed settle parked');
        const audioPath = require.resolve('../server/streaming/audio-health');
        delete require.cache[audioPath];
        const restarted = require('../server/streaming/audio-health');
        const okResolve = async () => { settleAttempts++; return true; };
        restarted.drainPendingSettles({ resolve: okResolve });
        await flush();
        assert.strictEqual(settleAttempts, 2, 'the idle restarted process hydrated and drained the persisted settle');
        restarted.drainPendingSettles({ resolve: okResolve });
        await flush();
        assert.strictEqual(settleAttempts, 2, 'the landed settle leaves the restarted queue');
    }
    // Restart during the FIRST resolve request (06:26): the spool is already gone by
    // then, so the intent must already be on disk -- persisted before the request
    // leaves, cleared only on success.
    {
        health._reset();
        let hangAttempts = 0;
        const hangingResolve = async () => { hangAttempts++; return new Promise(() => {}); };
        await silentRun({ id: 9360, user_id: 785, protocol: 'rtmp' }, { upsert: async () => true, resolve: hangingResolve }, t0);
        assert.strictEqual(health.streamEnded(9360, { resolve: hangingResolve }), true, 'end issues the settle');
        await flush();
        assert.strictEqual(hangAttempts, 1, 'the first resolve is in flight');
        const store = JSON.parse(fs.readFileSync(require('../server/paths').data('audio-health-alerts.json'), 'utf8'));
        assert.ok(store.pending && store.pending[785], 'the settlement intent persisted BEFORE the request landed');
        const audioPath = require.resolve('../server/streaming/audio-health');
        delete require.cache[audioPath];
        const restarted = require('../server/streaming/audio-health');
        let okAttempts = 0;
        restarted.drainPendingSettles({ resolve: async () => { okAttempts++; return true; } });
        await flush();
        assert.strictEqual(okAttempts, 1, 'a restart during the first resolve still settles from the persisted intent');
    }
    // Restart during the first SEND (06:42): the warned marker persists before the
    // upsert leaves, so a restarted process can settle the alert even when the
    // write only arrives late (or never lands and the resolve simply misses).
    {
        health._reset();
        let sendAttempts = 0;
        const hangingUpsert = async () => { sendAttempts++; return new Promise(() => {}); };
        await silentRun({ id: 9370, user_id: 786, protocol: 'rtmp' }, { upsert: hangingUpsert, resolve: resolveLog }, t0);
        assert.strictEqual(sendAttempts, 1, 'the first send is in flight');
        const store = JSON.parse(fs.readFileSync(require('../server/paths').data('audio-health-alerts.json'), 'utf8'));
        assert.ok(store.warned && store.warned[9370], 'the pending send persisted its warned marker BEFORE delivery');
        const audioPath = require.resolve('../server/streaming/audio-health');
        delete require.cache[audioPath];
        const restarted = require('../server/streaming/audio-health');
        let settleAttempts = 0;
        assert.strictEqual(restarted.streamEnded(9370, { resolve: async () => { settleAttempts++; return true; } }), true, 'a restarted process still settles from the persisted pending send');
        await flush();
        assert.strictEqual(settleAttempts, 1, 'the idle restarted process settled the alert it never saw sent');
        // End resolving before the send lands (07:01): this process's resolve answered true
        // (Network 404 -- nothing created YET), but the dead process's send is still stamped
        // in flight, so forgetting here would strand the late-landing row active forever.
        const notForgotten = JSON.parse(fs.readFileSync(require('../server/paths').data('audio-health-alerts.json'), 'utf8'));
        assert.ok(notForgotten.pending && notForgotten.pending[786], 'a settle landing inside the in-flight window stays queued, not forgotten');
        assert.ok(notForgotten.warned && notForgotten.warned[9370], 'the warned marker survives until a trustworthy settle');
        // Once the stamp ages past the window (a later process, same file), the drain's
        // resolve is authoritative: queue and marker clear.
        notForgotten.sendPending[786] = Date.now() - 61000;
        fs.writeFileSync(require('../server/paths').data('audio-health-alerts.json'), JSON.stringify(notForgotten));
        delete require.cache[audioPath];
        const aged = require('../server/streaming/audio-health');
        aged.drainPendingSettles({ resolve: async () => { settleAttempts++; return true; } });
        await flush();
        const settled = JSON.parse(fs.readFileSync(require('../server/paths').data('audio-health-alerts.json'), 'utf8'));
        assert.ok(!(settled.pending && settled.pending[786]), 'the aged-out settle leaves the queue');
        assert.ok(!(settled.warned && settled.warned[9370]), 'the aged-out settle forgets the warned marker');
    }
    // Overlapping slots (03:10): ending one stream must not settle the row the other still
    // needs, and ending the LAST one settles it -- in either order. A restart still settles
    // from the persisted warned map.
    {
        health._reset();
        const okUpsert = async () => true;
        await silentRun({ id: 9301, user_id: 777, protocol: 'rtmp' }, { upsert: okUpsert, resolve: resolveLog }, t0);
        await silentRun({ id: 9302, user_id: 777, protocol: 'rtmp' }, { upsert: okUpsert, resolve: resolveLog }, t0);
        const beforeOverlap = resolved.length;
        assert.strictEqual(health.streamEnded(9301, { resolve: resolveLog }), true);
        assert.strictEqual(resolved.length, beforeOverlap, 'ending one slot does not settle the row while the other slot is still alerted');
        assert.strictEqual(health.streamEnded(9302, { resolve: resolveLog }), true);
        assert.strictEqual(resolved.length, beforeOverlap + 1, 'the last slot\'s end settles the row at once');
        assert.strictEqual(health.streamEnded(9301, { resolve: resolveLog }), false, 'nothing left to settle afterwards');
        assert.strictEqual(resolved.length, beforeOverlap + 1);
    }
    {
        health._reset();
        const okUpsert = async () => true;
        await silentRun({ id: 9401, user_id: 778, protocol: 'rtmp' }, { upsert: okUpsert, resolve: resolveLog }, t0);
        await silentRun({ id: 9402, user_id: 778, protocol: 'rtmp' }, { upsert: okUpsert, resolve: resolveLog }, t0);
        const beforeRev = resolved.length;
        assert.strictEqual(health.streamEnded(9402, { resolve: resolveLog }), true);
        assert.strictEqual(resolved.length, beforeRev, 'ending the cooldown-silenced slot first settles nothing yet');
        assert.strictEqual(health.streamEnded(9401, { resolve: resolveLog }), true);
        assert.strictEqual(resolved.length, beforeRev + 1, 'then the told slot\'s end settles the row');
    }
    {
        health._reset();
        const okUpsert = async () => true;
        await silentRun({ id: 9501, user_id: 779, protocol: 'rtmp' }, { upsert: okUpsert, resolve: resolveLog }, t0);
        health._reset();   // restart: in-memory state gone, persisted warned map remains
        const beforeRestart = resolved.length;
        assert.strictEqual(health.streamEnded(9501, { resolve: resolveLog }), true, 'a restarted process still settles from the persisted warning');
        assert.strictEqual(resolved.length, beforeRestart + 1, 'the row settles once');
        assert.strictEqual(health.streamEnded(9501, { resolve: resolveLog }), false, 'and not again');
    }

} finally {
    const flush = async () => { await Promise.resolve(); await new Promise((r) => setImmediate(r)); };
    const runSilent = async (stream, opts) => { const t0 = Date.parse('2026-12-11T15:12:00Z'); for (let i = 0; i <= 7; i++) health.noteSegment(stream, { path: silent, endedAtMs: t0 + i * 10000 }, opts); await flush(); };
    // Ended while the keyed send is in flight, then it fails (07:11): no legacy bell may
    // land after the end; the settle reconciles the ambiguous send instead.
    {
        health._reset();
        let releaseSend;
        const hangingFailUpsert = async () => { await new Promise((r) => { releaseSend = r; }); return false; };
        const legacy = [];
        let settles = 0;
        const opts = { upsert: hangingFailUpsert, legacyNotify: (pl) => { legacy.push(pl); return true; }, resolve: async () => { settles++; return true; } };
        const run = runSilent({ id: 9611, user_id: 790, protocol: 'rtmp' }, opts);
        await flush(); await flush();
        assert.ok(releaseSend, 'the keyed send is in flight');
        health.streamEnded(9611, { resolve: opts.resolve });
        releaseSend();
        await run; await flush(); await flush();
        assert.strictEqual(legacy.length, 0, 'no legacy bell after the stream ended');
        assert.ok(settles >= 1, 'the settle reconciled the ambiguous send');
        const store = JSON.parse(fs.readFileSync(require('../server/paths').data('audio-health-alerts.json'), 'utf8'));
        assert.ok(!(store.warned && store.warned[9611]), 'the reconciled settle forgot the warned marker');
    }
    // Ambiguous double failure while live (07:11): the pending remnant is reconciled by a
    // resolve before it clears (a timed-out write may have landed), then re-armed.
    {
        health._reset();
        let settles = 0;
        const opts = { upsert: async () => false, legacyNotify: async () => false, resolve: async () => { settles++; return true; } };
        await runSilent({ id: 9621, user_id: 791, protocol: 'rtmp' }, opts);
        await flush(); await flush();
        assert.ok(settles >= 1, 'double failure resolves to reconcile before clearing');
        const store = JSON.parse(fs.readFileSync(require('../server/paths').data('audio-health-alerts.json'), 'utf8'));
        assert.ok(!(store.warned && store.warned[9621]), 'the reconciled settle forgot the warned marker');
    }
    // Timed-out send landing late (07:26): the request REJECTS (timeout) after End, and
    // End's settle answers true (its 404 -- nothing there YET). The cleanup must stay
    // pending while the stamp is fresh, or the late-landing row is stranded active.
    {
        health._reset();
        let rejectSend;
        const hangingRejectUpsert = async () => { await new Promise((_res, rej) => { rejectSend = rej; }); return true; };
        const legacy = [];
        let settles = 0;
        const opts = { upsert: hangingRejectUpsert, legacyNotify: (pl) => { legacy.push(pl); return true; }, resolve: async () => { settles++; return true; } };
        const run = runSilent({ id: 9631, user_id: 792, protocol: 'rtmp' }, opts);
        await flush(); await flush();
        assert.ok(rejectSend, 'the keyed send is in flight');
        health.streamEnded(9631, { resolve: opts.resolve });
        rejectSend(new Error('request timed out'));
        await run; await flush(); await flush();
        assert.strictEqual(legacy.length, 0, 'no legacy bell after the end');
        let store = JSON.parse(fs.readFileSync(require('../server/paths').data('audio-health-alerts.json'), 'utf8'));
        assert.ok(store.pending && store.pending[792], 'the ambiguous outcome stays pending, not discarded on the temporary 404');
        assert.ok(store.warned && store.warned[9631], 'the warned marker survives until a late write is ruled out');
        store.sendPending[792] = Date.now() - 61000;   // window aged out: a late write can no longer land
        fs.writeFileSync(require('../server/paths').data('audio-health-alerts.json'), JSON.stringify(store));
        const audioPath = require.resolve('../server/streaming/audio-health');
        delete require.cache[audioPath];
        const aged = require('../server/streaming/audio-health');
        await aged.drainPendingSettles({ resolve: opts.resolve });
        await flush(); await flush();
        store = JSON.parse(fs.readFileSync(require('../server/paths').data('audio-health-alerts.json'), 'utf8'));
        assert.ok(!(store.pending && store.pending[792]), 'after the window the settle lands and leaves the queue');
        assert.ok(!(store.warned && store.warned[9631]), 'after the window the warned marker clears');
    }
    // Adapter 'unknown' while live (07:52): NO legacy bell beside the possibly-landed
    // keyed row; the outcome stays pending until the stamp ages out.
    {
        health._reset();
        const legacy = [];
        let settles = 0;
        const opts = { upsert: async () => 'unknown', legacyNotify: (pl) => { legacy.push(pl); return true; }, resolve: async () => { settles++; return true; } };
        await runSilent({ id: 9641, user_id: 793, protocol: 'rtmp' }, opts);
        await flush(); await flush();
        assert.strictEqual(legacy.length, 0, 'no legacy fallback on an unknown outcome');
        let store = JSON.parse(fs.readFileSync(require('../server/paths').data('audio-health-alerts.json'), 'utf8'));
        assert.ok(store.warned && store.warned[9641], 'the warned marker stays while the outcome is unknown');
        assert.ok(store.sendPending && store.sendPending[793], 'the send stamp stays (not cleared as a refusal)');
        health.streamEnded(9641, { resolve: opts.resolve });
        await flush(); await flush();
        store = JSON.parse(fs.readFileSync(require('../server/paths').data('audio-health-alerts.json'), 'utf8'));
        assert.ok(store.pending && store.pending[793], 'the end settle stays pending inside the in-flight window');
        assert.ok(!(store.warned && store.warned[9641]) === false, 'the marker is not discarded on the temporary settle');
    }
    // Ambiguous outcomes retry the SAME key with a bound (08:00): unknown, unknown, then
    // landed -- three keyed attempts, no legacy bell, stamp cleared by the success.
    {
        health._reset();
        let attempts = 0; const legacy = [];
        const seq = ['unknown', 'unknown', true];
        const opts = { upsert: async () => seq[Math.min(attempts++, seq.length - 1)], legacyNotify: (pl) => { legacy.push(pl); return true; }, resolve: resolveLog, retryDelays: [0, 0, 0] };
        await runSilent({ id: 9651, user_id: 794, protocol: 'rtmp' }, opts);
        for (let i = 0; i < 40 && attempts < 3; i++) { await flush(); await new Promise((r) => setTimeout(r, 5)); }
        process.stderr.write('DEBUG attempts=' + attempts + '\n'); assert.strictEqual(attempts, 3, 'the same keyed send retried until it landed');
        assert.strictEqual(legacy.length, 0, 'still no legacy bell on uncertain results');
        const store = JSON.parse(fs.readFileSync(require('../server/paths').data('audio-health-alerts.json'), 'utf8'));
        assert.ok(store.warned && store.warned[9651], 'the landed retry earned the warned marker');
        assert.ok(!(store.sendPending && store.sendPending[794]), 'success cleared the send stamp');
    }
    // Bound exhausted while still silent: no legacy, no infinite retry -- the outcome
    // stays pending for the end/rearm settle to reconcile (08:00).
    {
        health._reset();
        let attempts = 0; const legacy = [];
        const opts = { upsert: async () => { attempts++; return 'unknown'; }, legacyNotify: (pl) => { legacy.push(pl); return true; }, resolve: resolveLog, retryDelays: [0, 0] };
        await runSilent({ id: 9661, user_id: 795, protocol: 'rtmp' }, opts);
        for (let i = 0; i < 40 && attempts < 3; i++) { await flush(); await new Promise((r) => setTimeout(r, 5)); }
        assert.strictEqual(attempts, 3, 'one send plus two bounded retries, then it stops');
        assert.strictEqual(legacy.length, 0, 'no fallback on an uncertain result, ever');
        const store = JSON.parse(fs.readFileSync(require('../server/paths').data('audio-health-alerts.json'), 'utf8'));
        assert.ok(store.warned && store.warned[9661], 'still-silent stream keeps its warned marker pending reconcile');
    }
    // Uncertainty survives a later refusal (08:21): unknown then false on the retry --
    // the first write may have committed, so still no legacy bell beside it.
    {
        health._reset();
        let attempts = 0; const legacy = [];
        const seq = ['unknown', false];
        const opts = { upsert: async () => seq[Math.min(attempts++, seq.length - 1)], legacyNotify: (pl) => { legacy.push(pl); return true; }, resolve: resolveLog, retryDelays: [0, 0] };
        await runSilent({ id: 9671, user_id: 796, protocol: 'rtmp' }, opts);
        for (let i = 0; i < 40 && attempts < 2; i++) { await flush(); await new Promise((r) => setTimeout(r, 5)); }
        assert.strictEqual(attempts, 2, 'the retry ran');
        assert.strictEqual(legacy.length, 0, 'no legacy bell: the followed-up refusal cannot undo the ambiguity');
    }
    // Mic Off after the timeout vetoes the retry send but keeps the reconcile (08:21).
    {
        health._reset();
        let attempts = 0; const legacy = [];
        let settles = 0;
        const opts = { upsert: async () => { attempts++; return 'unknown'; }, legacyNotify: (pl) => { legacy.push(pl); return true; }, resolve: async () => { settles++; return true; }, retryDelays: [25, 25] };
        await runSilent({ id: 9681, user_id: 797, protocol: 'rtmp' }, opts);
        health.setMic(9681, 'off', 797);
        await new Promise((r) => setTimeout(r, 80));
        await flush(); await flush();
        assert.strictEqual(attempts, 1, 'no resend after Mic Off');
        assert.strictEqual(legacy.length, 0, 'no legacy bell');
        assert.ok(settles >= 1, 'the late write is still reconciled by settle');
    }
    // Mic Off after the timeout: the muted slot must not count as still needing the alert
    // (08:26) -- its parked settle (requeued while the send stamp is fresh) retries on the
    // next note instead of being blocked by its own alerted flag forever.
    {
        health._reset();
        let attempts = 0; let settles = 0;
        const opts = { upsert: async () => { attempts++; return 'unknown'; }, legacyNotify: () => true, resolve: async () => { settles++; return true; }, retryDelays: [25, 25] };
        await runSilent({ id: 9691, user_id: 798, protocol: 'rtmp' }, opts);
        health.setMic(9691, 'off', 798);
        await new Promise((r) => setTimeout(r, 60));
        await flush(); await flush();
        assert.strictEqual(attempts, 1, 'no resend after Mic Off');
        const settlesAfterVeto = settles;
        assert.ok(settlesAfterVeto >= 1, 'the veto settles the ambiguous send');
        await runSilent({ id: 9691, user_id: 798, protocol: 'rtmp' }, opts);
        await flush(); await flush();
        assert.ok(settles > settlesAfterVeto, 'the parked settle retries: the muted slot does not block itself');
    }
    // Muting one slot must not clear the shared warning while an unmuted sibling is still
    // silent under it (08:26): the veto settles only when no unmuted silent slot remains.
    {
        health._reset();
        let calls = 0; let settles = 0;
        const opts = { upsert: async () => { calls++; return calls === 1 ? 'unknown' : true; }, legacyNotify: () => true, resolve: async () => { settles++; return true; }, retryDelays: [25, 25] };
        await runSilent({ id: 9701, user_id: 799, protocol: 'rtmp' }, opts);
        await runSilent({ id: 9702, user_id: 799, protocol: 'rtmp' }, opts);
        health.setMic(9701, 'off', 799);
        await new Promise((r) => setTimeout(r, 60));
        await flush(); await flush();
        assert.strictEqual(settles, 0, 'the muted slot does not settle while its unmuted sibling still needs the warning');
        health.streamEnded(9702, { resolve: opts.resolve });
        await flush(); await flush();
        assert.ok(settles >= 1, 'the sibling end settles once only the muted slot remains');
    }
    [silent, loud, hiss].forEach((f) => fs.rmSync(f, { force: true }));
    fs.rmSync(process.env.DATA_DIR, { recursive: true, force: true });
}

// The route and the player read it; the timeline job measures before transcribing.
const read = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');
assert.ok(/router\.get\('\/:id\/health'/.test(read('server/streaming/routes.js')));
assert.ok(/audio-health'\)\.noteSegment\(stream, seg\)/.test(read('server/ai/timeline-job.js')));
assert.ok(/audio-health'\)\.streamEnded\(id\)/.test(read('server/ai/timeline-job.js')), 'the timeline job settles the alert when a stream ends');
assert.ok(/upsertNotification/.test(read('server/streaming/audio-health.js')) && /resolveNotification/.test(read('server/streaming/audio-health.js')), 'audio-health sends through the keyed notify helpers');
assert.ok(/data-ch-action="stats"/.test(read('public/fragments/channel.html')), 'Stream stats in the ⋯ menu (the gauge steps aside on a phone)');
assert.ok(/\/health\$\{ask\}`/.test(read('public/js/stream-player.js')));
console.log('audio health: silence measured, the streamer told once, the state shown');
})().catch((e) => { console.error(e); process.exit(1); });
