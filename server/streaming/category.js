'use strict';
/**
 * Which category a stream, slot, channel or recording shows (the owner, 12-23: "your category wins").
 *
 * The one the streamer picked comes first. The AI's read of the stream (`ai_category`) fills in only
 * when nothing was picked. Not picked: empty, Auto, "unset", "none", "other", and the old 'irl'
 * default that every row made before the Auto choice shipped (2026-08-29) got without anyone
 * choosing it. A later pick wins at once; picking Auto again lets the AI's read show again.
 *
 * A stream copies its category from its slot (or, with none there, its channel) when it goes live, so between
 * 2026-08-29 and 12-23 an old slot's or channel's untouched 'irl' was copied into new streams: a stream's 'irl' is
 * no pick either when its slot still carries the old default, or its slot has no pick and its channel does.
 *
 * The SQL below and the functions in JS make the same decision: change both together.
 */

const UNPICKED = Object.freeze(['', 'auto', 'unset', 'none', 'other']);
const LEGACY_DEFAULT = 'irl';
const LEGACY_BEFORE = '2026-08-30';   // created_at is 'YYYY-MM-DD HH:MM:SS' (ov_now), so text order is time order

/** The raw category the person set on a row (a listing row's own `category` is already the shown one). */
function _raw(row) {
    const v = row && Object.prototype.hasOwnProperty.call(row, 'chosen_category') ? row.chosen_category : row && row.category;
    return v == null ? '' : String(v).trim();
}

/** The category the person picked on this row, or null when they picked none. */
function pickedCategory(row) {
    if (!row) return null;
    const c = _raw(row);
    const low = c.toLowerCase();
    if (UNPICKED.includes(low)) return null;
    if (low === LEGACY_DEFAULT && row.created_at && String(row.created_at) < LEGACY_BEFORE) return null;
    return c;
}

/**
 * → { category, inferred }: the pick, else the AI's read (inferred), else whatever is stored. A stream listing row
 * (database.js) already carries the answer of the SQL below, slot and channel included, and it is kept.
 */
function shownCategory(row) {
    if (!row) return { category: null, inferred: false };
    if (Object.prototype.hasOwnProperty.call(row, 'category_inferred') && Object.prototype.hasOwnProperty.call(row, 'chosen_category')) {
        return { category: row.category == null || String(row.category).trim() === '' ? null : row.category, inferred: !!row.category_inferred };
    }
    const picked = pickedCategory(row);
    if (picked) return { category: picked, inferred: false };
    const ai = row.ai_category == null ? '' : String(row.ai_category).trim();
    if (ai) return { category: ai, inferred: true };
    return { category: _raw(row) || null, inferred: false };
}

const _low = (a) => `lower(btrim(COALESCE(${a}.category, '')))`;
const _unpicked = (a) => `${_low(a)} IN (${UNPICKED.map(v => `'${v}'`).join(', ')})`;
const _legacy = (a) => `(${_low(a)} = '${LEGACY_DEFAULT}' AND COALESCE(${a}.created_at, '') <> '' AND ${a}.created_at < '${LEGACY_BEFORE}')`;
/** SQL: true when the row aliased `a` carries a pick; `{ stream: true }` also looks at the stream's slot and channel. */
function pickedSql(a, { stream = false } = {}) {
    const copied = stream ? ` AND NOT (${_low(a)} = '${LEGACY_DEFAULT}' AND (
        EXISTS (SELECT 1 FROM managed_streams cat_ms WHERE cat_ms.id = ${a}.managed_stream_id AND ${_legacy('cat_ms')})
        OR (NOT EXISTS (SELECT 1 FROM managed_streams cat_ms WHERE cat_ms.id = ${a}.managed_stream_id AND NOT ${_unpicked('cat_ms')})
            AND EXISTS (SELECT 1 FROM channels cat_ch WHERE cat_ch.user_id = ${a}.user_id AND ${_legacy('cat_ch')}))))` : '';
    return `(NOT ${_unpicked(a)} AND NOT ${_legacy(a)}${copied})`;
}
const _hasAi = (a) => `NULLIF(btrim(COALESCE(${a}.ai_category, '')), '') IS NOT NULL`;
/** SQL: the shown category of the row aliased `a`. */
function categorySql(a, opts) {
    return `(CASE WHEN ${pickedSql(a, opts)} OR NOT ${_hasAi(a)} THEN ${a}.category ELSE ${a}.ai_category END)`;
}
/** SQL: true when the shown category is the AI's. */
function inferredSql(a, opts) {
    return `(NOT ${pickedSql(a, opts)} AND ${_hasAi(a)})`;
}

module.exports = { pickedCategory, shownCategory, pickedSql, categorySql, inferredSql, UNPICKED, LEGACY_BEFORE };
