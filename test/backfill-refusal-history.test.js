/**
 * Plan 316: every historical backfill run keeps its refusals as counts per reason (auto_clip_backfill_runs), and the
 * clip audit (scripts/diagnostics/clip-audit-live.sql, sections 7 and 8) counts weak and duplicate refusals per day
 * and per reason from them, so an operator needs no logs.
 *
 *   - A state from the release before the list (lastRejected only) starts the list with that run.
 *   - Two real runs, each with one weak and one duplicate refusal, are counted apart.
 *   - The previous release, which writes auto_clip_backfill whole and knows no list, runs beside this one: the list
 *     and its skips are kept.
 *   - Two runs that end together are both kept.
 *   - Two runs at once while no list exists yet: the earlier run starts it, and each run is counted once, whichever
 *     of the two writes first (first-history-concurrent-bootstrap).
 *   - A state read that fails leaves the run for later: nothing is cut and nothing is overwritten.
 *   - A history add that fails keeps the earlier run and the failed run in the state, and the next run adds them
 *     (first-history-append-failure).
 *   - The list keeps the last 120 runs; a broken list does not break the audit.
 *
 *   node test/backfill-refusal-history.test.js
 */
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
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

    // The audit file's queries, one by one (its read-only transaction and timeout are test/clip-audit-sql.test.js's).
    const sql = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'diagnostics', 'clip-audit-live.sql'), 'utf8');
    const audit = async () => {
        const out = [];
        const statements = sql.split('\n').filter((l) => l.trim() && !/^\s*--/.test(l)).join('\n').split(';').map((s) => s.trim()).filter(Boolean);
        for (const stmt of statements) if (/^\s*(select|with)\b/i.test(stmt)) out.push(...await db.all(stmt));
        return out;
    };
    const day = async (ms) => (await db.get("SELECT to_char(to_timestamp(? / 1000.0), 'YYYY-MM-DD') AS d", [Number(ms)])).d;
    const state = async () => JSON.parse(await db.getState('auto_clip_backfill'));
    const history = async () => JSON.parse(await db.getState('auto_clip_backfill_runs') || '[]');
    const setHistory = (list) => db.setState('auto_clip_backfill_runs', JSON.stringify(list));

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
    await registry._clear();
    registry._reset();
    require('../server/ai/clip-policy')._resetArchiveReservation();
    await db.run(`INSERT INTO analytics_events (service, event_type, is_bot, created_at) VALUES ('live', 'pageview', 0, ?)`, [text(now - HOUR)]);

    const vod = (id, streamId) => ({ id, stream_id: streamId, user_id: 3, title: `VOD ${id}`, visibility: 'public', is_public: true, view_count: 5, duration_seconds: 600, status: 'ready' });
    let listed = [];
    media.listVods = async () => ({ vods: listed });
    media.getVod = async (id) => ({ id, visibility: 'public', playback_url: `/vods/${id}.mp4` });
    media.publicUrl = (u) => `http://media.test${u}`;
    thumbs.extractFrameToFile = async () => false;
    aiService.structured = async () => null;
    const cut = [];
    media.createClip = async (body) => { cut.push(body); return { id: 9900 + cut.length }; };

    const strong = { picked_by: 'ai', spike: { peak: 0, avg: 0 }, chatters: null, sounds: [{ label: 'Laughter', confidence: 0.8 }], speechWords: 30 };
    const thin = { picked_by: 'ai', spike: { peak: 0, avg: 0 }, chatters: null, sounds: [], speechWords: 30 };
    const spill = { desc: 'The streamer knocks a full bowl of cereal across the keyboard and the milk floods the desk', speech: 'no no no the milk is in the keyboard I cannot believe it' };
    const picks = {
        903: { offset: 300, title: 'Cereal Disaster', ...spill, evidence: strong },
        902: { offset: 240, title: 'Cereal Disaster Again', ...spill, evidence: strong },
        901: { offset: 180, title: 'Lunch Plans', desc: 'A person sits at a garden table and explains what they will cook for dinner tonight', speech: 'so tonight I think pasta with a lemon sauce', evidence: thin },
        905: { offset: 200, title: 'More Cereal', ...spill, evidence: strong },
        904: { offset: 120, title: 'Shopping', desc: 'Someone reads a shopping list aloud in a quiet hallway by the door', speech: 'eggs bread and some milk please', evidence: thin },
    };
    let during = null;
    moments.findBestMoment = async (v) => { if (during) { const f = during; during = null; await f(); } return { ...picks[v.vod_id], rows: [], lines: {} }; };

    // A state the release before this one wrote: one run, its reasons by VOD id, no runs list.
    const earlier = now - 2 * 24 * HOUR;
    await db.setState('auto_clip_backfill', JSON.stringify({ updated_at: earlier, lastMade: 0, lastRejected: { weak: [700, 701] }, skip: [700, 701] }));
    await db.deleteState('auto_clip_backfill_runs');

    // Run 1: a good moment, its repeat and a weak one.
    listed = [vod(903, await mkStream()), vod(902, await mkStream()), vod(901, await mkStream())];
    assert.strictEqual(await autoClip.backfillVodClips({ limit: 3, force: true }), 1, 'run 1 cuts the good moment');
    let h = await history();
    assert.strictEqual(h.length, 2, 'the earlier run starts the list, then run 1');
    assert.deepStrictEqual(h[0], { at: earlier, made: 0, rejected: { weak: 2 } }, 'the earlier run is kept as counts');
    assert.strictEqual(h[1].made, 1);
    assert.deepStrictEqual(h[1].rejected, { duplicate: 1, weak: 1 }, 'run 1 counts a weak and a duplicate refusal apart');
    assert.ok(h.every((r) => Object.keys(r).sort().join() === 'at,made,rejected' && Object.values(r.rejected).every(Number.isInteger)),
        'the list keeps counts, not VOD ids');

    // Run 2: another weak one and another repeat, while the previous release (deploys keep it working beside the new
    // one for a while, and --rollback brings it back) ends a run in the middle. It writes the state whole, exactly as
    // main's backfillVodClips does: { updated_at, lastMade, skip }, no list.
    during = async () => {
        const mid = await state();
        await db.setState('auto_clip_backfill', JSON.stringify({ updated_at: now - 1000, lastMade: 0, skip: [...mid.skip, 999] }));
    };
    listed = [vod(905, await mkStream()), vod(904, await mkStream())];
    assert.strictEqual(await autoClip.backfillVodClips({ limit: 3, force: true }), 0, 'run 2 cuts nothing');
    h = await history();
    assert.deepStrictEqual(h.map((r) => r.rejected), [{ weak: 2 }, { duplicate: 1, weak: 1 }, { duplicate: 1, weak: 1 }],
        'a run of the previous release beside it does not drop the list');
    const s = await state();
    assert.ok(s.skip.includes(999) && s.skip.includes(904) && s.skip.includes(905), 'and its skips are kept');

    // Runs 3 and 4 end together (the CLI beside the timer): both are counted.
    listed = [];
    await Promise.all([autoClip.backfillVodClips({ limit: 3, force: true }), autoClip.backfillVodClips({ limit: 3, force: true })]);
    h = await history();
    assert.strictEqual(h.length, 5, 'two runs that end together are both kept');
    assert.deepStrictEqual(h.slice(3).map((r) => r.rejected), [{}, {}]);

    // The audit counts them per day and per reason.
    const [today, before] = [await day(h[4].at), await day(earlier)];
    const rows = await audit();
    const perDay = rows.filter((r) => r.section === 'auto_clip_backfill_runs_per_day').map((r) => ({ bucket: r.bucket, runs: Number(r.runs), clips: Number(r.clips), weak: Number(r.weak), duplicate: Number(r.duplicate), other: Number(r.other_refused) }));
    const expectDay = today === await day(h[1].at)
        ? [{ bucket: before, runs: 1, clips: 0, weak: 2, duplicate: 0, other: 0 }, { bucket: today, runs: 4, clips: 1, weak: 2, duplicate: 2, other: 0 }]
        : null;   // the runs straddled midnight: only the totals below are checked
    if (expectDay) assert.deepStrictEqual(perDay, expectDay, 'weak and duplicate refusals per day, apart');
    assert.deepStrictEqual(perDay.reduce((a, r) => [a[0] + r.runs, a[1] + r.weak, a[2] + r.duplicate, a[3] + r.other], [0, 0, 0, 0]), [5, 4, 2, 0]);
    const byReason = Object.fromEntries(rows.filter((r) => r.section === 'auto_clip_backfill_refusals_by_reason').map((r) => [r.reason, [Number(r.refusals), Number(r.runs)]]));
    assert.deepStrictEqual(byReason, { duplicate: [2, 2], weak: [4, 3] }, 'refusals and runs per reason');

    // A state read that fails: the run waits, nothing is cut, nothing is overwritten.
    const kept = [await db.getState('auto_clip_backfill'), await db.getState('auto_clip_backfill_runs')];
    const getState = db.getState;
    db.getState = async (k) => { if (k === 'auto_clip_backfill') throw new Error('connection reset'); return getState(k); };
    listed = [vod(906, await mkStream())];
    picks[906] = { offset: 90, title: 'Cat', desc: 'A cat jumps onto the drum kit and knocks the cymbal over', speech: 'the cat is playing drums now', evidence: strong };
    const cutBefore = cut.length;
    try { assert.strictEqual(await autoClip.backfillVodClips({ limit: 3, force: true }), 0); } finally { db.getState = getState; }
    assert.strictEqual(cut.length, cutBefore, 'no clip is cut on a state that could not be read');
    assert.deepStrictEqual([await db.getState('auto_clip_backfill'), await db.getState('auto_clip_backfill_runs')], kept, 'the stored runs and skips are untouched');

    // The list is bounded, and a broken list does not break the audit.
    const many = Array.from({ length: 130 }, (_, i) => ({ at: now - (130 - i) * HOUR, made: 0, rejected: { weak: 1 } }));
    await setHistory(many);
    listed = [];
    await autoClip.backfillVodClips({ limit: 3, force: true });
    h = await history();
    assert.strictEqual(h.length, autoClip._internals.BACKFILL_RUNS_KEPT, 'the last 120 runs are kept');
    assert.strictEqual(h[0].at, many[11].at, 'the oldest go first');
    assert.deepStrictEqual(h[h.length - 1].rejected, {}, 'a run that refused nothing is still counted as a run');
    await setHistory([{ at: 'x' }, { at: now, rejected: [1] }, { at: now, made: 'two', rejected: { weak: 'many', duplicate: 1 } }]);
    const broken = await audit();
    const brokenDay = broken.filter((r) => r.section === 'auto_clip_backfill_runs_per_day');
    assert.deepStrictEqual(brokenDay.map((r) => [Number(r.runs), Number(r.clips), Number(r.weak), Number(r.duplicate)]), [[2, 0, 0, 1]], 'unreadable fields count as nothing');
    await db.setState('auto_clip_backfill_runs', JSON.stringify({ runs: 'none' }));
    assert.strictEqual((await audit()).filter((r) => /^auto_clip_backfill_/.test(r.section)).length, 0, 'a list that is not a list gives no rows');

    // first-history-concurrent-bootstrap: no list yet, a state from the release before (L), and two runs at once. Run A
    // stops after its first write (and, in the second case, before it), run B runs whole meanwhile, then A finishes.
    // B must not take A's own state for the earlier run: L is kept, and A and B are each counted once.
    picks[907] = { offset: 150, title: 'Garden Talk', desc: 'Someone waters the tomato plants in a small garden and talks about rain', speech: 'the tomatoes really need the rain this week', evidence: thin };
    const realSet = db.setState;
    const realAppend = db.appendStateList;
    const bootstrap = async (pauseAfterFirstWrite) => {
        await db.setState('auto_clip_backfill', JSON.stringify({ updated_at: earlier, lastMade: 0, lastRejected: { weak: [700, 701] }, skip: [700, 701] }));
        await db.deleteState('auto_clip_backfill_runs');
        let gate = null;
        let reached;
        const atGate = new Promise((r) => { reached = r; });
        let release;
        const open = new Promise((r) => { release = r; });
        const pausing = (write) => async (...args) => {
            const own = args[0] === 'auto_clip_backfill' || args[0] === 'auto_clip_backfill_runs';
            if (!own || gate) return write(...args);
            gate = 'used';
            if (!pauseAfterFirstWrite) { reached(); await open; return write(...args); }
            const out = await write(...args);
            reached(); await open;
            return out;
        };
        db.setState = pausing(realSet);
        db.appendStateList = pausing(realAppend);
        try {
            listed = [vod(907, await mkStream())];             // A refuses one weak moment
            const a = autoClip.backfillVodClips({ limit: 3, force: true });
            await atGate;
            listed = [];                                       // B refuses nothing
            await autoClip.backfillVodClips({ limit: 3, force: true });
            release();
            await a;
        } finally { db.setState = realSet; db.appendStateList = realAppend; }
        return (await history()).map((r) => r.rejected);
    };
    const bootA = await bootstrap(true);
    assert.deepStrictEqual(bootA, [{ weak: 2 }, { weak: 1 }, {}], 'A stopped after its first write: [L, A, B], each once');
    const bootB = await bootstrap(false);
    assert.strictEqual(bootB.length, 3, 'A stopped before its first write: three runs');
    assert.deepStrictEqual(bootB[0], { weak: 2 }, 'the earlier run first');
    assert.deepStrictEqual(bootB.slice(1).sort((x, y) => Object.keys(y).length - Object.keys(x).length), [{ weak: 1 }, {}], 'A and B once each');

    // first-history-append-failure: no list yet, a state from the release before (L), and the first run's history add
    // fails once (a connection reset) while its state write works. Its state must not drop L or itself: the next run
    // that adds to the history adds L, the failed run and itself, each once, and its state then owes nothing.
    const failingAppend = (times) => { let left = times; db.appendStateList = async (...args) => { if (left-- > 0) throw new Error('connection reset'); return realAppend(...args); }; };
    picks[908] = { offset: 160, title: 'Porch Rain', desc: 'Rain falls on an empty porch while a radio plays somewhere inside the house', speech: 'listen to that rain on the roof', evidence: thin };
    await db.setState('auto_clip_backfill', JSON.stringify({ updated_at: earlier, lastMade: 0, lastRejected: { weak: [700, 701] }, skip: [700, 701] }));
    await db.deleteState('auto_clip_backfill_runs');
    failingAppend(1);
    try {
        listed = [vod(908, await mkStream())];             // the failed run refuses one weak moment
        await autoClip.backfillVodClips({ limit: 3, force: true });
        assert.strictEqual(await db.getState('auto_clip_backfill_runs'), null, 'the failed add stored no list');
        assert.ok((await state()).skip.includes(908), 'the failed run still stores its skips');
        listed = [];                                       // the next run refuses nothing
        await autoClip.backfillVodClips({ limit: 3, force: true });
    } finally { db.appendStateList = realAppend; }
    h = await history();
    assert.deepStrictEqual(h.map((r) => r.rejected), [{ weak: 2 }, { weak: 1 }, {}], 'first-history-append-failure: [L, failed run, next run], each once');
    assert.strictEqual(h[0].at, earlier, 'L keeps its time');
    assert.ok(h[1].at <= h[2].at, 'the failed run before the next');
    let after = await state();
    assert.ok(after.runs === 1 && after.seed === undefined && after.unrecorded === undefined, 'once added, the state owes nothing');

    // Two failed adds in a row on a list that exists: both runs are added by the third, in order, and the list is kept.
    const stored = await history();
    failingAppend(2);
    try {
        listed = [vod(909, await mkStream())];
        picks[909] = { offset: 170, title: 'Kettle', desc: 'A kettle boils on a stove in a dim kitchen while the streamer waits quietly', speech: 'tea is almost ready', evidence: thin };
        await autoClip.backfillVodClips({ limit: 3, force: true });
        listed = [];
        await autoClip.backfillVodClips({ limit: 3, force: true });
        assert.deepStrictEqual(await history(), stored, 'failed adds leave the stored list as it was');
        await autoClip.backfillVodClips({ limit: 3, force: true });
    } finally { db.appendStateList = realAppend; }
    h = await history();
    assert.deepStrictEqual(h.map((r) => r.rejected), [...stored.map((r) => r.rejected), { weak: 1 }, {}, {}], 'the list, then both failed runs and the third, each once');
    after = await state();
    assert.ok(after.seed === undefined && after.unrecorded === undefined, 'and the state owes nothing');

    await db.run("DELETE FROM app_state WHERE key IN ('auto_clip_backfill', 'auto_clip_backfill_runs', 'auto_clip_log')");
    registry._reset();
    console.log('backfill refusal history: all checks passed');
    process.exit(0);   // the embedded database's own timer would hold the process open
})().catch((e) => { console.error(e); process.exit(1); });
