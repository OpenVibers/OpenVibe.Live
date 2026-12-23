/**
 * home/moment-source.js — may the recording behind a home AI moment still be shown, and whose is it?
 *
 * A home AI moment (home_hero_moments, made by server/ai/ai-moments-job.js) links to a moment of one recording. The
 * recording can be withdrawn after the pick: deleted, or made private, link-only or people-only. Such a moment leaves
 * the Home hero, its collage, the AI Moments row and the next run's carried-over set. An unreadable answer (Media
 * down, no finished recording binding) is not a withdrawal: the moment stays, without a name on it.
 *
 * The verdicts are remembered for the server-rendered first frame (server/seo/pages.js): it asks too, within the
 * page's read budget, and when that read goes unanswered it skips a moment the last answer said was withdrawn.
 */
'use strict';
const db = require('../db/database');
const media = require('../media-client');

const NOT_PUBLIC = new Set(['private', 'link', 'people']);
// vodId → { asked, withdrawn }: the newest answer per recording. An older read that lands late never overwrites it.
const _verdicts = new Map();
const VERDICTS_MAX = 500;
let _asked = 0;

/**
 * The recording's owner when it is confirmed public; null when it is confirmed withdrawn (deleted, or not public: no
 * name, and the moment is not shown); undefined when unknown (an outage, or no finished binding: shown, no name).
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
        if (NOT_PUBLIC.has(proof.visibility)) return null;
        if (proof.visibility !== 'public') return undefined;
        const owner = Number(binding.user_id);
        return Number.isSafeInteger(owner) && owner > 0 ? owner : undefined;
    } catch { return undefined; }
}

/** One fresh answer per recording → Map(vodId → owner | null | undefined). The verdicts are remembered. */
async function momentOwners(vodIds, signal = AbortSignal.timeout(3000)) {
    const ids = [...new Set((vodIds || []).map(Number))];
    const asked = ++_asked;
    const owners = new Map(await Promise.all(ids.map(async (id) => [id, await publicMomentOwner(id, signal)])));
    for (const [id, owner] of owners) {
        if (owner === undefined || (_verdicts.get(id)?.asked ?? 0) > asked) continue;
        _verdicts.delete(id);
        _verdicts.set(id, { asked, withdrawn: owner === null });
        if (_verdicts.size > VERDICTS_MAX) _verdicts.delete(_verdicts.keys().next().value);
    }
    return owners;
}

/** The moments whose recording is not confirmed withdrawn, asked fresh (the job's carry-over). */
async function stillShown(moments, signal) {
    const list = (Array.isArray(moments) ? moments : []).filter(Boolean);
    const owners = await momentOwners(list.map((m) => m.vodId), signal);
    return list.filter((m) => owners.get(Number(m.vodId)) !== null);
}

/** The last answer said this recording is withdrawn (no fresh read: for the server-rendered page). */
function knownWithdrawn(vodId) { return _verdicts.get(Number(vodId))?.withdrawn === true; }

module.exports = { publicMomentOwner, momentOwners, stillShown, knownWithdrawn };
