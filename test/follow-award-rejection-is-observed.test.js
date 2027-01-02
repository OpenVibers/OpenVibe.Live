'use strict';
// Only the noncritical error-handling block from the actual source.
// The fixture returns inert promises; no follow, database, wallet, award or request is performed.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const source = fs.readFileSync(require.resolve('../server/streaming/routes'), 'utf8');
const start = source.indexOf('// Award OpenCoins for following');
const end = source.indexOf('// Fire a PowerChat follow alert', start);
assert.ok(start >= 0 && end > start, 'the noncritical award observation block exists');
const tick = () => new Promise(resolve => setImmediate(resolve));
function fixture(answer) {
    const warnings = [];
    const run = vm.runInNewContext(`(() => {
        ${source.slice(start, end)}
    })`, {
        req: { user: { id: 'fictional' } }, streamerId: 'fictional',
        require: () => ({ awardFollow: answer }),
        console: { warn: (...args) => warnings.push(args) },
    });
    return { run, warnings };
}
(async () => {
    const unhandled = [];
    const onUnhandled = err => unhandled.push(err);
    process.on('unhandledRejection', onUnhandled);
    try {
        const rejected = fixture(() => Promise.reject(new Error('inert fixture rejection')));
        assert.doesNotThrow(rejected.run);
        await tick();
        assert.equal(unhandled.length, 0, 'a rejected noncritical promise must be observed');
        assert.deepEqual(rejected.warnings, [['[Streaming] follow award failed']], 'safe warning, not raw rejection text');

        const thrown = fixture(() => { throw new Error('inert fixture throw'); });
        assert.doesNotThrow(thrown.run);
        assert.deepEqual(thrown.warnings, [['[Streaming] follow award failed']], 'a synchronous failure is also logged');

        const resolved = fixture(() => Promise.resolve());
        assert.doesNotThrow(resolved.run);
        await tick();
        assert.deepEqual(resolved.warnings, [], 'normal completion is not reported as failure');
        assert.equal(unhandled.length, 0);
        console.log('follow-award-rejection-is-observed: rejected, thrown and resolved inert promises passed');
    } finally { process.removeListener('unhandledRejection', onUnhandled); }
})().catch(err => { console.error(err); process.exitCode = 1; });
