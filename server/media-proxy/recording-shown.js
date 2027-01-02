'use strict';
/**
 * recording-shown.js: may everyone see a frame, a title or words taken from a recording right now?
 *
 * A row Live wrote earlier (an AI moment, an auto-clip, an after-show recap) keeps the visibility its recording had
 * when the row was written. The recording can turn private later. So each place that shows such a row asks here,
 * and this asks OpenVibe.Media what the recording's audience is now.
 *
 *   vodsShown(ids, { unknown }) → Set of the VOD ids that are public now; `unknown`, a Set, is given the ids Media
 *                             could not be asked about (an error, a timeout or an empty answer; a 404 is an answer,
 *                             deleted), for a caller that may not act on "not shown" alone
 *   vodShown(id)            → true when that one VOD is public now
 *   momentOwners(ids, { signal }) → source-owner answers for the home moments; the home keeps its existing
 *                             presentation freshness and confirmed/unknown distinction
 *   aiClipsShown(clips, { waitMs, track }) → the AI clips (auto-clips) whose source recording (vod_id) is public now,
 *                             in order; with checkStream the stream it was cut from must be shown too (hidden-streams.js), and a clip
 *                             for which no stream is known follows its recording alone. None at all when the answers do not come within waitMs (a page that lists them
 *                             must not wait on Media past its own budget). `track.partial` is set when Media did not
 *                             answer for one of them, so the caller keeps that page briefly
 *   clipsShown(clips, { waitMs, track }) → a mixed list with each AI clip held to aiClipsShown and people's clips kept,
 *                             in order (a list of both kinds, such as a channel's most-watched clips)
 *   streamShown(id, extra)  → true when the stream's replay was not taken down and every recording part Live knows of
 *                             (stream_history, plus the VOD ids in `extra` for rows from before it) is public now,
 *                             and hidden-streams.js does not count it among the streamer's hidden streams
 *
 * Closed when unknown: private, link-only, people-only, deleted, an error, a timeout or a stream with no known
 * recording all answer "not shown". Each answer is kept 60 s (an error 10 s), and the same lookup made twice at
 * once is asked once.
 */
const db = require('../db/database');
const media = require('../media-client');
const { isPublic } = require('./lookups');

const KEEP_MS = 60_000;
const KEEP_ERROR_MS = 10_000;
const LOOKUP_MS = 3000;
const MAX_KEPT = 2000;
const AT_ONCE = 6;

const kept = new Map();   // vod id → { at, ttl, promise }

const vodIdOf = (v) => {
    const n = Number(v);
    return Number.isSafeInteger(n) && n > 0 ? n : null;
};

function ask(id) {
    const hit = kept.get(id);
    if (hit && Date.now() - hit.at < hit.ttl) return hit.promise;
    const entry = { at: Date.now(), ttl: KEEP_MS, promise: null };
    // null: not known (vodsShown counts it not shown, and names it in `unknown`). A 200 with no recording in it (its body
    // never came) is not known either. Media's 404 is an answer: Live's key sees every recording of its own, private ones
    // too, so the id is gone (deleted), as final as "private" (2026-12-24 review: read as unknown, it left the overview
    // job never stamping a streamer whose one public note pointed at a deleted recording).
    const unknownNow = () => { entry.ttl = KEEP_ERROR_MS; return null; };
    entry.promise = media.getVod(id, { timeoutMs: LOOKUP_MS }).then(
        (v) => (v && vodIdOf(v.id) === id ? (isPublic(v) ? { streamId: vodIdOf(v.stream_id) } : false) : unknownNow()),
        (err) => (err && (err.status === 404 || err.status === 410) ? false : unknownNow()),
    );
    kept.delete(id);
    kept.set(id, entry);
    if (kept.size > MAX_KEPT) kept.delete(kept.keys().next().value);
    return entry.promise;
}

async function vodsShown(ids, { unknown = null, streamIds = null } = {}) {
    const list = [...new Set((Array.isArray(ids) ? ids : []).map(vodIdOf))];
    const shown = new Set();
    if (list.includes(null)) list.splice(list.indexOf(null), 1);
    let next = 0;
    await Promise.all(Array.from({ length: Math.min(AT_ONCE, list.length) }, async () => {
        while (next < list.length) {
            const id = list[next++];
            const answer = await ask(id);
            if (answer) {
                shown.add(id);
                if (streamIds) streamIds.set(id, answer.streamId);
            }
            else if (answer === null && unknown) unknown.add(id);
        }
    }));
    return shown;
}

async function vodShown(id) {
    const n = vodIdOf(id);
    return n != null && (await vodsShown([n])).has(n);
}

// null is a confirmed absent credit. An unavailable read also withholds the name,
// but callers must not treat an outage as evidence that the owner is gone.
async function momentOwner(vodId, signal) {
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

// One source proof per distinct recording, shared by the home presentations.
// The caller retains its existing presentation freshness and response-order rules.
async function momentOwners(ids, { signal } = {}) {
    return new Map(await Promise.all(ids.map(async (id) => [id, await momentOwner(id, signal)])));
}

async function streamShown(streamId, extra = []) {
    const sid = vodIdOf(streamId);
    if (sid == null) return false;
    let ids;
    try {
        const stream = await db.get('SELECT id, replay_removed_at FROM streams WHERE id = ?', [sid]);
        if (!stream || stream.replay_removed_at) return false;
        const parts = await db.all("SELECT DISTINCT vod_id FROM stream_history WHERE stream_id = ? AND kind = 'part' AND vod_id IS NOT NULL", [sid]);
        ids = [...new Set([...(parts || []).map((p) => vodIdOf(p.vod_id)), ...extra.map(vodIdOf)].filter((n) => n != null))];
    } catch { return false; }
    if (!ids.length) return false;
    const shown = await vodsShown(ids);
    // Media may know a recording of this stream that Live's history does not (hidden-streams.js asks it for all of them).
    return ids.every((n) => shown.has(n)) && !(await require('./hidden-streams').isHidden(sid).catch(() => true));
}

async function aiClipsShown(clips, { waitMs = LOOKUP_MS, track = null, checkStream = false } = {}) {
    const rows = Array.isArray(clips) ? clips : [];
    if (!rows.length) return [];
    const unknown = new Set();
    const streamIds = new Map();
    let streamPartial = false;
    const read = async () => {
        const shown = await vodsShown(rows.map((c) => c && c.vod_id), { unknown, streamIds: checkStream ? streamIds : null });
        const eligible = rows.filter((c) => c && shown.has(vodIdOf(c.vod_id)));
        if (!checkStream) return eligible;
        // The stream the clip was cut from also has to be shown: the one Media files the recording under, the one the clip
        // row names, and for a recording Media has under no stream (an upload, an old row, one another service started
        // before Live had a stream row for it) the one Live's own history ties it to. A clip none of them names a stream
        // for has no stream to be hidden, and follows its recording alone as before. A stream that is hidden, or cannot
        // be read just now, keeps its clip off the list.
        const history = new Map();   // vod id → the stream ids stream_history files it under
        const loose = [...new Set(eligible.filter((c) => streamIds.get(vodIdOf(c.vod_id)) == null && vodIdOf(c.stream_id) == null).map((c) => vodIdOf(c.vod_id)))];
        let historyRead = true;
        if (loose.length) {
            try {
                const parts = await db.all(`SELECT DISTINCT stream_id, vod_id FROM stream_history WHERE kind = 'part' AND vod_id IN (${loose.map(() => '?').join(',')})`, loose);
                for (const p of parts || []) {
                    const vid = vodIdOf(p.vod_id), sid = vodIdOf(p.stream_id);
                    if (vid != null && sid != null) history.set(vid, [...(history.get(vid) || []), sid]);
                }
            } catch { historyRead = false; streamPartial = true; }
        }
        const streamsOf = (c) => [...new Set([streamIds.get(vodIdOf(c.vod_id)), vodIdOf(c.stream_id), ...(history.get(vodIdOf(c.vod_id)) || [])].filter((id) => id != null))];
        const ids = [...new Set(eligible.flatMap(streamsOf))];
        const visible = new Set();
        const hidden = require('./hidden-streams');
        await Promise.all(ids.map(async (id) => {
            if (await hidden.isHidden(id).catch(() => true) === false) visible.add(id);
            else streamPartial = true;
        }));
        return eligible.filter((c) => {
            const ids = streamsOf(c);
            if (!ids.length) return historyRead;
            return ids.every((id) => visible.has(id));
        });
    };
    let timer;
    const late = new Promise((resolve) => { timer = setTimeout(resolve, waitMs, null); });
    const shown = await Promise.race([read().catch(() => null), late]).finally(() => clearTimeout(timer));
    if (track && (!shown || unknown.size || streamPartial)) track.partial = true;
    return shown || [];
}

const isAiClip = (c) => !!(c && (c.auto_generated === true || Number(c.auto_generated) === 1));

async function clipsShown(clips, opts = {}) {
    const rows = (Array.isArray(clips) ? clips : []).filter(Boolean);
    const ai = rows.filter(isAiClip);
    if (!ai.length) return rows;
    const shown = new Set(await aiClipsShown(ai, opts));
    return rows.filter((c) => !isAiClip(c) || shown.has(c));
}

function _reset() { kept.clear(); }

module.exports = { vodsShown, vodShown, momentOwners, streamShown, aiClipsShown, clipsShown, KEEP_MS, _reset };
