'use strict';
const crypto = require('crypto');

/**
 * The source revision of a recording as presented on the VOD detail read: a content hash
 * over Media's issued content_revision for the primary file and every joined part, plus
 * the presented timeline and joined-part mapping. Binding to Media's per-object revision
 * (its recorded bytes facts: content hash, size, canonical location) means replacing a
 * file at the same path still moves the stamp, and a part replaced under the recording
 * moves it too.
 *
 * No complete proof, no stamp: the caller omits source_revision entirely unless the
 * primary and every part carry a well-formed content_revision, the timeline is known
 * (positive duration, stream start) and every part's geometry is finite and sane.
 * Title and counters stay out; visibility stays out too -- access is rechecked at serve
 * time, and matching a revision is never itself authorization. This proves the VOD's
 * content identity only: it says nothing about a clip's window inside the source.
 */
function num(v) {
    const n = Number(v);
    return Number.isFinite(n) ? Math.round(n * 1000) / 1000 : null;
}

const REV_RE = /^[0-9a-f]{64}$/;
const revOf = (v) => (typeof v === 'string' && REV_RE.test(v) ? v : null);

function sourceRevisionOf(vod, partStamps) {
    if (!vod || vod.id == null) return null;
    const rec = vod.recording && typeof vod.recording === 'object' ? vod.recording : null;
    const duration = num(vod.duration_seconds != null ? vod.duration_seconds : vod.duration);
    const primaryRev = revOf(vod.content_revision);
    // Complete proof or nothing: issued revision, known timeline, sane geometry.
    if (!primaryRev) return null;
    if (duration == null || duration <= 0 || vod.stream_started_at == null || String(vod.stream_started_at) === '') return null;
    const ownOffset = vod.stream_offset_sec != null ? num(vod.stream_offset_sec) : null;
    if (vod.stream_offset_sec != null && (ownOffset == null || ownOffset < 0)) return null;
    let parts = null;
    if (rec) {
        const recDuration = num(rec.duration_seconds);
        const recStart = num(rec.start_sec);
        if (rec.id == null || recDuration == null || recDuration <= 0 || recStart == null || recStart < 0) return null;
        if (!Array.isArray(rec.parts) || !rec.parts.length) return null;
        parts = [];
        for (const p of rec.parts) {
            const stamp = p && partStamps ? partStamps.get(Number(p.vod_id)) : null;
            const partRev = stamp ? revOf(stamp.content_revision) : null;
            const start = p ? num(p.start_sec) : null;
            const dur = p ? num(p.duration_sec) : null;
            const off = p && p.stream_offset_sec != null ? num(p.stream_offset_sec) : null;
            const gap = p && p.gap_before_sec != null ? num(p.gap_before_sec) : null;
            if (!p || !partRev || start == null || start < 0 || dur == null || dur <= 0 || off == null || off < 0 || gap == null || gap < 0) return null;
            parts.push({
                vod_id: Number(p.vod_id), start_sec: start, duration_sec: dur,
                stream_offset_sec: off, gap_before_sec: gap, content_revision: partRev,
            });
        }
        parts.sort((a, b) => ((a.start_sec ?? 0) - (b.start_sec ?? 0)) || ((a.vod_id ?? 0) - (b.vod_id ?? 0)));
    }
    const canonical = {
        v: 3, kind: 'vod', id: Number(vod.id),
        content_revision: primaryRev,
        duration_seconds: duration,
        part_duration_seconds: num(vod.part_duration_seconds),
        stream_started_at: String(vod.stream_started_at),
        stream_ended_at: vod.stream_ended_at != null ? String(vod.stream_ended_at) : null,
        stream_offset_sec: ownOffset,
        recording: rec ? {
            id: String(rec.id),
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
