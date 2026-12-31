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
 *
 * The same run takes the AI's write-up out of the person's after-show reports (server/recap/recap.js dropAiWriteup):
 * each report stays with its stats write-up and leaves AI Moments. That is Live's own table, so it goes first and does
 * not wait on Media: a Media that cannot be reached still leaves the reports done.
 */
const media = require('../media-client');
const purge = require('./purge');
const recap = require('../recap/recap');

const PAGE = 100;
const MAX = 5000;                  // one run's ceiling; pressing again takes the rest
const KEEP_MS = 60 * 60 * 1000;    // a finished run is reported for an hour
const runs = new Map();            // user id → run

const clips = () => require('./clips')._internals;

function view(run) {
    if (!run) return null;
    const { state, total, removed, kept, failed, error, started_at, finished_at } = run;
    return { state, total, removed, kept, failed, error, started_at, finished_at, recaps: { ...run.recaps } };
}

/** The AI clips of this person's streams, as Media lists them (each is checked again before its delete). */
async function listAiClips(userId) {
    const { isAiClip } = clips();
    const ids = new Map();
    for (let offset = 0; ids.size < MAX;) {
        const out = await media.listClips({ channel_user_id: userId, auto_generated: 1, include_private: 1, limit: PAGE, offset });
        const rows = (out && Array.isArray(out.clips)) ? out.clips : null;
        if (!rows) throw new Error('Media answered without a clip list');
        for (const c of rows) {
            // A Media that ignores a filter still never hands this run a person's clip or another channel's.
            if (isAiClip(c) && (c.channel_user_id == null || String(c.channel_user_id) === String(userId)) && !ids.has(c.id)) ids.set(c.id, c);
        }
        offset += rows.length;
        if (rows.length < PAGE || offset >= (Number(out.total) || 0)) break;
    }
    return [...ids.values()].slice(0, MAX);
}

/**
 * Whether this run may take the clip: 'remove', 'kept' (not an AI clip, or of another channel) or 'failed' (its channel
 * could not be read just now). The channel's resolver decides, as for one delete; a clip it finds no channel for (its
 * stream and recording are gone) is its maker's, as one delete has it, so it goes when the AI cut it in this person's
 * name and Media's record names no other channel.
 */
async function decide(userId, clip) {
    const { isAiClip, clipChannel } = clips();
    if (!isAiClip(clip)) return 'kept';
    const { ownerId, unknown } = await clipChannel(clip);
    if (unknown) return 'failed';
    if (ownerId) return Number(ownerId) === Number(userId) ? 'remove' : 'kept';
    const mine = Number(clip.user_id) === Number(userId) && (clip.channel_user_id == null || Number(clip.channel_user_id) === Number(userId));
    return mine ? 'remove' : 'kept';
}

/**
 * How many pressing would remove now (what the dialog says before it asks): the listed ones this run would take, so a clip
 * filed under another channel's stream is not offered again after every run. One whose channel cannot be read just now is
 * counted (the run tries it and says when it could not), and so is what the last press could not remove. Throws when
 * Media cannot be read.
 */
async function count(userId) {
    const rows = await listAiClips(userId);
    const listed = new Set(rows.map((c) => String(c.id)));
    let n = carried(userId).filter((id) => !listed.has(String(id))).length;
    for (let i = 0; i < rows.length; i += 10) {
        const verdicts = await Promise.all(rows.slice(i, i + 10).map((c) => decide(userId, c).catch(() => 'failed')));
        n += verdicts.filter((v) => v !== 'kept').length;
    }
    return n;
}

/**
 * What the last finished run could not remove (and what it never reached, when its list failed): the next press tries those
 * first, by id, since Media no longer lists a clip it deleted while its answer was lost, and its after-delete is still owed.
 */
function carried(userId) {
    const last = current(userId);
    if (!last || last.state === 'running') return [];
    return [...new Set([...last.failedIds, ...(last.total == null ? last.retry : [])])];
}

function current(userId) {
    const run = runs.get(Number(userId));
    if (run && run.state !== 'running' && Date.now() - run.finished_ms > KEEP_MS) { runs.delete(Number(userId)); return null; }
    return run || null;
}

/** Media says the clip is gone: what a delete does after Media's goes (Live's rows, the thread, search) still has to run. */
const isGone = (err) => !!err && err.status === 404;
// Its own deadline keeps the read out of media-client's 10 s shared reads: the answer is Media's now, not a page's earlier one.
const fresh = () => ({ signal: AbortSignal.timeout(15_000) });
async function gone(id) {
    await purge.afterDelete('clip', id);
    return 'removed';
}

async function removeOne(userId, id) {
    let clip;
    try { clip = await media.getClip(id, fresh()); }
    catch (err) { return isGone(err) ? await gone(id) : 'failed'; }   // 404: deleted elsewhere, or by a delete whose answer was lost
    // A 2xx that is not this clip (an empty or non-JSON body from something in between) has removed nothing.
    if (!clip || typeof clip !== 'object' || String(clip.id) !== String(id)) return 'failed';
    const verdict = await decide(userId, clip);
    if (verdict !== 'remove') return verdict;
    try { await media.deleteClip(clip.id); }
    catch (err) {
        if (!isGone(err)) {
            // No answer (a timeout, a 5xx) is not "not deleted": Media may have deleted it and lost the reply, and the
            // next press no longer sees it in the list. Ask again whether it is there.
            try { await media.getClip(clip.id, fresh()); return 'failed'; }
            catch (again) { return isGone(again) ? await gone(clip.id) : 'failed'; }
        }
    }
    return await gone(clip.id);
}

/** The AI write-ups of this person's reports, one at a time; a failed list is a failed part, never "none". */
async function removeRecaps(job) {
    const r = job.recaps;
    let ids;
    try { ids = await recap.aiRecapIds(job.userId, MAX); }
    catch (err) { console.warn(`[AI recaps] removal for user ${job.userId}: list failed:`, err && err.message); r.error = true; return; }
    r.total = ids.length;
    for (const id of ids) {
        let out;
        try { out = await recap.dropAiWriteup(id, job.userId); }
        catch (err) { console.warn(`[AI recaps] report ${id}:`, err && err.message); out = 'failed'; }
        if (out === 'removed') r.removed++;
        else if (out === 'failed') r.failed++;
    }
}

async function run(job) {
    await removeRecaps(job);
    try {
        // What the last press could not remove goes first: Media may have deleted it after all and no longer lists it.
        const ids = [...new Set([...job.retry, ...(await listAiClips(job.userId)).map((c) => c.id)])].slice(0, MAX);
        job.total = ids.length;
        for (const id of ids) {
            const out = await removeOne(job.userId, id).catch(() => 'failed');
            job[out]++;
            if (out === 'failed') job.failedIds.push(id);
        }
        job.state = job.recaps.error ? 'failed' : 'done';
        if (job.recaps.error) job.error = 'The after-show reports could not be read just now: press again to go on.';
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
    const job = { userId: uid, state: 'running', total: null, removed: 0, kept: 0, failed: 0, error: null, started_at: new Date().toISOString(), finished_at: null, retry: carried(uid), failedIds: [],
        recaps: { total: null, removed: 0, failed: 0, error: false } };
    runs.set(uid, job);
    job.promise = run(job);
    return { run: job, started: true };
}

/** How many after-show reports of this person's still carry the AI's write-up. Throws when they cannot be read. */
async function countRecaps(userId) {
    return (await recap.aiRecapIds(userId, MAX)).length;
}

module.exports = { start, current, count, countRecaps, view, _runs: runs };
