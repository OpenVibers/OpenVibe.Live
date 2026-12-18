'use strict';
// Task CM: MOST DAYS LIVE counts the last seven calendar days including today (UTC), never an eighth date touched
// by a rolling 168-hour window. Streams on 8 consecutive dates (today and the 7 days before) count 7, never 8.
//   node --import ./test/helpers/pg-preload.mjs test/home-pulse-most-days.test.js
const assert = require('node:assert/strict');

(async () => {
    const db = require('../server/db/database');
    await db.initDb();
    const raw = db.getDb();
    const day = (offset) => new Date(Date.now() - offset * 86400000).toISOString().slice(0, 10);
    raw.prepare(`INSERT INTO users (id, username, display_name, stream_key, created_at) OVERRIDING SYSTEM VALUE VALUES (940, 'dailyduck', 'Daily Duck', ?, ?)`)
        .run('dailyduck'.padEnd(32, 'k'), day(40) + ' 12:00:00');
    for (let offset = 0; offset <= 7; offset++) {
        raw.prepare(`INSERT INTO streams (id, user_id, title, category, protocol, is_live, started_at, ended_at, duration_seconds, peak_viewers)
            OVERRIDING SYSTEM VALUE VALUES (?, 940, 'Daily', 'irl', 'rtmp', 0, ?, ?, 600, 1)`)
            .run(9400 + offset, `${day(offset)} 00:05:00`, `${day(offset)} 00:15:00`);
    }
    const pulse = await db.getHomePulse();
    assert.equal(pulse.mostDaysLive.username, 'dailyduck');
    assert.equal(Number(pulse.mostDaysLive.days), 7, 'streams on 8 consecutive dates count the last 7 calendar days including today, never 8');
    console.log('home pulse most days: 8 consecutive dates count 7 of 7, never 8');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
