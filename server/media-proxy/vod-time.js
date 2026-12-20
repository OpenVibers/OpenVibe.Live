/**
 * OpenVibe.Live — a stream's rows in one of its VODs' own time.
 *
 * A stream can be recorded in parts (a broadcaster reconnecting), and each part is its own VOD; the
 * rows Live keeps (scene notes, speech, sound) are in stream time. The first part of a joined recording
 * answers for the whole video (streaming/recordings.js); a VOD that is one part of its stream keeps the
 * rows inside it, moved to its time (its chapters pointed eleven minutes late on part 2 of stream 2795).
 * By default callers can request whole seconds; chapters, sounds and description cues keep milliseconds.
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

// Media publishes integer ms divided by 1000. Recover those exact integers
// without rounding an input that is actually finer than a millisecond.
function clockMs(value) {
    const seconds = Number(value);
    const ms = seconds * 1000, whole = Math.round(ms);
    return whole / 1000 === seconds ? whole : ms;
}

function joinedRecording(vod) {
    const rec = vod?.recording;
    return rec && Number(rec.vod_id) === Number(vod.id) && rec.hls_url && rec.parts?.length > 1 ? rec : null;
}

// The VOD's own exact playable length in ms: Media's duration_ms, never the rounded
// duration_seconds (an 8.3 s part reports 8 there and would lose its playable tail).
function exactVodMs(vod) {
    const ms = Number(vod?.duration_ms);
    if (Number.isFinite(ms) && ms > 0) return Math.round(ms);
    const sec = Number(vod?.duration_seconds);
    return Number.isFinite(sec) && sec > 0 ? clockMs(sec) : Infinity;
}

// Some Media VOD responses still carry the first part's length at top level.
function playbackDuration(vod) {
    const joinedMs = Number(joinedRecording(vod)?.duration_ms);
    if (Number.isFinite(joinedMs) && joinedMs > 0) return joinedMs / 1000;
    const exact = exactVodMs(vod);
    return Number.isFinite(exact) ? exact / 1000 : Number(vod?.duration) || 0;
}

/** The stream-time intervals the parts actually recorded, from one resolved mapping (or null).
 *  Sound merging partitions by these BEFORE it merges, so a cue in one part (or the gap before
 *  the next) can never swallow the next part's opening. */
function streamBounds(vod, mapping) {
    if (!mapping) return null;
    if (mapping.parts) {
        const bounds = mapping.parts.filter((pt) => pt.stream_offset_sec != null).map((pt) => {
            const start = clockMs(pt.stream_offset_sec);
            return { start: start / 1000, end: (start + clockMs(pt.duration_sec)) / 1000 };
        });
        return bounds.length ? bounds : null;
    }
    if ('part' in mapping && mapping.part) {
        const start = clockMs(mapping.part.at);
        const len = Math.min(mapping.part.end != null ? clockMs(mapping.part.end) - start : Infinity, exactVodMs(vod));
        return Number.isFinite(len) && len > 0 ? [{ start: start / 1000, end: (start + len) / 1000 }] : null;
    }
    return null;
}

async function inVodTime(vod, rows, key, { round = true, mapping = undefined } = {}) {
    const fix = (ms) => (round ? Math.round(ms / 1000) * 1000 : Math.round(ms));
    function cue(row, start, end, first, last) {
        const a = fix(start), b = end == null ? null : fix(end);
        // Resolve both bounds on raw stream time first; the output's rounding must
        // neither lend a part time in its neighbour nor collapse an interval.
        if (!(a >= first && a < last) || (b != null && !(b > a && b <= last))) return null;
        return { ...row, [key]: a / 1000, ...(b != null ? { end: b / 1000 } : {}) };
    }
    const recording = joinedRecording(vod);
    if (recording) {
        const recordings = require('../streaming/recordings');
        // A caller that already resolved the mapping (22:21) passes it in: verify and map
        // read the SAME parts, so a recording finalized between two reads can never publish
        // stream times under a verification made against a different mapping.
        const parts = mapping && mapping.parts ? mapping.parts : await recordings.presentParts(recording);
        // Both endpoints resolve against the SAME part (23:51): parts are half-open
        // [offset, offset+duration), so an exact boundary instant belongs to the part
        // starting there. The start mapper's closed interval disagreed with the end
        // clamp's half-open one: a cue starting at a part's last instant (or in the gap
        // right after it) escaped the clamp and was drawn over the next part.
        const bounds = parts.filter((pt) => pt.stream_offset_sec != null).map((pt) => ({
            stream: clockMs(pt.stream_offset_sec), start: clockMs(pt.start_sec), duration: clockMs(pt.duration_sec),
        }));
        return rows.map((r) => {
            const source = clockMs(r[key]);
            const part = bounds.find((pt) => source >= pt.stream && source < pt.stream + pt.duration);
            if (!part) return null;
            const at = part.start + (source - part.stream);
            // A cue that begins before a gap can't play over the next part.
            const last = part.start + part.duration;
            const end = r.end == null ? null : Math.min(at + (clockMs(r.end) - source), last);
            if (end != null && !(end > at)) return null;
            return cue(r, at, end, part.start, last);
        }).filter(Boolean);
    }
    const part = mapping && 'part' in mapping ? mapping.part : await require('../streaming/stream-history').partForVod(vod.id);
    if (!part || !partMatchesVod(part, vod)) return rows;
    // The shorter VERIFIED playable bound (03:51): an open history row (no end) must not
    // bypass the finalized VOD's own duration -- a 60 s VOD accepts no cue past 60 s.
    const start = clockMs(part.at);
    const len = Math.min(part.end != null ? clockMs(part.end) - start : Infinity, exactVodMs(vod));
    if (!Number.isFinite(len) || !(len > 0)) return []; // no finite bound: expose no cues (04:08)
    // Same half-open bounds as the joined branch (03:27): a start at the part's exact
    // end instant is outside it, and an end past the part clamps to the part end --
    // a direct 60 s part must not accept a 60 s start or return a 70 s end.
    return rows.map((r) => {
        const rel = clockMs(r[key]) - start;
        if (!(rel >= 0 && rel < len)) return null;
        const end = r.end == null ? null : Math.min(clockMs(r.end) - start, len);
        if (end != null && !(end > rel)) return null;
        return cue(r, rel, end, 0, len);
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
    const recording = joinedRecording(vod);
    if (recording) {
        const parts = await require('../streaming/recordings').presentParts(recording);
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
    const vodBound = exactVodMs(vod) / 1000;
    // Finite AND positive (04:08): both bounds missing must not pass as a verified
    // bound -- Infinity > 0 is not timing a publisher may expose cues against.
    const bound = Math.min(endBound, vodBound);
    return Number.isFinite(bound) && bound > 0 ? { part } : null;
}

module.exports = { inVodTime, mappingVerified, clockMapping, playbackDuration, streamBounds, exactVodMs };
