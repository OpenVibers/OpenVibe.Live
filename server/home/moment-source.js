/**
 * home/moment-source.js — may the recording behind a home AI moment still be shown, and whose is it?
 *
 * A home AI moment (home_hero_moments, made by server/ai/ai-moments-job.js) links to a moment of one recording. The
 * recording can be withdrawn after the pick: deleted, or made private, link-only or people-only.
 *
 * Two readers ask here. The home (server/home/routes.js heroShownMoments) shows a moment only while Media's newest
 * answer says its recording is public, within its outage grace. The moments job asks before it carries the last set
 * over to fill a short or empty run (stillShown): a confirmed withdrawal is not kept, and an unknown answer (Media
 * down, no finished binding) keeps the moment stored, since the home asks again before showing it. This file is the
 * job's way in: it loads no Express router.
 */
'use strict';
const db = require('../db/database');
const media = require('../media-client');

/**
 * The recording's owner when it is confirmed public; null when it is confirmed withdrawn (deleted, or private,
 * link-only or people-only); undefined when unknown (an outage, or no finished binding). Callers must not treat an
 * outage as evidence that the owner is gone.
 */
async function publicMomentOwner(vodId, signal) {
    const id = Number(vodId);
    if (!Number.isSafeInteger(id) || id <= 0) return null;
    try {
        // Live owns the broadcaster binding. Media confirms only the current audience
        // of this exact finalized recording part, without serializing its details.
        const binding = await db.get(`SELECT MIN(s.id) AS stream_id, MIN(s.user_id) AS user_id
            FROM stream_history h JOIN streams s ON s.id = h.stream_id
            WHERE h.kind = 'part' AND h.vod_id = ?
            HAVING MIN(s.id) = MAX(s.id) AND COUNT(h.end_sec) = COUNT(*)`, [id]);
        if (!binding) return undefined;
        const proof = await media.rundownSourceAuthority(Number(binding.stream_id), id, { signal });
        if (proof?.exists === false && proof.visibility === null) return null;
        if (proof?.exists !== true) return undefined;
        if (['private', 'link', 'people'].includes(proof.visibility)) return null;
        if (proof.visibility !== 'public') return undefined;
        const owner = Number(binding.user_id);
        return Number.isSafeInteger(owner) && owner > 0 ? owner : undefined;
    } catch { return undefined; }
}

/** The moments whose recording is not confirmed withdrawn, asked fresh, one ask per recording (the job's carry-over). */
async function stillShown(moments, signal) {
    const list = (Array.isArray(moments) ? moments : []).filter(Boolean);
    const ids = [...new Set(list.map((m) => Number(m.vodId)))];
    const owners = new Map(await Promise.all(ids.map(async (id) => [id, await publicMomentOwner(id, signal)])));
    return list.filter((m) => owners.get(Number(m.vodId)) !== null);
}

module.exports = { publicMomentOwner, stillShown };
