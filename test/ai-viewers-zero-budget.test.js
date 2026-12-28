'use strict';
// A $0 daily budget for AI viewers on the site's AI means they spend nothing (12-24 audit). On the real test database:
//   - a saved budget is 1¢ to $100: 0, nonsense and more than $100 are held to those ends
//   - a channel row saved before that with 0 (or none) on the site's AI is quiet: budgetStatus says 'no_budget', the
//     v3 status is silent, no look is reserved, and a look's run has no room
//   - the same 0 under their own key changes nothing (their provider's budget rules there)
//   - the agent-stream voice reads the same budget: $0 is spent, not "no limit"
//   node --import ./test/helpers/pg-preload.mjs test/ai-viewers-zero-budget.test.js
const assert = require('assert');

(async () => {
    const db = require('../server/db/database');
    await db.initDb();
    await db.setSetting('ai_enabled', 'true');
    await db.setSetting('ai_max_cost_usd_per_day', '100');
    const raw = db.getDb();
    const U = 991, OWN = 992;
    for (const [id, name] of [[U, 'zerobudget'], [OWN, 'ownkeyzero']]) {
        await raw.prepare('INSERT INTO users (id, username, display_name, stream_key) OVERRIDING SYSTEM VALUE VALUES (?, ?, ?, ?)')
            .run(id, name, name, name.padEnd(32, 'k'));
        await db.ensureChannel(id);
    }
    const ai = require('../server/ai/ai-analysis');
    assert.strictEqual(await ai.sharedKeyReady(), true, 'the site\'s AI is on for this test');
    const budget = require('../server/ai/viewers/budget');
    const saved = async (id) => Number((await db.getChannelAiConfig(id)).daily_budget_cents);

    // ── What can be saved ──
    await db.upsertChannelAiConfig(U, { enabled: 1, use_shared_key: 1, daily_budget_cents: 0 });
    assert.strictEqual(await saved(U), 1, 'a $0 budget is saved as 1¢');
    await db.upsertChannelAiConfig(U, { daily_budget_cents: -50 });
    assert.strictEqual(await saved(U), 1, 'a negative budget is saved as 1¢');
    await db.upsertChannelAiConfig(U, { daily_budget_cents: 'lots' });
    assert.strictEqual(await saved(U), 1, 'a budget that is not a number is saved as 1¢');
    await db.upsertChannelAiConfig(U, { daily_budget_cents: 999999 });
    assert.strictEqual(await saved(U), 10000, 'more than $100 is saved as $100');
    await db.upsertChannelAiConfig(U, { daily_budget_cents: 35 });
    assert.strictEqual(await saved(U), 35, 'a budget inside the range is kept');
    let st = await budget.budgetStatus(U);
    assert.deepStrictEqual([st.active, st.reason, st.capUsd], [true, null, 0.35], 'a 35¢ budget runs');

    // ── A row saved before the range, with 0 or nothing: quiet ──
    for (const legacy of [0, null]) {
        await raw.prepare('UPDATE channel_ai_config SET daily_budget_cents = ? WHERE user_id = ?').run(legacy, U);
        st = await budget.budgetStatus(U);
        assert.strictEqual(st.active, false, `a stored budget of ${legacy} on the site's AI is not active`);
        assert.strictEqual(st.reason, 'no_budget', `a stored budget of ${legacy}: the reason is no_budget, not ${st.reason}`);
        const v3 = await budget.status(U);
        assert.deepStrictEqual([v3.mode, v3.active], ['silent', false], `a stored budget of ${legacy}: the v3 status is silent`);
        assert.strictEqual(await budget.reserveLook(U), null, `a stored budget of ${legacy}: no look is reserved`);
    }

    // A look admitted under a real budget has no room once the stored budget reads 0 (a row changed under it).
    await db.upsertChannelAiConfig(U, { daily_budget_cents: 500 });
    const look = await budget.reserveLook(U);
    assert.ok(look, 'a $5 budget reserves a look');
    await raw.prepare('UPDATE channel_ai_config SET daily_budget_cents = 0 WHERE user_id = ?').run(U);
    assert.strictEqual(await look.begin({ role: 'vision' }), null, 'with the budget now 0, the look sends no run');
    look.close();

    // ── Their own key: Live puts no cap on it, so 0 changes nothing here ──
    await db.upsertChannelAiConfig(OWN, { enabled: 1, use_shared_key: 0, byo_in_ai: 1 });
    await raw.prepare('UPDATE channel_ai_config SET daily_budget_cents = 0 WHERE user_id = ?').run(OWN);
    st = await budget.budgetStatus(OWN);
    assert.deepStrictEqual([st.active, st.reason], [true, null], 'their own key with 0 still runs (billed by their provider)');

    // ── The agent-stream voice: a $0 allowance is spent ──
    const voice = require('../server/agent-streams/voice');
    await raw.prepare('UPDATE channel_ai_config SET daily_budget_cents = 0 WHERE user_id = ?').run(U);
    assert.strictEqual(await voice.allowanceSpent(U), true, 'a $0 allowance is spent');
    await db.upsertChannelAiConfig(U, { daily_budget_cents: 500 });
    assert.strictEqual(await voice.allowanceSpent(U), false, 'a $5 allowance with nothing spent is not');

    console.log('ai-viewers-zero-budget: a $0 budget on the site\'s AI spends nothing; saved budgets are 1¢ to $100: passed');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
