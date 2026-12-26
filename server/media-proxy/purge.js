'use strict';
/**
 * OpenVibe.Live — what Live does once OpenVibe.Media has deleted a VOD or clip for it.
 *
 * Every delete path calls afterDelete() after Media confirmed the delete: the owner's /api/vods and
 * /api/clips routes (one, bulk, older-than) and the admin storage page; and the AI backfill when Media
 * answers 404 for an item deleted elsewhere (openvibe.video, Media's own tools). It
 *   - hides the item's comment thread on OpenVibe.Community (comments-client.js);
 *   - drops Live's own rows about it: the AI state (vod_ai_state / clip_ai_state), which the AI
 *     backfill (server/ai/backfill-job.js) takes newest-first and would otherwise keep offering for an
 *     id Media no longer has, and the unique-view rows (content_views);
 *   - re-reads its OpenVibe.Search document now (Media's 404 sends the tombstone) instead of leaving
 *     it to the daily refresh;
 *   - for a VOD, drops what the Rundown made from it: its segments, the episodes they fed, their reactions, and the
 *     pages of the topics they were filed under, and the day summaries written from its takes (server/rundown/desk.js
 *     forgetVod); if that fails, it is kept and retried at the Rundown's next check (server/rundown/today.js).
 * Lists and pages that cached the item (home pool, SSR detail, page status) expire within a minute.
 */
const db = require('../db/database');
const commentsClient = require('../comments-client');

async function afterDelete(kind, id) {
    const n = Number(id);
    if ((kind !== 'vod' && kind !== 'clip') || !Number.isInteger(n) || n <= 0) return;
    commentsClient.hideThreadOf(kind, n);
    try { await db.forgetMediaItem(kind, n); } catch (err) { console.warn(`[Media] could not drop Live's rows for deleted ${kind} ${n}:`, err.message); }
    try { require('../events/search-media-documents').touchLater(kind, n); } catch { /* search is optional */ }
    if (kind === 'vod') {
        try { await require('../rundown/desk').forgetVod(n); } catch (err) {
            console.warn(`[Rundown] could not drop what it made from deleted VOD ${n}; it tries again at the next check:`, err.message);
            // Kept, so the Rundown's check finishes it (server/rundown/today.js retryPending) instead of leaving its words up.
            try { await db.setState(`${require('../rundown/today').PENDING_VOD}${n}`, String(Date.now())); }
            catch (e) { console.warn(`[Rundown] could not keep the retry for deleted VOD ${n}:`, e.message); }
        }
    }
}

module.exports = { afterDelete };
