'use strict';
// "lets make the $4.99 plan to $5 just to make it clean with our $10 plan" (the owner, 12-22). Billing said 5 the same day;
// Live's own setting, and what it fell back to when Billing did not answer, still said 4.99.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const db = require('../server/db/database');

(async () => {
    const row = await db.get("SELECT value FROM site_settings WHERE key = 'sub_price_usd'");
    assert.equal(Number(row.value), 5, 'the migrated setting');
    const root = path.join(__dirname, '..');
    for (const f of ['public/js/vibes.js', 'server/monetization/payments.js', 'server/monetization/payments-routes.js', 'server/monetization/billing-actions.js'])
        assert.doesNotMatch(fs.readFileSync(path.join(root, f), 'utf8'), /4\.99/, `${f} falls back to the old price`);
    console.log('sub-price-five: a membership is $5, with or without Billing\'s answer');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
