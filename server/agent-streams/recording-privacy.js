'use strict';
/**
 * An agent stream's recording follows the stream's audience down, never up (plan 319).
 *
 * A private or unlisted agent stream records private (server/db/database.js, resolveStreamVodVisibility). When the
 * owner turns a public stream private or unlisted, what was already recorded goes private at once: every part of the
 * stream's sessions, the part being recorded now and the card's recording. Turning a stream public never widens a
 * recording: what was recorded while it was private stays private, and the owner can publish it from the recording.
 *
 * Media can be down or slow when the switch is pressed. A narrowing is written down before Media is asked (app_state
 * `agent_recording_narrow:<managed stream id>`, and `…:<vod id>` for a VOD the recorder could not narrow), so it
 * outlives a restart and the stream's end; the agent sweep tries what is written down again each minute. The owner's
 * switch waits for Media a few seconds at most; the narrowing goes on after it answered.
 *
 * Recorded before this rule: the first sweep of this release writes down every private or unlisted agent stream once
 * (`agent_recording_privacy_backfill`), so a private stream that ended with a public recording goes private too. The
 * sweep also narrows a live private stream's recording (once per process for each recording Media has confirmed).
 */
const crypto = require('crypto');
const db = require('../db/database');

const KEY = 'agent_recording_narrow:';
const BACKFILL_KEY = 'agent_recording_privacy_backfill';
const WAIT_MS = 5000;            // the owner's switch waits this long for Media at most
const BATCH = 20;                // written-down streams tried per sweep

const confirmed = new Set();     // vod ids Media has confirmed private in this process
const running = new Set();       // narrowings started by a switch that have not ended yet
let waitMs = WAIT_MS;

const streamKey = (id) => KEY + Number(id);

/** Write down that this stream's recordings (or one VOD of it) must go private. Survives a restart. */
async function queue(managedStreamId, vodId = null) {
    if (!managedStreamId) return;
    const key = streamKey(managedStreamId) + (vodId != null && vodId !== '' ? ':' + String(vodId) : '');
    await db.setState(key, crypto.randomBytes(8).toString('hex'));
}

/** What is written down for one stream: its token (null when only VODs are) and the VODs named on their own. */
async function queuedFor(managedStreamId) {
    const base = streamKey(managedStreamId);
    const rows = await db.all('SELECT key, value FROM app_state WHERE key = ? OR key LIKE ?', [base, base + ':%']);
    const own = rows.find((r) => r.key === base);
    return { token: own ? own.value : null, vods: rows.filter((r) => r.key !== base).map((r) => ({ key: r.key, vodId: r.key.slice(base.length + 1) })) };
}

async function isPending(managedStreamId) {
    const q = await queuedFor(managedStreamId);
    return q.token != null || q.vods.length > 0;
}

async function forget(managedStreamId) {
    const base = streamKey(managedStreamId);
    await db.run('DELETE FROM app_state WHERE key = ? OR key LIKE ?', [base, base + ':%']);
}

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
 * recording may have been published by hand since). Answers { narrowed, failed }; a failure stays written down for
 * the sweep.
 */
async function narrow(row, { force = false } = {}) {
    if (!row || !row.managed_stream_id) return { narrowed: [], failed: [] };
    const media = require('../media-client');
    let list;
    let queued;
    try {
        queued = await queuedFor(row.managed_stream_id);
        list = await recordingsOf(row);
    } catch (err) {
        try { await queue(row.managed_stream_id); } catch { /* the database is down: the live sweep finds it again */ }
        console.warn(`[AgentStream] ${row.public_id}: recordings not read, narrowing later: ${err.message}`);
        return { narrowed: [], failed: ['lookup'] };
    }
    for (const v of queued.vods) if (!list.some((r) => r.vodId === v.vodId)) list.push({ vodId: v.vodId, streamId: null });
    const narrowed = [];
    const failed = [];
    for (const { vodId, streamId } of list) {
        if (!force && confirmed.has(vodId) && !queued.vods.some((v) => v.vodId === vodId)) continue;
        try {
            await media.updateVod(vodId, { visibility: 'private' }, { timeoutMs: 10_000 });
            confirmed.add(vodId);
            narrowed.push(vodId);
        } catch (err) {
            failed.push(vodId);
            console.warn(`[AgentStream] ${row.public_id}: recording ${vodId} not made private yet: ${err.message}`);
            continue;
        }
        const own = queued.vods.find((v) => v.vodId === vodId);
        if (own) await db.deleteState(own.key).catch(() => {});
        try { await require('../rundown/visibility').noteVodChange(vodId, streamId, 'private', []); } catch { /* the mirror follows Media's event too */ }
    }
    try {
        if (failed.length) { if (queued.token == null) await queue(row.managed_stream_id); }
        // Only the mark this narrowing read: one written down while it ran (a new part) is tried by the next sweep.
        else if (queued.token != null) await db.run('DELETE FROM app_state WHERE key = ? AND value = ?', [streamKey(row.managed_stream_id), queued.token]);
    } catch (err) { console.warn(`[AgentStream] ${row.public_id}: narrowing mark not saved: ${err.message}`); }
    return { narrowed, failed };
}

/**
 * The owner's switch: written down first, then narrowed, waiting for Media `waitMs` at most. A slow Media never holds
 * the owner's answer; what it has not done by then is finished in the background and, failing that, by the sweep.
 */
async function narrowSoon(row) {
    if (!row || !row.managed_stream_id) return;
    try { await queue(row.managed_stream_id); } catch (err) { console.warn(`[AgentStream] ${row.public_id}: narrowing not written down: ${err.message}`); }
    const work = narrow(row, { force: true }).catch((err) => console.warn(`[AgentStream] ${row.public_id}: narrowing failed: ${err.message}`));
    running.add(work);
    work.finally(() => running.delete(work));
    let timer;
    const waited = new Promise((ok) => { timer = setTimeout(ok, waitMs); if (timer.unref) timer.unref(); });
    await Promise.race([work, waited]);
    clearTimeout(timer);
}

/** Write down, once, every private or unlisted agent stream: what the release before recorded public goes private. */
async function backfill() {
    if (await db.getState(BACKFILL_KEY) === 'done') return;
    await db.run(`INSERT INTO app_state (key, value)
        SELECT ?::text || a.managed_stream_id::text, 'backfill' FROM agent_streams a WHERE a.visibility <> 'public'
        ON CONFLICT (key) DO NOTHING`, [KEY]);
    await db.setState(BACKFILL_KEY, 'done');
}

/** The sweep's part: a live private or unlisted stream, and every stream whose narrowing is written down. */
async function sweep() {
    await backfill();
    const live = await db.all(`SELECT a.managed_stream_id FROM agent_streams a
        WHERE a.state = 'live' AND a.visibility <> 'public' LIMIT 200`);
    const marks = await db.all('SELECT key FROM app_state WHERE key LIKE ? ORDER BY updated_at, key LIMIT 1000', [KEY + '%']);
    const queued = [];
    for (const m of marks) {
        const id = Number(String(m.key).slice(KEY.length).split(':')[0]);
        if (Number.isSafeInteger(id) && id > 0 && !queued.includes(id) && queued.length < BATCH) queued.push(id);
    }
    const ids = new Set([...live.map((r) => Number(r.managed_stream_id)), ...queued]);
    const service = require('./service');
    for (const id of ids) {
        // Read again right before the write: a stream made public since is no longer narrowed (and never widened).
        const row = await service.getByManagedStreamId(id);
        if (!row || row.visibility === 'public') { await forget(id); continue; }
        const out = await narrow(row);
        if (out.failed.length) break;   // Media is failing: the rest waits for the next minute, still written down
    }
}

function _reset() { confirmed.clear(); }
function _setWaitMs(ms) { waitMs = ms == null ? WAIT_MS : ms; }
async function _settled() { while (running.size) await Promise.all([...running]); }

module.exports = { narrow, narrowSoon, queue, isPending, sweep, recordingsOf, _reset, _setWaitMs, _settled };
