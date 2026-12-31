'use strict';
/**
 * Agent-stream tickets.
 *
 * A publish ticket (`wpt_`, 32 random bytes, four hours) is what a desk publishes with; Live stores only its sha256
 * and never answers it again. One ticket is current per stream: renewing replaces it (the desk renews at three hours),
 * and revoking it is the kill switch — the route ends the WHIP session at once.
 *
 * A view ticket (`wvt_`, ten minutes) is what a player joins a private or unlisted stream with. It names the stream,
 * the person it was minted for (owner, a guest the sharing system allowed, or the holder of the unlisted link) and
 * when it dies. The page renews it while it is open; the embed's ticket is minted server-side for a caller with no
 * cookies.
 */
const db = require('../db/database');
const { PUBLISH_TICKET_TTL_MS, VIEW_TICKET_TTL_MS, sha256, token } = require('./service');

/** How long a chain of view-ticket renewals may last (the design's "at most 4 h"). */
const VIEW_RENEW_WINDOW_MS = 4 * 60 * 60 * 1000;

function expiry(ms) { return new Date(Date.now() + ms); }

// ── Publish tickets ────────────────────────────────────────────

/** A fresh publish ticket for this stream. Any earlier one stops working at once (one desk, one ticket). */
async function issuePublish(managedStreamId) {
    const raw = token('wpt_');
    const expires = expiry(PUBLISH_TICKET_TTL_MS);
    await db.getDb().tx(async () => {
        await db.run('UPDATE agent_publish_tickets SET revoked_at = now() WHERE managed_stream_id = ? AND revoked_at IS NULL', [managedStreamId]);
        await db.run('INSERT INTO agent_publish_tickets (managed_stream_id, token_hash, expires_at) VALUES (?, ?, ?)',
            [managedStreamId, sha256(raw), expires]);
    });
    return { ticket: raw, expires_at: expires.toISOString() };
}

/** The live ticket this raw value names, or null. Expired and revoked tickets are not tickets. */
async function findPublish(raw) {
    if (typeof raw !== 'string' || !/^wpt_[A-Za-z0-9_-]{43}$/.test(raw)) return null;
    const row = await db.get(`SELECT * FROM agent_publish_tickets
        WHERE token_hash = ? AND revoked_at IS NULL AND expires_at > now()`, [sha256(raw)]);
    return row || null;
}

/** The session a ticket is bound to (the first WHIP POST that accepted it), if any. */
async function bindSession(ticketId, sessionId) {
    await db.run('UPDATE agent_publish_tickets SET session_id = COALESCE(session_id, ?) WHERE id = ?', [sessionId, ticketId]);
}

/** Every ticket of this stream stops working (revoked, expired or replaced). */
async function revokeAll(managedStreamId) {
    return await db.run('UPDATE agent_publish_tickets SET revoked_at = now() WHERE managed_stream_id = ? AND revoked_at IS NULL', [managedStreamId]);
}

/** The stream's current ticket expiry, for the desk's `ends_at`. */
async function currentExpiry(managedStreamId) {
    const row = await db.get(`SELECT expires_at FROM agent_publish_tickets
        WHERE managed_stream_id = ? AND revoked_at IS NULL AND expires_at > now() ORDER BY expires_at DESC LIMIT 1`, [managedStreamId]);
    return row ? row.expires_at : null;
}

// ── View tickets ───────────────────────────────────────────────

/**
 * Mint a view ticket for this stream. `via` is who let the caller in. A chain of renewals may last four hours from its
 * first mint: `renewsUntil` carries that ceiling forward, a new ticket starts it.
 *
 * A guest's ticket (`via` link or share) also names `stream`, the row the caller was let in by: it is minted only while
 * the stream still has that visibility and that link (the row is share-locked for the insert), so a link rotated or a
 * stream made private while the request was on its way gets no ticket (null). The owner's tickets need no row.
 *
 * A ticket the sharing system let in (`via` share) on a stream that is not public is minted, first or renewed, only
 * while the sharing system still lets its person in (shareOpen), asked before the insert and again after it: a share
 * taken back or run out stops the renewals too, also one on its way while the share was changed. A renewal names the
 * chain's person (routes.js viewSubject), not whoever presents it.
 */
async function issueView(managedStreamId, { subject = null, via = 'owner', renewsUntil = null, stream = null } = {}) {
    const raw = token('wvt_');
    const now = Date.now();
    const ceiling = renewsUntil ? new Date(renewsUntil) : new Date(now + VIEW_RENEW_WINDOW_MS);
    const expires = new Date(Math.min(now + VIEW_TICKET_TTL_MS, ceiling.getTime()));
    const values = [managedStreamId, sha256(raw), subject, via, expires, ceiling];
    if (via === 'owner') {
        await db.run('INSERT INTO agent_view_tickets (managed_stream_id, token_hash, subject, via, expires_at, renews_until) VALUES (?, ?, ?, ?, ?, ?)', values);
    } else {
        if (!stream || !stream.visibility) throw new Error('an invited viewer’s ticket needs the stream it was allowed by');
        if (via === 'share' && !await shareOpen(stream, subject)) return null;
        const made = await db.run(`INSERT INTO agent_view_tickets (managed_stream_id, token_hash, subject, via, expires_at, renews_until)
            SELECT ?::bigint, ?::text, ?::text, ?::text, ?::timestamptz, ?::timestamptz FROM (
                SELECT 1 FROM agent_streams WHERE managed_stream_id = ? AND visibility = ?
                    AND unlisted_secret_hash IS NOT DISTINCT FROM ?::text FOR SHARE) AS unchanged`,
        [...values, managedStreamId, stream.visibility, stream.unlisted_secret_hash || null]);
        if (!made || !made.changes) return null;
        // Asked again once the ticket is written: a share taken back while this was on its way was followed
        // (expireEndedShares) before the ticket existed, so this ticket would outlive it by ten minutes.
        if (via === 'share' && !await shareOpen(stream, subject)) {
            await db.run('UPDATE agent_view_tickets SET expires_at = now() WHERE token_hash = ?', [sha256(raw)]);
            return null;
        }
    }
    return { ticket: raw, expires_at: expires.toISOString() };
}

/**
 * The stream's link was rotated or its visibility changed: every guest's ticket (link or share) stops at once, so no
 * page, socket or WHEP offer can use or renew it. The owner's tickets (their page, their embed) keep going. Called in
 * the same transaction as the row's change; the guests already watching are closed once it commits (service.update).
 */
async function expireGuestViews(managedStreamId) {
    return await db.run(`UPDATE agent_view_tickets SET expires_at = now()
        WHERE managed_stream_id = ? AND via <> 'owner' AND expires_at > now()`, [managedStreamId]);
}

/** Whether the sharing system lets this person (a subject id) open this stream now. A public stream is open to all. */
async function shareOpen(stream, subject) {
    if (stream.visibility === 'public') return true;
    if (!subject || !stream.public_id) return false;
    const { shareRef } = require('./service');
    return await require('./sharing').canView(shareRef(stream.public_id), { subject: { type: 'user', id: subject } });
}

/**
 * A share was changed on the Share sheet: the tickets of every person it no longer lets in stop at once, as
 * expireGuestViews does for a changed link or visibility, and so do the viewers it let them in with (./viewers).
 * Tickets the link or the owner let in are not touched.
 *
 * The viewers go even when the database fails here (the tickets read or written): the sharing system's answer is
 * known, and a door asks it again for a share ticket (shareLetsIn), so a ticket left running cannot let them back in.
 * The error is thrown once they are closed. A viewer with no note of how it came in (a WHEP session from an older
 * release) counts as a guest and goes too.
 */
async function expireEndedShares(stream) {
    if (!stream || stream.visibility === 'public') return 0;
    const viewers = require('./viewers');
    let failed = null;
    let held = [];
    try {
        held = await db.all(`SELECT DISTINCT subject FROM agent_view_tickets
            WHERE managed_stream_id = ? AND via = 'share' AND expires_at > now()`, [stream.managed_stream_id]);
    } catch (err) { failed = err; }
    // The people watching now count too, even once their tickets ran out (a WHEP player renews none).
    const subjects = new Set([...held.map((h) => h.subject), ...viewers.shareSubjects(stream.managed_stream_id)]);
    let ended = 0;
    const gone = [];
    for (const subject of subjects) {
        if (await shareOpen(stream, subject)) continue;
        gone.push(subject);
        try {
            const done = await db.run(`UPDATE agent_view_tickets SET expires_at = now()
                WHERE managed_stream_id = ? AND via = 'share' AND subject IS NOT DISTINCT FROM ? AND expires_at > now()`, [stream.managed_stream_id, subject]);
            ended += Number(done && done.changes) || 0;
        } catch (err) { failed = failed || err; }
    }
    // Their sockets and WHEP sessions end with the tickets.
    if (gone.length || viewers.unnoted(stream.managed_stream_id)) viewers.closeShares(stream.managed_stream_id, gone);
    if (failed) throw failed;
    return ended;
}

/**
 * Whether a view ticket found for this stream still lets its holder in at a door (the viewer socket, a WHEP offer). A
 * share's ticket counts only while the sharing system still lets its person in: a ticket a failed expiry left running
 * after the share was taken back (expireEndedShares) is not a way back in.
 */
async function shareLetsIn(stream, ticket) {
    if (!ticket) return false;
    if (ticket.via !== 'share') return true;
    return await shareOpen(stream, ticket.subject);
}

/** The live view ticket this raw value names, for this stream, or null. */
async function findViewById(raw, managedStreamId) {
    if (typeof raw !== 'string' || !/^wvt_[A-Za-z0-9_-]{43}$/.test(raw)) return null;
    const row = await db.get(`SELECT * FROM agent_view_tickets
        WHERE token_hash = ? AND managed_stream_id = ? AND expires_at > now()`, [sha256(raw), managedStreamId]);
    return row || null;
}

/** Housekeeping: tickets that expired are useless; they go so the table stays small. */
async function prune() {
    await db.run('DELETE FROM agent_publish_tickets WHERE expires_at < now() - interval \'1 day\'');
    await db.run('DELETE FROM agent_view_tickets WHERE expires_at < now() - interval \'1 day\'');
}

module.exports = {
    PUBLISH_TICKET_TTL_MS, VIEW_TICKET_TTL_MS,
    issuePublish, findPublish, bindSession, revokeAll, currentExpiry,
    issueView, expireGuestViews, expireEndedShares, shareLetsIn, findViewById, prune,
};
