'use strict';
const assert = require('node:assert/strict');
const { createSloganReader } = require('../server/home/hero-slogans');

const ready = (label, revision, updated_at = 100) => ({
    state: 'ready', revision, updated_at,
    audiences: Array.from({ length: 5 }, (_, i) => `${label} coders ${i}`),
    quips: Array.from({ length: 5 }, (_, i) => `${label} quip ${i}`),
});
const reset = (revision) => ({ state: 'reset', revision });

(async () => {
    const stateReads = [];
    const read = createSloganReader(() => new Promise((resolve, reject) => stateReads.push({ resolve, reject })));
    const begin = () => {
        const reading = read();
        const { resolve, reject } = stateReads.shift();
        return { reading, resolve: (record) => resolve({ record }), reject };
    };
    const older = begin();
    const newer = begin();
    newer.resolve(ready('latest', 2, 90));
    const lastGood = await newer.reading;
    assert.equal(lastGood.quips[0], 'latest quip 0');
    older.resolve(ready('old', 1, 300));
    assert.equal(await older.reading, lastGood, 'wall clock ordering cannot outweigh the stored revision');

    const stale = begin();
    stale.resolve(ready('stale', 1, 320));
    assert.equal(await stale.reading, lastGood, 'even a later-issued read of an older revision is ignored');
    const unavailable = begin();
    unavailable.reject(new Error('store unavailable'));
    assert.equal(await unavailable.reading, lastGood, 'an outage is not a reset');
    const empty = begin();
    empty.resolve({ state: 'cold', revision: null });
    assert.equal(await empty.reading, lastGood, 'row absence does not masquerade as a confirmed reset');

    const pendingBeforeReset = begin();
    const cleared = begin();
    cleared.resolve(reset(3));
    const tombstone = await cleared.reading;
    assert.deepEqual(tombstone, reset(3));
    pendingBeforeReset.resolve(ready('before reset', 2, 500));
    assert.equal(await pendingBeforeReset.reading, tombstone, 'a delayed pre-reset result cannot resurrect a cleared pool');
    const legacy = begin();
    legacy.resolve(ready('old deployment', null, 600));
    assert.equal(await legacy.reading, tombstone, 'a legacy result is not a revision advance');
    const recovered = begin();
    recovered.resolve(ready('recovered', 4, 80));
    assert.equal((await recovered.reading).quips[0], 'recovered quip 0', 'newer ready beats reset despite clock skew');

    const delayedReset = begin();
    delayedReset.resolve(reset(3));
    assert.equal((await delayedReset.reading).quips[0], 'recovered quip 0', 'old reset cannot clear later readiness');

    const legacyReader = createSloganReader(async () => ({ record: ready('legacy', null) }));
    assert.equal((await legacyReader()).audiences[0], 'legacy coders 0', 'legacy-first rollout still reads old ready data');
    console.log('D28 hero pool: durable revision orders readiness and resets; empty reads and outages preserve known state');
})().catch((err) => { console.error(err); process.exitCode = 1; });
