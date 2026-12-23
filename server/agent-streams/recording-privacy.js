'use strict';
/**
 * An agent stream's recording follows the stream's audience down, never up (plan 319).
 *
 * A private or unlisted agent stream records private (server/db/database.js, resolveStreamVodVisibility). When the
 * owner turns a public stream private or unlisted, what was already recorded goes private at once: every part of the
 * stream's sessions, the part being recorded now and the card's recording. Turning a stream public never widens a
 * recording: what was recorded while it was private stays private, and the owner can publish it from the recording.
 *
 * Media can be down when the switch is pressed. A stream whose narrowing did not finish is kept here, and the agent
 * sweep tries it again each minute; the sweep also narrows a live private stream's recording made before this rule
 * (once per process for each recording Media has confirmed).
 */
const db = require('../db/database');

const confirmed = new Set();     // vod ids Media has confirmed private in this process
const pending = new Set();       // managed_stream_ids whose narrowing did not finish

/** Every recording of this agent stream: { vodId, streamId }. */
async function recordingsOf(row) {
    const out = new Map();
    const add = (vodId, streamId) => { if (vodId != null && vodId !== '') out.set(String(vodId), streamId || out.get(String(vodId)) || null); };
    const sessions = await db.all('SELECT id, is_live FROM streams WHERE managed_stream_id = ?', [row.managed_stream_id]);
    const parts = await db.all(`SELECT h.vod_id, h.stream_id FROM stream_history h JOIN streams s ON s.id = h.stream_id
        WHERE s.managed_stream_id = ? AND h.kind = 'part' AND h.vod_id IS NOT NULL`, [row.managed_stream_id]);
    for (const p of parts) add(p.vod_id, Number(p.stream_id));
    const recorder = require('../streaming/recorder');
    for (const s of sessions) {
        const rec = Number(s.is_live) ? recorder.getActiveRecording(Number(s.id)) : null;
        if (rec && rec.vodId) add(rec.vodId, Number(s.id));
    }
    if (row.vod_id) add(row.vod_id, null);
    return [...out].map(([vodId, streamId]) => ({ vodId, streamId }));
}

/**
 * Make this stream's recordings private. `force` sends even what was confirmed before (the owner's own switch: the
 * recording may have been published by hand since). Answers { narrowed, failed }; a failure is retried by the sweep.
 */
async function narrow(row, { force = false } = {}) {
    if (!row || !row.managed_stream_id) return { narrowed: [], failed: [] };
    const media = require('../media-client');
    let list;
    try { list = await recordingsOf(row); } catch (err) {
        pending.add(Number(row.managed_stream_id));
        console.warn(`[AgentStream] ${row.public_id}: recordings not read, narrowing later: ${err.message}`);
        return { narrowed: [], failed: ['lookup'] };
    }
    const narrowed = [];
    const failed = [];
    for (const { vodId, streamId } of list) {
        if (!force && confirmed.has(vodId)) continue;
        try {
            await media.updateVod(vodId, { visibility: 'private' }, { timeoutMs: 10_000 });
            confirmed.add(vodId);
            narrowed.push(vodId);
        } catch (err) {
            failed.push(vodId);
            console.warn(`[AgentStream] ${row.public_id}: recording ${vodId} not made private yet: ${err.message}`);
            continue;
        }
        try { await require('../rundown/visibility').noteVodChange(vodId, streamId, 'private', []); } catch { /* the mirror follows Media's event too */ }
    }
    if (failed.length) pending.add(Number(row.managed_stream_id)); else pending.delete(Number(row.managed_stream_id));
    return { narrowed, failed };
}

/** The sweep's part: a live private or unlisted stream, and every stream whose narrowing did not finish. */
async function sweep() {
    const live = await db.all(`SELECT a.managed_stream_id FROM agent_streams a
        WHERE a.state = 'live' AND a.visibility <> 'public' LIMIT 200`);
    const ids = new Set([...live.map((r) => Number(r.managed_stream_id)), ...pending]);
    const service = require('./service');
    for (const id of ids) {
        // Read again right before the write: a stream made public since is no longer narrowed (and never widened).
        const row = await service.getByManagedStreamId(id);
        if (!row || row.visibility === 'public') { pending.delete(id); continue; }
        await narrow(row);
    }
}

function _reset() { confirmed.clear(); pending.clear(); }

module.exports = { narrow, sweep, recordingsOf, _reset, _pending: pending };
