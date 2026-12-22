'use strict';
const assert = require('node:assert/strict');
const db = require('../server/db/database');
const { readRealismWindows } = require('../server/ai/viewers/realism-windows');
const { buildRealismAdminReport } = require('../server/ai/viewers/realism-admin');

const OWNER = 711, OTHER = 712, NO_CHANNEL = 713;
const insertUser = async (id) => {
    await db.run(`INSERT INTO users (id, username, display_name, email, password_hash, role)
        OVERRIDING SYSTEM VALUE VALUES (?, ?, ?, ?, 'fixture', 'streamer')`,
    [id, `viewer-${id}`, `Viewer ${id}`, `viewer-${id}@example.test`]);
};
const begin = async ({ user = OWNER, time, media = false, slot = null, reserve = false }) => {
    const row = await db.get(`INSERT INTO streams (user_id, managed_stream_id, is_live, started_at, media_seen_at)
        VALUES (?, ?, 1, ?, ?) RETURNING id`, [user, slot, time, media ? time : null]);
    if (reserve) await db.run('INSERT INTO stream_openre_reservations (stream_id) VALUES (?)', [row.id]);
    return Number(row.id);
};
const current = async (owner = OWNER) => Number((await db.getCurrentPublishedStyleBroadcast(owner))?.id) || null;
const eligible = (snapshot) => async () => snapshot;
const controls = (snapshot) => ({ readEligibleCohorts: eligible(snapshot), windowLines: 1 });
const read = (snapshot) => readRealismWindows(OWNER, controls(snapshot));
const gate = () => {
    let unlock;
    const ready = new Promise((resolve) => { unlock = resolve; });
    return { ready, unlock };
};

(async () => {
    await db.initDb();
    try {
        for (const uid of [OWNER, OTHER, NO_CHANNEL]) await insertUser(uid);
        await db.ensureChannel(OWNER);
        await db.ensureChannel(OTHER);
        assert.equal(await current(), null);
        const before = '2026-12-20 12:00:00';
        const published = await begin({ time: before, media: true });
        await begin({ user: OTHER, time: '2026-12-20 13:00:00', media: true });
        assert.equal(await current(), published, 'an unrelated broadcaster is not current for this owner');
        await begin({ user: NO_CHANNEL, time: before, media: true });
        assert.equal(await current(NO_CHANNEL), null, 'no channel row means no explicit viewer consent');
        let unconsentedReads = 0;
        assert.deepEqual(await readRealismWindows(NO_CHANNEL, {
            readEligibleCohorts: async () => { unconsentedReads++; return null; },
        }), []);
        assert.equal(unconsentedReads, 0, 'no history reader is invoked without positive consent');

        const pending = await begin({ time: '2026-12-20 12:01:00', reserve: true });
        assert.equal(Number((await db.getStreamByUserId(OWNER)).id), pending, 'the older generic lookup includes the reservation');
        assert.equal(await current(), published, 'an unpublished reservation never replaces published media');
        await db.run('UPDATE streams SET media_seen_at = started_at WHERE id = ?', [pending]);
        assert.equal(await current(), published, 'a reservation still needs explicit publication');
        await db.run('UPDATE stream_openre_reservations SET published_at = ov_now() WHERE stream_id = ?', [pending]);
        assert.equal(await current(), pending, 'completed publication can become the current stream');
        const agent = await db.get("INSERT INTO managed_streams (user_id, stream_key, kind) VALUES (?, 'fixture-only', 'agent') RETURNING id", [OWNER]);
        await begin({ time: '2026-12-20 12:02:00', media: true, slot: agent.id });
        assert.equal(await current(), pending, 'an agent slot is not an ordinary public channel broadcast');
        await begin({ time: '2026-12-20 12:03:00' });
        assert.equal(await current(), pending, 'a row with no published media is not current');
        const mirrorSlot = await db.get("INSERT INTO managed_streams (user_id, stream_key, kind, ingest_authority) VALUES (?, 'fixture-mirror', 'normal', 'openre') RETURNING id", [OWNER]);
        const mirrored = await begin({ time: '2026-12-20 12:05:00', reserve: true, slot: mirrorSlot.id });
        await db.run("INSERT INTO openre_sessions (session_id, managed_stream_id, stream_id, state) VALUES ('fixture-mirror-session', ?, ?, 'live')", [mirrorSlot.id, mirrored]);
        assert.equal(await current(), pending, 'a bound reservation must also be confirmed');
        await db.run('UPDATE stream_openre_reservations SET published_at = ov_now() WHERE stream_id = ?', [mirrored]);
        await db.run("UPDATE openre_sessions SET managed_stream_id = ? WHERE session_id = 'fixture-mirror-session'", [agent.id]);
        assert.equal(await current(), pending, 'a different OpenRestream slot does not prove this publication');
        await db.run("UPDATE openre_sessions SET managed_stream_id = ? WHERE session_id = 'fixture-mirror-session'", [mirrorSlot.id]);
        assert.equal(await current(), mirrored, 'a published mirror on the matching slot may be the current broadcast');
        await db.run("UPDATE openre_sessions SET state = 'ended' WHERE session_id = 'fixture-mirror-session'");
        await db.run('UPDATE streams SET is_live = 0, ended_at = ov_now() WHERE id = ?', [mirrored]);
        assert.equal(await current(), pending, 'the ended mirror is not a candidate');

        const row = (id, text, side, extra = {}) => ({
            id, stream_id: pending, channel_user_id: OWNER, message_type: 'chat', username: side + '-' + id,
            timestamp: before, message: text,
            ...(side === 'bot' ? { source_platform: 'ai', metadata: { source: 'ambient', is_ai_viewer: true } }
                : { user_id: OTHER, source_platform: 'native' }),
            ...extra,
        });
        const human = row(2, 'Public synthetic conversation', 'real');
        const bot = row(1, 'Synthetic viewer response', 'bot');
        const snapshot = { ok: true, channel_user_id: OWNER, stream_id: pending, humans: [human], bots: [bot] };
        assert.deepEqual(await read(snapshot), [{ id: '1', real: [human.message], bot: [bot.message] }]);
        for (const invalid of [
            null, { ...snapshot, ok: false }, { ...snapshot, channel_user_id: OTHER }, { ...snapshot, stream_id: published },
            { ...snapshot, humans: [] }, { ...snapshot, bots: [] },
            { ...snapshot, humans: [{ ...human, stream_id: published }] }, { ...snapshot, bots: [{ ...bot, channel_user_id: OTHER }] },
        ]) assert.deepEqual(await read(invalid), []);
        let calls = 0;
        const shouldNotPrepare = () => assert.fail('no preparation on the withheld live path');
        const report = await buildRealismAdminReport({ channelUserId: OWNER,
            deps: { buildPairs: shouldNotPrepare, judgePrompt: shouldNotPrepare, scoreAnswers: shouldNotPrepare },
            judge: async () => { calls += 1; return '{}'; },
        });
        assert.equal(calls, 0);
        assert.equal(report.reason, 'no_pairs');

        // Model both currently available legacy endpoints as healthy. Neither may be read, even
        // though this channel is explicitly opted in and the published broadcast is current.
        const chatClient = require('../server/chat/chat-client');
        const savedMessages = chatClient.readMessages;
        const savedScoped = chatClient.readViewerStyleMessages;
        let legacyReads = 0;
        chatClient.readMessages = async () => {
            legacyReads++;
            return { ok: true, messages: [bot] };
        };
        chatClient.readViewerStyleMessages = async () => {
            legacyReads++;
            return { ok: true, messages: [human] };
        };
        try {
            const windows = await readRealismWindows(OWNER, { windowLines: 1 });
            assert.equal(windows.length, 0);
            assert.equal(legacyReads, 0, 'no legacy cohort lookup when the judge is held');
            const stillOff = await buildRealismAdminReport({ channelUserId: OWNER, maxLines: 1,
                deps: { buildPairs: shouldNotPrepare, judgePrompt: shouldNotPrepare, scoreAnswers: shouldNotPrepare },
                judge: async () => { calls++; return '{}'; },
            });
            assert.equal(stillOff.reason, 'no_pairs');
            assert.equal(calls, 0);
            assert.equal(legacyReads, 0);
        } finally {
            chatClient.readMessages = savedMessages;
            if (savedScoped === undefined) delete chatClient.readViewerStyleMessages;
            else chatClient.readViewerStyleMessages = savedScoped;
        }

        // Only fabricated rows which stay eligible would be returned by a combined port. Keep defense-in-depth
        // local visibility/expiry checks and verify that missing either cohort never yields a sample.
        for (const patch of [
            { is_deleted: 1 }, { is_filtered: 1 }, { moderated: true }, { relay_hidden: true },
            { auto_delete_at: '2001-01-01 00:00:00' },
        ]) {
            assert.deepEqual(await read({ ...snapshot, humans: [{ ...human, ...patch }] }), []);
            assert.deepEqual(await read({ ...snapshot, bots: [{ ...bot, ...patch }] }), []);
        }
        assert.deepEqual(await readRealismWindows(OWNER, { ...controls(snapshot), streamId: published }), []);
        assert.deepEqual(await readRealismWindows(OWNER, {
            windowLines: 1, readEligibleCohorts: async () => { throw new Error('temporary unavailable'); },
        }), []);

        const failAfter = async (change) => {
            const started = gate(), resume = gate();
            const readPending = readRealismWindows(OWNER, { windowLines: 1,
                readEligibleCohorts: async () => { started.unlock(); await resume.ready; return snapshot; } });
            try { await started.ready; await change(); } finally { resume.unlock(); }
            assert.deepEqual(await readPending, [], 'the post-read live gate rejects the old sample');
        };
        await failAfter(() => db.run('UPDATE channels SET ai_derivation_enabled = 0 WHERE user_id = ?', [OWNER]));
        assert.equal(await current(), null);
        let attempts = 0;
        assert.deepEqual(await readRealismWindows(OWNER, { windowLines: 1,
            readEligibleCohorts: async () => { attempts += 1; return snapshot; } }), []);
        assert.equal(attempts, 0, 'an opted-out channel is not queried');
        await db.run('UPDATE channels SET ai_derivation_enabled = 1 WHERE user_id = ?', [OWNER]);
        await failAfter(() => begin({ time: '2026-12-20 12:04:00', media: true }));
        assert.notEqual(await current(), pending);

        const getCurrentPublishedStyleBroadcast = db.getCurrentPublishedStyleBroadcast;
        let checks = 0;
        db.getCurrentPublishedStyleBroadcast = async () => {
            checks += 1;
            if (checks === 1) return { id: pending, user_id: OWNER, visibility: 'public' };
            throw new Error('temporary final database failure');
        };
        try { assert.deepEqual(await read(snapshot), []); assert.equal(checks, 2); }
        finally { db.getCurrentPublishedStyleBroadcast = getCurrentPublishedStyleBroadcast; }
        db.getCurrentPublishedStyleBroadcast = async () => { throw new Error('temporary database failure'); };
        try {
            assert.deepEqual(await readRealismWindows(OWNER, { windowLines: 1,
                readEligibleCohorts: async () => { attempts += 1; return snapshot; } }), []);
            assert.equal(attempts, 0, 'lookup failure is not permission');
        } finally { db.getCurrentPublishedStyleBroadcast = getCurrentPublishedStyleBroadcast; }

        await db.run('UPDATE users SET deleted_at = ov_now() WHERE id = ?', [OWNER]);
        assert.equal(await current(), null);
        console.log('realism handoff: confirmed publication/consent, no split reads or live judge, trusted synthetic positive and fail-closed matrix passed');
    } finally {
        await db.close();
    }
})().catch((err) => { console.error(err); process.exitCode = 1; });
