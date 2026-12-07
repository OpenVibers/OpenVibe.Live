'use strict';
// The staff's diagnostics (server/diagnostics.js) read the database for real: every part is wrapped so that one failure cannot break the page,
// and that hid two parts that were always empty, the live streams and the migrations (2026-12-06).
const assert = require('assert');
const fs = require('fs');
const path = require('path');

(async () => {
    const db = require('../server/db/database');
    const out = await require('../server/diagnostics').snapshot({ db });
    assert.strictEqual(out.streams.live, Number((await db.get('SELECT COUNT(*) AS n FROM streams WHERE is_live = 1')).n), 'how many are live: a number');
    const newest = fs.readdirSync(path.join(__dirname, '..', 'migrations')).filter((f) => f.endsWith('.sql')).sort().pop();
    assert.ok(out.migrations.length > 1, 'the migrations that ran');
    assert.strictEqual(`${out.migrations[0].id}_${out.migrations[0].name}.sql`, newest, 'the newest first');
    console.log('diagnostics: live streams and migrations come from the database');
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
