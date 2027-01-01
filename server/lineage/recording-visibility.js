'use strict';
/**
 * Who may see a stream's recording: the visibility a recording of this stream gets, also when none was made.
 *
 * OpenVibe.Community#851: an AI picture made from a stream that was not recorded (a stream_ref, no vod_id) follows the
 * streamer's default for recordings. Only Live knows it: the slot's own setting over the channel's default, and a
 * private or unlisted agent stream records private (db.resolveStreamVodVisibility, the rule the recorder uses).
 *
 * A picture with no vod_id may still come from a stream that was recorded, and a recording changes after it was made.
 * So the answer is the strictest of: that default; link-only for an unlisted stream (its slot's switch, or kept when the
 * slot went: Live shows its pictures to nobody else, media-proxy/thumbnails.js); private for a replay that was taken
 * down or a part Live knows that Media no longer has (hidden-streams.js); and what Media says each recording part of
 * the stream is now, read fresh (ai/frame-visibility.js streamRows; Specific people counts as private here).
 *
 *   'public' | 'unlisted' | 'private'   who may see this stream's recording and what is made from it, read now
 *   'unknown'                           no such stream, a malformed id, a read that failed (Media's too) or a value
 *                                       Live does not know: never 'public'
 *
 * Services only (GET /internal/lineage/streams/:id/recording-visibility, ./routes.js). It is never put in the public
 * stream object (/api/streams/:id, serializers) nor shown to a signed-out person.
 */
const db = require('../db/database');
const frames = require('../ai/frame-visibility');
const { stricter, mediaAudience } = require('../rundown/visibility');

const AUDIENCE = { public: 'public', unlisted: 'link', private: 'private' };
const ANSWER = { public: 'public', link: 'unlisted', people: 'private', private: 'private' };

/** One Media row as an audience; null when it says nothing about who may see it. An unknown value is private. */
function rowAudience(v) {
    if (v.visibility == null && v.is_public == null && v.audience == null) return null;
    if (v.audience != null && v.audience !== 'public') return mediaAudience(v.audience) || 'private';
    if (v.visibility != null) return mediaAudience(v.visibility) || 'private';
    return v.is_public === true || v.is_public === 1 || v.is_public === '1' ? 'public' : 'private';
}

/** { stream_id, recording_visibility, reason? } for a stream id. Never throws. */
async function forStream(id) {
    const sid = Number(id);
    if (!/^\d{1,18}$/.test(String(id)) || !Number.isSafeInteger(sid) || sid <= 0) return { stream_id: null, recording_visibility: 'unknown', reason: 'bad_id' };
    const unknown = (reason) => ({ stream_id: sid, recording_visibility: 'unknown', reason });
    const readStream = () => db.get(`SELECT s.id, s.user_id, s.managed_stream_id, s.replay_removed_at, (s.kept_unlisted OR COALESCE(ms.unlisted, false)) AS unlisted
        FROM streams s LEFT JOIN managed_streams ms ON ms.id = s.managed_stream_id WHERE s.id = ?`, [sid]);
    let stream;
    try { stream = await readStream(); } catch { return unknown('read_failed'); }
    if (!stream) return unknown('not_found');   // Media is not asked about a stream Live never had
    // Media first, Live's own settings after it: a slot made private, unlisted or taken down while Media was slow is read.
    const rows = await frames.streamRows(sid);
    if (!rows) return unknown('read_failed');
    let v, parts;
    try {
        stream = await readStream();
        if (!stream) return unknown('not_found');
        v = await db.resolveStreamVodVisibility(stream, { strict: true });
        parts = await db.all("SELECT DISTINCT vod_id FROM stream_history WHERE stream_id = ? AND kind = 'part' AND vod_id IS NOT NULL", [sid]);
    } catch { return unknown('read_failed'); }
    if (!AUDIENCE[v]) return unknown('unknown_value');
    if (stream.replay_removed_at) return { stream_id: sid, recording_visibility: 'private' };
    let audience = AUDIENCE[v];
    if (stream.unlisted) audience = stricter(audience, 'link');
    for (const row of rows) {
        if (row.clips_only) continue;   // a clips-only buffer is never published: nobody's recording
        const a = rowAudience(row);
        if (!a) return unknown('unknown_value');
        audience = stricter(audience, a);
    }
    const listed = new Set(rows.map((r) => Number(r.id)));
    if ((parts || []).some((p) => !listed.has(Number(p.vod_id)))) audience = 'private';   // gone from Media: deleted
    return { stream_id: sid, recording_visibility: ANSWER[audience] || 'private' };
}

module.exports = { forStream };
