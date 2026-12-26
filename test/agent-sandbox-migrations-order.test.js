'use strict';
/**
 * The sandbox worker / wipe migrations (#1646) number after every migration main has run. openvibe-sdk/db's migrate
 * refuses a file numbered below one already applied ("number new migrations after the last one") and two files with one
 * number, so a database migrated through main's 0089 (0082_stream_key_set_at … 0089_rundown_ai_jobs_episodes) must still
 * take them: 0090_sandbox_worker_checkins, 0091_wipe_request_and_checkin_integrity, 0092_worker_binding_and_wipe_receipt
 * and 0093_sandbox_checkin_commit_order (were 0089–0092, before that 0082–0085, 0080–0083 and 0075–0078).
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
    // Up to ours only: a migration added later numbers after them and is that change's own to prove.
    const all = fs.readdirSync(DIR).filter((f) => f.endsWith('.sql') && f < '0094').sort();
    const ours = all.filter((f) => OURS.some((n) => f.endsWith(`_${n}.sql`)));
    assert.deepStrictEqual(ours, [
        '0090_sandbox_worker_checkins.sql',
        '0091_wipe_request_and_checkin_integrity.sql',
        '0092_worker_binding_and_wipe_receipt.sql',
        '0093_sandbox_checkin_commit_order.sql',
    ], 'the four sandbox worker / wipe migrations, in order');
    const before = all.filter((f) => !ours.includes(f));
    for (const f of ['0082_stream_key_set_at.sql', '0085_channel_ai_config_vision_unset.sql', '0088_ai_overview_review.sql', '0089_rundown_ai_jobs_episodes.sql']) {
        assert.ok(before.includes(f), `main's ${f} is among the ones already run`);
    }
    assert.ok(ours.every((f) => f > before[before.length - 1]), 'ours number after the last one main has run');
    const ids = all.map((f) => f.slice(0, 4));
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
        assert.deepStrictEqual(out.applied.map((m) => m.id), ['0090', '0091', '0092', '0093'], 'all four apply after main\'s migrations');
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
    console.log('agent-sandbox-migrations-order: the sandbox worker / wipe migrations number after main\'s 0089 and apply on a database migrated through it');
})().catch((e) => { console.error(e); process.exit(1); });
