'use strict';
/**
 * What OpenVibe.AI stores for POST /v1/audio/descriptions events (its server/providers/descriptions.js soundCues,
 * written out here independently of Live's code, for the tags these tests use): each event becomes a cue of at least
 * 1.5 s (music: 3 s), same-tag cues within 4 s merge up to 6 s, times round to 0.01 s, and nothing is clamped to the
 * object's length. Tests use it to check that no stored cue crosses a cut or the end of the file.
 */
const TAGS = { Laughter: ['laughter', 0.7], Applause: ['applause', 0.7], Bark: ['dog barking', 0.8] };

function aiStoredCues(events) {
    const raw = [];
    for (const e of events || []) {
        const start = Math.max(0, Number(e.start_sec));
        const end = Number(e.end_sec) > start ? Number(e.end_sec) : start + 1.5;
        if (e.label === 'Music') { if (Number(e.confidence) >= 0.5) raw.push({ start, end: start + 3, sound: 'music' }); continue; }
        const t = TAGS[e.label];
        if (t && Number(e.confidence) >= t[1]) raw.push({ start, end, sound: t[0] });
    }
    raw.sort((a, b) => a.start - b.start || a.sound.localeCompare(b.sound));
    const out = [], last = new Map();
    for (const c of raw) {
        const prev = last.get(c.sound);
        if (prev && c.start - prev.end <= 4) {
            if (c.sound !== 'music') prev.end = Math.min(prev.start + 6, Math.max(prev.end, c.end));
            continue;
        }
        const cue = { start: c.start, end: Math.min(c.start + 6, Math.max(c.start + 1.5, c.end)), sound: c.sound };
        out.push(cue);
        last.set(c.sound, cue);
    }
    return out.map((c) => ({ start: Math.round(c.start * 100) / 100, end: Math.round(c.end * 100) / 100, sound: c.sound }));
}

/** Every cue starts inside one segment ([start, end) seconds) and ends by that segment's end. */
function insideSegments(cues, segments) {
    return cues.every((c) => segments.some((s) => c.start >= s.start && c.start < s.end && c.end <= s.end + 1e-9));
}

module.exports = { aiStoredCues, insideSegments };
