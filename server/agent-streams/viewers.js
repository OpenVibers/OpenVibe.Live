'use strict';
/**
 * The viewers already watching an agent stream (the 12-24 audit's next slice).
 *
 * A view ticket is asked only when a viewer joins, renews or reads. So a viewer socket (/ws/broadcast) or a WHEP
 * session let in before the link was rotated, the stream was made private or a share was taken back went on watching
 * until it reconnected. Each door now notes how its viewer came in (`admission`: the owner, a ticket the link or a share
 * let in, or a public stream), and a change of who may watch closes the viewers it no longer lets in:
 *
 *   - a changed link or visibility (service.update with expireGuestViews): only the owner's viewers stay, unless the
 *     stream is public now (anyone may watch it). The same rule as tickets.expireGuestViews.
 *   - a share taken back (tickets.expireEndedShares): the viewers that share let in.
 *
 * A viewer with no admission (a WHEP session carried over from a release before this one) counts as a guest.
 *
 * A viewer being let in while such a change runs is caught by the stream's generation: every close moves it, and a door
 * that saw it move between its check and the moment the viewer is registered refuses that viewer (moved()); the player
 * connects again and is checked again.
 */
const generations = new Map();
let everyStream = 0;

/** This stream's generation; with no stream, the count of closes on any stream (for a door that reads the row first). */
function generation(managedStreamId = null) {
    return managedStreamId == null ? everyStream : generations.get(Number(managedStreamId)) || 0;
}

/** Whether a close ran (on this stream, or with null on any) since `seen` was read, for a viewer that is not the owner's. */
function moved(managedStreamId, seen, admitted) {
    return generation(managedStreamId) !== seen && !(admitted && admitted.via === 'owner');
}

/** How a viewer came in: as the signed-in owner, with the view ticket it presented, or to a public stream. */
function admission(row, { user = null, ticket = null } = {}) {
    if (user && Number(user.id) === Number(row.user_id)) return { via: 'owner', subject: null };
    if (ticket) return { via: String(ticket.via || ''), subject: ticket.subject || null };
    return { via: row.visibility === 'public' ? 'public' : '', subject: null };
}

/**
 * Close every open viewer of this stream (sockets and WHEP sessions) that `stays(admission)` does not keep. Returns how
 * many were closed.
 */
function close(managedStreamId, stays, reason) {
    const id = Number(managedStreamId);
    generations.set(id, generation(id) + 1);
    everyStream++;
    const keep = (admitted) => !!admitted && !!stays(admitted);
    let closed = 0;
    try { closed += require('../streaming/broadcast-server').closeAgentViewers(id, keep); }
    catch (err) { console.warn(`[AgentStream] closing viewer sockets of ${id}: ${err.message}`); }
    try { closed += require('../streaming/whep-handler').closeAgentViewers(id, keep); }
    catch (err) { console.warn(`[AgentStream] closing WHEP viewers of ${id}: ${err.message}`); }
    if (closed) console.log(`[AgentStream] ${closed} viewer(s) of ${id} closed: ${reason}`);
    return closed;
}

/** The link or the visibility changed: only the owner's viewers stay, unless the stream (`row`, as it is now) is public. */
function closeGuests(managedStreamId, row) {
    const open = !!(row && row.visibility === 'public');
    return close(managedStreamId, (admitted) => open || admitted.via === 'owner', 'link or visibility changed');
}

/** A share was taken back: the viewers it let in for these people (subject ids) go. */
function closeShares(managedStreamId, ended) {
    const gone = new Set(ended);
    return close(managedStreamId, (admitted) => !(admitted.via === 'share' && gone.has(admitted.subject)), 'share ended');
}

/** The people an open viewer of this stream was let in for by a share. */
function shareSubjects(managedStreamId) {
    const id = Number(managedStreamId);
    const out = new Set();
    const note = (agent) => { if (agent && agent.managedStreamId === id && agent.admission && agent.admission.via === 'share' && agent.admission.subject) out.add(agent.admission.subject); };
    try { for (const info of require('../streaming/broadcast-server').clients.values()) if (info.role === 'viewer') note(info.agent); } catch { /* */ }
    try { for (const s of require('../streaming/whep-handler').sessions.values()) note({ managedStreamId: Number(s.managedStreamId), admission: s.admission }); } catch { /* */ }
    return [...out];
}

/** Whether an open viewer of this stream has no note of how it came in (a WHEP session from an older release). */
function unnoted(managedStreamId) {
    const id = Number(managedStreamId);
    try {
        for (const info of require('../streaming/broadcast-server').clients.values()) {
            if (info.role === 'viewer' && info.agent && info.agent.managedStreamId === id && !info.agent.admission) return true;
        }
    } catch { /* */ }
    try {
        for (const s of require('../streaming/whep-handler').sessions.values()) if (Number(s.managedStreamId) === id && !s.admission) return true;
    } catch { /* */ }
    return false;
}

module.exports = { generation, moved, admission, close, closeGuests, closeShares, shareSubjects, unnoted };
