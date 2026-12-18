/**
 * OpenVibe.Live — a stream's rows in one of its VODs' own time.
 *
 * A stream can be recorded in parts (a broadcaster reconnecting), and each part is its own VOD; the
 * rows Live keeps (scene notes, speech, sound) are in stream time. The first part of a joined recording
 * answers for the whole video (streaming/recordings.js); a VOD that is one part of its stream keeps the
 * rows inside it, moved to its time (its chapters pointed eleven minutes late on part 2 of stream 2795).
 * `round` keeps whole seconds, which is what caption and description cues want.
 *
 * Joined recordings resolve start AND end against the same part (23:51): parts are
 * half-open intervals of stream time, so a cue starting at an exact part boundary
 * belongs to the part starting there, and one starting in a gap drops -- it must never
 * be drawn over the next part.
 */
'use strict';

// A history part belongs to ONE stream (04:46): a part row from another stream
// (vod_id reused/re-pointed) must never supply this VOD's clock mapping.
function partMatchesVod(part, vod) {
    if (!part) return false;
    const ps = Number(part.stream_id), vs = Number(vod && vod.stream_id);
    return !(Number.isFinite(ps) && Number.isFinite(vs) && vs > 0 && ps !== vs);
}

async function inVodTime(vod, rows, key, { round = true, mapping = undefined } = {}) {
    const fix = (v) => (round ? Math.round(v) : Math.round(v * 100) / 100);
    if (vod.recording && Number(vod.recording.vod_id) === Number(vod.id) && vod.recording.hls_url && (vod.recording.parts || []).length > 1) {
        const recordings = require('../streaming/recordings');
        // A caller that already resolved the mapping (22:21) passes it in: verify and map
        // read the SAME parts, so a recording finalized between two reads can never publish
        // stream times under a verification made against a different mapping.
        const parts = mapping && mapping.parts ? mapping.parts : await recordings.presentParts(vod.recording);
        // Both endpoints resolve against the SAME part (23:51): parts are half-open
        // [offset, offset+duration), so an exact boundary instant belongs to the part
        // starting there. The start mapper's closed interval disagreed with the end
        // clamp's half-open one: a cue starting at a part's last instant (or in the gap
        // right after it) escaped the clamp and was drawn over the next part.
        const partOf = (sec) => parts.find((pt) => pt.stream_offset_sec != null && sec >= pt.stream_offset_sec && sec < pt.stream_offset_sec + pt.duration_sec) || null;
        return rows.map((r) => {
            const s = Number(r[key]);
            const part = partOf(s);
            if (!part) return null;
            const at = part.start_sec + s - part.stream_offset_sec;
            // Clipped to the part boundary (23:21): a cue starting before a recording gap
            // must not play/display across it -- its end stops where its part stops.
            let end = null;
            const partEnd = part.start_sec + part.duration_sec;
            if (r.end != null) {
                end = Math.min(at + (Number(r.end) - s), partEnd);
                if (!(end > at)) return null;
            }
            const rs = fix(at), re = end != null ? fix(end) : null;
            // Revalidate BOTH rounded endpoints against the same source range (04:46,
            // 05:06): rounding must not place the start in the previous part (>= the
            // part's own start), push the end past the part's exclusive end, or
            // collapse the cue to zero length at a join.
            if (rs < part.start_sec || rs >= partEnd || (re != null && (re > partEnd || !(re > rs)))) return null;
            return { ...r, [key]: rs, ...(re != null ? { end: re } : {}) };
        }).filter(Boolean);
    }
    const part = mapping && 'part' in mapping ? mapping.part : await require('../streaming/stream-history').partForVod(vod.id);
    if (!part || !partMatchesVod(part, vod)) return rows;
    // The shorter VERIFIED playable bound (03:51): an open history row (no end) must not
    // bypass the finalized VOD's own duration -- a 60 s VOD accepts no cue past 60 s.
    const vodLen = Number.isFinite(Number(vod.duration_seconds)) && Number(vod.duration_seconds) > 0 ? Number(vod.duration_seconds) : Infinity;
    const len = Math.min(part.end != null ? part.end - part.at : Infinity, vodLen);
    if (!Number.isFinite(len) || !(len > 0)) return []; // no finite bound: expose no cues (04:08)
    // Same half-open bounds as the joined branch (03:27): a start at the part's exact
    // end instant is outside it, and an end past the part clamps to the part end --
    // a direct 60 s part must not accept a 60 s start or return a 70 s end.
    return rows.map((r) => {
        const rel = Number(r[key]) - part.at;
        if (!(rel >= 0 && rel < len)) return null;
        let end = null;
        if (r.end != null) {
            end = Math.min(Number(r.end) - part.at, len);
            if (!(end > rel)) return null;
        }
        const rs = fix(rel), re = end != null ? fix(end) : null;
        // Both rounded endpoints revalidated against the same source range (05:06).
        if (rs >= len || (re != null && (re > len || !(re > rs)))) return null;
        return { ...r, [key]: rs, ...(re != null ? { end: re } : {}) };
    }).filter(Boolean);
}

/**
 * Is a verified stream→VOD clock mapping available for this vod (Review 8)? Either the joined
 * recording branch (first part, parts present) or a recorded stream-history part. Without one,
 * inVodTime would hand rows back in raw stream time — callers that PUBLISH mapped times (M34
 * descriptions) must retry later instead of publishing unverified times.
 */
async function mappingVerified(vod) {
    return Boolean(await clockMapping(vod));
}

/** The one authoritative stream-to-VOD clock mapping for a vod (22:21), or null when neither
 *  the joined-recording parts nor a recorded history part exists yet. Publishers verify AND
 *  map against this single resolution (inVodTime's mapping option), never two reads. */
async function clockMapping(vod) {
    if (!vod || vod.id == null) return null;
    if (vod.recording && Number(vod.recording.vod_id) === Number(vod.id) && vod.recording.hls_url && (vod.recording.parts || []).length > 1) {
        const parts = await require('../streaming/recordings').presentParts(vod.recording);
        // Incomplete is not verified (23:01): a part without a finite nonnegative stream
        // offset (or with unusable timing) would be silently dropped by toRecordingTime,
        // publishing a partial track -- or skipping an empty one for good. Retry instead,
        // until the producer/history offsets land.
        const num = (v) => (v != null && String(v).trim() !== '' && Number.isFinite(Number(v)) ? Number(v) : null);
        const complete = Array.isArray(parts) && parts.length > 1 && parts.every((pt) => {
            const off = num(pt.stream_offset_sec), start = num(pt.start_sec), dur = num(pt.duration_sec);
            return off != null && off >= 0 && start != null && start >= 0 && dur != null && dur > 0;
        });
        return complete ? { parts } : null;
    }
    const part = await require('../streaming/stream-history').partForVod(vod.id);
    if (!part || !partMatchesVod(part, vod)) return null;
    const at = Number(part.at);
    if (!Number.isFinite(at) || at < 0) return null;
    // A verified playable bound must exist (03:51): the history row's end, or the
    // finalized VOD's duration -- an open row on a durationless vod waits, never maps.
    const endBound = part.end != null && Number.isFinite(Number(part.end)) ? Number(part.end) - at : Infinity;
    const vodBound = Number.isFinite(Number(vod.duration_seconds)) && Number(vod.duration_seconds) > 0 ? Number(vod.duration_seconds) : Infinity;
    // Finite AND positive (04:08): both bounds missing must not pass as a verified
    // bound -- Infinity > 0 is not timing a publisher may expose cues against.
    const bound = Math.min(endBound, vodBound);
    return Number.isFinite(bound) && bound > 0 ? { part } : null;
}

module.exports = { inVodTime, mappingVerified, clockMapping };
