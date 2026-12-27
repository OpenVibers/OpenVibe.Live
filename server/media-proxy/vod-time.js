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

// The VOD's own exact playable length in ms, or null. Media's VOD detail carries whole seconds
// only (vods.duration_seconds is a rounded bigint: an 8.3 s part says 8); the exact timeline
// length of a recorded part rides in recording.this_part.duration_ms (and in that part's row
// of recording.parts). Never a top-level duration_ms: Media sends none.
function exactVodMs(vod) {
    const rec = vod?.recording;
    if (!rec || typeof rec !== 'object') return null;
    const mine = (p) => p && typeof p === 'object' && Number(p.vod_id) === Number(vod.id)
        && Number.isFinite(Number(p.duration_ms)) && Number(p.duration_ms) > 0;
    const part = mine(rec.this_part) ? rec.this_part : (Array.isArray(rec.parts) ? rec.parts.find(mine) : null);
    return part ? Math.round(Number(part.duration_ms)) : null;
}

function roundedVodMs(vod) {
    const sec = Number(vod?.duration_seconds);
    return Number.isFinite(sec) && sec > 0 ? clockMs(sec) : null;
}

// The verified playable bound of a standalone part, in ms (03:51, Live review): the history
// row's own length, never past the VOD's length -- Media's exact part length when it has one,
// else its whole seconds. An open row on a durationless VOD has no bound (Infinity).
function partBoundMs(vod, part) {
    const start = clockMs(part.at);
    const history = part.end != null && Number.isFinite(Number(part.end)) ? clockMs(part.end) - start : Infinity;
    const own = exactVodMs(vod) ?? roundedVodMs(vod);
    return Math.min(history, own == null ? Infinity : own);
}

// The joined recording's whole length for its first part, else the VOD's own.
function playbackDuration(vod) {
    const joinedMs = Number(joinedRecording(vod)?.duration_ms);
    if (Number.isFinite(joinedMs) && joinedMs > 0) return joinedMs / 1000;
    const own = exactVodMs(vod) ?? roundedVodMs(vod);
    return own != null ? own / 1000 : Number(vod?.duration) || 0;
}

/**
 * ONE resolution of the stream-to-VOD clock (Live review): { parts } for a joined recording,
 * { part } for a VOD that is one part of its stream, { part: null } when no history part exists
 * (the VOD's time is the stream's; a part row of another stream reads as none). Served routes
 * resolve it once and hand the same answer to every step -- partition, map, place, the speech
 * cues are fitted around -- so cues and speech can never move by different parts, and a lookup
 * that fails is a failed answer, never a second, different clock behind an unpartitioned merge.
 * strict: a failed read throws rather than read as "no part".
 */
async function resolveMapping(vod, { strict = false } = {}) {
    const recording = joinedRecording(vod);
    if (recording) return { parts: await require('../streaming/recordings').presentParts(recording, { strict }) };
    const part = await require('../streaming/stream-history').partForVod(vod.id, { strict });
    return { part: part && partMatchesVod(part, vod) ? part : null };
}

const finite = (v) => (v != null && String(v).trim() !== '' && Number.isFinite(Number(v)) ? Number(v) : null);
const vodLength = (vod) => {
    const n = finite(vod && vod.duration_seconds) ?? finite(vod && vod.duration);
    return n != null && n > 0 ? n : null;
};
// The VOD's own length in seconds for the speech and fitting bounds: Media's exact part length
// when it has one (an 8.3 s part is not 8 s), else its whole seconds (or `duration`).
const ownLength = (vod) => {
    const exact = exactVodMs(vod);
    return exact != null ? exact / 1000 : vodLength(vod);
};

// The clock's segments in ms: where the VOD plays recorded stream time, half-open
// [start, end) in VOD time, each with the stream instant it starts at. null = identity
// (no part: rows are already in the VOD's time); [] = a part with no finite bound.
function segmentsMs(vod, mapping) {
    if (mapping && mapping.parts) {
        return mapping.parts.filter((pt) => pt.stream_offset_sec != null).map((pt) => {
            const start = clockMs(pt.start_sec);
            return { start, end: start + clockMs(pt.duration_sec), stream: clockMs(pt.stream_offset_sec) };
        });
    }
    const part = mapping && 'part' in mapping ? mapping.part : null;
    if (!part || !partMatchesVod(part, vod)) return null;
    const len = partBoundMs(vod, part);
    return Number.isFinite(len) && len > 0 ? [{ start: 0, end: len, stream: clockMs(part.at) }] : [];
}

/** The clock's segments in seconds ({ start, end, stream }), the identity one bounded by the
 *  VOD's own length (end Infinity when Media gave none). Publishers and description placement
 *  keep every cue inside ONE segment: a cue never crosses a cut or the end of the file. */
function vodSegments(vod, mapping) {
    const segs = segmentsMs(vod, mapping);
    if (segs == null) {
        const own = exactVodMs(vod) ?? roundedVodMs(vod);
        return [{ start: 0, end: own == null ? Infinity : own / 1000, stream: 0 }];
    }
    return segs.map((s) => ({ start: s.start / 1000, end: s.end / 1000, stream: s.stream / 1000 }));
}

/**
 * Spoken intervals [{ start, end }] (stream time, s) in the VOD's time, or null when the mapping
 * cannot place them. An interval is an obstacle, not a cue: BOTH endpoints map, and it is CLIPPED
 * to each segment it overlaps (a line that starts before the VOD still covers its first seconds;
 * a line spanning a gap is speech in both parts), never dropped for where it starts, as inVodTime
 * drops a cue. A joined part with no usable offset, or a part VOD with no finite bound, is null
 * (unknown speech), never silence.
 */
function spansInVodTime(vod, spans, mapping) {
    let segs;
    if (joinedRecording(vod)) {
        const parts = mapping && Array.isArray(mapping.parts) ? mapping.parts : null;
        if (!parts) return null;
        for (const pt of parts) {
            const off = finite(pt.stream_offset_sec), start = finite(pt.start_sec), dur = finite(pt.duration_sec);
            // A part with no offset: its speech cannot be placed, and a fitted cue may move into it.
            if (off == null || start == null || dur == null || off < 0 || start < 0 || !(dur > 0)) return null;
        }
        segs = segmentsMs(vod, { parts });
    } else {
        if (!mapping || !('part' in mapping)) return null;
        const part = mapping.part;
        if (!part || !partMatchesVod(part, vod)) {
            segs = null;   // no history part: stream time, as inVodTime reads the cues
        } else {
            const at = finite(part.at);
            if (at == null) return null;
            const history = finite(part.end) != null ? clockMs(part.end) - clockMs(at) : Infinity;
            const own = ownLength(vod);
            const len = Math.min(history, own == null ? Infinity : clockMs(own));
            if (!Number.isFinite(len) || !(len > 0)) return null;
            segs = [{ start: 0, end: len, stream: clockMs(at) }];
        }
    }
    const out = [];
    for (const sp of spans || []) {
        const a = clockMs(sp.start), b = clockMs(sp.end);
        if (!(b > a)) continue;
        if (segs == null) { out.push({ start: a / 1000, end: b / 1000 }); continue; }
        for (const s of segs) {
            const from = Math.max(a, s.stream), to = Math.min(b, s.stream + (s.end - s.start));
            if (to > from) out.push({ start: (s.start + from - s.stream) / 1000, end: (s.start + to - s.stream) / 1000 });
        }
    }
    return out.sort((x, y) => x.start - y.start || x.end - y.end);
}

/**
 * Where the VOD's playable video ends in its own time, from the same resolution (null when nothing verifies it): the
 * joined recording's last part, a history part's end, the VOD's own length (Media's exact length of a standalone
 * part when known); the shortest of those that are known. A VOD whose duration field is missing still ends where its history part
 * ended (no cue may be fitted past it).
 */
function playableEnd(vod, mapping) {
    // The joined recording's first VOD plays the whole recording: its own part's exact length is not its end.
    const vodLen = joinedRecording(vod) ? vodLength(vod) : ownLength(vod);
    let bound = null;
    if (joinedRecording(vod)) {
        const ends = (mapping && Array.isArray(mapping.parts) ? mapping.parts : [])
            .map((pt) => (finite(pt.start_sec) != null && finite(pt.duration_sec) != null ? finite(pt.start_sec) + finite(pt.duration_sec) : null))
            .filter((v) => v != null && v > 0);
        if (ends.length) bound = Math.max(...ends);
    } else if (mapping && mapping.part && partMatchesVod(mapping.part, vod)) {
        const at = finite(mapping.part.at), end = finite(mapping.part.end);
        if (at != null && end != null && end > at) bound = end - at;
    }
    const out = Math.min(bound ?? Infinity, vodLen ?? Infinity);
    return Number.isFinite(out) && out > 0 ? out : null;
}

/**
 * A joined recording's parts as [{ start, end }] in its own time, from the same resolution, or null for a VOD that
 * is one piece of video. A cue fitted between spoken lines stays inside its part, as inVodTime clips it there: across
 * a join the video jumps to another moment of the stream (a reconnect, minutes later).
 */
function playableParts(vod, mapping) {
    if (!joinedRecording(vod)) return null;
    const out = [];
    for (const pt of (mapping && Array.isArray(mapping.parts) ? mapping.parts : [])) {
        const start = finite(pt.start_sec), dur = finite(pt.duration_sec);
        if (start != null && dur != null && start >= 0 && dur > 0) out.push({ start, end: start + dur });
    }
    return out.sort((a, b) => a.start - b.start);
}

/** The stream-time intervals the parts actually recorded, from one resolved mapping (or null).
 *  Sound merging partitions by these BEFORE it merges, so a cue in one part (or the gap before
 *  the next) can never swallow the next part's opening. */
function streamBounds(vod, mapping) {
    const segs = segmentsMs(vod, mapping);
    if (!segs || !segs.length) return null;
    return segs.map((s) => ({ start: s.stream / 1000, end: (s.stream + s.end - s.start) / 1000 }));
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
    // A caller that already resolved the clock (22:21) passes it in: verify, partition and map
    // read the SAME parts, so a recording finalized between two reads can never publish stream
    // times under a verification made against a different mapping.
    const clock = mapping != null ? mapping : await resolveMapping(vod);
    const segs = segmentsMs(vod, clock);
    if (segs == null) return rows;
    // Parts are half-open [offset, offset+duration) in stream time (23:51, 03:27): an exact
    // boundary instant belongs to the part starting there, a start at a part's exact end (or
    // the file's) is outside it, and an end past the part clamps to the part's end -- a cue
    // that begins before a gap can't play over the next part. No finite bound: no cues (04:08).
    return rows.map((r) => {
        const source = clockMs(r[key]);
        const seg = segs.find((s) => source >= s.stream && source < s.stream + (s.end - s.start));
        if (!seg) return null;
        const at = seg.start + (source - seg.stream);
        const end = r.end == null ? null : Math.min(at + (clockMs(r.end) - source), seg.end);
        if (end != null && !(end > at)) return null;
        return cue(r, at, end, seg.start, seg.end);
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
    // Finite AND positive (04:08): both bounds missing must not pass as a verified
    // bound -- Infinity > 0 is not timing a publisher may expose cues against.
    const bound = partBoundMs(vod, part);
    return Number.isFinite(bound) && bound > 0 ? { part } : null;
}

module.exports = { inVodTime, mappingVerified, clockMapping, resolveMapping, playbackDuration, streamBounds, vodSegments, spansInVodTime, playableEnd, playableParts, exactVodMs };
