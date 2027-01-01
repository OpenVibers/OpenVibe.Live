/**
 * OpenVibe.Live — who may see a VOD or clip (Media rows and the frozen legacy rows alike).
 *
 * A private item is invisible to everyone but its owners and staff, and "invisible" means the
 * caller gets exactly what a missing id gets: the same 404 and body, never a stub with the
 * title and username, never a 403 that confirms the id is real.
 *
 *   private   visibility 'private', or no visibility and a falsy is_public (legacy rows)
 *   owners    the uploader/clipper (user_id), the clipped channel (channel_user_id) and the
 *             streamer whose stream it came from (stream_id → streams.user_id)
 *   staff     admin or global_mod (permissions.isStaff)
 *
 * Unlisted items stay reachable by direct link — that is what unlisted means.
 *
 * Watching a recording (canWatchVod, VOD rows only, never a clip) opens one more door: the people a private agent
 * stream is shared with watch its private recording, asked of the sharing system exactly as the stream's view ticket is
 * (agent-streams/service.js maySeeRecording). Downloading, clipping and editing stay with the owners and staff.
 */
'use strict';
const db = require('../db/database');
const permissions = require('../auth/permissions');

function isPrivate(row) {
    if (!row) return false;
    if (row.visibility) return row.visibility === 'private';
    return !row.is_public || row.is_public === '0';
}

async function ownerIds(row) {
    const ids = [row.user_id, row.channel_user_id];
    if (row.stream_id) {
        try { const s = await db.getStreamById(row.stream_id); if (s) ids.push(s.user_id); } catch { /* no stream */ }
    }
    return ids.filter((x) => x != null).map(Number);
}

/** Owner or staff — may see the item whatever its visibility. */
async function canSeePrivate(user, row) {
    if (!user || !row) return false;
    if (permissions.isStaff(user)) return true;
    return (await ownerIds(row)).includes(Number(user.id));
}

/** May this caller (req.user, or null) see this row at all? */
async function canView(user, row) {
    return !!row && (!isPrivate(row) || await canSeePrivate(user, row));
}

/**
 * May this caller watch this VOD (a Media VOD row, not a clip: ids of the two overlap)? canView, or a person the
 * private agent stream it recorded is shared with. Answers 'share' for that second door, so a caller can ask again
 * right before it answers.
 */
async function canWatchVod(user, vod) {
    if (await canView(user, vod)) return true;
    if (!user || !isPrivate(vod)) return false;
    return await require('../agent-streams/service').maySeeRecording(vod, user) ? 'share' : false;
}

module.exports = { isPrivate, canSeePrivate, canView, canWatchVod, ownerIds };
