'use strict';
// Read-only count of invented queue statuses in the isolated test database. No queue admission, media or billing calls.
const assert = require('node:assert/strict');
process.env.NODE_ENV = 'test';
process.env.LIVE_DRILL = '1';
globalThis.fetch = async () => { throw Error('the count fixture makes no external requests'); };
const db = require('../server/db/database');
(async () => {
    assert.ok(globalThis.__ovLiveTestDb, 'use the isolated Live test database');
    await db.initDb();
    const raw = db.getDb();
    for (const id of [71001,71002,71003]) {
        await raw.prepare("INSERT INTO users (id, username, display_name, password_hash) OVERRIDING SYSTEM VALUE VALUES (?, ?, ?, 'x')").run(id, `count_fixture_${id}`, 'Sample');
    }
    const count = async () => Number(await db.countPendingMediaRequestsForUser(71001,71002));
    const add = async (n, status, chargeState, streamer=71001, user=71002) => raw.prepare(`INSERT INTO media_requests
        (streamer_id, user_id, username, input, canonical_url, provider, title, cost, status, charge_state)
        VALUES (?, ?, 'Sample', ?, ?, 'video', 'Sample', 0, ?, ?)`).run(streamer,user,`sample ${n}`,`https://fixture.invalid/${n}`,status,chargeState);
    assert.equal(await count(),0,'empty count');
    await add(1,'pending',null); await add(2,'playing',null);
    assert.equal(await count(),2,'ordinary open rows');
    await add(3,'failed','charging');
    assert.equal(await count(),3,'a charging row still holds one slot');
    await add(4,'pending','charging');
    assert.equal(await count(),4,'an open charging row counts once, not twice');
    await add(5,'failed',null); await add(6,'played',null);
    await add(7,'failed','charging',71003,71002); await add(8,'failed','charging',71001,71003);
    assert.equal(await count(),4,'finished rows and other viewers/channels do not enter this count');
    await raw.prepare("UPDATE media_requests SET charge_state = NULL WHERE canonical_url = ?").run('https://fixture.invalid/3');
    assert.equal(await count(),3,'finished charging releases the count');
    console.log('media-request-open-count: empty, ordinary, charging, once-only and finished/other scope passed');
})().then(async()=>{await globalThis.__ovLiveTestDbClose?.();},async err=>{console.error(err);await globalThis.__ovLiveTestDbClose?.();process.exitCode=1;});
