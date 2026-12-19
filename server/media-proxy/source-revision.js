'use strict';
const crypto = require('crypto');

/**
 * The source revision of a recording as presented on the VOD detail read: a content hash
 * over Media's issued content_revision for the primary file and every joined part, plus
 * the presented timeline and joined-part mapping. Binding to Media's per-object revision
 * (its verified content hash, size and object identity) means replacing a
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

const wholeOf = (v) => {
    if (typeof v !== 'number' && (typeof v !== 'string' || !/^\d+$/.test(v))) return null;
    const n = Number(v);
    return Number.isSafeInteger(n) && n >= 0 ? n : null;
};
const idOf = (v) => wholeOf(v) || null;

/** Compare Media detail responses to Media detail responses. Preserve raw missing offsets
 * (Live may fill these from history), exact ms geometry, and the presentation mode. A
 * standalone VOD (including a one-part recording) is not interchangeable with a join. */
function mediaPlanOf(vod) {
    const id = idOf(vod?.id);
    const content = revOf(vod?.content_revision);
    const duration = num(vod?.duration_seconds ?? vod?.duration);
    const stream = vod?.stream_id == null ? null : idOf(vod.stream_id);
    if (!id || !content || duration == null || duration <= 0 || (vod.stream_id != null && !stream)) return null;
    const rec = vod.recording;
    let joined = null;
    if (rec != null) {
        if (!Array.isArray(rec.parts) || !rec.parts.length || rec.parts.length > 200) return null;
        if (rec.parts.length > 1) {
            const first = idOf(rec.vod_id);
            const length = wholeOf(rec.duration_ms);
            if (!first || !length || typeof rec.id !== 'string' || !rec.id) return null;
            const ids = new Set();
            const parts = [];
            for (const p of rec.parts) {
                const part = idOf(p?.vod_id);
                const start = wholeOf(p?.start_ms);
                const duration = wholeOf(p?.duration_ms);
                const gap = p?.gap_before_ms == null ? 0 : wholeOf(p.gap_before_ms);
                const offset = p?.stream_offset_ms == null ? null : wholeOf(p.stream_offset_ms);
                if (!part || ids.has(part) || start == null || !duration || gap == null || (p.stream_offset_ms != null && offset == null)) return null;
                ids.add(part);
                parts.push({ part, start, duration, gap, offset });
            }
            if (!ids.has(first) || !ids.has(id)) return null;
            parts.sort((a, b) => a.start - b.start || a.part - b.part);
            // Signed HLS URLs can differ between reads; master availability, not a token,
            // changes whether the primary presents a joined recording or its physical part.
            joined = { id: rec.id, first, length, hasMaster: Boolean(rec.hls_url), parts };
        }
    }
    return JSON.stringify({ id, stream, content, duration, joined });
}

/** Bounded corroboration, not a transactional Media/Live snapshot or audience proof.
 * Keep the ordinary detail playable when any dependency fails or the request expires. */
async function verifiedSourceRevision(vod, mediaPlan, { readVod, presentCurrent, timeoutMs = 1500 }) {
    if (!mediaPlan) return null;
    const ctl = new AbortController();
    let timer;
    const deadline = new Promise((resolve) => {
        timer = setTimeout(() => { ctl.abort(); resolve(null); }, timeoutMs);
    });
    const prove = async () => {
        const before = await readVod(vod.id, ctl.signal);
        if (ctl.signal.aborted || mediaPlanOf(before) !== mediaPlan) return null;
        const id = idOf(vod.id);
        const partStamps = new Map([[id, before]]);
        const queue = [...new Set((vod.recording?.parts || []).map((p) => idOf(p?.vod_id)))].filter((part) => part !== id);
        if (queue.includes(null)) return null;
        const workers = Array.from({ length: Math.min(4, queue.length) }, async () => {
            while (queue.length && !ctl.signal.aborted) {
                const part = queue.shift();
                const read = await readVod(part, ctl.signal).catch(() => null);
                if (idOf(read?.id) === part && revOf(read?.content_revision)) partStamps.set(part, read);
            }
        });
        await Promise.all(workers);
        if (ctl.signal.aborted) return null;
        const expected = sourceRevisionOf(vod, partStamps);
        if (!expected) return null;
        // After the part reads, apply the current local stream/history projection to the
        // Media plan already observed. The last Media read must still verify that plan;
        // no work after it can stamp a plan that changed during the local lookup.
        const current = await presentCurrent(before);
        if (ctl.signal.aborted || sourceRevisionOf(current, partStamps) !== expected) return null;
        const after = await readVod(vod.id, ctl.signal);
        return !ctl.signal.aborted && mediaPlanOf(after) === mediaPlan ? expected : null;
    };
    try { return await Promise.race([prove().catch(() => null), deadline]); }
    finally { clearTimeout(timer); }
}

/** The presented clip plan: clip id, source vod id and the exact window, validated
 * like the VOD timeline (blank/bool/object values are unknown, never coerced).
 * Null when any part is unknown or the window is empty/inverted. */
function clipPlanOf(clip) {
    const id = idOf(clip?.id);
    const vodId = idOf(clip?.vod_id);
    const start = num(clip?.start_time);
    const end = num(clip?.end_time);
    if (!id || !vodId || start == null || start < 0 || end == null || end <= start) return null;
    return JSON.stringify({ id, vod_id: vodId, start_time: start, end_time: end });
}

/** The clip snapshot stamp (#692 clip gating): the clip id and its exact presented
 * window bound to the source recording's verified revision -- a re-trim, a re-pointed
 * source or a replaced source file each move it. The VOD stamp alone proves nothing
 * about a clip's window, so clips never borrow it directly. */
function clipSourceRevisionOf(clip, sourceStamp) {
    const plan = clipPlanOf(clip);
    const rev = revOf(sourceStamp);
    if (!plan || !rev) return null;
    const { id, vod_id, start_time, end_time } = JSON.parse(plan);
    const canonical = { v: 1, kind: 'clip', id, vod_id, start_time, end_time, source_revision: rev };
    return crypto.createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
}

/** Bounded corroboration for the clip stamp, mirroring verifiedSourceRevision: the
 * presented clip plan must still verify after the source's own stamp is proved fresh,
 * inside one short deadline. Optional proof only -- expiry or any mismatch is no
 * stamp, and the detail answer is never held past the budget. */
async function verifiedClipSourceRevision(clip, clipPlan, { readClip, readVod, presentCurrent, timeoutMs = 1500 }) {
    if (!clipPlan) return null;
    const ctl = new AbortController();
    let timer;
    const deadline = new Promise((resolve) => {
        timer = setTimeout(() => { ctl.abort(); resolve(null); }, timeoutMs);
    });
    const prove = async () => {
        const before = await readClip(clip.id, ctl.signal);
        if (ctl.signal.aborted || clipPlanOf(before) !== clipPlan) return null;
        const vodId = idOf(before.vod_id);
        if (!vodId) return null;
        const sourceRaw = await readVod(vodId, ctl.signal);
        if (ctl.signal.aborted || idOf(sourceRaw?.id) !== vodId) return null;
        const sourcePlan = mediaPlanOf(sourceRaw);
        if (!sourcePlan) return null;
        // The presented source is the locally projected snapshot (stream timeline +
        // part offset), as on the VOD detail read: the raw Media read alone carries
        // no timeline to stamp. Its plan is the raw read's plan (times are not in it).
        const presented = await presentCurrent(sourceRaw).catch(() => null);
        if (ctl.signal.aborted || !presented || idOf(presented.id) !== vodId) return null;
        const sourceStamp = await verifiedSourceRevision(presented, sourcePlan, { readVod, presentCurrent, timeoutMs });
        if (ctl.signal.aborted || !sourceStamp) return null;
        const after = await readClip(clip.id, ctl.signal);
        if (ctl.signal.aborted || clipPlanOf(after) !== clipPlan) return null;
        return clipSourceRevisionOf(after, sourceStamp);
    };
    try { return await Promise.race([prove().catch(() => null), deadline]); }
    finally { clearTimeout(timer); }
}

module.exports = { sourceRevisionOf, mediaPlanOf, verifiedSourceRevision, clipPlanOf, clipSourceRevisionOf, verifiedClipSourceRevision };
