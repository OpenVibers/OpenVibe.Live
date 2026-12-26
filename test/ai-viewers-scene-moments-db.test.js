'use strict';
/**
 * Live stream-memory provenance on the migrated schema: stream_memories.source and captured_at, the strict
 * getLatestLiveStreamMemory reader (source='live' + fresh captured_at only), addStreamMemory provenance handling,
 * and the unchanged latest-by-offset behavior of getLatestStreamMemory for other callers.
 *   node --import ./test/helpers/pg-preload.mjs test/ai-viewers-scene-moments-db.test.js
 */
const assert = require('assert');
const db = require('../server/db/database');

(async () => {
    await db.initDb();
    const NOW = Date.UTC(2026, 11, 20, 12, 0, 0);
    const iso = (ms = NOW) => new Date(ms).toISOString();
    const cols = await db.all("SELECT column_name, is_nullable, column_default FROM information_schema.columns WHERE table_name = 'stream_memories'");
    const sourceCol = cols.find((c) => c.column_name === 'source');
    assert.ok(sourceCol, 'stream_memories.source exists');
    assert.strictEqual(sourceCol.is_nullable, 'YES');
    assert.strictEqual(sourceCol.column_default, null, 'legacy/unknown rows stay source NULL');
    const channelCols = await db.all("SELECT column_name, is_nullable, column_default FROM information_schema.columns WHERE table_name = 'channels'");
    const generationCol = channelCols.find((c) => c.column_name === 'ai_derivation_generation');
    assert.ok(generationCol, 'channels.ai_derivation_generation exists');
    assert.strictEqual(generationCol.is_nullable, 'NO');

    await db.run("INSERT INTO users (id, username, password_hash) OVERRIDING SYSTEM VALUE VALUES (1, 'scene-db-owner', 'x')");
    await db.run('INSERT INTO streams (id, user_id, is_live, started_at) OVERRIDING SYSTEM VALUE SELECT i, 1, 1, ? FROM generate_series(910,914) i', ['2026-12-20 11:00:00']);

    // Legacy/default writer path: no source/captured_at args still uses ov_now() and is visible to the old reader.
    await db.addStreamMemory({ stream_id: 910, user_id: 1, offset_seconds: 10, description: 'legacy row', tags: '[]' });
    const legacy = await db.getLatestStreamMemory(910);
    assert.ok(legacy, 'getLatestStreamMemory still returns legacy latest row');
    assert.strictEqual(legacy.description, 'legacy row');
    assert.strictEqual(legacy.source, null);
    assert.ok(legacy.captured_at, 'captured_at default still applied when omitted');
    assert.strictEqual(await db.getLatestLiveStreamMemory(910, { nowMs: NOW }), undefined, 'untagged legacy row is not a live observation');

    // source/captured_at accepted; recording/backfill/cached/legacy rows are never selected by the live reader.
    await db.addStreamMemory({
        stream_id: 910, user_id: 1, offset_seconds: 20, description: 'recording row', tags: '[]',
        source: 'recording', captured_at: iso(NOW),
    });
    await db.addStreamMemory({
        stream_id: 910, user_id: 1, offset_seconds: 30, description: 'cached row', tags: '[]',
        source: 'cached', captured_at: iso(NOW),
    });
    await db.run(`INSERT INTO stream_memories (stream_id, user_id, offset_seconds, description, tags, source, captured_at)
        VALUES (910, 1, 40, 'backfill origin row', '[]', 'backfill', ?)`, [iso(NOW)]);
    let latest = await db.getLatestStreamMemory(910);
    assert.strictEqual(latest.description, 'backfill origin row', 'old reader still returns the highest-offset row regardless of source');
    assert.strictEqual(await db.getLatestLiveStreamMemory(910, { nowMs: NOW, maxAgeMs: 300000 }), undefined, 'non-live rows never match the live reader');

    // Live rows: fresh and ordered by captured_at; stale/future/malformed timestamps are filtered in SQL.
    await db.addStreamMemory({
        stream_id: 911, user_id: 1, offset_seconds: 10, description: 'live fresh old', tags: '[]',
        source: 'live', sceneTags: [], captured_at: iso(NOW - 5000),
    });
    await db.addStreamMemory({
        stream_id: 911, user_id: 1, offset_seconds: 20, description: 'live fresh new', tags: '[]',
        source: 'live', sceneTags: [], captured_at: iso(NOW - 1000),
    });
    // Higher offsets but non-live / stale / future / malformed timestamps must all be skipped.
    await db.run(`INSERT INTO stream_memories (stream_id, user_id, offset_seconds, description, tags, source, scene_tags, scene_broadcast_id, captured_at) VALUES
        (911, 1, 30, 'live stale', '[]', 'live', '[]', 911, ?),
        (911, 1, 40, 'live future', '[]', 'live', '[]', 911, ?),
        (911, 1, 50, 'live malformed stamp', '[]', 'live', '[]', 911, 'not a date'),
        (911, 1, 60, 'live recording', '[]', 'recording', '[]', 911, ?),
        (911, 1, 70, 'live uppercase source', '[]', 'LIVE', '[]', 911, ?),
        (911, 1, 80, 'live null stamp', '[]', 'live', '[]', 911, NULL)`,
    [iso(NOW - 300001), iso(NOW + 61000), iso(NOW), iso(NOW)]);
    latest = await db.getLatestLiveStreamMemory(911, { nowMs: NOW, maxAgeMs: 300000 });
    assert.ok(latest, 'fresh live row selected');
    assert.strictEqual(latest.description, 'live fresh new', 'newest fresh live captured_at wins');
    assert.strictEqual(latest.source, 'live');
    assert.strictEqual(latest.offset_seconds, 20);
    assert.strictEqual((await db.getLatestStreamMemory(911)).description, 'live null stamp', 'old reader unchanged by live filters');

    // SQL maxAgeMs/nowMs bounds are honored and boundary inclusive; SQL/ISO timestamp forms both parse.
    assert.strictEqual((await db.getLatestLiveStreamMemory(911, { nowMs: NOW, maxAgeMs: 500 })), undefined,
        'both live rows are older than the tighter max age');
    const boundary = await db.getLatestLiveStreamMemory(911, { nowMs: NOW, maxAgeMs: 1000 });
    assert.ok(boundary);
    assert.strictEqual(boundary.description, 'live fresh new');

    await db.addStreamMemory({
        stream_id: 912, user_id: 1, offset_seconds: 5, description: 'sql stamp live', tags: '[]',
        live: true, sceneTags: [], captured_at: '2026-12-20 11:59:00',
    });
    const sqlStamp = await db.getLatestLiveStreamMemory(912, { nowMs: NOW });
    assert.ok(sqlStamp, 'live:true alias and SQL UTC captured_at are accepted');
    assert.strictEqual(sqlStamp.source, 'live');
    assert.strictEqual(sqlStamp.description, 'sql stamp live');

    await db.addStreamMemory({
        stream_id: 913, user_id: 1, offset_seconds: 5, description: 'date object live', tags: '[]',
        source: 'live', sceneTags: [], captured_at: new Date(NOW - 2000),
    });
    const dateObj = await db.getLatestLiveStreamMemory(913, { nowMs: NOW });
    assert.ok(dateObj, 'Date captured_at is normalized to ISO text and accepted');
    assert.strictEqual(dateObj.description, 'date object live');

    // Explicit null captured_at on a live row is stored NULL and rejected (no default masquerading as fresh).
    await db.addStreamMemory({
        stream_id: 914, user_id: 1, offset_seconds: 5, description: 'live null explicit', tags: '[]',
        source: 'live', sceneTags: [], captured_at: null,
    });
    const nullCaptured = await db.getLatestStreamMemory(914);
    assert.ok(nullCaptured);
    assert.strictEqual(nullCaptured.captured_at, null);
    assert.strictEqual(await db.getLatestLiveStreamMemory(914, { nowMs: NOW }), undefined);

    // End-to-end: default scene-moment source uses getLatestLiveStreamMemory and ignores non-live rows.
    const S = require('../server/ai/viewers/scene-moments');
    let clock = NOW;
    const source = S.createSceneMomentSource({ now: () => clock });
    await db.addStreamMemory({
        stream_id: 912, user_id: 1, offset_seconds: 15, description: 'recording after live', tags: '[]',
        source: 'recording', captured_at: iso(NOW + 5000),
    });
    clock = NOW + 1000;
    assert.strictEqual(await source.poll({ id: 912, is_live: 1 }), null, 'default reader baselines on fresh live row');
    assert.deepStrictEqual(source.snapshot(912), { id: String(sqlStamp.id), description: 'sql stamp live', tags: [] });
    await db.addStreamMemory({
        stream_id: 912, user_id: 1, offset_seconds: 20, description: 'cached after live', tags: '[]',
        source: 'cached', captured_at: iso(NOW + 5000),
    });
    assert.strictEqual(await source.poll({ id: 912, is_live: 1 }), null, 'cached/recording higher-offset rows stay quiet');
    await db.addStreamMemory({
        stream_id: 912, user_id: 1, offset_seconds: 25, description: 'fresh live change', tags: '["new"]',
        source: 'live', sceneTags: ['new'], captured_at: iso(clock),
    });
    const event = await source.poll({ id: 912, is_live: 1 });
    assert.ok(event, 'fresh live change through default DB reader emits');
    assert.strictEqual(event.text, 'fresh live change');
    assert.deepStrictEqual(event.tags, ['new']);

    const newestId = (await db.getLatestLiveStreamMemory(912, { nowMs: clock })).id;
    await db.run('DELETE FROM stream_memories WHERE id = ?', [newestId]);
    assert.strictEqual((await db.getLatestLiveStreamMemory(912, { nowMs: clock })).description, 'sql stamp live');
    assert.strictEqual(await source.poll({ id: 912, is_live: 1 }), null, 'deleting newest never replays an older DB observation');
    assert.strictEqual(source.snapshot(912).description, 'fresh live change');
    await db.addStreamMemory({
        stream_id: 912, user_id: 1, offset_seconds: 27, description: 'fresh after delete', tags: '["new"]',
        source: 'live', sceneTags: ['new'], captured_at: iso(clock + 5), broadcastId: 912,
    });
    assert.strictEqual((await source.poll({ id: 912, is_live: 1 })).at, clock + 5);

    // A proven active capture is separate from trustworthy model tag metadata. Former servers,
    // malformed metadata, and captures from a stale broadcast cannot reset the scene.
    await db.addStreamMemory({
        stream_id: 912, user_id: 1, offset_seconds: 30, description: 'legacy AI workflow', tags: [],
        source: 'live', captured_at: iso(clock + 8), broadcastId: 912,
    });
    await db.addStreamMemory({
        stream_id: 912, user_id: 1, offset_seconds: 31, description: 'invalid scene tags', tags: [],
        sceneTags: [null], source: 'live', captured_at: iso(clock + 9), broadcastId: 912,
    });
    await db.addStreamMemory({
        stream_id: 912, user_id: 1, offset_seconds: 32, description: 'stale broadcast', tags: [],
        sceneTags: [], source: 'live', captured_at: iso(clock + 10), broadcastId: 911,
    });
    assert.strictEqual((await db.getLatestStreamMemory(912)).description, 'invalid scene tags');
    assert.strictEqual((await db.getLatestStreamMemory(912)).source, 'live');
    assert.strictEqual((await db.getLatestStreamMemory(912)).scene_tags, null, 'untrusted scene tags are not stored');
    assert.strictEqual(Number((await db.get('SELECT COUNT(*) AS n FROM stream_memories WHERE stream_id = 912 AND description = ?', ['stale broadcast'])).n), 0,
        'a stale broadcast inserts zero rows instead of an unverified row');
    assert.strictEqual((await db.getLatestLiveStreamMemory(912, {nowMs:clock})).description, 'fresh after delete');

    await db.run("INSERT INTO channels (user_id, ai_derivation_enabled) VALUES (1, 0)");
    assert.strictEqual(await source.poll({ id: 912, is_live: 1 }), null);
    assert.strictEqual(source.snapshot(912), null, 'default reader uses real owner opt-out, not stale stream fields');
    await db.addStreamMemory({
        stream_id: 912, user_id: 1, offset_seconds: 33, description: 'opted out during capture', tags: [],
        sceneTags: ['private'], source: 'live', captured_at: iso(clock + 20), broadcastId: 912,
    });
    const optedOutRow = await db.getLatestStreamMemory(912);
    assert.strictEqual(optedOutRow.description, 'opted out during capture');
    assert.strictEqual(optedOutRow.source, 'live');
    assert.strictEqual(optedOutRow.scene_tags, null, 'disabled channel never stores scene tags');
    const offGen = Number((await db.getCurrentSceneStream(912)).ai_derivation_generation);
    await db.run("UPDATE channels SET ai_derivation_enabled = 1 WHERE user_id = 1");
    const onGen = Number((await db.getCurrentSceneStream(912)).ai_derivation_generation);
    assert.ok(onGen > offGen, 'direct opt-in bumps the consent generation through the trigger');
    assert.strictEqual((await db.getLatestLiveStreamMemory(912,{nowMs:clock})).description, 'fresh after delete',
        'opted-out memories never become eligible if the person later opts in');
    assert.strictEqual(await source.poll({ id: 912, is_live: 1 }), null, 'reenabled stream starts from a baseline');
    await db.updateChannel(1, { ai_derivation_enabled: 1 });
    assert.strictEqual(Number((await db.getCurrentSceneStream(912)).ai_derivation_generation), onGen,
        'saving the same consent value does not bump the generation');
    await db.updateChannel(1, { ai_derivation_enabled: 0 });
    const updateOffGen = Number((await db.getCurrentSceneStream(912)).ai_derivation_generation);
    assert.ok(updateOffGen > onGen, 'opt-out through updateChannel bumps the generation');
    await db.updateChannel(1, { ai_derivation_enabled: 1 });
    const updateOnGen = Number((await db.getCurrentSceneStream(912)).ai_derivation_generation);
    assert.ok(updateOnGen > updateOffGen, 'opt-in through updateChannel bumps the generation again');
    await db.run("UPDATE streams SET is_live = 0, ended_at = ? WHERE id = 912", [iso(clock + 25)]);
    assert.strictEqual(await db.getLatestLiveStreamMemory(912, { nowMs: clock }), undefined, 'stopped row refuses in the DB');
    assert.strictEqual(await source.poll({id:912,is_live:1}), null, 'an old caller snapshot is not proof of a live broadcast');
    assert.strictEqual(source.snapshot(912), null);
    await db.addStreamMemory({
        stream_id: 912, user_id: 1, offset_seconds: 34, description: 'completed analysis after end',
        sceneTags: [], source: 'live', captured_at: iso(clock + 21), broadcastId: 912,
    });
    assert.strictEqual(Number((await db.get('SELECT COUNT(*) AS n FROM stream_memories WHERE stream_id = 912 AND description = ?', ['completed analysis after end'])).n), 0,
        'a completed capture after end inserts zero rows');
    assert.strictEqual((await db.getLatestStreamMemory(912)).description, 'opted out during capture');

    await db.run("INSERT INTO managed_streams (id, user_id, slug, stream_key) OVERRIDING SYSTEM VALUE VALUES (9130, 1, 'scene-test-slot', 'scene-test-only')");
    await db.run("UPDATE streams SET managed_stream_id = 9130, broadcast_id = 913 WHERE id IN (913,914)");
    const oldPart = await db.getCurrentSceneStream(913);
    assert.strictEqual(oldPart, undefined, 'a newer real part makes the earlier claimed slot non-current');
    const continued = await db.getCurrentSceneStream(914);
    assert.strictEqual(Number(continued.broadcast_id), 913, 'the current resumed part retains its original broadcast id');
    await db.addStreamMemory({stream_id:913,user_id:1,offset_seconds:12,description:'late older part',source:'live',
        captured_at:iso(NOW),sceneTags:[],broadcastId:913});
    assert.strictEqual(Number((await db.get('SELECT COUNT(*) AS n FROM stream_memories WHERE stream_id = 913 AND description = ?', ['late older part'])).n), 0,
        'a non-current earlier part inserts zero rows');
    await db.addStreamMemory({stream_id:914,user_id:1,offset_seconds:18,description:'active resumed part',source:'live',
        captured_at:iso(NOW),sceneTags:[],broadcastId:913});
    assert.strictEqual((await db.getLatestLiveStreamMemory(914,{nowMs:NOW})).description, 'active resumed part');

    // The default scene source resets its baseline on a consent generation change even when no poll
    // happened while the channel was opted out, and a delayed old capture cannot become a cue.
    const consentSource = S.createSceneMomentSource({ now: () => clock });
    assert.strictEqual(await consentSource.poll({ id: 914, is_live: 1 }), null, 'consent generation baseline');
    assert.ok(consentSource.snapshot(914));
    const genBefore = Number((await db.getCurrentSceneStream(914)).ai_derivation_generation);
    await db.updateChannel(1, { ai_derivation_enabled: 0 });
    await db.updateChannel(1, { ai_derivation_enabled: 1 });
    assert.ok(Number((await db.getCurrentSceneStream(914)).ai_derivation_generation) > genBefore);
    assert.strictEqual(await consentSource.poll({ id: 914, is_live: 1 }), null,
        'opt-out then opt-in without an intermediate poll starts a fresh baseline');
    assert.ok(consentSource.snapshot(914));
    await db.addStreamMemory({stream_id:914,user_id:1,offset_seconds:19,description:'after consent generation change',tags:['new'],source:'live',
        sceneTags:['new'],captured_at:iso(NOW+1000),broadcastId:913});
    const resetEvent = await consentSource.poll({ id: 914, is_live: 1 });
    assert.ok(resetEvent);
    assert.strictEqual(resetEvent.text, 'after consent generation change');

    // The live/cached insert guard requires the exact active start and consent generation at commit.
    const activePart = await db.getCurrentSceneStream(914);
    const staleStart = await db.addStreamMemory({ stream_id: 914, user_id: 1, offset_seconds: 20, description: 'stale start guard',
        tags: [], source: 'live', sceneTags: [], captured_at: iso(NOW + 2000), broadcastId: activePart.broadcast_id,
        startedAt: '2026-12-20 10:00:00', consentGeneration: activePart.ai_derivation_generation });
    assert.strictEqual(Number(staleStart.changes), 0, 'a mismatched start inserts zero rows');
    const staleConsent = await db.addStreamMemory({ stream_id: 914, user_id: 1, offset_seconds: 21, description: 'stale consent guard',
        tags: [], source: 'live', sceneTags: [], captured_at: iso(NOW + 2000), broadcastId: activePart.broadcast_id,
        startedAt: activePart.started_at, consentGeneration: Number(activePart.ai_derivation_generation) + 1 });
    assert.strictEqual(Number(staleConsent.changes), 0, 'a mismatched consent generation inserts zero rows');
    const staleCached = await db.addStreamMemory({ stream_id: 914, user_id: 1, offset_seconds: 22, description: 'stale cached guard',
        tags: [], source: 'cached', captured_at: null, broadcastId: activePart.broadcast_id,
        startedAt: '2026-12-20 10:00:00', consentGeneration: activePart.ai_derivation_generation });
    assert.strictEqual(Number(staleCached.changes), 0, 'a stale guarded cached capture inserts zero rows');

    // An unlisted slot (migration 0078) gets no AI look: the current part says so, and a capture that finishes after the
    // switch was turned on commits nothing (the slot's lock holds the switch until the insert commits).
    assert.strictEqual((await db.getCurrentSceneStream(914)).unlisted, false, 'a listed slot is not unlisted');
    await db.run('UPDATE managed_streams SET unlisted = true WHERE id = 9130');
    const unlistedPart = await db.getCurrentSceneStream(914);
    assert.strictEqual(unlistedPart.unlisted, true, 'the current part carries the slot\'s unlisted switch');
    const unlistedLive = await db.addStreamMemory({ stream_id: 914, user_id: 1, offset_seconds: 23, description: 'unlisted live capture',
        tags: [], source: 'live', sceneTags: [], captured_at: iso(NOW + 3000), broadcastId: unlistedPart.broadcast_id,
        startedAt: unlistedPart.started_at, consentGeneration: unlistedPart.ai_derivation_generation, managedStreamId: 9130 });
    assert.strictEqual(Number(unlistedLive.changes), 0, 'a live capture of an unlisted slot inserts zero rows');
    assert.strictEqual(await db.lockCurrentSceneStream(914), null, 'an unlisted slot is never a current scene part');
    await db.run('UPDATE managed_streams SET unlisted = false WHERE id = 9130');
    const relisted = await db.addStreamMemory({ stream_id: 914, user_id: 1, offset_seconds: 24, description: 'listed again capture',
        tags: [], source: 'live', sceneTags: [], captured_at: iso(NOW + 4000), broadcastId: unlistedPart.broadcast_id,
        startedAt: unlistedPart.started_at, consentGeneration: unlistedPart.ai_derivation_generation, managedStreamId: 9130 });
    assert.strictEqual(Number(relisted.changes), 1, 'listed again, the same capture commits');

    console.log('OK scene-moments DB provenance');
})().catch((e) => { console.error(e); process.exit(1); });
