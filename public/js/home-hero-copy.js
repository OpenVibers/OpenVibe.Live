/* The public hero batch contract is shared by the API, first paint and hydration. */
(function (root) {
    'use strict';

    function audience(text) {
        const phrase = text
            .replace(/^\s*(live\s*-?\s*)?streaming\s+for\s+/i, '')
            .replace(/^\s*for\s+/i, '')
            .replace(/[\s,.\-–—:]*(for\s+)?(live\s*-?\s*)?stream(ing|ers|s)?\s*$/i, '')
            .replace(/^["'‘’“”\-\s]+|["'‘’“”\s]+$/g, '')
            .replace(/[.!,;:]+$/, '').trim();
        return /\b(live\s*-?\s*)?stream(ing|s)?\b|\blivestream/i.test(phrase) ? '' : phrase;
    }

    function list(values, max, normalize = text => text.trim(), allowed = () => true) {
        if (!Array.isArray(values)) return [];
        return [...new Set(values.filter(text => typeof text === 'string').map(normalize)
            .filter(text => text && text.length <= max && allowed(text)))];
    }

    function parse(batch, allowed) {
        if (batch?.ai !== true || !Number.isSafeInteger(batch.updated_at) || batch.updated_at <= 0
            || !Number.isSafeInteger(batch.next_at) || batch.next_at <= batch.updated_at) return null;
        const audiences = list(batch.audiences, 60, audience, allowed);
        const quips = list(batch.quips, 120, undefined, allowed);
        if (!audiences.length && !quips.length) return null;
        const activities = list(batch.activities, 31, text => text.trim(),
            text => /^[\p{L}\p{N}][\p{L}\p{N} '&-]{1,30}$/u.test(text) && (!allowed || allowed(text)));
        return { audiences, quips, activities, updated_at: batch.updated_at, next_at: batch.next_at };
    }

    function activity(activities, phrase) {
        if (!phrase || !activities?.length) return 'Live streaming';
        const i = Math.abs([...phrase].reduce((hash, char) => (hash * 31 + char.charCodeAt(0)) | 0, 7));
        return activities[i % activities.length];
    }

    const overdueHideMs = 10 * 60 * 1000;

    function clock(ms) {
        const seconds = Math.floor(ms / 1000);
        return [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60]
            .map(value => String(value).padStart(2, '0')).join(':');
    }

    const api = { parse, activity, clock, overdueHideMs };
    if (typeof module !== 'undefined' && module.exports) module.exports = api;
    else root.OVHomeHeroCopy = api;
})(typeof window !== 'undefined' ? window : globalThis);
