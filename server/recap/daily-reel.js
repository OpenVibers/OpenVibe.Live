'use strict';
/**
 * Automatic daily recap reels (plan-media-brain item 160): one reel per channel per UTC day, built from the
 * public clips already gathered into that day's after-show reports. Pure and deterministic: the route decides
 * report visibility; this module only validates the UTC day, filters to public clips, dedupes by clip id and caps
 * the reel to 12 clips / 180 seconds so every reader gets the same small reel.
 */
const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_CLIPS = 12;
const MAX_SECONDS = 180;

function utcDayBounds(day) {
    const s = String(day == null ? '' : day);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return null;
    const startMs = Date.parse(`${s}T00:00:00.000Z`);
    if (!Number.isFinite(startMs)) return null;
    if (new Date(startMs).toISOString().slice(0, 10) !== s) return null;
    return { day: s, startMs, endMs: startMs + DAY_MS };
}

function buildDailyReel(recaps, day) {
    const bounds = utcDayBounds(day);
    if (!bounds) throw Object.assign(new Error('Invalid UTC day (YYYY-MM-DD expected)'), { code: 'recap.invalid_day' });
    const candidates = [];
    for (const r of (Array.isArray(recaps) ? recaps : [])) {
        const stream = r && r.stream;
        if (!stream) continue;
        const when = Date.parse(stream.started_at || stream.ended_at || '');
        if (!Number.isFinite(when) || when < bounds.startMs || when >= bounds.endMs) continue;
        const streamId = Number(stream.id != null ? stream.id : r.stream_id);
        if (!Number.isSafeInteger(streamId) || streamId <= 0) continue;
        for (const c of (Array.isArray(r.clips) ? r.clips : [])) {
            if (!c || c.id == null) continue;
            if (c.is_public === false || c.is_public === 0 || c.visibility === 'private') continue;
            const duration = Math.round(Number(c.duration_seconds != null ? c.duration_seconds : c.duration) || 0);
            if (duration <= 0 || duration > MAX_SECONDS) continue;
            candidates.push({
                clip_id: c.id,
                stream_id: streamId,
                stream_title: String(stream.title || 'Untitled stream').slice(0, 200),
                title: String(c.title || 'Clip').slice(0, 200),
                thumbnail_url: c.thumbnail_url || null,
                duration_seconds: duration,
                view_count: Math.max(0, Math.round(Number(c.view_count) || 0)),
                started_at: stream.started_at || null,
                _when: when,
            });
        }
    }
    // Best clips first for selection; ties stay stable by stream time then clip id.
    candidates.sort((a, b) => b.view_count - a.view_count || a._when - b._when || String(a.clip_id).localeCompare(String(b.clip_id)));
    const picked = [], seen = new Set();
    let total = 0;
    for (const c of candidates) {
        if (picked.length >= MAX_CLIPS) break;
        const key = String(c.clip_id);
        if (seen.has(key)) continue;
        if (total + c.duration_seconds > MAX_SECONDS) continue;
        seen.add(key);
        total += c.duration_seconds;
        picked.push(c);
    }
    // The reel plays in stream-time order so a daily recap reads chronologically.
    picked.sort((a, b) => a._when - b._when || String(a.clip_id).localeCompare(String(b.clip_id)));
    return {
        day: bounds.day,
        clip_count: picked.length,
        total_duration_seconds: total,
        clips: picked.map(({ _when, ...c }) => c),
    };
}

module.exports = { buildDailyReel, utcDayBounds, MAX_CLIPS, MAX_SECONDS };
