'use strict';
/**
 * Batch against ordinary: what completed runs really cost, before anyone claims a saving (plan 237).
 *
 * Every metered run keeps the tier OpenVibe.AI says it really ran on (ai_usage.service_tier, migration 0091): 'batch'
 * for an answer from a provider's own batch API, 'standard' for the ordinary path, and so on. What a caller asked
 * for decides nothing: a batch that AI re-routed, or that expired and fell back, ran ordinary and counts as ordinary.
 * A row that names no tier (metered before this release, or by an AI that did not say) is counted as neither, only
 * reported. A streamer's own key ('byo') is not Live's money and is left out. A run's ceiling still held in ai_usage
 * (migration 0086: cost_usd is the ceiling until the run is settled) is no completed run and no cost, so it is left
 * out too; a paid failure is metered with no tier (llm.js), so it counts as neither.
 *
 * The comparison is per workflow kind AND model, so a cheaper model is never mistaken for a batch saving, and it is
 * by tokens, input and output apart (verdict below), since one write-up can be much longer than another and a longer
 * input is no saving. Cost per run and cost per million tokens are shown beside it. A saving is given only once both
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
            SUM(CASE WHEN COALESCE(input_tokens, 0) + COALESCE(output_tokens, 0) > 0 THEN 1 ELSE 0 END)::int AS token_runs,
            COALESCE(SUM(CASE WHEN COALESCE(input_tokens, 0) + COALESCE(output_tokens, 0) > 0 THEN cost_usd ELSE 0 END), 0)::float8 AS token_cost_usd,
            COALESCE(SUM(cost_usd), 0)::float8 AS cost_usd, COALESCE(SUM(input_tokens), 0)::float8 AS input_tokens, COALESCE(SUM(output_tokens), 0)::float8 AS output_tokens
        FROM ai_usage a
        WHERE created_at >= substr(datetime('now', ?), 1, 10) AND COALESCE(provider, 'shared') <> 'byo'
          AND (cost_ceiling_usd IS NULL OR settled_at IS NOT NULL)
          AND EXISTS (SELECT 1 FROM ai_usage b WHERE b.kind = a.kind AND b.service_tier = 'batch' AND b.created_at >= substr(datetime('now', ?), 1, 10))
        GROUP BY kind, COALESCE(model, ''), COALESCE(service_tier, 'not reported')
        ORDER BY kind, model, tier`, [window, window]);
    const groups = new Map();
    for (const r of rows) {
        const key = `${r.kind}\u0000${r.model}`;
        if (!groups.has(key)) groups.set(key, { kind: r.kind, model: r.model || null, tiers: [], sums: new Map() });
        const tokens = Number(r.input_tokens) + Number(r.output_tokens);
        groups.get(key).sums.set(r.tier, { runs: Number(r.runs), tokenRuns: Number(r.token_runs), cost: Number(r.cost_usd), tokenCost: Number(r.token_cost_usd), input: Number(r.input_tokens), output: Number(r.output_tokens) });
        groups.get(key).tiers.push({
            tier: r.tier, runs: Number(r.runs), token_runs: Number(r.token_runs), cost_usd: round(Number(r.cost_usd)), input_tokens: Number(r.input_tokens), output_tokens: Number(r.output_tokens),
            cost_per_run: round(per(Number(r.cost_usd), Number(r.runs))), cost_per_mtok: round(per(Number(r.cost_usd) * 1e6, tokens)),
        });
    }
    const workflows = [...groups.values()].map(({ sums, ...g }) => ({ ...g, batch_vs_standard: verdict(sums.get('batch'), sums.get('standard')) }));
    return { days: Number(window.match(/\d+/)[0]), min_runs: MIN_RUNS, workflows };
}

/**
 * The saving the batch runs are sure to have made, whatever the model's input and output prices.
 *
 * One blended cost per token is not enough: output tokens cost several times input tokens, so batch runs that only
 * read longer inputs look cheaper per token at the very same price. Priced at the ordinary runs' own rates
 * (p_in * input + p_out * output = their cost, both prices unknown and >= 0), the batch runs' tokens would have cost
 * at least the smaller of cost * batch input / ordinary input and cost * batch output / ordinary output (the two ends
 * of the prices that fit). The saving given is against that least ordinary cost, so it is never more than the real
 * one; with the same mix of input and output on both sides it is the exact saving.
 */
function verdict(batch, ordinary) {
    // The floor counts runs that carry tokens: a completed row with no tokens (a run that reported none) shows in
    // `runs` but is no sample of what a write-up costs, so five of them never open a verdict.
    if (!batch || batch.tokenRuns < MIN_RUNS) return { saving_share: null, why: `fewer than ${MIN_RUNS} completed batch runs with tokens of this model` };
    if (!ordinary || ordinary.tokenRuns < MIN_RUNS) return { saving_share: null, why: `fewer than ${MIN_RUNS} completed ordinary runs with tokens of this model` };
    // The ordinary rates come only from the ordinary runs with tokens: a zero-token row's cost bought no tokens, and
    // counted in it would make ordinary tokens look dearer and the saving larger. Every batch cost counts, with tokens or
    // without, so the side that would shrink the saving is never left out.
    if (!(ordinary.tokenCost > 0)) return { saving_share: null, why: 'no ordinary cost to compare with' };
    const atOrdinary = [];
    if (ordinary.input > 0) atOrdinary.push(ordinary.tokenCost * batch.input / ordinary.input);
    if (ordinary.output > 0) atOrdinary.push(ordinary.tokenCost * batch.output / ordinary.output);
    const least = atOrdinary.length ? Math.min(...atOrdinary) : 0;
    if (!(least > 0)) return { saving_share: null, why: 'the ordinary runs cannot price the batch runs\' input and output' };
    return { saving_share: round(1 - batch.cost / least, 3), why: 'the least saving whatever the input and output prices, batch against ordinary, same model' };
}

module.exports = { compare, MIN_RUNS };
