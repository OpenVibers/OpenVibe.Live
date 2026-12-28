'use strict';
/**
 * The AI viewers' two migrations (#1612) number after every migration main has run. openvibe-sdk/db's migrate refuses a
 * file numbered below one already applied ("number new migrations after the last one") and two files with one number,
 * so a database migrated through main's 0084 (0083_rundown_picture_identity and 0084_rundown_picture_charges_backfill,
 * #1705) must still take them: 0085_channel_ai_config_vision_unset (was 0083, before that 0080) and
 * 0086_ai_usage_run_holds (was 0084, before that 0081).
 * The scene moments' two (#1655) number after main's 0093 (0087_transcript_flag_reason … 0090_stream_media_seen_copied,
 * 0091_ai_usage_service_tier, 0092_streams_broadcast_global_card, 0093_rundown_view_refs): 0094_stream_memories_source
 * (was 0093, 0091, 0087, 0082, 0080) and 0095_channels_ai_derivation_generation (was 0094, 0092, 0088, 0083, 0081); a
 * database migrated through 0093 takes both.
 *
 *   node test/ai-viewers-migrations-order.test.js
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createDb } = require('openvibe-sdk/db');

const DIR = path.join(__dirname, '..', 'migrations');
const OURS = ['channel_ai_config_vision_unset', 'ai_usage_run_holds'];
const SCENES = ['stream_memories_source', 'channels_ai_derivation_generation'];
const quiet = { log() {}, warn() {}, error() {} };

async function migratedThrough(before, pending, check) {
    const prod = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-mig-order-'));
    for (const f of before) fs.copyFileSync(path.join(DIR, f), path.join(prod, f));
    const db = createDb({ pglite: true, service: 'live-migrate', max: 1, log: quiet });
    try {
        await db.migrate({ dir: prod, log: quiet });
        // This release: these are pending and apply, nothing is refused.
        for (const f of pending) fs.copyFileSync(path.join(DIR, f), path.join(prod, f));
        const out = await db.migrate({ dir: prod, log: quiet });
        assert.deepStrictEqual(out.applied.map((m) => m.id), pending.map((f) => f.slice(0, 4)), 'they apply after the ones already run');
        assert.deepStrictEqual(out.held, [], 'nothing held');
        await check(db);
    } finally {
        await db.close();
        fs.rmSync(prod, { recursive: true, force: true });
    }
}

(async () => {
    // Up to ours only: a migration added later numbers after them and is that change's own to prove.
    const all = fs.readdirSync(DIR).filter((f) => f.endsWith('.sql') && f < '0087').sort();
    const ours = all.filter((f) => OURS.some((n) => f.endsWith(`_${n}.sql`)));
    assert.deepStrictEqual(ours, ['0085_channel_ai_config_vision_unset.sql', '0086_ai_usage_run_holds.sql'], 'the two AI viewers migrations, in order');
    const before = all.filter((f) => !ours.includes(f));
    assert.ok(before.includes('0081_deleted_hidden_slot_sessions_kept.sql'), "main's 0081 is among the ones already run");
    assert.ok(before.includes('0083_rundown_picture_identity.sql') && before.includes('0084_rundown_picture_charges_backfill.sql'), "main's 0083 and 0084 are among the ones already run");
    assert.ok(ours.every((f) => f > before[before.length - 1]), 'ours number after the last one main has run');
    const ids = all.map((f) => f.slice(0, 4));
    assert.strictEqual(new Set(ids).size, ids.length, 'no two migrations share a number');

    // A database as production stood: every migration below ours applied.
    await migratedThrough(before, ours, async (db) => {
        const [vision] = await db.many("SELECT column_default FROM information_schema.columns WHERE table_name = 'channel_ai_config' AND column_name = 'vision_enabled'");
        assert.strictEqual(vision.column_default, null, 'vision_enabled has no default: a row that never chose holds NULL');
        const cols = (await db.many("SELECT column_name FROM information_schema.columns WHERE table_name = 'ai_usage' AND column_name IN ('run_key', 'cost_ceiling_usd', 'settled_at') ORDER BY column_name")).map((r) => r.column_name);
        assert.deepStrictEqual(cols, ['cost_ceiling_usd', 'run_key', 'settled_at'], 'ai_usage can hold a run\'s ceiling');
    });

    // The scene moments' two: only the files numbered below them are copied first, so a later migration changes nothing here.
    const upToScenes = fs.readdirSync(DIR).filter((f) => f.endsWith('.sql') && f < '0096').sort();
    const scenes = upToScenes.filter((f) => SCENES.some((n) => f.endsWith(`_${n}.sql`)));
    assert.deepStrictEqual(scenes, ['0094_stream_memories_source.sql', '0095_channels_ai_derivation_generation.sql'], 'the two scene moments migrations, in order');
    const beforeScenes = upToScenes.filter((f) => f < scenes[0]);
    assert.deepStrictEqual(upToScenes.filter((f) => f >= scenes[0]), scenes, 'nothing else numbers 0094 or 0095');
    for (const f of ['0087_transcript_flag_reason.sql', '0088_ai_overview_review.sql', '0089_rundown_ai_jobs_episodes.sql', '0090_stream_media_seen_copied.sql', '0091_ai_usage_service_tier.sql', '0092_streams_broadcast_global_card.sql', '0093_rundown_view_refs.sql']) {
        assert.ok(beforeScenes.includes(f), `main's ${f} is among the ones already run`);
    }
    const sceneIds = upToScenes.map((f) => f.slice(0, 4));
    assert.strictEqual(new Set(sceneIds).size, sceneIds.length, 'no two migrations share a number');
    await migratedThrough(beforeScenes, scenes, async (db) => {
        const mem = (await db.many("SELECT column_name FROM information_schema.columns WHERE table_name = 'stream_memories' AND column_name IN ('source', 'scene_tags', 'scene_broadcast_id') ORDER BY column_name")).map((r) => r.column_name);
        assert.deepStrictEqual(mem, ['scene_broadcast_id', 'scene_tags', 'source'], 'stream_memories carries its scene provenance');
        const [gen] = await db.many("SELECT column_default FROM information_schema.columns WHERE table_name = 'channels' AND column_name = 'ai_derivation_generation'");
        assert.ok(gen && String(gen.column_default) === '1', 'channels carries its consent generation');
    });
    console.log('ai-viewers-migrations-order: the AI viewers migrations number after main\'s 0084 and the scene moments ones after main\'s 0093, and each apply on a database migrated through the one before');
})().catch((e) => { console.error(e); process.exit(1); });
