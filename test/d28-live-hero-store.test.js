'use strict';
// Real database compare-and-set at the same entry point used by the generation job.
const assert = require('node:assert/strict');
const db = require('../server/db/database');
const { createSloganStore, createSloganReader } = require('../server/home/hero-slogans');
const batch = (text, updated_at) => ({
    v: 4, updated_at,
    audiences: Array.from({ length: 5 }, (_, i) => `${text} audience ${i}`),
    quips: Array.from({ length: 5 }, (_, i) => `${text} quip ${i}`),
});

(async () => {
    assert.ok(globalThis.__ovLiveTestDb, 'run with npm test -- d28-live-hero-store for the isolated database');
    await db.initDb();
    const firstProcess = createSloganStore(db);
    const secondProcess = createSloganStore(db);
    assert.equal((await firstProcess.read()).record.state, 'cold');
    await db.setState('home_hero_slogans', batch('legacy', 100));
    const ready = await firstProcess.read();
    assert.equal(ready.record.quips[0], 'legacy quip 0');
    assert.equal(ready.record.revision, null);
    assert.equal(await secondProcess.reset(), 1);
    assert.equal(await firstProcess.publish(ready, batch('first generation was too late', 200)), null,
        'the first attempted insert must not displace a reset that claimed the v2 key');
    assert.equal(await firstProcess.publish(await firstProcess.read(), batch('first ready', 210)), 2);

    const staleGeneration = await firstProcess.read(); // captured before the delayed paid job
    const resetRevision = await secondProcess.reset();
    assert.equal(resetRevision, 3);
    await db.setState('home_hero_slogans', batch('legacy writes during deploy', 900));
    assert.deepEqual(await createSloganReader(secondProcess.read)(), { state: 'reset', revision: 3 }, 'a new reader honors the durable tombstone even after an old release writes');
    assert.equal(await firstProcess.publish(staleGeneration, batch('too late', 950)), null,
        'a slow generation started before reset cannot publish against the new version');
    const afterReset = await firstProcess.read();
    assert.equal(afterReset.record.state, 'reset');
    const competing = await Promise.all([
        firstProcess.publish(afterReset, batch('resumed', 120)),
        secondProcess.publish(afterReset, batch('also resumed', 130)),
    ]);
    assert.deepEqual(competing.filter((r) => r !== null), [4], 'same-revision writers cannot both win');
    const current = await secondProcess.read();
    assert.equal(current.record.revision, 4);
    assert.equal(current.record.state, 'ready');
    assert.equal(await secondProcess.reset(), 5);
    assert.equal(await firstProcess.publish(current, batch('also too late', 1000)), null);
    console.log('D28 hero store: real PGlite compare-and-set, monotonic reset, legacy isolation and one winning writer');
})().then(() => process.exit(0), (error) => { console.error(error); process.exit(1); });
