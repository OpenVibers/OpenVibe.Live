/**
 * descriptions.js — audio-description cues for a VOD or clip (X1, consent plan 2026-10-31, "AI and data").
 *
 * Live already writes what a stream shows (stream_memories: the AI's scene notes at an offset) and what it
 * says (stream_timeline_events: speech rows). A blind or low-vision viewer needs the first told in the
 * silences of the second, so this module turns the two into WebVTT `kind="descriptions"` cues: each scene
 * note becomes a short line placed in a real gap between speech, near the moment it describes.
 *
 * The words are the AI's own, so people are described as written (server/ai/test ai-text-describes-people).
 * The platform line stays: sex acts and pornography are never described (server/ai/explicit.js), and a VOD
 * with any explicit scene note gets no track at all rather than a track that talks around it.
 *
 * Times are the video's own. A stream can be recorded in parts, so the callers move rows with
 * media-proxy/vod-time.js before asking for cues.
 */
'use strict';

const db = require('../db/database');
const { isExplicit } = require('./explicit');

// A description cue is read aloud at roughly this many characters a second; 2 s is the shortest cue that can
// be heard, 8 s the longest that still feels like a description rather than a monologue.
const CHARS_PER_SEC = 13;
const MIN_CUE_SEC = 2;
const MAX_CUE_SEC = 8;
const GAP_PAD_SEC = 0.35;      // air either side of speech, so a cue never starts on the last syllable
const MAX_SHIFT_SEC = 20;      // a note waits for the next real silence, but not across the whole video
const MIN_SPEECH_SEC = 0.2;    // the shortest a spoken line is taken to be (speechSpans)

/** JSON-wrapped model text and stray markup become one plain line of cue text. */
function plainText(value) {
    let text = String(value == null ? '' : value).trim();
    if (text.startsWith('{')) {
        try {
            const o = JSON.parse(text);
            text = String((o && (o.description || o.text || o.caption)) || text);
        } catch { /* not JSON, keep it */ }
    }
    text = db.publicMemoryText(text)
        .replace(/<[^>]*>/g, ' ')
        .replace(/-->/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
    return text;
}

/** The speech spans, merged where they touch so a breath between two phrases is not treated as a gap. */
function speechSpans(rows) {
    const out = [];
    for (const r of (Array.isArray(rows) ? rows : [])) {
        const start = Math.max(0, Number(r.start) || 0);
        const end = Math.max(start + MIN_SPEECH_SEC, Number(r.end == null ? r.end_sec : r.end) || start + 2);
        const last = out[out.length - 1];
        if (last && start <= last.end + 0.5) last.end = Math.max(last.end, end);
        else out.push({ start, end });
    }
    return out.sort((a, b) => a.start - b.start);
}

/**
 * The gap where a cue of `length` seconds fits without touching speech, closest to `at`.
 * Gaps are between speech spans (with GAP_PAD either side); a note that falls inside speech waits
 * for the next gap, and if there is none near it the caller drops the cue rather than speak over
 * the person.
 *
 * `bounds` ({ earliest, latest }, absolute start times) bounds where the cue may start: only a start inside it counts,
 * so a closer gap outside the window can never hide one inside it (a sound caption may start at most 1 s early and
 * 8 s late, sound-captions.js fitToSpeech). Without it the nearest gap wins, as the descriptions track places notes.
 */
function gapStart(at, length, spans, duration, minStart = 0, bounds = null) {
    const gaps = [];
    let cursor = Math.max(0, Number(minStart) || 0);
    for (const s of (spans || [])) {
        const end = Math.max(cursor, s.start - GAP_PAD_SEC);
        if (end - cursor >= length) gaps.push({ start: cursor, end });
        cursor = Math.max(cursor, s.end + GAP_PAD_SEC);
    }
    if (duration - cursor >= length) gaps.push({ start: cursor, end: duration });
    const note = Math.max(0, Number(at) || 0);
    const place = (g) => Math.min(g.end - length, Math.max(g.start, note));
    if (bounds) {
        const lo = Number.isFinite(Number(bounds.earliest)) ? Number(bounds.earliest) : -Infinity;
        const hi = Number.isFinite(Number(bounds.latest)) ? Number(bounds.latest) : Infinity;
        let inside = null, insideD = Infinity;
        for (const g of gaps) {
            const from = Math.max(g.start, lo);
            const to = Math.min(Math.min(g.end, duration) - length, hi);   // never past the video's end
            if (!(to >= from - 1e-6)) continue;   // a start on the window's edge is inside it (float error aside)
            const start = Math.max(Math.min(to, Math.max(from, note)), g.start);
            const d = Math.abs(start - note);
            if (d < insideD || (d === insideD && start > inside)) { insideD = d; inside = start; }
        }
        return inside == null ? null : Math.round(inside * 1000) / 1000;
    }
    // Prefer a gap at or after the note (a scene is described as it appears, or just after), and only
    // fall back to the last silence before it when nothing later can hold the line.
    let best = null, bestD = Infinity;
    for (const g of gaps) {
        if (g.end <= note + 0.01) continue;
        const start = place(g);
        const d = Math.abs(start - note);
        if (d < bestD) { bestD = d; best = start; }
    }
    if (best == null) {
        for (const g of gaps) {
            if (g.start >= note) continue;
            const start = place(g);
            const d = Math.abs(start - note);
            if (d < bestD) { bestD = d; best = start; }
        }
    }
    return best == null ? null : Math.round(best * 1000) / 1000;
}

/**
 * Cues from scene notes and speech rows (both already in the video's time).
 * notes: [{ at, text }] ; speech: [{ start, end }] ; duration: seconds.
 * Returns [{ start, end, text }] in time order, never overlapping and never on top of speech.
 */
function cueList(notes, speech, duration) {
    const total = Number(duration) || 0;
    if (!(total > 0)) return [];
    const spans = speechSpans(speech);
    const seen = new Set();
    const picked = [];
    const ordered = (Array.isArray(notes) ? notes : [])
        .map((n) => ({ at: Math.max(0, Number(n && n.at) || 0), text: plainText(n && n.text) }))
        .filter((n) => n.text && !isExplicit(n.text))
        .sort((a, b) => a.at - b.at);
    // Any explicit scene note: no track for this video. A sex act is never described or talked around.
    if ((Array.isArray(notes) ? notes : []).some((n) => isExplicit(plainText(n && n.text)))) return [];

    let lastEnd = 0;
    for (const note of ordered) {
        if (picked.length >= 120) break;
        const key = note.text.toLowerCase();
        if (seen.has(key)) continue;
        const length = Math.min(MAX_CUE_SEC, Math.max(MIN_CUE_SEC, note.text.length / CHARS_PER_SEC));
        const near = Math.min(total - 0.05, note.at);
        // Search at the note, then keep moving to the next silence inside the window around it.
        for (let attempt = 0; attempt < 3; attempt++) {
            const candidate = attempt === 0 ? near : near + attempt * MAX_SHIFT_SEC / 3;
            const start = gapStart(candidate, length, spans, total, lastEnd + (picked.length ? 0.2 : 0));
            if (start == null || Math.abs(start - near) > MAX_SHIFT_SEC) break;
            const end = Math.min(total - 0.05, start + length);
            if (end - start < MIN_CUE_SEC - 0.05) break;
            picked.push({ start: Math.round(start * 1000) / 1000, end: Math.round(end * 1000) / 1000, text: note.text });
            seen.add(key);
            lastEnd = end;
            break;
        }
    }
    return picked;
}

/** WebVTT timestamp: HH:MM:SS.mmm. */
function timestamp(sec) {
    const s = Math.max(0, Number(sec) || 0);
    const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), whole = Math.floor(s % 60);
    const ms = Math.round((s - Math.floor(s)) * 1000);
    return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(whole).padStart(2, '0')}.${String(ms).padStart(3, '0')}`;
}

/** The WebVTT file, or '' when there is nothing to describe. */
function buildVtt(cues) {
    const list = Array.isArray(cues) ? cues : [];
    if (!list.length) return '';
    const lines = [
        'WEBVTT',
        '',
        'NOTE AI scene descriptions (audio description). People are described; sex acts never are.',
        '',
    ];
    for (const cue of list) {
        if (!cue || !cue.text) continue;
        lines.push(`${timestamp(cue.start)} --> ${timestamp(cue.end)}`, cue.text, '');
    }
    return lines.join('\n');
}

/** A timing value, or null when the row has none (Number(null) would read as second 0). */
function timeOf(v) {
    if (v == null || String(v).trim() === '') return null;
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
}

/**
 * The VOD's speech as [{ start, end }] in the video's own time: [] only when it is known that nobody spoke, null when
 * the speech is not known (a timeline read failed or hit its row cap, a spoken line has no start or end, or the clock
 * mapping cannot place it). A caller fitting cues between the lines treats null as "unknown", never as silence.
 *
 * Both views of the audio count: the VOD's linked rows and the stream's own can each hold lines the other lacks
 * (late-transcribed spool rows land after the vod.ready link), so their union is the speech, not the larger one.
 * `mapping` is the caller's one resolution (vod-time.js resolveMapping), so cues and speech move by the same parts.
 */
async function vodSpeech(vod, { mapping } = {}) {
    if (!vod || vod.stream_id == null) return null;
    const CAP = 20000;
    let linked, streamRows;
    try {
        linked = await db.getTimelineByVod(vod.id, { strict: true }) || [];
        streamRows = await db.getTimeline(Number(vod.stream_id), { kind: 'speech', limit: CAP, strict: true }) || [];
    } catch { return null; }
    if (linked.length >= CAP || streamRows.length >= CAP) return null;
    const spans = [];
    for (const r of linked.filter((row) => row && row.kind === 'speech').concat(streamRows)) {
        const start = timeOf(r.start_sec), end = timeOf(r.end_sec);
        if (start == null || end == null || start < 0 || end < start) return null;
        // A line that ends where it starts was still said (Parakeet's one-token sentence of zero duration, a whisper
        // line rounded to one instant): it is speech of the shortest length speechSpans gives a line, never "unknown"
        // (one such line made a whole VOD unknown for good) and never dropped as an empty interval.
        spans.push({ start, end: Math.max(end, start + MIN_SPEECH_SEC) });
    }
    if (!spans.length) return [];
    const vodTime = require('../media-proxy/vod-time');
    const map = mapping || await vodTime.resolveMapping(vod, { strict: true }).catch(() => null);
    if (!map) return null;
    return vodTime.spansInVodTime(vod, spans, map);
}

/**
 * The VOD's description track: scene notes from the stream, placed between its speech, all in the VOD's own time.
 * The speech is vodSpeech's: both ends of each line moved by one clock mapping and clipped to its part, which the
 * notes move by too, and each cue is placed inside the recorded segment its note played in (across a join the video
 * jumps to another moment of the stream). (Moving only the start left each line's end in stream time, so on a later
 * part of a stream, or after a join, a line ran on past where it stopped and hid the silences a description is told in.)
 * '' (no track) whenever the speech is not known: a failed read, a line with no end, a mapping that cannot place
 * it, or audio still waiting for the transcriber. A description is never placed as if nobody spoke.
 */
async function vodVtt(vod) {
    if (!vod || vod.stream_id == null) return '';
    const streamId = Number(vod.stream_id);
    // A failed read of the notes, or audio still waiting for the transcriber: the speech (or what to describe) is not
    // all known, so no track rather than one placed as if nobody spoke.
    let memories;
    try { memories = await db.getStreamMemories(streamId) || []; } catch { return ''; }
    if (!memories.length) return '';
    if (require('./stream-audio').hasPendingAudio(streamId)) return '';
    const { resolveMapping, vodSegments } = require('../media-proxy/vod-time');
    // ONE clock for the notes, the speech and the placement (Live review). A lookup that fails
    // answers no track (the player asks again): stream time on a part VOD is minutes off.
    let clock;
    try { clock = await resolveMapping(vod, { strict: true }); } catch { return ''; }
    const segments = vodSegments(vod, clock);
    if (!segments.length) return '';
    // Notes are instants: each lands in the one segment that played it (half-open; a note in a
    // gap or past the end of the file is in none).
    const notes = [];
    for (const m of memories) {
        const at = Number(m.offset_seconds);
        if (!Number.isFinite(at) || at < 0) continue;
        const seg = segments.find((sg) => at >= sg.stream && at < sg.stream + (sg.end - sg.start));
        if (seg) notes.push({ at: Math.round((seg.start + at - seg.stream) * 1000) / 1000, text: m.description });
    }
    // Speech is spans, vodSpeech's: both views of the audio, BOTH endpoints moved by this clock and cut at every cut.
    // A start-only map left a part VOD's ends in stream time (silence read as speech: no track) and dropped a line
    // that began before the part (a description over the person). A part with no offset has no segment, so no cue is
    // placed there and its speech is not needed. Speech that is not known (a failed or capped read, a line with no
    // end, a clock that cannot place it) is never silence: no track.
    const speech = await vodSpeech(vod, { mapping: clock.parts ? { parts: clock.parts.filter((pt) => pt.stream_offset_sec != null) } : clock });
    if (speech == null) return '';
    // An explicit note anywhere in this video: no track at all (cueList's rule, over every part).
    if (notes.some((n) => isExplicit(plainText(n.text)))) return '';
    // Each cue is placed inside its own segment, so none crosses a cut or the end of the file.
    const fallbackEnd = notes.concat(speech.map((sp) => ({ at: sp.end }))).reduce((max, n) => Math.max(max, Number(n.at) || 0), 0) + 10;
    const seen = new Set();
    const cues = [];
    for (const seg of segments) {
        const end = Number.isFinite(seg.end) ? seg.end : Math.max(seg.start, fallbackEnd);
        const local = (t) => t - seg.start;
        const segNotes = notes.filter((n) => n.at >= seg.start && n.at < end).map((n) => ({ at: local(n.at), text: n.text }));
        if (!segNotes.length) continue;
        const segSpeech = speech.filter((sp) => sp.end > seg.start && sp.start < end)
            .map((sp) => ({ start: local(Math.max(sp.start, seg.start)), end: local(Math.min(sp.end, end)) }));
        for (const c of cueList(segNotes, segSpeech, end - seg.start)) {
            const key = c.text.toLowerCase();
            if (seen.has(key) || cues.length >= 120) continue;
            seen.add(key);
            cues.push({ start: Math.round((c.start + seg.start) * 1000) / 1000, end: Math.round((c.end + seg.start) * 1000) / 1000, text: c.text });
        }
    }
    return buildVtt(cues);
}

/** A clip's window of its source stream, in the clip's own time. */
async function clipVtt(clip) {
    if (!clip || clip.stream_id == null) return '';
    const start = Math.max(0, Number(clip.start_time) || 0);
    const end = Number(clip.end_time) || (start + (Number(clip.duration_seconds) || 0));
    const duration = Number(clip.duration_seconds) || Math.max(0, end - start);
    if (!(duration > 0)) return '';
    const streamId = Number(clip.stream_id);
    let memories;
    try { memories = await db.getStreamMemories(streamId) || []; } catch { return ''; }
    if (!memories.length) return '';
    // The speech is not known, so no track (vodSpeech asks the same): audio still waiting for the transcriber, a read
    // that failed (strict: getTimeline otherwise answers [] for a failed query) or reached its cap before the clip's
    // end, or a spoken line up to the clip's end with no start or end. Only speech is read, up to the clip's end, so
    // a long stream's other rows cannot fill the cap ahead of the clip's own lines.
    if (require('./stream-audio').hasPendingAudio(streamId)) return '';
    const CAP = 20000;
    let rows;
    try { rows = await db.getTimeline(streamId, { kind: 'speech', to: end + 1, limit: CAP, strict: true }) || []; } catch { return ''; }
    if (rows.length >= CAP) return '';
    const speech = [];
    for (const r of rows) {
        const s = timeOf(r.start_sec), e = timeOf(r.end_sec);
        if (s == null || e == null || e < s) return '';
        // A line that ends where it starts was still said: the shortest line, as vodSpeech takes it, not "unknown".
        const e2 = Math.max(e, s + MIN_SPEECH_SEC);
        if (s <= end + 1 && e2 >= start - 1) speech.push({ start: Math.max(0, s - start), end: Math.max(0, e2 - start) });
    }
    const notes = memories
        .filter((m) => Number(m.offset_seconds) >= start - 1 && Number(m.offset_seconds) <= end + 1)
        .map((m) => ({ at: Math.max(0, Number(m.offset_seconds) - start), text: m.description }));
    return buildVtt(cueList(notes, speech, duration));
}

module.exports = { cueList, buildVtt, vodVtt, vodSpeech, clipVtt, plainText, gapStart, speechSpans, timestamp };
