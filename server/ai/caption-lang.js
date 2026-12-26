/**
 * caption-lang.js — the language a replay's captions are in (plan card 67, AI-MEDIA-01).
 *
 * Live captions are saved as speech rows on the stream timeline with the language they were heard in (`lang`; the
 * timeline job leaves it empty for English). A VOD's transcript is its replay captions track, so it says the same:
 * each line keeps its language, and the track names the one most of its lines are in. A tag that is not a plain
 * language tag (`es`, `pt-br`) is unknown, never a guess.
 */
'use strict';

const TAG = /^[a-z]{2,3}(-[a-z0-9]{2,8})?$/;

/** A plain language tag, lower-cased, or null. */
function captionLang(raw) {
    if (typeof raw !== 'string') return null;
    const tag = raw.trim().toLowerCase();
    return TAG.test(tag) ? tag : null;
}

/** A saved speech row's language: its own tag, or English (the timeline stores English as no tag). */
function speechRowLang(row) {
    const raw = row && row.lang;
    if (raw == null || (typeof raw === 'string' && !raw.trim())) return 'en';
    return captionLang(raw);
}

/** The language of a track: the one most of its lines carry (the first seen wins a tie), or null when none say. */
function trackLang(segments) {
    const counts = new Map();
    for (const s of Array.isArray(segments) ? segments : []) {
        const tag = captionLang(s && s.lang);
        if (tag) counts.set(tag, (counts.get(tag) || 0) + 1);
    }
    let best = null;
    for (const [tag, n] of counts) if (!best || n > counts.get(best)) best = tag;
    return best;
}

module.exports = { captionLang, speechRowLang, trackLang };
