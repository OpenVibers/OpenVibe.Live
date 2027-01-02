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
 *         plays and the streamer is not live on any slot.
 */
const db = require('../db/database');
const client = require('./openre-client');
const { authorityOf } = require('./authority');

// A rerun OpenRestream has not confirmed for this long is not shown (reconcile confirms every 30 s).
const FRESH_MIN = 3;
const BATCH = 100;

const on = () => process.env.LIVE_RERUNS === '1';
const isRerun = (payload) => Boolean(payload && payload.rerun === true);
const iso = (v) => { const d = v == null ? null : new Date(v); return d && !Number.isNaN(d.getTime()) ? d.toISOString() : null; };

/** A started event that says rerun: true (inside the inbox transaction). Never a `streams` row, never an announcement. */
async function started({ sessionId, revision, slotId, payload }) {
    if (!on()) return { outcome: 'rerun_off' };
    const slot = slotId == null ? null : await db.get('SELECT id, user_id, ingest_authority FROM managed_streams WHERE id = ?', [slotId]);
    if (!slot || authorityOf(slot) !== 'openre' || !payload.mirror_to_live) return { outcome: 'not_mirrored' };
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

/**
 * What plays on the channel now, or null: a rerun confirmed lately, on a listed slot of the channel's own, while the
 * streamer is not live anywhere (a real stream always wins, also before OpenRestream's end of the rerun arrives).
 */
async function forChannel(userId) {
    if (!on() || !client.enabled()) return null;
    const row = await db.get(`SELECT o.managed_stream_id, o.started_at FROM openre_sessions o
        JOIN managed_streams ms ON ms.id = o.managed_stream_id
        JOIN users u ON u.id = ms.user_id
        WHERE o.state = 'rerun' AND o.stream_id IS NULL AND ms.user_id = ? AND ms.ingest_authority = 'openre'
          AND NOT ${db.hiddenSlotSql('ms')} AND u.is_banned = 0 AND u.deleted_at IS NULL
          AND o.confirmed_at > datetime('now', '-${FRESH_MIN} minutes')
          AND NOT EXISTS (SELECT 1 FROM streams s WHERE s.user_id = ms.user_id AND s.is_live = 1 AND s.ended_at IS NULL)
        ORDER BY o.started_at DESC LIMIT 1`, [userId]).catch(() => null);
    if (!row) return null;
    return { rerun: true, managed_stream_id: Number(row.managed_stream_id), started_at: row.started_at || null };
}

/** The reruns open now, for the operator (GET /api/admin/openre/status): counted apart from live sessions. */
async function list() {
    if (!on()) return [];
    return await db.all(`SELECT session_id, managed_stream_id, started_at, confirmed_at FROM openre_sessions
        WHERE state = 'rerun' ORDER BY started_at LIMIT ${BATCH}`).catch(() => []);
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
        if (s && (s.state === 'live' || s.state === 'starting')) {
            // An answer that comes after the rerun's end event (or a newer revision) changes nothing.
            await db.run("UPDATE openre_sessions SET confirmed_at = ov_now() WHERE session_id = ? AND state = 'rerun' AND revision = ?", [r.session_id, r.revision]);
            continue;
        }
        const revision = Math.max(Number(r.revision) || 0, Number(s && s.revision) || 0);
        const done = await db.run(`UPDATE openre_sessions SET state = ?, revision = ?, ended_at = ?, updated_at = ov_now()
            WHERE session_id = ? AND state = 'rerun' AND revision = ?`,
        [s && s.state === 'failed' ? 'failed' : 'ended', revision, iso(s && s.ended_at) || new Date().toISOString(), r.session_id, r.revision]);
        if (done.changes) closed++;
    }
    return closed;
}

module.exports = { on, isRerun, started, forChannel, list, reconcile, FRESH_MIN };
