'use strict';
const assert = require('node:assert/strict');
const db = require('../server/db/database');
const llm = require('../server/ai/llm');

(async () => {
    let configured = null, spent = 0.5, metered = 0;
    db.getSetting = async () => configured;
    db.getAiCostToday = async () => { metered++; return spent; };
    assert.equal(await llm.withinBudget(), true, 'absent local setting does not enable an existing cap');
    configured = '0';
    assert.equal(await llm.withinBudget(), true, 'explicit zero still disables only the Live ceiling');
    assert.equal(metered, 0, 'absent/zero does not read the legacy meter');
    configured = '1';
    assert.equal(await llm.withinBudget(), true);
    spent = 1;
    assert.equal(await llm.withinBudget(), false, 'a configured ceiling is retained');
    console.log('D28 shadow allowance leaves legacy absent, disabled and configured budget behavior alone');
})().catch((err) => { console.error(err); process.exitCode = 1; });
