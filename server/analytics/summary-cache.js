'use strict';
/**
 * The totals behind GET /internal/analytics-summary (Network orders its navigation by real use). They come from the
 * daily rollups alone (rollupSummary): the shared tracker's full stats gave the same totals from the same rollups, but
 * ran about twenty raw-event queries for everything else first (~4 s of database time at p95, 2026-10-17). Each window
 * is still computed at most once per `ttlMs`, and concurrent callers share one computation. A failed computation is not
 * kept: the next call tries again.
 *
 *   const summary = createSummaryCache(async (days) => ({ summary: await rollupSummary(db, { days }) }));
 *   await summary(7)   // → { … }  (the stats' `summary`, or {})
 *   await summary(7, { daily: true }) // → { summary, daily } from the same cached computation
 */
const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * A window's totals from analytics_daily: the same row openvibe-shared/analytics/pg getStats({ days }) puts in
 * `summary` (its rollup branch, the one every days-window takes), one query on a table of a row a day. → the row, or {}.
 */
async function rollupSummary(db, { days, service = 'live', now = Date.now(), daily = false } = {}) {
    const since = new Date(now - days * DAY_MS).toISOString().slice(0, 10);
    const row = await db.maybe(`SELECT SUM(pageviews)::bigint AS total_pageviews, SUM(api_calls)::bigint AS total_api_calls, SUM(unique_visitors)::bigint AS total_unique_visitors,
            SUM(unique_users)::bigint AS total_unique_users, SUM(bot_hits)::bigint AS total_bot_hits, SUM(error_count)::bigint AS total_errors,
            CAST(AVG(avg_response_ms) AS integer) AS avg_response_ms${daily ? ", json_agg(json_build_object('day', date, 'pageviews', COALESCE(pageviews, 0)) ORDER BY date) AS daily" : ''}
        FROM analytics_daily WHERE service = $1 AND date >= $2`, [service, since]);
    if (!daily) return row || {};
    const { daily: observed, ...summary } = row || {};
    const byDay = new Map((observed || []).map((item) => [item.day, Number(item.pageviews)]));
    // The existing totals predicate starts at now - N elapsed days, inclusively. Keep that exact
    // boundary and today's UTC day so the series includes every day contributing to the totals.
    const first = Date.parse(since);
    const today = Date.parse(new Date(now).toISOString().slice(0, 10));
    for (let at = first; at <= today; at += DAY_MS) {
        const day = new Date(at).toISOString().slice(0, 10);
        if (!byDay.has(day)) byDay.set(day, 0);
    }
    return { summary, daily: [...byDay].sort(([a], [b]) => a.localeCompare(b)).map(([day, pageviews]) => ({ day, pageviews })) };
}
function createSummaryCache(getStats, { ttlMs = 600_000, now = () => Date.now() } = {}) {
    const entries = new Map();   // days -> { at, promise }
    return function summary(days, { daily = false } = {}) {
        let e = entries.get(days);
        if (!e || now() - e.at > ttlMs) {
            e = { at: now(), promise: Promise.resolve().then(() => getStats(days)).then((st) => ({ summary: (st && st.summary) || {}, daily: (st && st.daily) || [] })) };
            const mine = e;
            e.promise.catch(() => { if (entries.get(days) === mine) entries.delete(days); });
            entries.set(days, e);
        }
        return e.promise.then((st) => daily ? st : st.summary);
    };
}

/** The route's JSON projection keeps the original envelope without the exact daily=1 opt-in. */
function createSummaryHandler(analyticsSummary) {
    return async function analyticsSummaryHandler(req, res) {
        try {
            const days = Math.min(parseInt(req.query.days, 10) || 7, 90);
            if (req.query.daily === '1') res.json({ ok: true, ...await analyticsSummary(days, { daily: true }) });
            else res.json({ ok: true, summary: await analyticsSummary(days) });
        } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
    };
}

module.exports = { createSummaryCache, rollupSummary, createSummaryHandler };
