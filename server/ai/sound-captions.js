'use strict';

/**
 * sound-captions.js — what a stream's audio classifier heard, as caption cues: "[laughter]", "[applause]", "[music]"
 * (item 151, C15: grounded audio descriptions). The VOD's captions on OpenVibe.Video carry them between the spoken
 * lines, the way captions for deaf and hard-of-hearing viewers name the sounds that matter.
 *
 * Grounded by construction: every cue is one of a short list of tags, each from a classifier label (YAMNet's
 * AudioSet names, server/ai/audio-events.js) above that tag's own bar. Nothing is written by a model, so nothing can be
 * invented: no speaker, no reason, no "possibly". The bars come from production (2026-11-03, read-only): applause
 * averaged 0.77 and is kept from 0.7, laughter is rare and noisy and is kept from 0.7, while explosions and gunfire
 * fill a shooter's evening at 0.6: they are captioned only from 0.85 and only where they are rare in the stream (at
 * most 12 an hour; in a shooter they are the game, not news). The long tail ("Vehicle", "Animal", "Glass", "Liquid")
 * is never captioned: it is mostly wrong.
 *
 *   cues(events, { spanSec }) → [{ start, end, text }]   events: [{ start_sec, end_sec, label, confidence }]
 *
 * A burst becomes one cue (same tag within 4 s), 1.5 to 6 seconds long. Background music (audio-events.js spans,
 * label "Music") gives one "[music]" cue where it starts, not one under every line.
 */

const clipScore = require('./clip-score');

// [label pattern, tag, minimum confidence, only where rare in the stream]
const TAGS = [
    [/^(laughter|giggle|chuckle, chortle|belly laugh|snicker|baby laughter)$/i, 'laughter', 0.7, false],
    [/^(applause|clapping)$/i, 'applause', 0.7, false],
    [/^(cheering|crowd|children shouting)$/i, 'cheering', 0.7, false],
    [/^whistling$/i, 'whistling', 0.75, false],
    [/^(crying, sobbing|baby cry, infant cry|whimper)$/i, 'crying', 0.75, false],
    [/^screaming$/i, 'screaming', 0.8, false],
    [/^(dog|bark|yip|howl|bow-wow)$/i, 'dog barking', 0.8, false],
    [/^(cat|meow|purr)$/i, 'cat meowing', 0.8, false],
    [/^(doorbell|ding-dong)$/i, 'doorbell', 0.8, false],
    [/^(telephone bell ringing|ringtone)$/i, 'phone ringing', 0.8, false],
    [/^(siren|police car \(siren\)|ambulance \(siren\)|fire engine, fire truck \(siren\)|civil defense siren)$/i, 'siren', 0.8, false],
    [/^explosion$/i, 'explosion', 0.85, true],
    [/^(gunshot, gunfire|machine gun|fusillade)$/i, 'gunfire', 0.85, true],
];
const MERGE_GAP = 4;
const MIN_LEN = 1.5;
const MAX_LEN = 6;
const MUSIC_LEN = 3;

function tagOf(label) {
    const l = String(label || '').trim();
    for (const [re, tag, min, rareOnly] of TAGS) if (re.test(l)) return { tag, min, rareOnly };
    return null;
}

function cues(events, { spanSec = 0, bounds = null } = {}) {
    const list = (Array.isArray(events) ? events : []).filter((e) => e && Number.isFinite(Number(e.start_sec)));
    const rare = new Set(clipScore.rareSounds(list, spanSec).map((e) => String(e.label || '')));
    const raw = [];
    for (const e of list) {
        const start = Math.max(0, Number(e.start_sec));
        const end = Number.isFinite(Number(e.end_sec)) && Number(e.end_sec) > start ? Number(e.end_sec) : start + MIN_LEN;
        if (String(e.label || '') === 'Music') {
            if (Number(e.confidence || 0) >= 0.5) raw.push({ start, end: start + MUSIC_LEN, text: '[music]' });
            continue;
        }
        const t = tagOf(e.label);
        if (!t || Number(e.confidence || 0) < t.min) continue;
        if (t.rareOnly && !rare.has(String(e.label || ''))) continue;
        raw.push({ start, end, text: `[${t.tag}]` });
    }
    raw.sort((a, b) => a.start - b.start || a.text.localeCompare(b.text));
    // Partition BEFORE merging (Live review): when the recorded parts are known, a cue merges
    // only inside its own part — a matching cue in the previous part or the gap must not swallow
    // the next part's opening. A cue starting outside every part stands alone; without bounds
    // the merge is the stream-wide one it always was.
    const parts = (Array.isArray(bounds) ? bounds : []).filter((b) => b && Number.isFinite(Number(b.start)) && Number.isFinite(Number(b.end)) && Number(b.end) > Number(b.start));
    const partOf = (c) => parts.findIndex((b) => c.start >= Number(b.start) && c.start < Number(b.end));
    const out = [];
    const last = new Map();   // part + tag → its latest cue, so a burst becomes one cue
    raw.forEach((c, i) => {
        const at = partOf(c);
        const key = !parts.length ? c.text : (at >= 0 ? `part:${at}` : `gap:${i}`) + '|' + c.text;
        const prev = last.get(key);
        if (prev && c.start - prev.end <= MERGE_GAP && c.text !== '[music]') {
            prev.end = Math.min(prev.start + MAX_LEN, Math.max(prev.end, c.end));
            return;
        }
        if (prev && c.text === '[music]' && c.start - prev.end <= MERGE_GAP) return;
        const cue = { start: c.start, end: Math.min(c.start + MAX_LEN, Math.max(c.start + MIN_LEN, c.end)), text: c.text };
        out.push(cue);
        last.set(key, cue);
    });
    // Preserve source time until Live assigns each cue to its recorded part.
    return out;
}

/**
 * The sounds an AI prompt may hear (2026-11-07: a rare misheard "Livestock" in a trading stream became the moment
 * "Live chaos: farm noises clash"). Only a label with a tag above that tag's bar passes, a rare-only tag (explosion,
 * gunfire) only where it is rare in the stream, and each is said by its tag ("laughter", not "Chuckle, chortle"), so
 * the long tail never reaches a model. `spanSec` defaults to the events' own time range.
 *
 *   evidence(events, { spanSec }) → [{ ...event, label: tag }]
 */
function evidence(events, { spanSec } = {}) {
    const list = (Array.isArray(events) ? events : []).filter((e) => e && e.label && e.label !== 'Music');
    if (!list.length) return [];
    let span = Number(spanSec);
    if (!Number.isFinite(span) || span <= 0) {
        const times = list.map((e) => Number(e.start_sec) || 0);
        span = Math.max(...times) - Math.min(...times);
    }
    const rare = new Set(clipScore.rareSounds(list, span).map((e) => String(e.label || '')));
    const out = [];
    for (const e of list) {
        const t = tagOf(e.label);
        if (!t || Number(e.confidence || 0) < t.min) continue;
        if (t.rareOnly && !rare.has(String(e.label))) continue;
        out.push({ ...e, label: t.tag });
    }
    return out;
}

/**
 * OpenVibe.AI's shaping of POST /v1/audio/descriptions events, replayed (its server/providers/descriptions.js
 * soundCues is a port of cues() above: same tags and bars, 1.5 to 6 s cues, same-tag bursts within 4 s merged,
 * times rounded to 0.01 s). Every rare-only tag counts as kept, so the replay is never narrower than AI's. Each cue
 * lists its members: the events that opened it, merged into it or (music) were absorbed by it, in time order.
 */
function aiShape(events) {
    const raw = [];
    for (const e of events) {
        const start = Math.max(0, Number(e.start_sec));
        const end = Number.isFinite(Number(e.end_sec)) && Number(e.end_sec) > start ? Number(e.end_sec) : start + MIN_LEN;
        if (String(e.label || '') === 'Music') {
            if (Number(e.confidence || 0) >= 0.5) raw.push({ start, end: start + MUSIC_LEN, sound: 'music', event: e });
            continue;
        }
        const t = tagOf(e.label);
        if (!t || Number(e.confidence || 0) < t.min) continue;
        raw.push({ start, end, sound: t.tag, event: e });
    }
    raw.sort((a, b) => a.start - b.start || a.sound.localeCompare(b.sound));
    const out = [];
    const last = new Map();
    for (const c of raw) {
        const prev = last.get(c.sound);
        if (prev && c.start - prev.end <= MERGE_GAP && c.sound !== 'music') {
            prev.end = Math.min(prev.start + MAX_LEN, Math.max(prev.end, c.end));
            prev.members.push(c.event);
            continue;
        }
        if (prev && c.sound === 'music' && c.start - prev.end <= MERGE_GAP) { prev.members.push(c.event); continue; }
        const cue = { start: c.start, end: Math.min(c.start + MAX_LEN, Math.max(c.start + MIN_LEN, c.end)), sound: c.sound, members: [c.event] };
        out.push(cue);
        last.set(c.sound, cue);
    }
    return out.map((c) => ({ start: Math.round(c.start * 100) / 100, end: Math.round(c.end * 100) / 100, sound: c.sound, members: c.members }));
}

/**
 * The classifier events (already in the VOD's own clock) a stored descriptions track may carry so that every cue AI
 * makes of them stays inside one segment (Live review): AI pads and merges but never clamps, so an event 0.1 s before
 * the end of an 8.3 s part came back as a cue to 9.7 s, and a burst at a seam merged across the cut (or, for music,
 * swallowed the next part's opening). Each event is put on AI's 0.01 s grid inside its own segment (so AI's rounding
 * moves nothing) and AI's shaping is replayed. A cue that ends past its segment, or that took in an event from a later
 * segment, gives up its member nearest the cut (the latest one in its own segment) until no cue does. Nothing moves in
 * time; only events within 6 s of a segment's end can drop; an earlier part never costs the next part's opening its
 * cue; and a fitting cue earlier in a part stays when dropping the tail of its burst is enough (a laugh at 3.3 s keeps
 * its cue beside a laugh at 9 s in the next part once the 4.65 s laugh that bridged them drops).
 *
 *   fitToSegments(events, segments) → events   segments: [{ start, end }] seconds, half-open
 */
function fitToSegments(events, segments) {
    const segs = (Array.isArray(segments) ? segments : []).filter((s) => s && Number.isFinite(s.start) && Number.isFinite(s.end) && s.end > s.start);
    const grid = (v) => Math.round(v * 100) / 100;
    const ceilGrid = (v) => Math.ceil(Math.round(v * 1000) / 10) / 100;
    const floorGrid = (v) => Math.floor(Math.round(v * 1000) / 10) / 100;
    const segOf = (t) => segs.find((s) => t >= s.start && t < s.end) || null;
    let list = [];
    for (const e of (Array.isArray(events) ? events : [])) {
        const start = Number(e && e.start_sec), seg = segOf(start);
        if (!seg) continue;
        let a = grid(start);
        if (a < seg.start) a = ceilGrid(seg.start);
        if (a >= seg.end) a = floorGrid(start);
        if (!(a >= seg.start && a < seg.end)) continue;
        const rawEnd = Number(e.end_sec);
        let b = Number.isFinite(rawEnd) ? Math.min(grid(rawEnd), floorGrid(seg.end)) : a;
        if (!(b > a)) b = a;   // AI gives it its shortest cue; the replay checks that it fits
        list.push({ ...e, start_sec: a, end_sec: b });
    }
    for (;;) {
        const bad = new Set();
        for (const c of aiShape(list)) {
            const seg = segOf(c.start);
            if (!seg) { bad.add(c.members[0]); continue; }
            const own = c.members.filter((e) => segOf(e.start_sec) === seg);
            if (c.end <= seg.end + 1e-9 && own.length === c.members.length) continue;
            bad.add(own.length ? own[own.length - 1] : c.members[0]);
        }
        if (!bad.size) return list;
        list = list.filter((e) => !bad.has(e));
    }
}

module.exports = { cues, tagOf, evidence, fitToSegments, TAGS };
