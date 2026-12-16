'use strict';
/**
 * The two view counts on Live's cards (Task 14, 12-16): public counts are `views` (and `peak_concurrent`), never the
 * real side. An owner's own items may also carry `views_real` (from Media ?real=1 after Live checked ownership); no
 * public response ever includes counts.real or views_real.
 */
function publicCounts(counts) {
    if (!counts || typeof counts !== 'object') return null;
    const out = { views: Math.max(0, Number(counts.views) || 0) };
    if (counts.peak_concurrent != null && Number.isFinite(Number(counts.peak_concurrent))) out.peak_concurrent = Number(counts.peak_concurrent);
    return out;
}
function splitCounts(counts, { owner = false } = {}) {
    const pub = publicCounts(counts);
    const real = owner && counts && counts.real && typeof counts.real === 'object' ? counts.real : null;
    return { counts: pub, views_real: real };
}
function takeViews(row, { owner = false } = {}) {
    if (!row || typeof row !== 'object') return row;
    const counts = row.counts && typeof row.counts === 'object' ? row.counts : null;
    if (counts) {
        const shaped = splitCounts(counts, { owner });
        row.counts = shaped.counts;
        if (shaped.views_real) row.views_real = shaped.views_real; else delete row.views_real;
    } else if (!owner || !row.views_real) {
        delete row.views_real;
    }
    return row;
}
function viewTotal(row) {
    const c = row && row.counts;
    if (c && c.views != null && Number.isFinite(Number(c.views))) return Math.max(0, Number(c.views));
    return Math.max(0, Number(row && row.view_count) || 0);
}
module.exports = { publicCounts, splitCounts, takeViews, viewTotal };
