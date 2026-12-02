'use strict';
// Stream slots with no limit (12-02, the owner: "make it so maticus can have way more than 3 stream slots he can have
// infinite"): users.max_managed_streams -1 is no limit; the admin route sets it as "unlimited" (or 1-1000); the slots
// list says so; Maticus has it.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const db = require('../server/db/database');

(async () => {
    assert.strictEqual(await db.getManagedStreamLimit({ id: 1, max_managed_streams: -1 }), Infinity, '-1 is no limit');
    assert.strictEqual(await db.getManagedStreamLimit({ id: 1, max_managed_streams: 12 }), 12, 'an override as set');
    const root = path.join(__dirname, '..');
    const admin = fs.readFileSync(path.join(root, 'server', 'admin', 'routes.js'), 'utf8');
    assert.match(admin, /max_managed_streams === 'unlimited' \|\| Number\(max_managed_streams\) === -1/, 'the admin route takes "unlimited"');
    assert.match(admin, /parsed > 1000/, 'and up to 1000 slots');
    const routes = fs.readFileSync(path.join(root, 'server', 'streaming', 'routes.js'), 'utf8');
    assert.match(routes, /limit: Number\.isFinite\(limit\) \? limit : null, unlimited: !Number\.isFinite\(limit\)/, 'the slots list says unlimited (JSON has no Infinity)');
    const migration = fs.readFileSync(path.join(root, 'migrations', '0045_unlimited_stream_slots.sql'), 'utf8');
    assert.match(migration, /^-- phase: migrate\n/);
    assert.match(migration, /UPDATE users SET max_managed_streams = -1 WHERE lower\(username\) = 'maticus';/);
    console.log('unlimited slots: all checks passed');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
