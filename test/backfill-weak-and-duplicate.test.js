/**
 * Acceptance (plan 316; the owner, 10-29: clips repeat, and some are weak): in ONE historical backfill run a weak
 * moment and a repeated moment are both refused, each for its own reason, and a good moment beside them is still cut.
 *
 *   - VOD 803: a reacted, new moment: cut.
 *   - VOD 802: just as strong, but the same scene and words as the clip 803 got earlier in this run: refused as a
 *     duplicate (it would pass the score).
 *   - VOD 801: a new scene, but only talk with nothing heard or typed: refused as weak (it is no repeat).
 *
 * The run's stored state and its log line name each reason with its VOD instead of calling both "unclippable".
 *
 *   node test/backfill-weak-and-duplicate.test.js
 */
'use strict';
const assert = require('assert');
const db = require('../server/db/database');
console.warn = () => {};

(async () => {
    await db.initDb();
    const raw = db.getDb();
    const media = require('../server/media-client');
    const registry = require('../server/ai/moment-registry');
    const aiService = require('../server/ai/ai-service');
    const thumbs = require('../server/media-proxy/live-thumbs');
    const autoClip = require('../server/ai/auto-clip-job');
    const moments = require('../server/ai/ai-moments-job');

    const HOUR = 3600_000;
    const now = Math.floor(Date.now() / 1000) * 1000;
    const text = (ms) => new Date(ms).toISOString().replace('T', ' ').slice(0, 19);

    if (!await db.getUserById(3)) {
        await raw.prepare(`INSERT INTO users (id, username, display_name, email, password_hash, role, created_at) OVERRIDING SYSTEM VALUE
                           VALUES (3, 'alice', 'alice', 'alice@x', 'x', 'streamer', '2025-01-01 00:00:00')`).run();
        await db.ensureChannel(3);
    }
    const ch = await db.getChannelByUserId(3);
    const mkStream = async () => {
        const id = Number((await db.createStream({ user_id: 3, channel_id: ch.id, title: 'stream', protocol: 'rtmp' })).lastInsertRowid);
        await db.run('UPDATE streams SET started_at = ?, is_live = 0, ended_at = ? WHERE id = ?', [text(now - 3 * HOUR), text(now - HOUR), id]);
        await db.addStreamMemory({ stream_id: id, user_id: 3, offset_seconds: 60, description: 'a scene' });
        return id;
    };
    await db.setState('auto_clip_log', '[]');
    await db.setState('auto_clip_backfill', '{}');
    await registry._clear();
    registry._reset();
    require('../server/ai/clip-policy')._resetArchiveReservation();
    await db.run(`INSERT INTO analytics_events (service, event_type, is_bot, created_at) VALUES ('live', 'pageview', 0, ?)`, [text(now - HOUR)]);

    // Three fresh VODs from three streams, newest first: the good one, its repeat, the weak one.
    const [sGood, sDup, sWeak] = [await mkStream(), await mkStream(), await mkStream()];
    const vod = (id, streamId) => ({ id, stream_id: streamId, user_id: 3, title: `VOD ${id}`, visibility: 'public', is_public: true, view_count: 5, duration_seconds: 600, status: 'ready' });
    media.listVods = async () => ({ vods: [vod(803, sGood), vod(802, sDup), vod(801, sWeak)] });
    media.getVod = async (id) => ({ id, visibility: 'public', playback_url: `/vods/${id}.mp4` });
    media.publicUrl = (u) => `http://media.test${u}`;
    thumbs.extractFrameToFile = async () => false;           // no ffmpeg: the dark-frame probe is skipped
    aiService.structured = async () => null;                 // no AI calls leave the test
    const cut = [];
    media.createClip = async (body) => { cut.push(body); return { id: 9800 + cut.length }; };

    // A quiet channel's laugh the AI picked: kept (unlisted), so no verifier call is needed.
    const strong = { picked_by: 'ai', spike: { peak: 0, avg: 0 }, chatters: null, sounds: [{ label: 'Laughter', confidence: 0.8 }], speechWords: 30 };
    const thin = { picked_by: 'ai', spike: { peak: 0, avg: 0 }, chatters: null, sounds: [], speechWords: 30 };
    const spill = { desc: 'The streamer knocks a full bowl of cereal across the keyboard and the milk floods the desk', speech: 'no no no the milk is in the keyboard I cannot believe it' };
    const picks = {
        803: { offset: 300, title: 'Cereal Disaster', ...spill, evidence: strong },
        802: { offset: 240, title: 'Cereal Disaster Again', ...spill, evidence: strong },
        801: { offset: 180, title: 'Lunch Plans', desc: 'A person sits at a garden table and explains what they will cook for dinner tonight', speech: 'so tonight I think pasta with a lemon sauce', evidence: thin },
    };
    moments.findBestMoment = async (v, opts) => {
        assert.strictEqual(opts.flavor, 'clip');
        return { ...picks[v.vod_id], rows: [], lines: {} };
    };

    // Each refusal is its own reason: the repeat would pass the score, and the weak moment is no repeat.
    const rate = autoClip._internals.rateVodMoment;
    assert.notStrictEqual(rate(picks[802].evidence).verdict, 'skip', 'the repeated moment is strong enough to cut on its own');
    assert.strictEqual(rate(picks[801].evidence).verdict, 'skip', 'the weak moment is below the bar');

    const log = []; const logs = console.log; console.log = (...a) => log.push(a.join(' '));
    const made = await autoClip.backfillVodClips({ limit: 3, force: true });
    console.log = logs;

    assert.strictEqual(made, 1, 'one clip in the run');
    assert.deepStrictEqual(cut.map((b) => b.vod_id), [803], 'only the good moment reached Media');
    assert.strictEqual(cut[0].visibility, 'unlisted');
    assert.strictEqual(await registry.usedReason({ vod_id: 801, stream_id: sWeak, offset: 180, desc: picks[801].desc, speech: picks[801].speech }), null,
        'the weak moment is not a repeat of anything');

    const state = JSON.parse(await db.getState('auto_clip_backfill'));
    assert.deepStrictEqual(state.lastRejected, { duplicate: [802], weak: [801] }, 'the run keeps each reason with its VOD');
    assert.deepStrictEqual([...state.skip].sort(), [801, 802], 'both stay out of later runs, as before');
    assert.ok(log.some((l) => /VOD 802: same scene as a recent clip/.test(l)), 'the repeat names the clip it repeats');
    assert.ok(log.some((l) => /VOD 801 @180s not cut — score/.test(l)), 'the weak moment is logged with its score');
    const summary = log.find((l) => /Historical backfill:/.test(l));
    assert.strictEqual(summary, '[AutoClip] Historical backfill: 1 clip(s) added, 2 VOD(s) skipped: 1 duplicate (VOD 802), 1 weak (VOD 801)',
        'the run line says which VOD was weak and which was a repeat');

    // clipVodMoment tells a direct caller the same reasons.
    const weakOut = {};
    assert.strictEqual(await autoClip.clipVodMoment({ vod: { vod_id: 804, user_id: 3, stream_id: 804 }, offset: 90, title: 'Talk', desc: 'Someone reads a shopping list aloud in a quiet hallway', evidence: thin, outcome: weakOut }), null);
    assert.strictEqual(weakOut.reason, 'weak');
    const dupOut = {};
    assert.strictEqual(await autoClip.clipVodMoment({ vod: { vod_id: 805, user_id: 3, stream_id: 805 }, offset: 90, title: 'Cereal', ...spill, evidence: strong, outcome: dupOut }), null);
    assert.strictEqual(dupOut.reason, 'duplicate');
    const okOut = {};
    assert.ok(await autoClip.clipVodMoment({ vod: { vod_id: 806, user_id: 3, stream_id: 806 }, offset: 90, title: 'Cat', desc: 'A cat jumps onto the drum kit and knocks the cymbal over', speech: 'the cat is playing drums now', evidence: strong, outcome: okOut }));
    assert.strictEqual(okOut.reason, null, 'a cut clip has no refusal reason');

    registry._reset();
    console.log('backfill weak and duplicate: all checks passed');
})().catch((e) => { console.error(e); process.exit(1); });
