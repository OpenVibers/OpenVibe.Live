'use strict';
/**
 * The AI viewers' two migrations (#1612) number after every migration main has run. openvibe-sdk/db's migrate refuses a
 * file numbered below one already applied ("number new migrations after the last one") and two files with one number,
 * so a database migrated through main's 0084 (0083_rundown_picture_identity and 0084_rundown_picture_charges_backfill,
 * #1705) must still take them: 0085_channel_ai_config_vision_unset (was 0083, before that 0080) and
 * 0086_ai_usage_run_holds (was 0084, before that 0081).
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
const quiet = { log() {}, warn() {}, error() {} };

(async () => {
    const all = fs.readdirSync(DIR).filter((f) => f.endsWith('.sql')).sort();
    const ours = all.filter((f) => OURS.some((n) => f.endsWith(`_${n}.sql`)));
    assert.deepStrictEqual(ours, ['0085_channel_ai_config_vision_unset.sql', '0086_ai_usage_run_holds.sql'], 'the two AI viewers migrations, in order');
    // The ones already run when ours shipped number below ours; a later migration (numbered after ours) is not one of
    // them and must not decide where ours go.
    const before = all.filter((f) => f < ours[0]);
    const later = all.filter((f) => !ours.includes(f) && !before.includes(f));
    assert.ok(before.includes('0081_deleted_hidden_slot_sessions_kept.sql'), "main's 0081 is among the ones already run");
    assert.ok(before.includes('0083_rundown_picture_identity.sql') && before.includes('0084_rundown_picture_charges_backfill.sql'), "main's 0083 and 0084 are among the ones already run");
    assert.strictEqual(before[before.length - 1], '0084_rundown_picture_charges_backfill.sql', "main's 0084 is the last one run before ours");
    assert.ok(ours.every((f) => f > before[before.length - 1]), 'ours number after the last one main has run');
    assert.ok(later.every((f) => f > ours[ours.length - 1]), 'every other migration numbers below ours or after both of them');
    const ids = all.map((f) => f.slice(0, 4));
    assert.strictEqual(new Set(ids).size, ids.length, 'no two migrations share a number');

    // A database as production stands: every migration but ours applied.
    const prod = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-mig-order-'));
    for (const f of before) fs.copyFileSync(path.join(DIR, f), path.join(prod, f));
    const db = createDb({ pglite: true, service: 'live-migrate', max: 1, log: quiet });
    try {
        await db.migrate({ dir: prod, log: quiet });
        // This release: ours are pending and apply, nothing is refused.
        const out = await db.migrate({ dir: DIR, log: quiet });
        assert.deepStrictEqual(out.applied.map((m) => m.id), ['0085', '0086', ...later.map((f) => f.slice(0, 4))], 'both apply after main\'s migrations, before any later one');
        assert.deepStrictEqual(out.held, [], 'nothing held');
        const [vision] = await db.many("SELECT column_default FROM information_schema.columns WHERE table_name = 'channel_ai_config' AND column_name = 'vision_enabled'");
        assert.strictEqual(vision.column_default, null, 'vision_enabled has no default: a row that never chose holds NULL');
        const cols = (await db.many("SELECT column_name FROM information_schema.columns WHERE table_name = 'ai_usage' AND column_name IN ('run_key', 'cost_ceiling_usd', 'settled_at') ORDER BY column_name")).map((r) => r.column_name);
        assert.deepStrictEqual(cols, ['cost_ceiling_usd', 'run_key', 'settled_at'], 'ai_usage can hold a run\'s ceiling');
    } finally {
        await db.close();
        fs.rmSync(prod, { recursive: true, force: true });
    }
    console.log('ai-viewers-migrations-order: the AI viewers migrations number after main\'s 0084 and apply on a database migrated through it');
})().catch((e) => { console.error(e); process.exit(1); });
