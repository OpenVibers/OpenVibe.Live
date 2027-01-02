'use strict';
/**
 * Who may read a stream by its number (streaming/routes.js GET /api/streams/:id, /pips, /health, /history, and its RTMP
 * picture GET /api/streams/rtmp-proxy/:id.flv; its WebRTC picture, the viewer socket /ws/broadcast?streamId=<n>
 * (broadcast-server.js, for any stream but an agent stream, whose view ticket decides); the Vibes leaderboard of a
 * stream, monetization/routes.js GET /api/funds/leaderboard/:id).
 */
const db = require('../db/database');

// A stream's number counts up: one of an unlisted slot is read by its streamer (or staff), or by a read that names the
// slot (?slot=<name>), never by the number alone, which would tell its name, its PIPs and its parts. Every unlisted slot
// has a name (the save names it, migration 0106 named the older ones); one that somehow has none opens to its streamer
// and staff only. `stream` needs user_id, managed_stream_id, unlisted and managed_stream_slug. GET /:id, /:id/pips, /:id/health and /:id/history.
// A private or unlisted agent stream's session (migration 0027) is read here by its streamer (or staff) only: its own page
// (/agent/ags_…, server/agent-streams/routes.js) lets in the others it lets in, with a link secret, a share or a view
// ticket, and the number alone opens nothing. Nor does it open a session whose hidden slot was deleted (kept_unlisted,
// migration 0079): no address is left that opens it, and it may have been a private agent stream's. `stream` needs
// agent_hidden and kept_unlisted too.
function unlistedStreamClosed(req, stream) {
    if (!stream) return false;
    const mine = !!(req.user && (Number(req.user.id) === Number(stream.user_id) || require('../auth/permissions').isStaff(req.user)));
    if ((stream.agent_hidden || stream.kept_unlisted) && !mine) return true;
    return !!(stream.unlisted && !mine
        && !db.unlistedSlotOpens({ id: stream.managed_stream_id, slug: stream.managed_stream_slug }, String(req.query.slot || '').slice(0, 80)));
}
const STREAM_GATE_SQL = `SELECT s.id, s.user_id, s.managed_stream_id, s.is_live, s.protocol, s.kept_unlisted, COALESCE(ms.unlisted, false) AS unlisted, ms.slug AS managed_stream_slug,
        ${db.agentHiddenSql('ms')} AS agent_hidden, ms.kind AS managed_stream_kind
    FROM streams s LEFT JOIN managed_streams ms ON ms.id = s.managed_stream_id WHERE s.id = ?`;

module.exports = { unlistedStreamClosed, STREAM_GATE_SQL };
