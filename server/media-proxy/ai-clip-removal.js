'use strict';
/**
 * OpenVibe.Live — "Remove what's already there" beside the AI Moments switch (dashboard, Home tab).
 *
 * Turning AI Moments off stops new ones; this takes away the AI clips already cut from the person's own streams. Each
 * one goes the way a normal delete goes (DELETE /api/clips/:id): OpenVibe.Media deletes the clip, its files and object,
 * then purge.afterDelete hides its comment thread, drops Live's rows about it and re-reads its search document; lists
 * and feeds that cached it expire within a minute. Clips a person made stay.
 *
 * The run is in the background, one per account at a time: a second press, a double click or a retry while it runs
 * gets the same run back. Progress lives here in memory, so a page reload picks it up again (GET); a server restart
 * ends it, and pressing again goes on with what is left. Every clip is read again right before its delete: one that is
 * no longer an AI clip, is now of another channel, or whose channel cannot be read just now is kept. A Media that could
 * not be reached is a failed run, never "nothing to remove".
 *
 * Media has what this needs: GET /clips?channel_user_id&auto_generated=1&include_private=1 (the app's call lists every
 * status) and DELETE /clips/:id. There is no "delete the AI clips of this owner" call, so it is one delete per clip.
 */
const media = require('../media-client');
const purge = require('./purge');

const PAGE = 100;
const MAX = 5000;                  // one run's ceiling; pressing again takes the rest
const KEEP_MS = 60 * 60 * 1000;    // a finished run is reported for an hour
const runs = new Map();            // user id → run

const clips = () => require('./clips')._internals;

function view(run) {
    if (!run) return null;
    const { state, total, removed, kept, failed, error, started_at, finished_at } = run;
    return { state, total, removed, kept, failed, error, started_at, finished_at };
}

/** The ids of the AI clips of this person's streams, as Media lists them (each is checked again before its delete). */
async function listAiClipIds(userId) {
    const { isAiClip } = clips();
    const ids = new Set();
    for (let offset = 0; ids.size < MAX;) {
        const out = await media.listClips({ channel_user_id: userId, auto_generated: 1, include_private: 1, limit: PAGE, offset });
        const rows = (out && Array.isArray(out.clips)) ? out.clips : null;
        if (!rows) throw new Error('Media answered without a clip list');
        for (const c of rows) {
            // A Media that ignores a filter still never hands this run a person's clip or another channel's.
            if (isAiClip(c) && (c.channel_user_id == null || String(c.channel_user_id) === String(userId))) ids.add(c.id);
        }
        offset += rows.length;
        if (rows.length < PAGE || offset >= (Number(out.total) || 0)) break;
    }
    return [...ids].slice(0, MAX);
}

/** How many there are now (what the dialog says before it asks). Throws when Media cannot be read. */
async function count(userId) {
    return (await listAiClipIds(userId)).length;
}

function current(userId) {
    const run = runs.get(Number(userId));
    if (run && run.state !== 'running' && Date.now() - run.finished_ms > KEEP_MS) { runs.delete(Number(userId)); return null; }
    return run || null;
}

async function removeOne(userId, id) {
    const { isAiClip, clipChannel } = clips();
    let clip;
    try { clip = await media.getClip(id); }
    catch (err) { return err && err.status === 404 ? 'removed' : 'failed'; }   // 404: already gone (deleted elsewhere, or twice)
    if (!clip) return 'removed';
    if (!isAiClip(clip)) return 'kept';
    const { ownerId, unknown } = await clipChannel(clip);
    if (unknown) return 'failed';
    if (Number(ownerId) !== Number(userId)) return 'kept';
    try { await media.deleteClip(clip.id); }
    catch (err) { if (!err || err.status !== 404) return 'failed'; }
    await purge.afterDelete('clip', clip.id);
    return 'removed';
}

async function run(job) {
    try {
        const ids = await listAiClipIds(job.userId);
        job.total = ids.length;
        for (const id of ids) job[await removeOne(job.userId, id).catch(() => 'failed')]++;
        job.state = 'done';
    } catch (err) {
        console.warn(`[AI clips] removal for user ${job.userId} stopped:`, err && err.message);
        job.state = 'failed';
        job.error = 'OpenVibe.Media could not be reached. What was removed stays removed: press again to go on.';
    }
    job.finished_ms = Date.now();
    job.finished_at = new Date(job.finished_ms).toISOString();
    return job;
}

/**
 * Start the run for this account, or hand back the one already running. Synchronous up to the claim, so two
 * presses at once make one run. → { run, started }
 */
function start(userId) {
    const uid = Number(userId);
    const running = current(uid);
    if (running && running.state === 'running') return { run: running, started: false };
    const job = { userId: uid, state: 'running', total: null, removed: 0, kept: 0, failed: 0, error: null, started_at: new Date().toISOString(), finished_at: null };
    runs.set(uid, job);
    job.promise = run(job);
    return { run: job, started: true };
}

module.exports = { start, current, count, view, _runs: runs };
