'use strict';
/**
 * OpenRestream's recordings → the Live stream they belong to (12-05).
 *
 * OpenRestream records a robot's or a WHIP encoder's session into Media itself (its RTP egress into Media's rtp
 * ingest). It asks Media for the VOD before Live has mirrored the session into a stream row, so the VOD carried no
 * stream_id: Live found no replay for the stream ("Not recorded" on a 2:22 robot stream whose recording was fine),
 * and the Clip button, auto-clips and live previews found no recording while it was live. Here Live
 *   - files the VOD under its stream (Media PUT /vods/:id { stream_id }: the app only, once), and
 *   - while the stream is live, adopts it as the stream's active recording (recorder.adoptExternal).
 * When: on the mirror's 30 s reconcile of a live session (as soon as OpenRestream names the VOD), when the session
 * ends, and once after boot for the sessions of the last 30 days (the ones recorded before this existed).
 */
const db = require('../db/database');
const client = require('./openre-client');
const media = require('../media-client');

const BACKFILL_DAYS = 30;
// session id → { vodId, filed } for the VOD last tried (filed false: Media refused it for good, e.g. it is filed under
// another stream). A new VOD for the session (OpenRestream retried the recording) is tried afresh. Bounded.
const done = new Map();
const remember = (sessionId, vodId, filed) => {
    done.set(sessionId, { vodId, filed });
    if (done.size > 2000) done.delete(done.keys().next().value);
};

/** The Media VOD OpenRestream recorded the session into, when it is in Live's own Media app. */
function vodOf(session) {
    const rec = session && session.recording;
    const m = rec && rec.media;
    if (!m || !m.vod_id) return null;
    if (m.app && String(m.app) !== String(media.MEDIA_APP_ID)) return null;
    return { vodId: String(m.vod_id), state: String(rec.state || '') };
}

/**
 * Link one mirrored session ({ session_id, stream_id }) to its recording. `session` is OpenRestream's answer when the
 * caller already has it (the reconcile does). Never rejects; answers the VOD id it filed, or null.
 */
async function linkSession(row, session = undefined) {
    const sessionId = row && row.session_id;
    const streamId = Number(row && row.stream_id);
    if (!sessionId || !streamId) return null;
    let s = session;
    if (s === undefined) {
        try { s = await client.getSession(sessionId); } catch { return null; }
    }
    const found = vodOf(s);
    if (!found) return null;
    // A recording exists for the session: the mirrored stream had media (streams.media_seen_at, migration 0058).
    void require('../streaming/first-media').note(streamId);
    const last = done.get(sessionId);
    if (last && last.vodId === found.vodId && !last.filed) return null;
    if (!last || last.vodId !== found.vodId) {
        try {
            await media.updateVod(found.vodId, { stream_id: streamId });
            remember(sessionId, found.vodId, true);
            console.log(`[OpenRe.Stream] recording ${found.vodId} of session ${sessionId} filed under stream ${streamId}`);
        } catch (err) {
            // Filed under another stream, or gone: never retried. Anything else (Media down): the next pass tries again.
            if (err && (err.status === 409 || err.status === 404)) { remember(sessionId, found.vodId, false); return null; }
            console.warn(`[OpenRe.Stream] recording ${found.vodId} not filed under stream ${streamId}:`, err && err.message);
            return null;
        }
    }
    if (found.state === 'recording' && s && (s.state === 'live' || s.state === 'starting')) {
        const live = await db.getStreamById(streamId).catch(() => null);
        if (live && live.is_live) {
            const at = Date.parse(s.live_at || '') || Date.now();
            require('../streaming/recorder').adoptExternal(streamId, { vodId: found.vodId, source: 'OpenRe.Stream', startedAtMs: at });
        }
    }
    return found.vodId;
}

/** Once after boot: the mirrored sessions of the last 30 days whose recording may not be filed yet. */
async function backfill({ days = BACKFILL_DAYS } = {}) {
    if (!client.enabled()) return 0;
    let rows = [];
    try {
        rows = await db.all(`SELECT session_id, stream_id FROM openre_sessions WHERE stream_id IS NOT NULL
            AND updated_at > datetime('now', '-${Math.max(1, Math.floor(days))} days') ORDER BY updated_at DESC LIMIT 2000`);
    } catch { return 0; }
    let n = 0;
    for (const r of rows) {
        if (done.has(r.session_id)) continue;
        if (await linkSession(r)) n++;
    }
    if (n) console.log(`[OpenRe.Stream] filed ${n} earlier recording(s) under their streams`);
    return n;
}

function _reset() { done.clear(); }

module.exports = { linkSession, backfill, vodOf, _reset };
