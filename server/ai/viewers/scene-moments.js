'use strict';
/**
 * AI viewers V2 — scene-change vision moments (plan-ai-viewers-1219 §1: "vision changes, not descriptions").
 *
 * The owner, 12-19: "the entire AI viewer system needs to be completely recoded and made more realistic and not
 * less spammy and more reactiony, and also like use all the AI features and analysis and transcriptions and all
 * the other data together." Live already writes a stream memory when its vision pass reads a new scene. This
 * producer turns a NEW scene memory into one vision/scene_change moment instead of repeating a quiet picture.
 *
 * `poll(stream)` reads the latest memory through the injectable `readLatest(streamId)` (default lazy
 * `getLatestStreamMemory`). The description strips the raw speech-to-text ` — heard: …` suffix, collapses
 * whitespace and clips to 300 chars; tags accept a JSON string or array, bounded to 6 unique tags of 60 chars.
 * The first readable poll for a stream is only a baseline, so a late worker never replays an old scene. A later
 * poll emits one `{ source: 'vision', kind: 'scene_change', text, tags, visualChange: true, at, streamId }` when
 * the visual content changes and there is text or tags. The change key compares only visual content: the
 * normalized description (case/whitespace/heard suffix ignored) plus the tag membership as a sorted set. New
 * memory row ids/offsets, speech-only updates, tag reordering and duplicate tags stay quiet; a description edit
 * or tag add/remove emits once. Missing ids, offline streams, read failures and malformed rows are quiet and
 * never throw. Per-stream state is bounded to maxStreams (default 200), forgetting the least recently seen
 * stream. No DB writes, outbound requests or UI here; engine wiring waits on the open director/context/moments
 * PRs and fresh visual provenance plus discard-pending-cue handling on opt-out/erasure.
 */

const SCENE_MAX_STREAMS = 200;
const SCENE_TEXT_MAX = 300;
const SCENE_MAX_TAGS = 6;
const SCENE_TAG_MAX = 60;

function basicText(value) {
    if (typeof value === 'string') return value;
    if (typeof value === 'number' && Number.isFinite(value)) return String(value);
    return '';
}

function cleanDescription(value) {
    return basicText(value)
        .replace(/\s+—\s+heard:[\s\S]*$/i, '')
        .replace(/[\u0000-\u001f\u007f]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, SCENE_TEXT_MAX)
        .trim();
}

function cleanTag(value) {
    if (typeof value !== 'string' && typeof value !== 'number') return '';
    return (typeof value === 'number' && !Number.isFinite(value) ? '' : String(value))
        .replace(/[\u0000-\u001f\u007f]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, SCENE_TAG_MAX)
        .trim();
}

function cleanTags(value) {
    let list = value;
    if (typeof list === 'string') {
        try { list = JSON.parse(list); } catch { list = []; }
    }
    if (!Array.isArray(list)) return [];
    const tags = [];
    for (let i = 0; i < list.length && tags.length < SCENE_MAX_TAGS; i++) {
        const tag = cleanTag(list[i]);
        if (tag && !tags.includes(tag)) tags.push(tag);
    }
    return tags;
}

function parseCreatedAt(value) {
    if (value instanceof Date) {
        const ms = value.getTime();
        return Number.isFinite(ms) ? ms : null;
    }
    if (typeof value === 'number') return Number.isFinite(value) ? value : null;
    if (typeof value !== 'string') return null;
    const raw = value.trim();
    if (!raw) return null;
    // SQL `YYYY-MM-DD HH:MM:SS` (and a zone-less ISO stamp) is UTC, never the server's local zone.
    const naive = raw.match(/^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?)$/);
    const ms = naive ? Date.parse(`${naive[1]}T${naive[2]}Z`) : Date.parse(raw);
    return Number.isFinite(ms) ? ms : null;
}

function normalizeMemory(row) {
    if (!row || typeof row !== 'object' || Array.isArray(row)) return null;
    const rawId = row.id;
    if (typeof rawId !== 'string' && !(typeof rawId === 'number' && Number.isFinite(rawId))) return null;
    const id = String(rawId).trim().slice(0, 80);
    if (!id) return null;
    const description = cleanDescription(row.description);
    const tags = cleanTags(row.tags);
    const visualKey = JSON.stringify([description.toLowerCase(), tags.slice().sort()]);
    return { id, description, tags, key: visualKey };
}

/**
 * Bounded per-stream scene-change producer. `readLatest(streamId)` is injectable so tests and replay never touch
 * the database; the default lazy-requires `getLatestStreamMemory` only when a poll actually reads a live stream.
 */
function createSceneMomentSource({ readLatest, now, maxStreams } = {}) {
    const reader = typeof readLatest === 'function'
        ? readLatest
        : (streamId) => require('../../db/database').getLatestStreamMemory(streamId);
    const clock = typeof now === 'function' ? now : Date.now;
    const wanted = Number(maxStreams);
    const limit = Number.isFinite(wanted) && wanted > 0 ? Math.max(1, Math.floor(wanted)) : SCENE_MAX_STREAMS;
    const streams = new Map();   // String(streamId) → { id, description, tags, key (visual only) }

    function remember(key, state) {
        streams.delete(key);
        streams.set(key, state);
        while (streams.size > limit) streams.delete(streams.keys().next().value);
    }

    async function poll(stream, options = {}) {
        try {
            if (!stream || typeof stream !== 'object' || stream.id == null) return null;
            const streamId = stream.id;
            const streamKey = String(streamId).trim();
            if (!streamKey) return null;
            if (stream.is_live === false || stream.is_live === 0) return null;

            let row;
            try { row = await reader(streamId); } catch { return null; }
            const memory = normalizeMemory(row);
            if (!memory) return null;

            const prev = streams.get(streamKey) || null;
            if (!prev) {
                remember(streamKey, memory);
                return null;   // baseline: a late worker records the latest scene, never replays it
            }
            if (prev.key === memory.key) {
                remember(streamKey, memory);
                return null;
            }
            remember(streamKey, memory);
            if (!memory.description && !memory.tags.length) return null;

            let at = parseCreatedAt(row.created_at);
            if (at == null) {
                const opts = options && typeof options === 'object' ? options : {};
                const rawNow = opts.nowMs !== undefined ? opts.nowMs : clock();
                const ms = Number(rawNow);
                at = Number.isFinite(ms) ? ms : Date.now();
            }
            return {
                source: 'vision',
                kind: 'scene_change',
                text: memory.description,
                tags: memory.tags.slice(),
                visualChange: true,
                at,
                streamId,
            };
        } catch { return null; }
    }

    return {
        poll,
        forget(streamId) {
            if (streamId == null) return;
            streams.delete(String(streamId).trim());
        },
        clear() { streams.clear(); },
        size: () => streams.size,
        snapshot(streamId) {
            if (streamId == null) return null;
            const state = streams.get(String(streamId).trim());
            if (!state) return null;
            return { id: state.id, description: state.description, tags: state.tags.slice() };
        },
    };
}

module.exports = {
    createSceneMomentSource,
    cleanDescription,
    cleanTags,
    parseCreatedAt,
    SCENE_MAX_STREAMS,
    SCENE_TEXT_MAX,
    SCENE_MAX_TAGS,
    SCENE_TAG_MAX,
};
