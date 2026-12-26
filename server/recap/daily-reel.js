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
const DECIMAL_SECONDS = /^\+?(\d*)(?:\.(\d*))?(?:e([+-]?\d+))?$/i;
const powerOfTen = (scale) => 10n ** BigInt(scale);

// Number durations use their canonical decimal representation. Keep original decimal digits when supplied as text.
function exactSeconds(value, number) {
    const text = typeof value === 'string' ? DECIMAL_SECONDS.exec(value.trim()) : null;
    const [, whole, fraction = '', exponent = '0'] = text || DECIMAL_SECONDS.exec(String(number));
    const scale = fraction.length - Number(exponent);
    const units = BigInt(whole + fraction);
    return scale >= 0 ? { units, scale } : { units: units * powerOfTen(-scale), scale: 0 };
}

function parseTime(value) {
    const raw = value == null ? '' : String(value).trim();
    if (!raw) return NaN;
    if (/^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?$/.test(raw)) {
        return Date.parse(raw.replace(' ', 'T') + 'Z');
    }
    return Date.parse(raw);
}

function sourceTimeOf(c) {
    for (const key of ['start_time', 'start_s', 'start_seconds', 'start_sec']) {
        if (c[key] == null) continue;
        const n = Number(c[key]);
        if (Number.isFinite(n)) return n;
    }
    return 0;
}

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
        const when = parseTime(stream.started_at || stream.ended_at || '');
        if (!Number.isFinite(when) || when < bounds.startMs || when >= bounds.endMs) continue;
        const streamId = Number(stream.id != null ? stream.id : r.stream_id);
        if (!Number.isSafeInteger(streamId) || streamId <= 0) continue;
        for (const c of (Array.isArray(r.clips) ? r.clips : [])) {
            if (!c || c.id == null) continue;
            if (c.is_public === false || c.is_public === 0 || c.visibility === 'private') continue;
            const value = c.duration_seconds != null ? c.duration_seconds : c.duration;
            const rawDuration = Number(value);
            if (!Number.isFinite(rawDuration) || rawDuration <= 0) continue;
            const durationUs = Math.round(rawDuration * 1000000);
            if (durationUs <= 0 || durationUs > MAX_SECONDS * 1000000) continue;
            const source = sourceTimeOf(c);
            candidates.push({
                clip_id: c.id,
                stream_id: streamId,
                stream_title: String(stream.title || 'Untitled stream').slice(0, 200),
                title: String(c.title || 'Clip').slice(0, 200),
                thumbnail_url: c.thumbnail_url || null,
                duration_seconds: durationUs / 1000000,
                view_count: Math.max(0, Math.round(Number(c.view_count) || 0)),
                started_at: stream.started_at || null,
                _when: when,
                _source: source,
                _at: when + source * 1000,
                _duration: exactSeconds(value, rawDuration),
            });
        }
    }
    // Best clips first for selection; ties stay stable by actual UTC moment then clip id.
    candidates.sort((a, b) => b.view_count - a.view_count || a._at - b._at || String(a.clip_id).localeCompare(String(b.clip_id)));
    const picked = [], seen = new Set();
    let total = { units: 0n, scale: 0 };
    for (const c of candidates) {
        if (picked.length >= MAX_CLIPS) break;
        const key = String(c.clip_id);
        if (seen.has(key)) continue;
        const duration = c._duration;
        const scale = Math.max(total.scale, duration.scale);
        const units = total.units * powerOfTen(scale - total.scale) + duration.units * powerOfTen(scale - duration.scale);
        // Enforce the cap on the whole exact sum. Individually rounded clip display values must not decide selection.
        if (units > BigInt(MAX_SECONDS) * powerOfTen(scale)) continue;
        seen.add(key);
        total = { units, scale };
        picked.push(c);
    }
    // The reel plays in actual UTC moment order so overlapping streams and joined clips read chronologically.
    picked.sort((a, b) => a._at - b._at || String(a.clip_id).localeCompare(String(b.clip_id)));
    return {
        day: bounds.day,
        clip_count: picked.length,
        total_duration_seconds: Number(`${total.units}e-${total.scale}`),
        clips: picked.map(({ _when, _source, _at, _duration, ...c }) => c),
    };
}

module.exports = { buildDailyReel, utcDayBounds, MAX_CLIPS, MAX_SECONDS };
