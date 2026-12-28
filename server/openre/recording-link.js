'use strict';
/**
 * OpenRestream's recordings → the Live stream they belong to (12-05).
 *
 * OpenRestream records a robot's or a WHIP encoder's session into Media itself (its RTP egress into Media's rtp
 * ingest). It asks Media for the VOD before Live has mirrored the session into a stream row, so the VOD carried no
 * stream_id: Live found no replay for the stream ("Not recorded" on a 2:22 robot stream whose recording was fine),
 * and the Clip button, auto-clips and live previews found no recording while it was live. Here Live
 *   - files the VOD under its stream (Media PUT /vods/:id { stream_id }: the app only, once), and
 *   - while the stream is live, adopts it as the stream's active recording (recorder.adoptExternal),
 *   - when OpenRestream has finished and Media confirms a playable VOD, notes one complete history part from
 *     the session's start and end, even if it ended before a live reconcile could see it.
 * When: on the mirror's 30 s reconcile of a live session (as soon as OpenRestream names the VOD), when the session
 * ends, for a quarter of an hour after an end (the ended event can beat OpenRestream's own recording row), and once
 * after boot for the sessions of the last 30 days (the ones recorded before this existed).
 */
const db = require('../db/database');
const client = require('./openre-client');
const media = require('../media-client');

const BACKFILL_DAYS = 30;
// Per-session progress: attaching the Media file is not the receipt for durable, playable history.
const done = new Map();
function progress(sessionId, vodId) {
    let state = done.get(sessionId);
    if (!state || state.vodId !== vodId) {
        state = { vodId, filed: false, complete: false, conflict: false };
        done.set(sessionId, state);
        if (done.size > 2000) done.delete(done.keys().next().value);
    }
    return state;
}

/** The Media VOD OpenRestream recorded the session into, when it is in Live's own Media app. */
function vodOf(session) {
    const rec = session && session.recording;
    const m = rec && rec.media;
    if (!m || !m.vod_id) return null;
    if (m.app && String(m.app) !== String(media.MEDIA_APP_ID)) return null;
    return { vodId: String(m.vod_id), state: String(rec.state || ''), mode: String(rec.mode || '') };
}

// Check the actual Media file: OpenRestream's finalized state means its stop/finalize call succeeded,
// not that Media has finished processing. Write complete start/end together.
async function noteEndedPart(streamId, found, session) {
    const history = require('../streaming/stream-history');
    const startMs = history.epochMs(session.live_at);
    const seconds = Number(session.duration_seconds);
    const endMs = history.epochMs(session.ended_at)
        ?? (startMs != null && Number.isFinite(seconds) && seconds > 0 ? startMs + seconds * 1000 : null);
    if (startMs == null || endMs == null || endMs <= startMs) return false;
    const vod = await media.getVod(found.vodId).catch(() => null);
    if (!vod || String(vod.id) !== found.vodId || Number(vod.stream_id) !== streamId || vod.status !== 'ready' || vod.readiness?.playable !== true || vod.clips_only) return false;
    return await history.partRecorded(streamId, { vodId: found.vodId, startMs, endMs, why: 'recorded by OpenRe.Stream' });
}

// Whether the stream's history already has this VOD as a closed part. A failed read is "not known": the link goes on.
async function closedPart(streamId, vodId) {
    try {
        return Boolean(await db.get(`SELECT 1 FROM stream_history WHERE stream_id = ? AND kind = 'part' AND vod_id = CAST(? AS bigint)
            AND end_sec IS NOT NULL LIMIT 1`, [streamId, vodId]));
    } catch { return false; }
}

/**
 * Link one mirrored session ({ session_id, stream_id }) to its recording. The same session can be seen
 * by the end webhook, the reconcile and boot backfill together. Share work within this process, and
 * leave history writes idempotent in the database for other processes or restarts.
 */
const linking = new Map();
async function linkSession(row, session = undefined) {
    const sessionId = row?.session_id;
    const streamId = Number(row?.stream_id);
    if (!sessionId || !streamId) return null;
    if (linking.has(sessionId)) return await linking.get(sessionId);
    const task = linkOne(sessionId, streamId, session).catch((err) => {
        console.warn(`[OpenRe.Stream] recording link for session ${sessionId}:`, err.message);
        return null;
    });
    linking.set(sessionId, task);
    try { return await task; } finally { linking.delete(sessionId); }
}

async function linkOne(sessionId, streamId, session) {
    const s = session === undefined ? await client.getSession(sessionId) : session;
    const rec = s?.recording;
    if (!rec) return null;   // a fast end can precede OpenRestream's recording row
    const found = vodOf(s);
    const state = progress(sessionId, found?.vodId || null);
    if (state.conflict) return null;
    if (rec.state === 'cancelled' || rec.state === 'failed' || (rec.state === 'finalized' && rec.mode === 'clips')) {
        state.complete = true;
        return null;
    }
    if (!found || !['vod', 'clips'].includes(found.mode) || !['recording', 'finalized'].includes(found.state)) return null;
    const liveSession = s.state === 'live' || s.state === 'starting';
    if (liveSession ? found.state !== 'recording' : !['ended', 'failed'].includes(s.state) || found.state !== 'finalized') return null;
    // An ended session whose part is already closed (by this process before a restart, or by another) is done: Media is
    // not asked to file it again (each PUT empties Media's shared read cache) nor read again. A part is closed only once
    // Media answered the VOD filed under this stream (noteEndedPart), so it is filed too.
    if (!liveSession && !state.complete && await closedPart(streamId, found.vodId)) {
        state.filed = true;
        state.complete = true;
        return found.vodId;
    }
    if (!state.filed) {
        try {
            await media.updateVod(found.vodId, { stream_id: streamId });
            state.filed = true;
            console.log(`[OpenRe.Stream] recording ${found.vodId} of session ${sessionId} filed under stream ${streamId}`);
        } catch (err) {
            // A conflict is authoritative for this VOD. A 404 can still be a file in flight; let the bounded sweep retry.
            if (err?.status === 409) state.conflict = true;
            throw err;
        }
    }
    // Keep main's first-media evidence, but never treat a requested/empty file as proof.
    void require('../streaming/first-media').note(streamId);
    if (liveSession) {
        const live = await db.getStreamById(streamId).catch(() => null);
        if (live?.is_live) {
            const history = require('../streaming/stream-history');
            const at = history.epochMs(s.live_at) ?? history.epochMs(live.started_at) ?? Date.now();
            require('../streaming/recorder').adoptExternal(streamId, {
                vodId: found.vodId, source: 'OpenRe.Stream', startedAtMs: at, protocol: s.protocol || live.protocol, mode: found.mode,
            });
        }
    } else if (!state.complete && await noteEndedPart(streamId, found, s)) {
        state.complete = true;
        console.log(`[OpenRe.Stream] recording ${found.vodId} of ended session ${sessionId} is stream ${streamId}'s part`);
    }
    return found.vodId;
}

const linked = (sessionId) => Boolean(done.get(sessionId)?.complete);

/** Once after boot: the mirrored sessions of the last 30 days whose recording may not be filed yet. */
async function backfill({ days = BACKFILL_DAYS } = {}) {
    if (!client.enabled()) return 0;
    let rows = [];
    try {
        // A stream with a closed part is linked already: Live never records a stream OpenRestream owns, so that part is
        // the session's recording (one session per mirrored stream). A restart asks only about the rest.
        rows = await db.all(`SELECT o.session_id, o.stream_id FROM openre_sessions o WHERE o.stream_id IS NOT NULL
            AND o.updated_at > datetime('now', '-${Math.max(1, Math.floor(days))} days')
            AND NOT EXISTS (SELECT 1 FROM stream_history h WHERE h.stream_id = o.stream_id AND h.kind = 'part' AND h.end_sec IS NOT NULL)
            ORDER BY o.updated_at DESC LIMIT 2000`);
    } catch { return 0; }
    let n = 0;
    for (const r of rows) {
        if (linked(r.session_id)) continue;
        if (await linkSession(r)) n++;
    }
    if (n) console.log(`[OpenRe.Stream] filed ${n} earlier recording(s) under their streams`);
    return n;
}

function _reset() { done.clear(); }

module.exports = { linkSession, backfill, vodOf, linked, _reset };
