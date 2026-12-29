'use strict';
/**
 * The sandbox worker / wipe migrations (#1646) number after every migration main has run. openvibe-sdk/db's migrate
 * refuses a file numbered below one already applied ("number new migrations after the last one") and two files with one
 * number, so a database migrated through main's 0100 (0082_stream_key_set_at … 0100_restream_keep_title) must
 * still take them: 0101_sandbox_worker_checkins, 0102_wipe_request_and_checkin_integrity,
 * 0103_worker_binding_and_wipe_receipt and 0104_sandbox_checkin_commit_order (were 0098–0101, before that 0093–0096,
 * 0090–0093, 0089–0092, 0082–0085, 0080–0083 and 0075–0078).
 *
 *   node test/agent-sandbox-migrations-order.test.js
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createDb } = require('openvibe-sdk/db');

const DIR = path.join(__dirname, '..', 'migrations');
const OURS = ['sandbox_worker_checkins', 'wipe_request_and_checkin_integrity', 'worker_binding_and_wipe_receipt', 'sandbox_checkin_commit_order'];
const quiet = { log() {}, warn() {}, error() {} };

(async () => {
    // Up to ours only: a migration added later numbers after them and is that change's own to prove, so the database
    // "as production stands" is the files numbered below our first one, never "every file but ours".
    const all = fs.readdirSync(DIR).filter((f) => /^\d{4}_.*\.sql$/.test(f)).sort();
    const ours = all.filter((f) => OURS.some((n) => f.endsWith(`_${n}.sql`)));
    assert.deepStrictEqual(ours, [
        '0101_sandbox_worker_checkins.sql',
        '0102_wipe_request_and_checkin_integrity.sql',
        '0103_worker_binding_and_wipe_receipt.sql',
        '0104_sandbox_checkin_commit_order.sql',
    ], 'the four sandbox worker / wipe migrations, in order');
    const before = all.filter((f) => f < ours[0]);
    for (const f of ['0082_stream_key_set_at.sql', '0089_rundown_ai_jobs_episodes.sql', '0090_stream_media_seen_copied.sql', '0091_ai_usage_service_tier.sql', '0092_streams_broadcast_global_card.sql',
        '0093_rundown_view_refs.sql', '0094_stream_memories_source.sql', '0095_channels_ai_derivation_generation.sql',
        '0096_erase_deleted_reminders.sql', '0097_media_requests_one_active_url.sql',
        '0098_page_elsewhere_versions.sql', '0099_rs_button_presses.sql', '0100_restream_keep_title.sql']) {
        assert.ok(before.includes(f), `main's ${f} is among the ones already run`);
    }
    assert.ok(ours.every((f) => f > before[before.length - 1]), 'ours number after the last one main has run');
    const upTo = all.filter((f) => f <= ours[ours.length - 1]);
    assert.deepStrictEqual(upTo, before.concat(ours), 'nothing else numbered among ours');
    const ids = upTo.map((f) => f.slice(0, 4));
    assert.strictEqual(new Set(ids).size, ids.length, 'no two migrations share a number');

    // A database as production stands: every migration below ours applied.
    const prod = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-mig-sandbox-'));
    for (const f of before) fs.copyFileSync(path.join(DIR, f), path.join(prod, f));
    const db = createDb({ pglite: true, service: 'live-migrate', max: 1, log: quiet });
    try {
        await db.migrate({ dir: prod, log: quiet });
        // This release: ours are pending and apply, nothing is refused.
        for (const f of ours) fs.copyFileSync(path.join(DIR, f), path.join(prod, f));
        const out = await db.migrate({ dir: prod, log: quiet });
        assert.deepStrictEqual(out.applied.map((m) => m.id), ['0101', '0102', '0103', '0104'], 'all four apply after main\'s migrations');
        assert.deepStrictEqual(out.held, [], 'nothing held');
        const [t] = await db.many("SELECT count(*)::int AS n FROM information_schema.tables WHERE table_name = 'agent_sandbox_worker_checkins'");
        assert.strictEqual(t.n, 1, 'the check-in record table exists');
        const cols = (await db.many("SELECT column_name FROM information_schema.columns WHERE table_name = 'agent_sandbox_worker_checkins' AND column_name IN ('assets', 'seq') ORDER BY column_name")).map((r) => r.column_name);
        assert.deepStrictEqual(cols, ['assets', 'seq'], 'the check-ins carry their digests and their commit order');
        const [bound] = await db.many("SELECT count(*)::int AS n FROM information_schema.columns WHERE table_name = 'agent_sandbox_workers' AND column_name = 'last_checkin_id'");
        assert.strictEqual(bound.n, 1, 'the registry binds its last check-in');
    } finally {
        await db.close();
        fs.rmSync(prod, { recursive: true, force: true });
    }
    console.log('agent-sandbox-migrations-order: the sandbox worker / wipe migrations number after main\'s 0100 and apply on a database migrated through it');
})().catch((e) => { console.error(e); process.exit(1); });
