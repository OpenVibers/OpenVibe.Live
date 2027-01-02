'use strict';
/**
 * Always on, Live's side (LIVE_RERUNS, off by default). OpenRestream plays a channel's recordings again while nobody is
 * live (its OPENRE_ALWAYS_ON) and says `rerun: true` in every openre.session.* event and answer. Here a rerun is never
 * a live stream: it gets no `streams` row, so it sends no went-live mail, push or post, earns no XP, makes no Rundown,
 * is counted as live nowhere and never stands in "live now" above real streams.
 *
 *   off   a rerun's started event is taken and nothing is written.
 *   on    it is kept as an openre_sessions row in state 'rerun' (no stream_id). Its ended or failed event closes it
 *         through the mirror's usual end path (mirror.js apply, which has nothing to end for a row without a stream);
 *         reconcile asks OpenRestream about the open ones every 30 s; the channel answer carries `rerun` while one
 *         plays and the streamer is not live on any slot, the channel page plays it (rerun-player.js), and the stream
 *         list names the channels on a loop apart from live streams (onALoop).
 */
const db = require('../db/database');
const client = require('./openre-client');

// A rerun OpenRestream has not confirmed for this long is not shown (reconcile confirms every 30 s).
const FRESH_MIN = 3;
const BATCH = 100;

const LOOP_ROW = 12;

const on = () => process.env.LIVE_RERUNS === '1';
// Whether a rerun may be shown or played at all: the switch, and OpenRestream configured (every reader asks this one).
const shown = () => on() && client.enabled();
const isRerun = (payload) => Boolean(payload && payload.rerun === true);
const iso = (v) => { const d = v == null ? null : new Date(v); return d && !Number.isNaN(d.getTime()) ? d.toISOString() : null; };

/** A started event that says rerun: true (inside the inbox transaction). Never a `streams` row, never an announcement. */
async function started({ sessionId, revision, slotId, payload }) {
    if (!on()) return { outcome: 'rerun_off' };
    // Any slot, whoever takes its stream in: a slot Live takes in (ingest_authority 'live') gets its stream there made by
    // the Always on card (always-on.js), and a rerun is the one session of such a slot Live shows (a real one is ignored).
    const slot = slotId == null ? null : await db.get('SELECT id, user_id FROM managed_streams WHERE id = ?', [slotId]);
    if (!slot || !payload.mirror_to_live) return { outcome: 'not_mirrored' };
    const user = await db.getUserById(slot.user_id);
    if (!user || user.is_banned) return { outcome: 'not_mirrored' };
    const saved = await db.run(`INSERT INTO openre_sessions (session_id, managed_stream_id, stream_id, state, revision, started_at, confirmed_at, updated_at)
        VALUES (?, ?, NULL, 'rerun', ?, ?, ov_now(), ov_now())
        ON CONFLICT(session_id) DO UPDATE SET state = 'rerun', revision = excluded.revision, started_at = excluded.started_at,
            confirmed_at = ov_now(), updated_at = ov_now()
        WHERE openre_sessions.revision < excluded.revision AND openre_sessions.stream_id IS NULL
        RETURNING session_id`, [sessionId, slot.id, revision, iso(payload.started_at)]);
    if (!saved || (!saved.changes && !saved.lastInsertRowid)) return { outcome: 'stale' };
    console.log(`[OpenRestream] session ${sessionId} is a rerun of slot ${slot.id}: not live, nobody told`);
    return { outcome: 'rerun' };
}

// What OpenRestream's answer about a rerun says that Live shows (filled by reconcile, asked every 30 s; one process):
// the day the recording that plays was made, and its picture. Never a network call on a page's request.
const told = new Map();
const httpsUrl = (v) => (typeof v === 'string' && /^https:\/\/[^\s"'<>]+$/.test(v) && v.length <= 2000 ? v : null);
function remember(sessionId, s) {
    const mi = (s && s.media_info) || {};
    told.set(sessionId, { recorded_at: iso(s.recorded_at ?? mi.recorded_at), thumbnail_url: httpsUrl(s.thumbnail_url || mi.thumbnail_url) });
    if (told.size > 2000) told.delete(told.keys().next().value);
}
const toldOf = (sessionId) => told.get(sessionId) || { recorded_at: null, thumbnail_url: null };

// A rerun Live may show: confirmed lately, on a listed slot of a channel in good standing, while the streamer is not
// live anywhere (a real stream always wins, also before OpenRestream's end of the rerun arrives). Any slot: one Live takes
// in itself too, whose real streams OpenRestream never sees; a Live stream in its resume grace (the broadcaster's or
// the encoder's short gap) is still is_live, so no rerun shows in the gap either.
const SHOWN = `o.state = 'rerun' AND o.stream_id IS NULL
          AND NOT ${db.hiddenSlotSql('ms')} AND u.is_banned = 0 AND u.deleted_at IS NULL
          AND o.confirmed_at > datetime('now', '-${FRESH_MIN} minutes')
          AND NOT EXISTS (SELECT 1 FROM streams s WHERE s.user_id = ms.user_id AND s.is_live = 1 AND s.ended_at IS NULL)`;

/** The rerun that plays on the channel now, with its OpenRestream session (for Live's own use only), or null. */
async function playingFor(userId) {
    if (!shown()) return null;
    return await db.get(`SELECT o.session_id, o.managed_stream_id, o.started_at FROM openre_sessions o
        JOIN managed_streams ms ON ms.id = o.managed_stream_id
        JOIN users u ON u.id = ms.user_id
        WHERE ${SHOWN} AND ms.user_id = ?
        ORDER BY o.started_at DESC LIMIT 1`, [userId]).catch(() => null) || null;
}

/** Whether this rerun may still be played to a viewer (the player route asks every few seconds); null: not known now. */
async function stillShown(sessionId) {
    if (!shown()) return false;
    try {
        return Boolean(await db.get(`SELECT 1 FROM openre_sessions o JOIN managed_streams ms ON ms.id = o.managed_stream_id
            JOIN users u ON u.id = ms.user_id WHERE ${SHOWN} AND o.session_id = ?`, [sessionId]));
    } catch { return null; }
}

const viewersOf = (sessionId) => require('./rerun-player').viewers(sessionId);

/**
 * What plays on the channel now, or null (the channel answer). Its viewers are the rerun's own, never the stream's:
 * a rerun is counted as live nowhere. It names no OpenRestream session.
 */
async function forChannel(userId) {
    const row = await playingFor(userId);
    if (!row) return null;
    return { rerun: true, managed_stream_id: Number(row.managed_stream_id), started_at: row.started_at || null,
        recorded_at: toldOf(row.session_id).recorded_at, viewers: viewersOf(row.session_id) };
}

/**
 * The channels on a loop now (the stream list's `on_a_loop`, the home page's row below real streams), newest first.
 * Never a stream and never LIVE: each names its channel, the rerun's start, the recording's day and its own viewers.
 * Slots marked 18+ are left out of this row.
 */
async function onALoop() {
    if (!shown()) return [];
    // One card a channel (its newest rerun), then the newest first, then the cap.
    const rows = await db.all(`SELECT * FROM (SELECT DISTINCT ON (u.id) o.session_id, o.started_at, ms.title, u.username, u.display_name, u.avatar_url
            FROM openre_sessions o JOIN managed_streams ms ON ms.id = o.managed_stream_id JOIN users u ON u.id = ms.user_id
            WHERE ${SHOWN} AND COALESCE(ms.is_nsfw, 0) = 0
            ORDER BY u.id, o.started_at DESC) one
        ORDER BY one.started_at DESC, one.username LIMIT ${LOOP_ROW}`).catch(() => []);
    return rows.map((r) => {
        const t = toldOf(r.session_id);
        return { rerun: true, username: r.username, display_name: r.display_name || r.username, avatar_url: r.avatar_url || null,
            title: r.title || null, started_at: r.started_at || null, recorded_at: t.recorded_at, thumbnail_url: t.thumbnail_url,
            viewers: viewersOf(r.session_id) };
    });
}

/** The reruns open now, for the operator (GET /api/admin/openre/status): counted apart from live sessions. */
async function list() {
    if (!on()) return [];
    const rows = await db.all(`SELECT session_id, managed_stream_id, started_at, confirmed_at FROM openre_sessions
        WHERE state = 'rerun' ORDER BY started_at LIMIT ${BATCH}`).catch(() => []);
    return rows.map((r) => ({ ...r, recorded_at: toldOf(r.session_id).recorded_at, viewers: viewersOf(r.session_id) }));
}

/** The operator's part of GET /api/admin/openre/status: the reruns and their viewers, apart from live ones. */
async function status() {
    const reruns = await list();
    return { reruns, rerun_viewers: reruns.reduce((n, r) => n + r.viewers, 0) };
}

/**
 * Every 30 s with the mirror's reconcile: an open rerun OpenRestream still plays is confirmed; one it ended, failed or
 * does not know is closed, so a lost end event never leaves a rerun on a channel. An outage changes nothing (it fades
 * from the channel after FRESH_MIN).
 */
async function reconcile() {
    if (!on() || !client.enabled()) return 0;
    const rows = await db.all(`SELECT session_id, revision FROM openre_sessions WHERE state = 'rerun'
        ORDER BY confirmed_at LIMIT ${BATCH}`);
    let closed = 0;
    for (const r of rows) {
        let s = null;
        try { s = await client.getSession(r.session_id); } catch (err) { if (err.status !== 404) continue; }
        if (s && s.id !== r.session_id) continue;
        // The streamer took this session over (rerun: false) and its started event is still on the way: no longer a
        // rerun to confirm or to play under a Rerun chip; that event makes it their stream (or it fades after FRESH_MIN).
        if (s && s.rerun === false) continue;
        if (s && (s.state === 'live' || s.state === 'starting')) {
            // An answer that comes after the rerun's end event (or a newer revision) changes nothing.
            remember(r.session_id, s);
            await db.run("UPDATE openre_sessions SET confirmed_at = ov_now() WHERE session_id = ? AND state = 'rerun' AND revision = ?", [r.session_id, r.revision]);
            continue;
        }
        const revision = Math.max(Number(r.revision) || 0, Number(s && s.revision) || 0);
        const done = await db.run(`UPDATE openre_sessions SET state = ?, revision = ?, ended_at = ?, updated_at = ov_now()
            WHERE session_id = ? AND state = 'rerun' AND revision = ?`,
        [s && s.state === 'failed' ? 'failed' : 'ended', revision, iso(s && s.ended_at) || new Date().toISOString(), r.session_id, r.revision]);
        if (done.changes) { closed++; told.delete(r.session_id); }
    }
    return closed;
}

module.exports = { on, shown, isRerun, started, playingFor, stillShown, forChannel, onALoop, list, status, reconcile, FRESH_MIN };
