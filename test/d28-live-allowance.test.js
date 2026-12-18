'use strict';
const assert = require('node:assert/strict');
const { createAllowanceReader, WORKFLOWS } = require('../server/ai/budget-allowance');

(async () => {
    const hero = 'live.hero.slogans', topic = 'live.rundown.topic';
    const epoch = Date.parse('2026-12-18T00:00:00Z');
    let time = epoch;
    let count = 0, answer;
    const make = (workflow, patch = {}) => ({
        version: 1, workflow, status: 'quoted', as_of_ms: time, expires_at_ms: time + 60_000,
        remaining_credit_micros: 4_800_000, next_eligible_at_ms: time + 720_000,
        free_route_available: true, remaining_cash_micros: null, ...patch,
    });
    const view = createAllowanceReader({ now: () => time, read: (workflow) => { count++; return answer(workflow); } });
    const off = await createAllowanceReader()(hero);
    assert.equal(off.status, 'unavailable', 'no installed authority is not a zero allowance');
    assert.equal(off.remaining_cash_micros, null);
    const excluded = await view('live.rundown.cover');
    assert.equal(excluded.status, 'unavailable', 'the image cap has its own workflow');
    assert.equal(count, 0);
    assert.ok(WORKFLOWS.includes(topic));

    answer = (workflow) => make(workflow, { provider_account: 'no projection' });
    const [first, second] = await Promise.all([view(hero), view(hero)]);
    assert.equal(count, 1, 'coalesce a single observation for the same workflow');
    assert.equal(first.status, 'quoted');
    assert.equal(first.source, 'openvibe.ai');
    assert.equal(first.as_of_ms, epoch);
    assert.equal(first.remaining_credit_micros, 4_800_000);
    assert.equal(first.remaining_cash_micros, null, 'cash is displayed separately; never inferred from credit');
    assert.equal(first.next_eligible_at_ms, epoch + 720_000);
    assert.ok(!Object.hasOwn(first, 'provider_account'));
    first.remaining_credit_micros = 0;
    assert.equal(second.remaining_credit_micros, 4_800_000, 'the cache is not mutable by an admin caller');
    assert.equal((await view(hero)).remaining_credit_micros, 4_800_000);
    await view(topic);
    assert.equal(count, 2, 'Rundown cannot reuse the hero quote');

    time += 60_000;
    answer = () => { throw new Error('AI not reachable'); };
    const offline = await view(hero);
    assert.equal(offline.status, 'unavailable');
    assert.equal(offline.as_of_ms, null, 'an expired cached quote cannot be displayed as fresh');
    assert.equal(offline.remaining_credit_micros, null);
    assert.equal(offline.remaining_cash_micros, null);

    for (const patch of [
        { version: 2 }, { workflow: topic }, { expires_at_ms: time }, { expires_at_ms: time + 60_001 },
        { as_of_ms: time + 1 }, { remaining_credit_micros: -1 }, { remaining_cash_micros: '0' },
        { remaining_cash_micros: undefined }, { next_eligible_at_ms: 2 ** 53 }, { free_route_available: 1 },
    ]) {
        answer = (workflow) => make(workflow, patch);
        assert.equal((await view(hero)).status, 'unavailable', JSON.stringify(patch));
    }
    answer = (workflow) => make(workflow, { status: 'unavailable', remaining_credit_micros: 0, remaining_cash_micros: 0 });
    const refused = await view(hero);
    assert.equal(refused.status, 'unavailable');
    assert.equal(refused.as_of_ms, time, 'valid unavailable status can say when AI evaluated it');
    assert.equal(refused.remaining_cash_micros, null);
    assert.equal(refused.remaining_credit_micros, null);

    time += 60_000;
    answer = (workflow) => make(workflow, { remaining_cash_micros: 0, remaining_credit_micros: 0, free_route_available: false });
    assert.equal((await view(hero)).remaining_cash_micros, 0, 'a quoted numeric zero is meaningful');
    console.log('D28 allowance: scoped, expiring advisory snapshots; stale, invalid or unreachable stays unknown');
})().catch((err) => { console.error(err); process.exitCode = 1; });
