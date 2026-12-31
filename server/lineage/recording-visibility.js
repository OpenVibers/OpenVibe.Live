'use strict';
/**
 * Who may see a stream's recording: the visibility a recording of this stream gets, also when none was made.
 *
 * OpenVibe.Community#851: an AI picture made from a stream that was not recorded (a stream_ref, no vod_id) follows the
 * streamer's default for recordings. Only Live knows it: the slot's own setting over the channel's default, and a
 * private or unlisted agent stream records private (db.resolveStreamVodVisibility, the rule the recorder uses).
 *
 *   'public' | 'unlisted' | 'private'   what a recording of this stream is made as, read now (an ended stream too)
 *   'unknown'                           no such stream, a malformed id, or a read that failed: never 'public'
 *
 * Services only (GET /internal/lineage/streams/:id/recording-visibility, ./routes.js). It is never put in the public
 * stream object (/api/streams/:id, serializers) nor shown to a signed-out person.
 */
const db = require('../db/database');

const VALUES = new Set(['public', 'unlisted', 'private']);

/** { stream_id, recording_visibility, reason? } for a stream id. Never throws. */
async function forStream(id) {
    const sid = Number(id);
    if (!/^\d{1,18}$/.test(String(id)) || !Number.isSafeInteger(sid) || sid <= 0) return { stream_id: null, recording_visibility: 'unknown', reason: 'bad_id' };
    let stream;
    try { stream = await db.get('SELECT id, user_id, managed_stream_id FROM streams WHERE id = ?', [sid]); } catch { return { stream_id: sid, recording_visibility: 'unknown', reason: 'read_failed' }; }
    if (!stream) return { stream_id: sid, recording_visibility: 'unknown', reason: 'not_found' };
    let v;
    try { v = await db.resolveStreamVodVisibility(stream, { strict: true }); } catch { return { stream_id: sid, recording_visibility: 'unknown', reason: 'read_failed' }; }
    return VALUES.has(v) ? { stream_id: sid, recording_visibility: v } : { stream_id: sid, recording_visibility: 'unknown', reason: 'unknown_value' };
}

module.exports = { forStream };
