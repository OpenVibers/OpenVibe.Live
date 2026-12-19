'use strict';
/**
 * Privacy-gated moderation digest for one Live stream (media brain item 164, Live slice).
 *
 * Extends the VIS-6 hard-floor moderation used for automatic clips (server/ai/explicit.js) to a
 * whole stream's AI timeline: the speech windows that read as sex_acts or minor_sexual and the
 * labelled sound events, with their times and counts. It NEVER returns transcript words, chat
 * lines or usernames — the same rule as server/admin/transcript-flags.js ("never the words: the
 * recording and the second"). A window without a finite time is counted as skipped rather than
 * given an invented time; speech and sound reads are bounded.
 *
 * The staff-only route (GET /api/mod/stream-moderation/:streamId, global mod+) is the only
 * caller. The module names no outside host, so openvibe-sdk/data-rights has nothing to register
 * (asserted in the test).
 */
const explicit = require('../ai/explicit');

const MAX_SPEECH = 2000;
const MAX_SOUNDS = 1000;
const MAX_TITLE = 200;
const MAX_LABEL = 60;

function num(v) {
    if (v == null || v === '' || typeof v === 'boolean') return null;
    const n = Number(v);
    return Number.isFinite(n) && n >= 0 ? n : null;
}
const round3 = (n) => Math.round(n * 1000) / 1000;

/** → { stream, withheld, counts, signals: { speech: [{kind,start_sec,end_sec,category}], sounds: [{start_sec,end_sec,label,confidence?}] } } */
function digest({ stream = null, speech = [], sounds = [], classify = explicit.classifyText } = {}) {
    const speechRows = Array.isArray(speech) ? speech.slice(0, MAX_SPEECH) : [];
    const windows = [];
    const byCategory = { sex_acts: 0, minor_sexual: 0 };
    let speechSegments = 0, speechSkipped = 0;
    for (const row of speechRows) {
        if (!row || typeof row.text !== 'string' || !row.text.trim()) continue;
        speechSegments++;
        let v;
        try { v = classify(row.text); } catch { v = { category: 'fine' }; }
        const cat = v && v.category;
        if (cat !== 'sex_acts' && cat !== 'minor_sexual') continue;
        const a = num(row.start_sec);
        const b = row.end_sec == null ? a : num(row.end_sec);
        if (a == null || b == null) { speechSkipped++; continue; }
        windows.push({ kind: 'speech', start_sec: a, end_sec: Math.max(a, b), category: cat });
        byCategory[cat]++;
    }
    const soundRows = Array.isArray(sounds) ? sounds.slice(0, MAX_SOUNDS) : [];
    const soundList = [];
    let soundsSkipped = 0;
    for (const ev of soundRows) {
        if (!ev) continue;
        const a = num(ev.start_sec);
        const b = ev.end_sec == null ? a : num(ev.end_sec);
        const label = String(ev.label == null ? '' : ev.label).replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, MAX_LABEL);
        if (a == null || b == null || !label) { soundsSkipped++; continue; }
        const conf = num(ev.confidence);
        soundList.push({ start_sec: a, end_sec: Math.max(a, b), label, ...(conf != null && conf <= 1 ? { confidence: round3(conf) } : {}) });
    }
    const st = stream && typeof stream === 'object'
        ? { id: stream.id ?? null, title: String(stream.title == null ? '' : stream.title).replace(/[\u0000-\u001f\u007f]+/g, ' ').slice(0, MAX_TITLE), started_at: stream.started_at || null, ended_at: stream.ended_at || null }
        : null;
    return {
        stream: st,
        withheld: 'transcript words, chat and usernames are never included; only category labels and times, and sound labels',
        counts: {
            speech_segments: speechSegments, flagged_speech: windows.length, speech_skipped_no_time: speechSkipped,
            by_category: byCategory, sound_events: soundList.length, sounds_skipped_no_time: soundsSkipped,
        },
        signals: { speech: windows, sounds: soundList },
    };
}

module.exports = { digest, MAX_SPEECH, MAX_SOUNDS };
