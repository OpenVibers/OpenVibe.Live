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

    // The prompt asks for generic activities, not named products. Catch familiar brands
    // here too; neither the model nor a fixed list is a comprehensive brand directory.
    const ACTIVITY_BRAND = /\b(?:open\s*vibe|youtube|twitch|tiktok|discord|instagram|facebook|snapchat|twitter|reddit|github|google|microsoft|nintendo|playstation|xbox|roblox|minecraft|fortnite|valorant|netflix|spotify|chatgpt|openai|tesla|steam deck|steam gaming|obs|grand theft auto)\b/i;
    const ACTIVITY_PHRASE = /^\p{L}[\p{L}\p{M}]*(?:[-'’][\p{L}\p{M}]+)*(?: \p{L}[\p{L}\p{M}]*(?:[-'’][\p{L}\p{M}]+)*){0,3}$/u;

    function cleanActivities(input, allowed = () => true) {
        if (!Array.isArray(input)) return [];
        const out = [], seen = new Set();
        for (const raw of input) {
            if (typeof raw !== 'string') continue;
            const phrase = raw.normalize('NFC').trim().replace(/\s+/g, ' ')
                .replace(/^["“‘]+|["”’.,;:!?]+$/g, '').trim();
            if (phrase.length > 60 || !ACTIVITY_PHRASE.test(phrase) || ACTIVITY_BRAND.test(phrase) || !allowed(phrase)) continue;
            const lower = phrase.toLowerCase();
            // Deduplicate the same wording while retaining the first apostrophe style.
            const key = lower.replaceAll('’', "'");
            if (seen.has(key)) continue;
            const first = Array.from(lower)[0];
            const clean = first.toUpperCase() + lower.slice(first.length);
            if (clean.length > 60 || !ACTIVITY_PHRASE.test(clean) || !allowed(clean)) continue;
            seen.add(key);
            out.push(clean);
            if (out.length === 24) break;
        }
        return out;
    }

    function parse(batch, allowed) {
        if (batch?.ai !== true || !Number.isSafeInteger(batch.updated_at) || batch.updated_at <= 0
            || !Number.isSafeInteger(batch.next_at) || batch.next_at <= batch.updated_at) return null;
        const audiences = list(batch.audiences, 60, audience, allowed);
        const quips = list(batch.quips, 120, undefined, allowed);
        if (!audiences.length && !quips.length) return null;
        const activities = cleanActivities(batch.activities, allowed);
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

    const compactActivity = (text) => text.length > 31;

    const api = { parse, activity, cleanActivities, compactActivity, clock, overdueHideMs };
    if (typeof module !== 'undefined' && module.exports) module.exports = api;
    else root.OVHomeHeroCopy = api;
})(typeof window !== 'undefined' ? window : globalThis);
