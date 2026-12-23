'use strict';
/**
 * Batch against ordinary: what completed runs really cost, before anyone claims a saving (plan 237).
 *
 * Every metered run keeps the tier OpenVibe.AI says it really ran on (ai_usage.service_tier, migration 0077): 'batch'
 * for an answer from a provider's own batch API, 'standard' for the ordinary path, and so on. What a caller asked
 * for decides nothing: a batch that AI re-routed, or that expired and fell back, ran ordinary and counts as ordinary.
 * A row that names no tier (metered before this release, or by an AI that did not say) is counted as neither, only
 * reported. A streamer's own key ('byo') is not Live's money and is left out.
 *
 * The comparison is per workflow kind AND model, so a cheaper model is never mistaken for a batch saving, and it is
 * by cost per million tokens, since one write-up can be much longer than another. A saving is given only once both
 * sides have MIN_RUNS completed runs with tokens and the ordinary side cost something; otherwise `saving_share` is
 * null and `why` says what is missing. A failed query throws: the route answers 500, never "no saving".
 */
const db = require('../db/database');

const MIN_RUNS = 5;

const per = (cost, n) => (n > 0 ? cost / n : null);
const round = (x, d = 6) => (x == null ? null : Math.round(x * 10 ** d) / 10 ** d);

/** → { days, min_runs, workflows: [{ kind, model, tiers: [...], batch_vs_standard: { saving_share, why } }] } */
async function compare(days = 30) {
    const window = `-${Math.min(365, Math.max(1, Math.floor(Number(days)) || 30))} days`;
    const rows = await db.all(`SELECT kind, COALESCE(model, '') AS model, COALESCE(service_tier, 'not reported') AS tier, COUNT(*)::int AS runs,
            COALESCE(SUM(cost_usd), 0)::float8 AS cost_usd, COALESCE(SUM(input_tokens), 0)::float8 AS input_tokens, COALESCE(SUM(output_tokens), 0)::float8 AS output_tokens
        FROM ai_usage a
        WHERE created_at >= substr(datetime('now', ?), 1, 10) AND COALESCE(provider, 'shared') <> 'byo'
          AND EXISTS (SELECT 1 FROM ai_usage b WHERE b.kind = a.kind AND b.service_tier = 'batch' AND b.created_at >= substr(datetime('now', ?), 1, 10))
        GROUP BY kind, COALESCE(model, ''), COALESCE(service_tier, 'not reported')
        ORDER BY kind, model, tier`, [window, window]);
    const groups = new Map();
    for (const r of rows) {
        const key = `${r.kind}\u0000${r.model}`;
        if (!groups.has(key)) groups.set(key, { kind: r.kind, model: r.model || null, tiers: [] });
        const tokens = Number(r.input_tokens) + Number(r.output_tokens);
        groups.get(key).tiers.push({
            tier: r.tier, runs: Number(r.runs), cost_usd: round(Number(r.cost_usd)), input_tokens: Number(r.input_tokens), output_tokens: Number(r.output_tokens),
            cost_per_run: round(per(Number(r.cost_usd), Number(r.runs))), cost_per_mtok: round(per(Number(r.cost_usd) * 1e6, tokens)),
        });
    }
    const workflows = [...groups.values()].map((g) => ({ ...g, batch_vs_standard: verdict(g.tiers) }));
    return { days: Number(window.match(/\d+/)[0]), min_runs: MIN_RUNS, workflows };
}

function verdict(tiers) {
    const batch = tiers.find((t) => t.tier === 'batch');
    const ordinary = tiers.find((t) => t.tier === 'standard');
    if (!batch || batch.runs < MIN_RUNS) return { saving_share: null, why: `fewer than ${MIN_RUNS} completed batch runs of this model` };
    if (!ordinary || ordinary.runs < MIN_RUNS) return { saving_share: null, why: `fewer than ${MIN_RUNS} completed ordinary runs of this model` };
    if (batch.cost_per_mtok == null || !ordinary.cost_per_mtok) return { saving_share: null, why: 'no ordinary cost to compare with' };
    return { saving_share: round(1 - batch.cost_per_mtok / ordinary.cost_per_mtok, 3), why: 'cost per million tokens, batch against ordinary, same model' };
}

module.exports = { compare, MIN_RUNS };
