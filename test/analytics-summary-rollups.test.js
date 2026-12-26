'use strict';
/**
 * GET /internal/analytics-summary answers from the daily rollups alone (server/analytics/summary-cache.js rollupSummary):
 * the same totals the shared tracker's full stats put in `summary` for a days-window, without its raw-event queries.
 *
 *   node --import ./test/helpers/pg-preload.mjs test/analytics-summary-rollups.test.js
 */
const assert = require('assert');
const db = require('../server/db/database');
const { createAnalyticsStore } = require('../server/analytics/store');
const { rollupSummary, createSummaryCache, createSummaryHandler } = require('../server/analytics/summary-cache');

async function main() {
    await db.initDb();
    const d = db.getDb();
    const store = createAnalyticsStore({ timers: false });
    try {
        const now = Date.now();
        const day = (ago) => new Date(now - ago * 86_400_000).toISOString().slice(0, 10);
        const row = (service, ago, n) => d.exec(`INSERT INTO analytics_daily (service, date, pageviews, api_calls, unique_visitors, unique_users, bot_hits, avg_response_ms, error_count)
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) ON CONFLICT (service, date) DO NOTHING`, [service, day(ago), n, n * 2, n + 1, 1, n * 3, 40 + n, 1]);
        await row('live', 1, 10); await row('live', 3, 20); await row('live', 6, 30); await row('live', 20, 1000); await row('other', 2, 500);

        const fromRollups = await rollupSummary(d, { days: 7 });
        const fromStats = (await store.tracker.getStats({ days: 7 })).summary;
        assert.deepStrictEqual(fromRollups, fromStats, 'the same totals as the shared stats\' summary');
        assert.strictEqual(Number(fromRollups.total_pageviews), 60, 'the window\'s days only, this service only');
        assert.strictEqual(Number(fromRollups.total_bot_hits), 180);
        assert.strictEqual(Number((await rollupSummary(d, { days: 30 })).total_pageviews), 1060);
        assert.deepStrictEqual(Object.keys(await rollupSummary(d, { days: 7, service: 'nobody' })).sort(), Object.keys(fromStats).sort(), 'no rows: the same shape, empty sums');

        // Boundary rows prove the new series uses precisely the old inclusive elapsed window,
        // including today's partial aggregate; an older day and another service do not enter it.
        await row('live', 0, 2); await row('live', 7, 5); await row('live', 30, 7); await row('live', 31, 999);
        for (const [days, total] of [[7, 67], [30, 1074]]) {
            const legacy = await rollupSummary(d, { days, now });
            const result = await rollupSummary(d, { days, now, daily: true });
            assert.strictEqual(JSON.stringify(result.summary), JSON.stringify(legacy), 'summary unchanged including its value types and key order');
            const expectedDays = Array.from({ length: days + 1 }, (_, i) => day(days - i));
            assert.deepStrictEqual(result.daily.map((r) => r.day), expectedDays);
            assert.deepStrictEqual(result.daily.find((r) => r.day === day(2)), { day: day(2), pageviews: 0 });
            assert.equal(result.daily.reduce((n, r) => n + r.pageviews, 0), Number(result.summary.total_pageviews));
            assert.equal(Number(result.summary.total_pageviews), total);
            assert.ok(!result.daily.some((r) => r.day === day(31)));
        }
        const empty = await rollupSummary(d, { days: 7, service: 'nobody', now, daily: true });
        assert.equal(empty.daily.length, 8);
        assert.ok(empty.daily.every((r) => r.pageviews === 0));

        // Run the mounted handler (with a synthetic request/response) over the actual rollup SQL.
        let queries = 0;
        const countedDb = { maybe: (...args) => { queries++; return d.maybe(...args); } };
        const cached = createSummaryCache((days) => rollupSummary(countedDb, { days, now, daily: true }));
        const handler = createSummaryHandler(cached);
        const request = async (query) => {
            let result, status = 200;
            await handler({ query }, { status(code) { status = code; return this; }, json(body) { result = body; } });
            return { status, body: result };
        };
        const [plain, detail] = await Promise.all([request({ days: '7' }), request({ days: '7', daily: '1' })]);
        assert.equal(plain.status, 200); assert.equal(detail.status, 200);
        assert.equal(queries, 1, 'concurrent legacy and opt-in callers share one query');
        const legacy = await rollupSummary(d, { days: 7, now });
        assert.equal(JSON.stringify(plain.body), JSON.stringify({ ok: true, summary: legacy }));
        assert.deepStrictEqual(Object.keys(detail.body), ['ok', 'summary', 'daily']);
        assert.equal(detail.body.daily.reduce((n, r) => n + r.pageviews, 0), Number(legacy.total_pageviews));
        assert.deepStrictEqual(await request({ days: '7', daily: '0' }), plain);
        assert.deepStrictEqual(await request({ days: '7', daily: '1' }), detail);
        assert.equal(queries, 1, 'both variants share the window cache');
        const longer = await request({ days: '30', daily: '1' });
        assert.equal(queries, 2, 'a different window gets one new query');
        assert.equal(longer.body.daily.reduce((n, r) => n + r.pageviews, 0), 1074);
    } finally {
        await store.close();
    }
    console.log('analytics summary from rollups: all checks passed');
}

main().catch((err) => { console.error(err); process.exitCode = 1; });
