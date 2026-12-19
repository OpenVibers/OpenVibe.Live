/**
 * live-events.js — a tiny Server-Sent-Events hub that pushes "a streamer went
 * live" events to any page (on any OpenVibe site) that loads /live-notify.js. This is
 * the cross-site traffic driver: openvibe.live, openvibe.tools, openvibe.games, etc.
 * all subscribe to this one feed (CORS-open) and show an on-screen notification.
 *
 * One announce per BROADCAST (continuity, plan-continuity-1217): a resumed part
 * is a repeat -- marked, not re-announced -- and the chat live-link dedupes on
 * the durable broadcast id resolved from the streams chain at announce time
 * (db.resolveStreamBroadcastId), so restarts lose nothing and simultaneous
 * independent slots never suppress each other.
 */
'use strict';

const clients = new Set();          // Set<http.ServerResponse>
const HEARTBEAT_MS = 25000;

// SSE subscribe handler (GET /api/live-events).
// A crawler's renderer held this open for 26 s a page, 1,683 times in nine days, instead of reading the page (2026-12-06, crawlers
// checked by their published addresses). 204 tells an EventSource to stop and not to come back (HTML standard).
function subscribe(req, res) {
    if (require('openvibe-shared/seo').isCrawler(req.headers && req.headers['user-agent'])) {
        res.writeHead(204, { 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-store' });
        res.end();
        return;
    }
    res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        'Connection': 'keep-alive',
        'Access-Control-Allow-Origin': '*',
        'X-Accel-Buffering': 'no',
    });
    res.write('retry: 10000\n\n');
    res.write(': connected\n\n');
    clients.add(res);
    const hb = setInterval(() => { try { res.write(': hb\n\n'); } catch { /* */ } }, HEARTBEAT_MS);
    const done = () => { clearInterval(hb); clients.delete(res); };
    req.on('close', done);
    req.on('error', done);
}

function broadcast(event, data) {
    const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const res of clients) {
        try { res.write(payload); } catch { clients.delete(res); }
    }
}

// Announce a go-live to every subscribed page.
//
// Repeats must NOT suppress the event itself: viewers already sitting on the
// channel page rely on this to swap a dead player back to the live feed the
// instant the streamer returns. So we always broadcast, and mark repeats with
// `repeat: true` — the client shows a toast only for non-repeats but always acts
// on the event. Repeat means "same durable broadcast" (a resumed part), derived
// from streams.broadcast_id -- never from process-local timing.
function announceGoLive(stream, streamer) {
    if (!stream || stream.id == null) return Promise.resolve();
    // Capture identity BEFORE any await (continuity): the durable broadcast id
    // is resolved from the DB chain and passed down explicitly -- no shared
    // mutable state consulted after an await, so a newer announcement can
    // never leak its broadcast key into this one.
    const snapshot = { ...stream };
    const streamerSnap = streamer ? { ...streamer } : streamer;
    return resolveAndAnnounce(snapshot, streamerSnap).catch((e) => {
        try { console.warn('[LiveEvents] announce failed:', e.message); } catch { /* */ }
    });
}

async function resolveAndAnnounce(stream, streamer) {
    const db = require('../db/database');
    let broadcastId;
    try { broadcastId = await db.resolveStreamBroadcastId(stream) || stream.id; } catch (e) {
        // Identity unresolved (a DB read failed): announcing as a fresh broadcast
        // would double-toast and double-post a resumed part — but emitting nothing
        // strands viewers on an ended player (app.js swaps the player on this
        // event). Emit a recovery event marked repeat (no toast, no chat line)
        // WITHOUT consuming the announcement claim, and return: the next
        // announceGoLive while this stream remains live retries the authoritative
        // resolution and claim cleanly.
        try { console.warn('[LiveEvents] broadcast identity unresolved, recovery-only announce:', e.message); } catch { /* */ }
        broadcast('stream-live', {
            repeat: true,
            broadcast_id: stream.id,
            username: (streamer && streamer.username) || stream.username || null,
            display_name: (streamer && streamer.display_name) || stream.display_name || null,
            avatar_url: (streamer && streamer.avatar_url) || stream.avatar_url || null,
            title: stream.title || null,
            stream_id: stream.id,
            slug: stream.managed_stream_slug || null,
            managed_id: stream.managed_stream_id || null,
            at: Date.now(),
        });
        return;
    }
    // Persisted announced-claim: an RTMP reconnect re-announces the SAME stream
    // row, where broadcastId === stream.id would look fresh. The claim makes
    // the second announce a repeat (no second toast, no second chat line).
    let alreadyAnnounced = !!stream.broadcast_announced_at;
    if (!alreadyAnnounced) {
        try {
            if (!(await db.claimBroadcastAnnounce(stream.id))) {
                // A lost claim is a repeat unless the lookup confirms there's no row
                // (minimal snapshots). A read failure doesn't undo the losing claim.
                alreadyAnnounced = true;
                alreadyAnnounced = !!(await db.getStreamById(stream.id));
            }
        } catch { /* preserve the claim result, or use id-only repeat if the claim threw */ }
    }
    const repeat = alreadyAnnounced || broadcastId !== stream.id;
    const now = Date.now();
    broadcast('stream-live', {
        repeat,
        broadcast_id: broadcastId,
        username: (streamer && streamer.username) || stream.username || null,
        display_name: (streamer && streamer.display_name) || stream.display_name || null,
        avatar_url: (streamer && streamer.avatar_url) || stream.avatar_url || null,
        title: stream.title || null,
        stream_id: stream.id,
        slug: stream.managed_stream_slug || null,
        managed_id: stream.managed_stream_id || null,
        at: now,
    });
    console.log(`[LiveEvents] Announced go-live: ${(streamer && streamer.username) || stream.username} (${clients.size} subscribers)`);
    if (!repeat) await postLiveLink(stream, streamer, broadcastId);
}

/**
 * The channel's own chat says where to watch, the moment a stream goes live: openvibe.live/@name, plain and easy to copy
 * (the owner, 2026-10-28: "maybe it says it in chat… their live URL… not the slug… easier to copy paste"). Not on a
 * resumed part (the repeat above), and once per broadcast (Chat keeps the key). Global chat hears the same line a
 * minute later, when the stream is still live and not 18+ (live-global.js).
 */
async function postLiveLink(stream, streamer, broadcastId) {
    const username = (streamer && streamer.username) || stream.username;
    const channelUserId = stream.user_id || (streamer && streamer.id);
    if (!username || !channelUserId || !stream.id) return;
    // The STREAMER's subject rides in the metadata (02:37): the line is posted by
    // OpenVibe.Live, so readers must never take identity from the sender.
    let streamerSubject = [streamer && streamer.subject_id, stream.subject_id].find((v) => typeof v === 'string' && /^usr_[0-9A-HJKMNP-TV-Z]{26}$/.test(v)) || null;
    if (!streamerSubject) {
        try { const ident = await require('../db/database').getChannelIdentity(channelUserId); if (ident && /^usr_[0-9A-HJKMNP-TV-Z]{26}$/.test(String(ident.subject_id || ''))) streamerSubject = ident.subject_id; } catch { /* legacy fold by username */ }
    }
    let base = 'https://openvibe.live';
    try { base = String(require('../config').baseUrl || base).replace(/\/$/, ''); } catch { /* the public address */ }
    const url = `${base}/@${encodeURIComponent(username)}`;
    const name = (streamer && streamer.display_name) || stream.display_name || username;
    try {
        const delivery = require('../chat/chat-delivery');
        delivery.after(delivery.message({
            stream_id: stream.id, channel_user_id: channelUserId, user_id: null, username: 'OpenVibe.Live',
            message: `\u{1F534} ${name} is live. Share the stream: ${url}`.slice(0, 480), message_type: 'system',
            // 12-16: the streamer's name, title and first frame, for the card (the poster is OpenVibe.Live).
            // The dedupe key is per broadcast WINDOW (channel + window start): a resumed part in a new slot
            // posts under the same key, so chat keeps one live line per broadcast (continuity).
            metadata: { kind: 'live_link', url, name, username, streamer_subject: streamerSubject, thumb: `${base}/api/thumbnails/first-${Number(stream.id)}.jpg`, ...(stream.title ? { title: String(stream.title).replace(/\s+/g, ' ').trim().slice(0, 140) } : {}) }, key: `live:link:${channelUserId}:${broadcastId || stream.id}`,
        }), () => {});
    } catch (e) { console.warn('[LiveEvents] live link line failed:', e.message); }
    // Live's global chat hears it too, a minute later if the stream is still live (plan §H.14; live-global.js).
    try { require('./live-global').schedule(stream.id); } catch (e) { console.warn('[LiveEvents] global go-live line:', e.message); }
}

/** End every open SSE stream. Without this, server.close() never called back on shutdown. */
function closeAll() {
    for (const res of clients) { try { res.end(); } catch { /* */ } }
    clients.clear();
}

module.exports = { subscribe, broadcast, announceGoLive, postLiveLink, closeAll, clientCount: () => clients.size };
