'use strict';
const assert = require('node:assert/strict');
const http = require('node:http');
const { once } = require('node:events');
const express = require('express');
const auth = require('../server/auth/auth');
const db = require('../server/db/database');
const { createAllowanceReader, WORKFLOWS } = require('../server/ai/budget-allowance');
const analysis = require('../server/ai/ai-analysis');

// Stub only the identity loaded by the auth middleware; the real app role and owner checks run.
auth.requireAuth = (req, res, next) => {
    const kind = req.get('x-test-caller');
    if (!kind) return res.status(401).end();
    req.user = { role: kind === 'moderator' ? 'global_mod' : 'admin', is_owner: kind === 'owner' };
    next();
};
const settings = new Map([['ai_enabled', 'true'], ['ai_max_cost_usd_per_day', '1']]);
db.getSetting = async (key) => settings.get(key);
db.getAiCostToday = async () => { throw new Error('meter unavailable'); };
let networkAttempts = 0;
globalThis.fetch = async () => { networkAttempts++; throw new Error('unexpected authority or provider request'); };

const request = (server, caller) => new Promise((resolve, reject) => {
    http.get(`http://127.0.0.1:${server.address().port}/api/admin/ai/status?probe=0`, { headers: caller ? { 'x-test-caller': caller } : {} }, (res) => {
        let body = '';
        res.on('data', (chunk) => { body += chunk; });
        res.on('end', () => resolve({ code: res.statusCode, cache: res.headers['cache-control'], body: body ? JSON.parse(body) : {} }));
    }).on('error', reject);
});

(async () => {
    const app = express();
    app.use('/api/admin', require('../server/admin/routes'));
    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    try {
        assert.equal((await request(server)).code, 401);
        assert.equal((await request(server, 'moderator')).code, 403);
        const admin = await request(server, 'admin');
        assert.equal(admin.code, 200);
        assert.ok(!Object.hasOwn(admin.body.status, 'allowance'), 'regular admins do not get the owner read model');

        const owner = await request(server, 'owner');
        assert.equal(owner.code, 200);
        assert.equal(owner.cache, 'private, no-store');
        const status = owner.body.status;
        assert.equal(status.cost_today, null, 'unknown spend is not rendered as a number by Live');
        assert.equal(status.within_budget, true, 'the historical legacy gate still tolerates a metering read error');
        assert.equal(status.probed, false);
        assert.equal(status.allowance.mode, 'advisory_only');
        assert.equal(status.allowance.live_gate, 'legacy_all_in');
        assert.deepEqual(status.allowance.snapshots.map((s) => s.workflow), WORKFLOWS);
        assert.ok(status.allowance.snapshots.every((s) => s.status === 'unavailable'
            && s.source === 'openvibe.ai' && s.as_of_ms === null && s.remaining_credit_micros === null
            && s.remaining_cash_micros === null && s.next_eligible_at_ms === null));

        const now = Date.now();
        const mockReader = createAllowanceReader({
            now: () => now,
            read: async (workflow) => ({
                workflow, version: 1, as_of_ms: now, expires_at_ms: now + 1000, status: 'quoted',
                remaining_credit_micros: 2_500_000, remaining_cash_micros: 400_000,
                next_eligible_at_ms: now - 1, free_route_available: true,
            }),
        });
        const mock = await analysis.testStatus({ probe: false, includeAllowance: true, readAllowance: mockReader });
        assert.equal(mock.allowance.snapshots[0].remaining_credit_micros, 2_500_000);
        assert.equal(mock.allowance.snapshots[0].remaining_cash_micros, 400_000);
        assert.equal(mock.allowance.snapshots[0].as_of_ms, now);
        assert.equal(mock.within_budget, status.within_budget, 'a quote never changes the legacy gate');
        assert.equal(networkAttempts, 0, 'the local status/allowance tests never call a provider or external service');
        console.log('D28 admin: owner-only private advice, unknown separately from the legacy spend and no paid probe');
    } finally { await new Promise((done) => server.close(done)); }
})().then(() => process.exit(0), (err) => { console.error(err); process.exit(1); });
