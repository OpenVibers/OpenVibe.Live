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
// Timeline fields are validated before any coercion: a blank, null, boolean or
// object value is unknown -- never Number()'s 0/1. A missing joined start_sec
// must not hash the same as a real zero.
function num(v) {
    if (v == null || typeof v === 'boolean' || typeof v === 'object') return null;
    if (typeof v === 'string' && v.trim() === '') return null;
    const n = Number(v);
    return Number.isFinite(n) ? Math.round(n * 1000) / 1000 : null;
}

const TS_RE = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,6}))?)?(Z|z|[+-]\d{2}:?\d{2})?$/;

/** A timestamp as epoch ms, or null: the DB form ('YYYY-MM-DD HH:mm:ss', read as UTC)
 * and ISO forms are accepted; components must round-trip (no month 13, no Feb 30),
 * and a malformed string is unknown, never a stamp over garbage. */
function instantMs(v) {
    if (typeof v !== 'string') return null;
    const m = TS_RE.exec(v.trim());
    if (!m) return null;
    const y = +m[1], mo = +m[2], d = +m[3], h = +m[4], mi = +m[5], s = +(m[6] || 0);
    const ms0 = m[7] ? Math.round(Number('0.' + m[7]) * 1000) : 0;
    let ms = Date.UTC(y, mo - 1, d, h, mi, s, ms0);
    const dt = new Date(ms);
    if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d
        || dt.getUTCHours() !== h || dt.getUTCMinutes() !== mi || dt.getUTCSeconds() !== s) return null;
    const tz = m[8];
    if (tz && tz !== 'Z' && tz !== 'z') {
        const tm = /^([+-])(\d{2}):?(\d{2})$/.exec(tz);
        const oh = +tm[2], om = +tm[3];
        if (oh > 23 || om > 59) return null;
        ms += (tm[1] === '+' ? -1 : 1) * (oh * 60 + om) * 60000;
    }
    return ms;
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
    if (duration == null || duration <= 0) return null;
    const startMs = instantMs(vod.stream_started_at);
    if (startMs == null) return null;
    const endMs = vod.stream_ended_at != null ? instantMs(vod.stream_ended_at) : null;
    if (vod.stream_ended_at != null && endMs == null) return null;
    const ownOffset = vod.stream_offset_sec != null ? num(vod.stream_offset_sec) : null;
    if (vod.stream_offset_sec != null && (ownOffset == null || ownOffset < 0)) return null;
    let parts = null;
    let recVodId = null;
    if (rec) {
        const recDuration = num(rec.duration_seconds);
        const recStart = num(rec.start_sec);
        if (rec.id == null || recDuration == null || recDuration <= 0 || recStart == null || recStart < 0) return null;
        if (rec.vod_id != null) {
            recVodId = (typeof rec.vod_id === 'boolean' || typeof rec.vod_id === 'object' || String(rec.vod_id).trim() === '') ? NaN : Number(rec.vod_id);
            if (!Number.isFinite(recVodId)) return null;
        }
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
        // Canonical instants: the DB form and the same moment in ISO hash identically,
        // and only a validated instant ever reaches the hash.
        stream_started_at: new Date(startMs).toISOString(),
        stream_ended_at: endMs != null ? new Date(endMs).toISOString() : null,
        stream_offset_sec: ownOffset,
        recording: rec ? {
            id: String(rec.id),
            vod_id: recVodId,
            joined: !!rec.joined,
            duration_seconds: num(rec.duration_seconds),
            start_sec: num(rec.start_sec),
            parts,
        } : null,
    };
    return crypto.createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
}

module.exports = { sourceRevisionOf };
