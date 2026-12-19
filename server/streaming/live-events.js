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
    let broadcastId = stream.id;
    try { broadcastId = await db.resolveStreamBroadcastId(stream) || stream.id; } catch { /* this stream stands alone */ }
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
    else if (broadcastId !== stream.id) await postResumeCard(stream, streamer, broadcastId, db);
}

function stampMs(v) {
    if (!v) return NaN;
    const s = String(v);
    return new Date(/^\d{4}-\d{2}-\d{2} /.test(s) ? `${s.replace(' ', 'T')}Z` : s).getTime();
}

/**
 * A resumed part (a new stream row that joined an earlier broadcast) gets the quiet,
 * durable, grouped/hideable card the studio already uses after a drop: "Back after N s".
 * It is not a new go-live announcement and carries no follower alert. The claim sets
 * broadcast_resume_pending atomically; the card is retried with the same Chat idempotency
 * key until Chat acknowledges the persisted stream-event id, and only then is the row
 * marked sent. A transient lookup or delivery failure leaves the pending marker for the
 * next announce or retry job (including after a restart).
 */
function resumeCardFrame(name, startMs, gap_s) {
    const clean = String(name || '').replace(/[\u0000-\u001f\u007f<>]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80);
    return {
        type: 'stream-event', kind: 'reconnect', gap_s,
        timestamp: new Date(startMs).toISOString(),
        ...(clean ? { name: clean } : {}),
    };
}
const resumeKey = (broadcastId, streamId) => `live:resume:${broadcastId}:${streamId}`;
const RESUME_ROW_SQL = `SELECT s.id, s.user_id, s.broadcast_id, s.started_at, s.created_at,
        s.broadcast_resume_pending, s.broadcast_resume_sent_at, s.broadcast_resume_key, s.broadcast_resume_payload,
        s.broadcast_resume_attempts, s.broadcast_resume_next_at,
        u.username AS owner_username, u.display_name AS owner_display_name
    FROM streams s LEFT JOIN users u ON u.id = s.user_id WHERE s.id = ?`;

/** Retryable failure: bump attempts and back off so 50 failing cards never monopolize the batch. */
async function deferResumeCard(db, row) {
    const id = Number(row && row.id);
    if (!Number.isSafeInteger(id) || id <= 0) return;
    const attempts = Number(row.broadcast_resume_attempts || 0) + 1;
    const delayMs = Math.min(3600_000, 30_000 * 2 ** Math.min(7, attempts - 1));
    try { await db.deferBroadcastResumeCard(id, attempts, new Date(Date.now() + delayMs).toISOString()); } catch { /* next sweep */ }
}

async function postResumeCard(stream, streamer, broadcastIdArg, dbArg) {
    const db = dbArg || require('../db/database');
    try {
        const id = Number(stream && stream.id);
        if (!Number.isSafeInteger(id) || id <= 0) return null;
        let row = await db.get(RESUME_ROW_SQL, [id]);
        if (!row) return null;
        // Pending is set by the announcement claim only for a resumed row; an already-sent or
        // non-resumed row is a no-op (re-announces and retries keep the same key, never a new card).
        if (!Number(row.broadcast_resume_pending) || row.broadcast_resume_sent_at) return null;
        let key = row.broadcast_resume_key || null;
        let frame = null;
        if (row.broadcast_resume_payload) {
            // The authoritative key and payload were persisted before the first send: a rename or
            // changed predecessor while an ack was lost must not rebuild a different body under the key.
            try { frame = JSON.parse(row.broadcast_resume_payload); } catch { frame = null; }
            if (!frame || typeof frame !== 'object' || Array.isArray(frame) || !key) {
                await db.clearBroadcastResumePending(id).catch(() => {});
                return null;
            }
        } else {
            const broadcastId = broadcastIdArg != null ? broadcastIdArg : row.broadcast_id;
            if (broadcastId == null || Number(broadcastId) === id) {
                await db.clearBroadcastResumePending(id).catch(() => {});
                return null;
            }
            let prev = null;
            try {
                prev = await db.get(`SELECT id, ended_at FROM streams
                    WHERE user_id = ? AND id < ? AND ended_at IS NOT NULL
                      AND (broadcast_id = ? OR id = ?)
                    ORDER BY id DESC LIMIT 1`, [row.user_id, id, broadcastId, broadcastId]);
            } catch { await deferResumeCard(db, row); return null; }   // transient lookup failure: retry with backoff
            if (!prev || !prev.ended_at) {
                await db.clearBroadcastResumePending(id).catch(() => {});
                return null;
            }
            const endMs = stampMs(prev.ended_at);
            const startMs = stampMs(row.started_at || row.created_at);
            if (!Number.isFinite(endMs) || !Number.isFinite(startMs)) {
                await db.clearBroadcastResumePending(id).catch(() => {});
                return null;
            }
            const gapMs = startMs - endMs;
            if (gapMs < -1000 || gapMs > 86400000) {
                await db.clearBroadcastResumePending(id).catch(() => {});
                return null;
            }
            const gap_s = Math.min(86400, Math.max(1, Math.round(gapMs / 1000)));
            const rawName = (streamer && (streamer.display_name || streamer.username))
                || row.owner_display_name || row.owner_username || '';
            frame = resumeCardFrame(rawName, startMs, gap_s);
            key = resumeKey(broadcastId, id);
            try { await db.saveBroadcastResumeCard(id, key, JSON.stringify(frame)); }
            catch { await deferResumeCard(db, row); return null; }
            let savedRow = null;
            try { savedRow = await db.get(RESUME_ROW_SQL, [id]); } catch { await deferResumeCard(db, row); return null; }
            if (!savedRow || !Number(savedRow.broadcast_resume_pending) || savedRow.broadcast_resume_sent_at) return null;
            if (!savedRow.broadcast_resume_payload || !savedRow.broadcast_resume_key) {
                await deferResumeCard(db, savedRow || row);
                return null;
            }
            try { frame = JSON.parse(savedRow.broadcast_resume_payload); key = savedRow.broadcast_resume_key; }
            catch { frame = null; }
            if (!frame || typeof frame !== 'object' || Array.isArray(frame) || !key) {
                await db.clearBroadcastResumePending(id).catch(() => {});
                return null;
            }
            row = savedRow;
        }
        const delivery = require('../chat/chat-delivery');
        if (!delivery || typeof delivery.event !== 'function') { await deferResumeCard(db, row); return null; }
        let result = null;
        try { result = await delivery.event({ kind: 'stream', id }, frame, { key, outcome: true, once: true }); }
        catch { await deferResumeCard(db, row); return null; }   // transient delivery failure: retry the same key
        // Ack means Chat persisted the stream-event and returned its id (the ingress answer is
        // { ok: true, id, event }); a refusal or an unavailable Chat leaves the marker pending.
        const data = result && result.data && typeof result.data === 'object' && result.ok !== false ? result.data : result;
        const acked = Boolean(result && result.ok !== false && data && data.ok !== false && data.id != null);
        if (acked) {
            await db.markBroadcastResumeSent(id).catch(() => {});
            return frame;
        }
        const status = Number(result && result.status);
        // 404 from Chat is a transient cache miss for a stream Live just created, never a terminal refusal.
        const terminal = Boolean(result && (result.terminal === true
            || (Number.isFinite(status) && status >= 400 && status < 500 && ![404, 408, 425, 429].includes(status))));
        if (terminal) { await db.refuseBroadcastResumeCard(id).catch(() => {}); return null; }
        await deferResumeCard(db, row);
        return null;
    } catch (e) {
        try { console.warn('[LiveEvents] resume card failed:', e.message); } catch { /* */ }
        return null;
    }
}

/** Retry pending resume cards in a bounded page, each with its stable key; returns how many Chat acknowledged. */
async function retryPendingResumeCards({ limit = 50 } = {}) {
    const db = require('../db/database');
    let ids = [];
    try { ids = await db.pendingBroadcastResumeIds(limit, new Date().toISOString()); } catch { return 0; }
    let sent = 0;
    for (const id of ids) {
        try { if (await postResumeCard({ id }, null, null, db)) sent++; } catch { /* next row */ }
    }
    return sent;
}

let started = false;
/** Start the bounded pending-card retry job (normal boot only; never in restore drill mode). */
function start() {
    if (started || require('../drill').enabled) return;
    started = true;
    require('../utils/jobs').every('broadcast-resume-cards', 30_000, () => retryPendingResumeCards(), { initialDelayMs: 15_000, jitterMs: 5_000 });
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

module.exports = { subscribe, broadcast, announceGoLive, postLiveLink, postResumeCard, retryPendingResumeCards, start, closeAll, clientCount: () => clients.size };
