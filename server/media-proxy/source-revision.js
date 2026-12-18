'use strict';
const crypto = require('crypto');

/**
 * The source revision of a recording as presented on the VOD detail read: a content hash
 * over everything a caption track generated from this snapshot depends on -- the timeline
 * (duration, stream start/end, part offset), the file identity, and the joined-part
 * mapping (vod, start, duration, stream offset, gap). Title, visibility and counters are
 * deliberately excluded: they do not change what the audio says or when it lands, and
 * access is rechecked separately at serve time. The same presented VOD always hashes the
 * same; any relevant mutation (re-encode to a new file, retime, re-join) changes it, so a
 * caption track stamped with this value at generation time can be compared against the
 * current value to prove the bytes still belong to this source.
 */
function num(v) {
    const n = Number(v);
    return Number.isFinite(n) ? Math.round(n * 1000) / 1000 : null;
}

function sourceRevisionOf(vod) {
    if (!vod || vod.id == null) return null;
    const rec = vod.recording && typeof vod.recording === 'object' ? vod.recording : null;
    const parts = rec && Array.isArray(rec.parts) ? rec.parts.map((p) => ({
        vod_id: p && p.vod_id != null ? Number(p.vod_id) : null,
        start_sec: p ? num(p.start_sec) : null,
        duration_sec: p ? num(p.duration_sec) : null,
        stream_offset_sec: p && p.stream_offset_sec != null ? num(p.stream_offset_sec) : null,
        gap_before_sec: p && p.gap_before_sec != null ? num(p.gap_before_sec) : null,
    })).sort((a, b) => ((a.start_sec ?? 0) - (b.start_sec ?? 0)) || ((a.vod_id ?? 0) - (b.vod_id ?? 0))) : null;
    const canonical = {
        v: 1, kind: 'vod', id: Number(vod.id),
        duration_seconds: num(vod.duration_seconds != null ? vod.duration_seconds : vod.duration),
        part_duration_seconds: num(vod.part_duration_seconds),
        stream_started_at: vod.stream_started_at != null ? String(vod.stream_started_at) : null,
        stream_ended_at: vod.stream_ended_at != null ? String(vod.stream_ended_at) : null,
        stream_offset_sec: vod.stream_offset_sec != null ? num(vod.stream_offset_sec) : null,
        file_path: vod.file_path != null ? String(vod.file_path) : null,
        file_url: vod.file_url != null ? String(vod.file_url) : null,
        recording: rec ? {
            id: rec.id != null ? String(rec.id) : null,
            vod_id: rec.vod_id != null ? Number(rec.vod_id) : null,
            joined: !!rec.joined,
            duration_seconds: num(rec.duration_seconds),
            start_sec: num(rec.start_sec),
            parts,
        } : null,
    };
    return crypto.createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
}

module.exports = { sourceRevisionOf };
