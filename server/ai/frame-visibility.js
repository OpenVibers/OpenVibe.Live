'use strict';
/**
 * frame-visibility.js: a picture of a recording leaves for a vision provider only while Media says everybody may watch it.
 *
 * OpenVibe.Shared#1154 (12-24): the privacy page says pictures are analysed only for what is shown on the platform, but
 * the overview pass, the timeline anchors and the backfill took frames from private recordings and from private or
 * link-only clips too. Every frame now asks Media first, fresh, and again right before it is sent:
 *   'public'   everybody may watch it: its frames may go
 *   'hidden'   private, link-only, named people: no frame goes (its own words still may, for its owner)
 *   'unknown'  Media did not answer, or answered without a visibility: no frame goes, and the pass is asked again
 * A live stream asks about its recording; while none is made yet, about what its recording will be made as.
 */
const db = require('../db/database');
const media = require('../media-client');
const { isPublic } = require('../media-proxy/lookups');

const fresh = () => ({ headers: { 'x-ov-fresh-read': '1' }, timeoutMs: 5000 });

function stateOf(row) {
    if (!row || typeof row !== 'object') return 'unknown';
    if (row.visibility == null && row.is_public == null && row.audience == null) return 'unknown';
    return isPublic(row) ? 'public' : 'hidden';
}

/** What Media says a VOD or clip is now. */
async function itemNow(kind, id) {
    if ((kind !== 'vod' && kind !== 'clip') || id == null || id === '') return 'unknown';
    try { return stateOf(kind === 'clip' ? await media.getClip(id, fresh()) : await media.getVod(id, fresh())); } catch { return 'unknown'; }
}

/** What a live stream's recording is now (every part; a clips-only buffer is no recording anyone watches). */
async function streamNow(stream) {
    const sid = Number(stream && stream.id);
    if (!Number.isSafeInteger(sid) || sid <= 0) return 'unknown';
    let rows;
    try {
        const r = await media.listVods({ stream_id: sid, include_private: 1, include_recording: 1, include_parts: 1, limit: 50 }, fresh());
        rows = Array.isArray(r) ? r : (r && Array.isArray(r.vods) ? r.vods : null);
    } catch { return 'unknown'; }
    if (!rows) return 'unknown';
    rows = rows.filter((v) => v && !v.clips_only && Number(v.stream_id ?? sid) === sid);
    if (rows.length) {
        const states = rows.map(stateOf);
        return states.includes('unknown') ? 'unknown' : (states.includes('hidden') ? 'hidden' : 'public');
    }
    let planned = null;
    try { planned = await db.resolveStreamVodVisibility(stream, { strict: true }); } catch { return 'unknown'; }
    return stateOf({ visibility: planned });
}

module.exports = { itemNow, streamNow, stateOf };
