'use strict';
/**
 * Flagged speech (plan §AD.11 item 3): a transcribed window whose words read as one of OpenVibe.AI's hard-floor lines.
 * AI delivers the window flagged (output.floor { rule }) instead of dropping it; media-analysis.js records it here and
 * staff review the queue (migration 0043, transcript_flags). Never the words: the recording and the second, so staff
 * open it there and judge what they hear. Each row says why it is there (migration 0087, reason): 'speech' for such a
 * window, 'summary' when the model refused to summarise the recording (holdSummary; no second, start_sec -1): Live
 * holds that overview back from the public pages and staff decide. A VOD's or clip's summary review is held on its AI
 * state row first (migration 0088, bound to the analysis generation that owns the row) and its queue row is keyed by
 * that review ('<kind>:<id>#<review>'): a replay of the same content is the same row, a clip trimmed in place gets a
 * row of its own, and a queue write that failed is written later from the hold (repairSummaryReviews). `current` says
 * whether the recording still holds that review (false once it was replaced).
 *
 *   GET  /api/mod/transcript-flags?status=open|cleared|handled|all&limit=   the queue, newest first (global mod+)
 *   POST /api/mod/transcript-flags/:id { status: 'cleared'|'handled'|'open' }   staff looked (global mod+)
 *
 * openvibe.network/admin reads both through its /api/admin/streamer-mod proxy.
 */
const { randomUUID } = require('node:crypto');
const db = require('../db/database');

const KINDS = new Set(['vod', 'clip', 'media']);
const STATUSES = new Set(['open', 'cleared', 'handled']);

/** Where a flagged window lies → { source, kind, item_id, user_id, path }: the Media item when the caller named it. */
function placeOf(src, ref) {
    let path = null;
    try { path = new URL(String(src)).pathname.slice(0, 500); } catch { path = null; }
    const kind = ref && KINDS.has(ref.kind) && ref.kind !== 'media' && ref.id != null && String(ref.id).length <= 64 ? ref.kind : 'media';
    const itemId = kind === 'media' ? null : String(ref.id);
    const userId = ref && Number.isSafeInteger(Number(ref.userId)) && Number(ref.userId) > 0 ? Number(ref.userId) : null;
    const source = itemId ? `${kind}:${itemId}` : (path || '(a local file)');
    return { source, kind, item_id: itemId, user_id: userId, path };
}

// A summary row's start_sec: no window starts there, so it never meets a window's row under the unique index.
const SUMMARY_SEC = -1;

const ruleName = (rule) => String(rule || '').replace(/[^a-z_]/g, '').slice(0, 32) || 'unknown';

async function keep({ rule, src, at, reason, ref, review = null }) {
    const name = ruleName(rule);
    const p = placeOf(src, ref);
    // A held review's row is keyed by that review: replays meet it, a replacement's review is a row of its own.
    if (review && p.item_id) p.source = `${p.source}#${review}`;
    try {
        await db.run(`INSERT INTO transcript_flags (source, kind, item_id, user_id, path, start_sec, rule, reason)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (source, start_sec, rule) DO NOTHING`,
        [p.source, p.kind, p.item_id, p.user_id, p.path, at, name, reason]);
        return true;
    } catch (e) {
        console.warn(`[transcript-flags] could not keep a flagged ${reason === 'summary' ? 'summary' : 'window'} of ${p.source}: ${e.message}`);
        return false;
    }
}

/** Keep one flagged window (a retried window is the same row). Never throws: the transcript goes on either way. */
async function record({ rule, src, startSec, ref = null }) {
    return keep({ rule, src, at: Math.max(0, Math.round(Number(startSec) || 0)), reason: 'speech', ref });
}

/**
 * The model refused to summarise a recording (OpenVibe.AI's hard floor) that is no VOD or clip of Live's: one row per
 * file and line, so staff judge it. Never throws. A VOD or clip goes through holdSummary.
 */
async function recordSummary({ rule = 'floor', src, ref = null }) {
    return keep({ rule, src, at: SUMMARY_SEC, reason: 'summary', ref });
}

/**
 * The model refused to summarise a VOD or clip: hold its overview for review on its AI state row, then queue the
 * review. `attempt` (and a VOD's frozen `token`) bind the hold to the analysis generation that still owns the row; a
 * stale result holds nothing (→ null). A replay of held content keeps the review it has (no second row). The hold is
 * the durable part: when the queue row cannot be written now, repairSummaryReviews writes it on the next backfill tick.
 * Throws when the hold itself cannot be written (the caller publishes nothing and retries).
 * → { review, rule, fresh, queued } | null
 */
async function holdSummary({ kind, id, userId = null, rule = 'floor', src = null, attempt = null, token = null }) {
    if (!['vod', 'clip'].includes(kind) || id == null) {
        return { review: null, rule: ruleName(rule), fresh: true, queued: await recordSummary({ rule, src, ref: null }) };
    }
    const user = Number.isSafeInteger(Number(userId)) && Number(userId) > 0 ? Number(userId) : null;
    const held = await db.holdOverviewReview(kind, id, { review: randomUUID(), rule: ruleName(rule), userId: user, attempt, token });
    if (!held) return null;
    const queued = await keep({ rule: held.rule, src, at: SUMMARY_SEC, reason: 'summary', review: held.review,
        ref: { kind, id, userId: held.user_id } });
    return { review: held.review, rule: held.rule, fresh: held.fresh, queued };
}

/** Queue rows a failed write left out, from the holds (backfill tick, bounded). → how many were written. */
async function repairSummaryReviews(limit = 20) {
    let n = 0;
    for (const h of await db.getHeldReviewsWithoutFlag(limit)) {
        if (await keep({ rule: h.rule, src: null, at: SUMMARY_SEC, reason: 'summary', review: h.review, ref: { kind: h.kind, id: h.id, userId: h.user_id } })) n++;
    }
    return n;
}

const isSummary = (r) => r.reason === 'summary';

const linkOf = (r) => {
    const t = !isSummary(r) && Number(r.start_sec) > 0 ? `?t=${Number(r.start_sec)}` : '';
    if (r.kind === 'vod' && r.item_id) return `/vod/${encodeURIComponent(r.item_id)}${t}`;
    if (r.kind === 'clip' && r.item_id) return `/clip/${encodeURIComponent(r.item_id)}${t}`;
    return null;
};

const reviewOf = (r) => { const i = String(r.source || '').indexOf('#'); return i > 0 ? r.source.slice(i + 1) : null; };

const view = (r, held = null) => ({
    id: Number(r.id), kind: r.kind, item_id: r.item_id || null, rule: r.rule,
    reason: isSummary(r) ? 'summary' : 'speech', start_sec: isSummary(r) ? null : (Number(r.start_sec) || 0),
    ...(isSummary(r) && reviewOf(r) && held ? { current: held.get(`${r.kind}:${r.item_id}`) === reviewOf(r) } : {}),
    status: r.status, created_at: r.created_at, reviewed_at: r.reviewed_at || null,
    channel: r.username ? { id: Number(r.user_id), username: r.username } : (r.user_id ? { id: Number(r.user_id), username: null } : null),
    reviewed_by: r.reviewer || null,
    url: linkOf(r), path: r.item_id ? null : (r.path || null),
});

/** The review each listed summary's recording holds now → Map '<kind>:<id>' → review id. */
async function heldFor(rows) {
    const held = new Map();
    for (const kind of ['vod', 'clip']) {
        const ids = rows.filter((r) => isSummary(r) && r.kind === kind && reviewOf(r)).map((r) => r.item_id);
        if (ids.length) for (const [k, v] of await db.getHeldReviews(kind, ids)) held.set(k, v);
    }
    return held;
}

/** The queue → { flags, open }: newest first; open counts every open flag, whatever the filter. */
async function list({ status = 'open', limit = 50 } = {}) {
    const n = Math.min(Math.max(parseInt(limit, 10) || 50, 1), 200);
    const filter = STATUSES.has(status) ? status : null;
    const rows = await db.all(`SELECT f.*, u.username, r.username AS reviewer
        FROM transcript_flags f LEFT JOIN users u ON u.id = f.user_id LEFT JOIN users r ON r.id = f.reviewed_by
        ${filter ? 'WHERE f.status = ?' : ''} ORDER BY f.created_at DESC, f.id DESC LIMIT ?`, filter ? [filter, n] : [n]);
    const open = await db.get("SELECT COUNT(*) AS n FROM transcript_flags WHERE status = 'open'");
    const held = await heldFor(rows);
    return { flags: rows.map((r) => view(r, held)), open: Number(open && open.n) || 0 };
}

/** Staff looked → the flag, or null when there is none. 'open' puts it back in the queue. */
async function review(id, status, reviewerId) {
    if (!STATUSES.has(status)) { const e = new Error('status must be cleared, handled or open'); e.status = 422; throw e; }
    const n = Number(id);
    if (!Number.isSafeInteger(n) || n <= 0) return null;
    const out = status === 'open'
        ? await db.run("UPDATE transcript_flags SET status = 'open', reviewed_by = NULL, reviewed_at = NULL WHERE id = ?", [n])
        : await db.run('UPDATE transcript_flags SET status = ?, reviewed_by = ?, reviewed_at = ov_now() WHERE id = ?', [status, reviewerId || null, n]);
    if (!out || !out.changes) return null;
    const r = await db.get(`SELECT f.*, u.username, r.username AS reviewer FROM transcript_flags f
        LEFT JOIN users u ON u.id = f.user_id LEFT JOIN users r ON r.id = f.reviewed_by WHERE f.id = ?`, [n]);
    return r ? view(r, await heldFor([r])) : null;
}

module.exports = { record, recordSummary, holdSummary, repairSummaryReviews, list, review, placeOf };
