'use strict';
const crypto = require('crypto');

/**
 * The source revision of a recording as presented on the VOD detail read: a content hash
 * over everything a caption track generated from this snapshot depends on -- Media's own
 * row revision (updated_at) for the primary file and every joined part, their file
 * identities, the timeline (duration, stream start/end, part offset), and the joined-part
 * mapping (vod, start, duration, stream offset, gap). Binding to Media's content revision
 * rather than a URL means replacing a file at the same path still moves the stamp.
 *
 * No complete proof, no stamp: the caller omits source_revision entirely unless the
 * primary row revision, timeline base, file identity and (for a joined recording) every
 * part's row revision are all present in the snapshot. Title and counters stay out;
 * visibility stays out too -- access is rechecked at serve time, and matching a revision
 * is never itself authorization. This proves the VOD's content identity only: it says
 * nothing about a clip's window inside the source or who may see either.
 */
function num(v) {
    const n = Number(v);
    return Number.isFinite(n) ? Math.round(n * 1000) / 1000 : null;
}

function fileOf(v) {
    if (!v) return null;
    const f = v.file_path != null && String(v.file_path) ? String(v.file_path) : (v.file_url != null && String(v.file_url) ? String(v.file_url) : null);
    return f;
}

function sourceRevisionOf(vod, partStamps) {
    if (!vod || vod.id == null) return null;
    const rec = vod.recording && typeof vod.recording === 'object' ? vod.recording : null;
    const duration = num(vod.duration_seconds != null ? vod.duration_seconds : vod.duration);
    const file = fileOf(vod);
    // Complete proof or nothing: row revision, timeline base and file identity are the
    // minimum that ties a generated track to this exact content.
    if (vod.updated_at == null || String(vod.updated_at) === '') return null;
    if (duration == null || vod.stream_started_at == null || String(vod.stream_started_at) === '') return null;
    if (!file) return null;
    let parts = null;
    if (rec) {
        if (rec.id == null || !Array.isArray(rec.parts) || !rec.parts.length) return null;
        parts = [];
        for (const p of rec.parts) {
            const stamp = p && partStamps ? partStamps.get(Number(p.vod_id)) : null;
            if (!p || !stamp || stamp.updated_at == null || String(stamp.updated_at) === '' || !fileOf(stamp)) return null;
            parts.push({
                vod_id: Number(p.vod_id),
                start_sec: num(p.start_sec), duration_sec: num(p.duration_sec),
                stream_offset_sec: p.stream_offset_sec != null ? num(p.stream_offset_sec) : null,
                gap_before_sec: p.gap_before_sec != null ? num(p.gap_before_sec) : null,
                updated_at: String(stamp.updated_at), file: fileOf(stamp),
            });
        }
        parts.sort((a, b) => ((a.start_sec ?? 0) - (b.start_sec ?? 0)) || ((a.vod_id ?? 0) - (b.vod_id ?? 0)));
    }
    const canonical = {
        v: 2, kind: 'vod', id: Number(vod.id),
        updated_at: String(vod.updated_at), file,
        duration_seconds: duration,
        part_duration_seconds: num(vod.part_duration_seconds),
        stream_started_at: String(vod.stream_started_at),
        stream_ended_at: vod.stream_ended_at != null ? String(vod.stream_ended_at) : null,
        stream_offset_sec: vod.stream_offset_sec != null ? num(vod.stream_offset_sec) : null,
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
