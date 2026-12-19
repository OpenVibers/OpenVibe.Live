/**
 * live-events.js — a tiny Server-Sent-Events hub that pushes "a streamer went
 * live" events to any page (on any OpenVibe site) that loads /live-notify.js. This is
 * the cross-site traffic driver: openvibe.live, openvibe.tools, openvibe.games, etc.
 * all subscribe to this one feed (CORS-open) and show an on-screen notification.
 *
 * One announce per BROADCAST WINDOW (continuity, plan-continuity-1217): a resumed
 * part in a new slot within the 30-minute grace is the same broadcast -- repeats
 * are marked, not re-announced, and the chat live-link dedupes on the window key.
 * A deliberate end clears the window (announceEnded), so the next deliberate
 * go-live announces fresh however soon it comes.
 */
'use strict';

const clients = new Set();          // Set<http.ServerResponse>
const lastAnnounced = new Map();    // userKey -> last non-repeat announce timestamp(ms)
const broadcastWindow = new Map();  // userKey -> window start timestamp(ms)
const HEARTBEAT_MS = 25000;
const ONE_HOUR_MS = 3600 * 1000;
const GRACE_MS = 30 * 60 * 1000;    // the continuity grace: resumes inside it are one broadcast

function userKeyOf(stream, streamer) {
    const id = (stream && stream.user_id) || (streamer && streamer.id) || null;
    return id != null ? `u${id}` : `s${stream && stream.id}`;
}
function windowStartFor(userKey, now) {
    let start = broadcastWindow.get(userKey);
    if (start == null || now - start >= GRACE_MS) { start = now; broadcastWindow.set(userKey, start); }
    return start;
}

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
// The once-per-slot-per-hour rate limit exists so a flappy stream can't spam the
// on-screen toast. It must NOT suppress the event itself: viewers already sitting
// on the channel page rely on this to swap a dead player back to the live feed the
// instant the streamer returns, and a streamer bouncing offline→online is by
// definition inside the hour window. So we always broadcast, and mark repeats with
// `repeat: true` — the client shows a toast only for non-repeats but always acts on
// the event.
function announceGoLive(stream, streamer) {
    if (!stream) return;
    const userKey = userKeyOf(stream, streamer);
    const now = Date.now();
    const repeat = now - (lastAnnounced.get(userKey) || 0) < GRACE_MS;
    if (!repeat) { lastAnnounced.set(userKey, now); broadcastWindow.set(userKey, now); }
    // occasional cleanup so the Maps can't grow unbounded
    if (lastAnnounced.size > 500) {
        for (const [k, t] of lastAnnounced) if (now - t > ONE_HOUR_MS) lastAnnounced.delete(k);
        for (const [k, t] of broadcastWindow) if (now - t > ONE_HOUR_MS) broadcastWindow.delete(k);
    }
    try {
        broadcast('stream-live', {
            repeat,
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
    } catch (e) { console.warn('[LiveEvents] announce failed:', e.message); }
    if (!repeat) postLiveLink(stream, streamer);
}

/** A deliberate end closes the broadcast window: the next go-live is a new
 *  broadcast and announces fresh, however soon it comes (continuity). */
function announceEnded(stream) {
    if (!stream) return;
    const userKey = userKeyOf(stream, null);
    lastAnnounced.delete(userKey);
    broadcastWindow.delete(userKey);
}

/**
 * The channel's own chat says where to watch, the moment a stream goes live: openvibe.live/@name, plain and easy to copy
 * (the owner, 2026-10-28: "maybe it says it in chat… their live URL… not the slug… easier to copy paste"). Not on a
 * quick reconnect within the hour (the repeat above), and once per stream (Chat keeps the key). Global chat hears the same line a
 * minute later, when the stream is still live and not 18+ (live-global.js).
 */
async function postLiveLink(stream, streamer) {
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
            metadata: { kind: 'live_link', url, name, username, streamer_subject: streamerSubject, thumb: `${base}/api/thumbnails/first-${Number(stream.id)}.jpg`, ...(stream.title ? { title: String(stream.title).replace(/\s+/g, ' ').trim().slice(0, 140) } : {}) }, key: `live:link:${channelUserId}:${windowStartFor(userKeyOf(stream, streamer), Date.now())}`,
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

module.exports = { subscribe, broadcast, announceGoLive, announceEnded, postLiveLink, closeAll, clientCount: () => clients.size };
