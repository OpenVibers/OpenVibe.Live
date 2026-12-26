'use strict';
/**
 * Deleting The Rundown (design 2026-11-06).
 *
 * Deleted is deleted: the rows are removed, not hidden. Topics recount, a topic left with nothing is removed, the
 * sharing row goes with the episode, and the desk does not write that stream up again unless the streamer asks
 * ("Write this stream up again"). The recording stays: deleting a write-up never touches the VOD.
 *
 * Staff hiding (status 'hidden') is a moderation tool and stays as it is.
 */
const db = require('../db/database');

/** The receipt: "Deleted 1 episode and 12 takes", and the day summaries that went with them. */
function receipt(episodes, takes, days = 0) {
    const e = Number(episodes) || 0, t = Number(takes) || 0, d = Number(days) || 0;
    const parts = [];
    if (e) parts.push(`${e} episode${e === 1 ? '' : 's'}`);
    if (t) parts.push(`${t} take${t === 1 ? '' : 's'}`);
    const cleared = d ? `, and cleared ${d === 1 ? 'the summary of 1 day' : `the summaries of ${d} days`}` : '';
    return { episodes: e, takes: t, day_summaries: d, message: parts.length ? `Deleted ${parts.join(' and ')}${cleared}` : 'Nothing to delete' };
}

/**
 * A summary written from deleted takes goes with them (server/rundown/today.js): withdraw() marks their days before the
 * rows go, forgetSummaries() clears them after. A clean-up that fails does not fail the delete: the marks stay, the
 * cards are not served meanwhile (today.get checks their takes) and the next check finishes it. → the days cleared now.
 */
async function withdraw(segs) {
    await require('./today').markWithdrawn(segs);
}
async function forgetSummaries(segs) {
    try { return await require('./today').forgetTakes(segs); }
    catch (err) { console.warn('[Rundown] the day summaries of deleted takes are cleared at the next check:', err.message); return 0; }
}

/**
 * A topic page rewrite or an episode kept for later (server/rundown/desk.js, RUNDOWN_TOPIC_BATCH, RUNDOWN_EPISODE_BATCH)
 * was asked from takes that are being deleted: it is cancelled and its kept input and snapshot blanked now, so its
 * answer is never applied and its words never sent to AI again. The desk asks AI to cancel the run on its next pass.
 * → the ids cancelled
 */
async function cancelJobs(kind, itemIds) {
    const ids = [...new Set((itemIds || []).map(Number).filter(Boolean))];
    if (!ids.length) return [];
    const rows = await db.all(`UPDATE rundown_ai_jobs SET status = 'cancelled', input = '{}'::jsonb, context = '{}'::jsonb, updated_at = ?
        WHERE kind = ? AND item_id = ANY(?) AND status IN ('pending', 'fallback') RETURNING item_id`, [Date.now(), kind, ids]);
    return rows.map((r) => Number(r.item_id));
}
const cancelTopicJobs = async (topicIds) => (await cancelJobs('topic', topicIds)).length;
const cancelEpisodeJobs = (streamIds) => cancelJobs('episode', streamIds);

/** The topics these takes were filed under, recounted; a topic left with nothing is removed. */
async function recountTopics(topicIds) {
    const ids = [...new Set((topicIds || []).map(Number).filter(Boolean))];
    await cancelTopicJobs(ids);
    for (const id of ids) {
        await db.run(`UPDATE rundown_topics SET
            takes = (SELECT COUNT(*) FROM rundown_segments WHERE topic_id = ? AND status = 'live'),
            streamers = (SELECT COUNT(DISTINCT user_id) FROM rundown_segments WHERE topic_id = ? AND status = 'live'),
            last_seen_at = COALESCE((SELECT MAX(said_at) FROM rundown_segments WHERE topic_id = ? AND status = 'live'), last_seen_at)
            WHERE id = ?`, [id, id, id, id]);
        // The page of a topic was written from takes that are gone: it is cleared, so the desk writes it again from
        // what is left (two takes or more) or leaves it empty.
        await db.run('UPDATE rundown_topics SET headline = NULL, summary = NULL, summary_takes = 0, summary_at = NULL WHERE id = ?', [id]);
        // With its record of the takes it was written from, so the takes left are uncovered and the topic is due.
        await db.run('DELETE FROM rundown_topic_summary_takes WHERE topic_id = ?', [id]);
        const left = await db.get('SELECT COUNT(*) AS n FROM rundown_segments WHERE topic_id = ? AND status = \'live\'', [id]);
        if (!Number(left && left.n)) await db.run('DELETE FROM rundown_topics WHERE id = ?', [id]);
    }
    // Every delete path ends here: the Rundown pages rendered for anonymous readers (server/seo/pages.js, five
    // minutes) are dropped too, so none keeps the deleted words in its description.
    try { require('../seo/pages').invalidateRundown(); } catch (e) { console.warn('[Rundown] rendered pages not dropped:', e.message); }
}

/** The sharing row of an episode goes with it: there is nothing left to share. */
async function forgetShare(streamId) {
    const id = String(streamId);
    await db.run("DELETE FROM share_members WHERE service = 'live' AND kind = 'rundown-episode' AND resource_id = ?", [id]);
    await db.run("DELETE FROM shares WHERE service = 'live' AND kind = 'rundown-episode' AND resource_id = ?", [id]);
}

/** The desk must not write that stream up again on its own. */
async function markDeleted(streamId, userId) {
    await db.run(`INSERT INTO rundown_deleted (stream_id, user_id, deleted_at) VALUES (?, ?, ov_now())
        ON CONFLICT (stream_id) DO UPDATE SET user_id = excluded.user_id, deleted_at = excluded.deleted_at`, [Number(streamId), Number(userId)]);
    await db.run('UPDATE rundown_progress SET done = 1, updated_at = ov_now() WHERE stream_id = ?', [Number(streamId)]);
}

/** One take: the segment, its reactions, its topic's summary (rewritten from what is left at the next desk pass) and its day's. */
async function deleteTake(segmentId, user) {
    const seg = await db.get('SELECT id, stream_id, user_id, topic_id, said_at FROM rundown_segments WHERE id = ?', [Number(segmentId)]);
    if (!seg) throw Object.assign(new Error('No such take'), { status: 404 });
    if (Number(seg.user_id) !== Number(user.id)) throw Object.assign(new Error('Not your take'), { status: 403 });
    await withdraw([seg]);
    await db.run("DELETE FROM rundown_reactions WHERE item_type = 'segment' AND item_id = ?", [seg.id]);
    await db.run('DELETE FROM rundown_segments WHERE id = ?', [seg.id]);
    await recountTopics(seg.topic_id ? [seg.topic_id] : []);
    const days = await forgetSummaries([seg]);
    // The episode the take was part of stays, with one take less; one still waiting for its answer is asked again
    // from what is left.
    await cancelEpisodeJobs([seg.stream_id]);
    return receipt(0, 1, days);
}

/** One episode: the episode, all its segments, its reactions, and the topics they were filed under. The VOD stays. */
async function deleteEpisode(streamId, user) {
    const id = Number(streamId);
    const ep = await db.get('SELECT stream_id, user_id FROM rundown_episodes WHERE stream_id = ?', [id]);
    const owner = ep ? ep.user_id : (await db.get('SELECT user_id FROM streams WHERE id = ?', [id]) || {}).user_id;
    if (!owner) throw Object.assign(new Error('No such episode'), { status: 404 });
    if (Number(owner) !== Number(user.id)) throw Object.assign(new Error('Not your episode'), { status: 403 });
    const segs = await db.all('SELECT id, topic_id, said_at FROM rundown_segments WHERE stream_id = ?', [id]);
    const segIds = segs.map((s) => Number(s.id));
    await withdraw(segs);
    if (segIds.length) await db.run("DELETE FROM rundown_reactions WHERE item_type = 'segment' AND item_id = ANY(?)", [segIds]);
    await db.run("DELETE FROM rundown_reactions WHERE item_type = 'episode' AND item_id = ?", [id]);
    if (segIds.length) await db.run('DELETE FROM rundown_segments WHERE id = ANY(?)', [segIds]);
    await db.run('DELETE FROM rundown_episodes WHERE stream_id = ?', [id]);
    await db.run('DELETE FROM rundown_pictures WHERE stream_id = ?', [id]);
    await cancelEpisodeJobs([id]);
    await recountTopics(segs.map((s) => s.topic_id).filter(Boolean));
    const days = await forgetSummaries(segs);
    await forgetShare(id);
    await markDeleted(id, user.id);
    return receipt(1, segIds.length, days);
}

/** All my Rundown: every episode and take of the streamer's. Their VODs stay. */
async function deleteAll(user, { keepOut = false } = {}) {
    const eps = await db.all('SELECT stream_id FROM rundown_episodes WHERE user_id = ?', [user.id]);
    const segs = await db.all('SELECT id, topic_id, stream_id, said_at FROM rundown_segments WHERE user_id = ?', [user.id]);
    const segIds = segs.map((s) => Number(s.id));
    await withdraw(segs);
    if (segIds.length) await db.run("DELETE FROM rundown_reactions WHERE item_type = 'segment' AND item_id = ANY(?)", [segIds]);
    const epIds = eps.map((e) => Number(e.stream_id));
    if (epIds.length) await db.run("DELETE FROM rundown_reactions WHERE item_type = 'episode' AND item_id = ANY(?)", [epIds]);
    if (segIds.length) await db.run('DELETE FROM rundown_segments WHERE id = ANY(?)', [segIds]);
    if (epIds.length) await db.run('DELETE FROM rundown_episodes WHERE stream_id = ANY(?)', [epIds]);
    if (epIds.length) await db.run('DELETE FROM rundown_pictures WHERE stream_id = ANY(?)', [epIds]);
    await cancelEpisodeJobs([...epIds, ...segs.map((s) => s.stream_id)]);
    await recountTopics(segs.map((s) => s.topic_id).filter(Boolean));
    const days = await forgetSummaries(segs);
    for (const id of epIds) { await forgetShare(id); await markDeleted(id, user.id); }
    // A take without an episode (a stream still live) is a write-up too: the desk must not make it again.
    for (const s of segs) if (!epIds.includes(Number(s.stream_id))) await markDeleted(s.stream_id, user.id);
    if (keepOut) {
        await db.run('INSERT INTO arena_opt_outs (user_id) VALUES (?) ON CONFLICT DO NOTHING', [user.id]);
    }
    return receipt(epIds.length, segIds.length, days);
}

/** "Write this stream up again": the desk may read that stream once more. */
async function restore(streamId, user) {
    const id = Number(streamId);
    const row = await db.get('SELECT user_id FROM rundown_deleted WHERE stream_id = ?', [id]);
    if (!row) throw Object.assign(new Error('Nothing to write up again'), { status: 404 });
    if (Number(row.user_id) !== Number(user.id)) throw Object.assign(new Error('Not your stream'), { status: 403 });
    await db.run('DELETE FROM rundown_deleted WHERE stream_id = ?', [id]);
    await db.run('DELETE FROM rundown_progress WHERE stream_id = ?', [id]);
    return { restored: true, stream_id: id };
}

module.exports = { receipt, cancelTopicJobs, cancelEpisodeJobs, recountTopics, deleteTake, deleteEpisode, deleteAll, restore, markDeleted, forgetShare };
