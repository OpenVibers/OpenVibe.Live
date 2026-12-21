'use strict';
/**
 * AI viewers V2 — scene-change vision moments (plan-ai-viewers-1219 §1: "vision changes, not descriptions").
 *
 * The owner, 12-19: "the entire AI viewer system needs to be completely recoded and made more realistic and not
 * less spammy and more reactiony, and also like use all the AI features and analysis and transcriptions and all
 * the other data together." Live already writes a stream memory when its vision pass reads a new scene. This
 * producer turns a NEW live scene memory into one vision/scene_change moment instead of repeating a quiet picture.
 *
 * `poll(stream)` reads the latest memory through the injectable `readLatest(streamId, readOptions)` (default lazy
 * `getLatestLiveStreamMemory`). Only explicit live observations count: the row must say `source: 'live'` (or
 * `origin: 'live'`, or `live: true`/`1`) and carry a parseable `captured_at` (or `capturedAt`) no older than
 * `maxAgeMs` (alias `maxStaleMs`, default 5 minutes) and no more than 60 s in the future. Recording/backfill/cached
 * rows, legacy rows with no provenance, malformed rows and stale frames are ignored without touching state. The
 * default reader queries only `source = 'live'` rows in the same freshness window; injected readers are validated by
 * the same provenance rule.
 *
 * The description strips the raw speech-to-text ` — heard: …` suffix, collapses control/whitespace, and is clipped
 * to 300 chars for events/snapshots. The visual change key hashes the FULL normalized case-insensitive description
 * (before the 300-char clip) plus the sorted unique valid tag set (up to SCENE_MAX_KEY_TAGS=128 unique tags) so
 * changes past display limits are not lost and tag reordering/duplicates are quiet. Display tags are canonical:
 * sorted, unique, first 6, each clipped to 60 chars. Explicitly empty tags (`null`, missing, `[]`, `"[]"`) remove
 * membership; malformed tags/descriptions make the whole row invalid (no state change, no cue).
 *
 * The first readable poll for a stream is only a baseline, so a late worker never replays an old scene. A later poll
 * emits one `{ source: 'vision', kind: 'scene_change', text, tags, visualChange: true, at, streamId }` when the
 * visual content changes and there is text or tags. `at` is the actual observation time, never the commit time. Polls are per-stream sequenced: starting a newer poll, `forget()`, `clear()`
 * or `optOut()` invalidates older in-flight polls, whose late results are discarded silently (never rewinding or
 * repopulating state or emitting a stale cue). Opt-out/erasure can be signalled by stream fields
 * (`ai_derivation_enabled: 0/false`, etc.), an injectable sync/async `isOptedOut(streamId, stream)` hook (errors fail
 * closed by clearing state), `optOut(streamId)`/`optIn(streamId)`, or an `ai_derivation_generation` change even when no
 * poll happened while opted out; while opted out state is cleared, pending polls are discarded and re-enabling starts
 * again from a fresh baseline. Missing ids, offline streams, read failures and malformed rows are quiet and never
 * throw. Per-stream state is bounded to maxStreams (default 200), forgetting the least recently seen stream. No DB
 * writes, outbound requests or UI here.
 */

const crypto = require('crypto');

const SCENE_MAX_STREAMS = 200;
const SCENE_TEXT_MAX = 300;
const SCENE_MAX_TAGS = 6;
const SCENE_TAG_MAX = 60;
const SCENE_MAX_KEY_TAGS = 128;
const SCENE_LIVE_MAX_AGE_MS = 5 * 60 * 1000;
const SCENE_LIVE_FUTURE_SKEW_MS = 60 * 1000;

function normalizeDescription(value) {
    if (value === undefined || value === null) return '';
    let text;
    if (typeof value === 'string') text = value;
    else if (typeof value === 'number' && Number.isFinite(value)) text = String(value);
    else return null;
    return text
        .replace(/\s+—\s+heard:[\s\S]*$/i, '')
        .replace(/[\u0000-\u001f\u007f]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
}

function cleanDescription(value) {
    const full = normalizeDescription(value);
    return full === null ? '' : full.slice(0, SCENE_TEXT_MAX).trim();
}

function cleanTag(value) {
    let raw;
    if (typeof value === 'string') raw = value;
    else if (typeof value === 'number' && Number.isFinite(value)) raw = String(value);
    else return null;
    const tag = raw
        .replace(/[\u0000-\u001f\u007f]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
    return tag || null;
}

/**
 * Strict tags parser. Missing/null/[]/"[]" are valid empty. An invalid JSON string, non-array JSON, non-string/number
 * container, or an array containing an invalid/blank element returns null (malformed row, never silently empty).
 * Valid tags are cleaned, deduped, canonically sorted and bounded to SCENE_MAX_KEY_TAGS for the visual key.
 */
function normalizeTags(value) {
    if (value === undefined || value === null) return [];
    let list;
    if (typeof value === 'string') {
        let parsed;
        try { parsed = JSON.parse(value); } catch { return null; }
        if (!Array.isArray(parsed)) return null;
        list = parsed;
    } else if (Array.isArray(value)) {
        list = value;
    } else {
        return null;
    }
    const unique = new Set();
    for (let i = 0; i < list.length; i++) {
        const tag = cleanTag(list[i]);
        if (tag === null) return null;
        unique.add(tag);
        // Refuse an out-of-contract set rather than silently treating missing members as visual truth.
        if (unique.size > SCENE_MAX_KEY_TAGS) return null;
    }
    return Array.from(unique).sort();
}

function displayTags(tags) {
    return [...new Set(tags.map(tag => tag.slice(0, SCENE_TAG_MAX).trim()))].slice(0, SCENE_MAX_TAGS);
}

/** Display tags (canonical sorted unique, max 6 clipped to 60 chars); null when the input is malformed. */
function cleanTags(value) {
    const all = normalizeTags(value);
    return all === null ? null : displayTags(all);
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

function visualKey(fullDescription, allTags) {
    const payload = JSON.stringify([fullDescription.toLowerCase(), allTags]);
    return crypto.createHash('sha256').update(payload).digest('hex');
}

function normalizeMemory(row) {
    if (!row || typeof row !== 'object' || Array.isArray(row)) return null;
    const rawId = row.id;
    if (typeof rawId !== 'string' && !(typeof rawId === 'number' && Number.isFinite(rawId))) return null;
    const id = String(rawId).trim().slice(0, 80);
    if (!id) return null;
    const fullDescription = normalizeDescription(row.description);
    if (fullDescription === null) return null;
    if (hasOwn(row, 'scene_tags') && row.scene_tags == null) return null;
    const allTags = normalizeTags(hasOwn(row, 'scene_tags') ? row.scene_tags : row.tags);
    if (allTags === null) return null;
    const description = fullDescription.slice(0, SCENE_TEXT_MAX).trim();
    const tags = displayTags(allTags);
    return { id, description, tags, key: visualKey(fullDescription, allTags) };
}

function hasOwn(obj, key) {
    return Object.prototype.hasOwnProperty.call(obj, key);
}

function parseLiveMarker(row) {
    if (!row || typeof row !== 'object' || Array.isArray(row)) return false;
    let marked = false;
    for (const field of ['source', 'origin']) {
        if (!hasOwn(row, field)) continue;
        const raw = row[field];
        if (raw === undefined || raw === null) continue;
        if (typeof raw !== 'string' || raw.trim().toLowerCase() !== 'live') return false;
        marked = true;
    }
    if (hasOwn(row, 'live')) {
        const raw = row.live;
        if (raw !== undefined && raw !== null) {
            if (raw === true || raw === 1) marked = true;
            else return false;
        }
    }
    return marked;
}

function capturedAtMs(row) {
    let found = false;
    let ms = null;
    for (const field of ['captured_at', 'capturedAt']) {
        if (!hasOwn(row, field)) continue;
        const raw = row[field];
        if (raw === undefined || raw === null) continue;
        const parsed = parseCreatedAt(raw);
        if (parsed === null) return null;
        if (found && parsed !== ms) return null;
        found = true;
        ms = parsed;
    }
    return found ? ms : null;
}

function validateProvenance(row, { nowMs, maxAgeMs, maxFutureMs }) {
    if (!parseLiveMarker(row)) return false;
    const capturedMs = capturedAtMs(row);
    if (capturedMs === null) return false;
    if (!Number.isFinite(nowMs)) return false;
    if (capturedMs > nowMs + maxFutureMs) return false;
    if (nowMs - capturedMs > maxAgeMs) return false;
    return true;
}

function resolveNowMs(options, clock) {
    const opts = options && typeof options === 'object' ? options : {};
    if (opts.nowMs !== undefined) {
        const ms = Number(opts.nowMs);
        if (Number.isFinite(ms)) return ms;
    }
    try {
        const ms = Number(clock());
        if (Number.isFinite(ms)) return ms;
    } catch { /* fall through */ }
    return Date.now();
}

function streamIsLive(stream) {
    return !!stream && (stream.is_live === true || stream.is_live === 1 || stream.is_live === '1') && !stream.ended_at;
}

function broadcastOf(row) {
    if (!row) return null;
    const value = row.scene_broadcast_id ?? row.broadcast_id;
    return value == null ? null : String(value);
}

function consentGenerationOf(row) {
    if (!row || typeof row !== 'object') return null;
    const raw = hasOwn(row, 'ai_derivation_generation') ? row.ai_derivation_generation
        : (hasOwn(row, 'consentGeneration') ? row.consentGeneration : null);
    if (raw === undefined || raw === null || raw === '') return null;
    if (typeof raw === 'number') return Number.isFinite(raw) ? String(raw) : null;
    if (typeof raw === 'string' && raw.trim()) return raw.trim();
    return null;
}

function sameConsentGeneration(a, b) {
    if (a === null || b === null) return true;
    return a === b;
}

function sameScenePart(a, b) {
    if (!a || !b || broadcastOf(a) !== broadcastOf(b)) return false;
    const aStart = a.started_at == null ? null : parseCreatedAt(a.started_at);
    const bStart = b.started_at == null ? null : parseCreatedAt(b.started_at);
    if (aStart !== null || bStart !== null) {
        if (aStart === null || bStart === null || aStart !== bStart) return false;
    }
    return true;
}

function isOlder(memory, previous) {
    if (memory.observedAt !== previous.observedAt) return memory.observedAt < previous.observedAt;
    if (/^\d+$/.test(memory.id) && /^\d+$/.test(previous.id)) return BigInt(memory.id) < BigInt(previous.id);
    return false;
}

function streamOptedOut(stream) {
    if (!stream || typeof stream !== 'object') return false;
    if (hasOwn(stream, 'ai_derivation_enabled')) {
        const v = stream.ai_derivation_enabled;
        if (v === false || v === 0 || v === '0' || v === 'false' || v === 'off' || v === 'no') return true;
    }
    for (const field of ['ai_opt_out', 'aiOptOut', 'ai_opted_out', 'is_opted_out', 'isOptedOut', 'opted_out', 'optedOut', 'ai_erased', 'aiErased', 'erased']) {
        if (!hasOwn(stream, field)) continue;
        const v = stream[field];
        if (v === true || v === 1 || v === '1' || v === 'true' || v === 'yes') return true;
    }
    return false;
}

/**
 * Bounded per-stream scene-change producer. `readLatest(streamId, readOptions)` is injectable so tests and replay never
 * touch the database; the default lazy-requires `getLatestLiveStreamMemory` only when a poll actually reads a live
 * stream. `maxAgeMs` (alias `maxStaleMs`) bounds live provenance freshness; `isOptedOut(streamId, stream)` may return
 * a boolean or Promise (errors fail closed by clearing state). `optOut(streamId)`/`optIn(streamId)` are dynamic
 * opt-out/erasure hooks for callers without stream fields.
 */
function createSceneMomentSource({ readLatest, now, maxStreams, maxAgeMs, maxStaleMs, maxFutureMs, isOptedOut } = {}) {
    const useStore = typeof readLatest !== 'function';
    const store = () => require('../../db/database');
    const reader = useStore ? (streamId, readOptions) => store().getLatestLiveStreamMemory(streamId, readOptions) : readLatest;
    const clock = typeof now === 'function' ? now : Date.now;
    const wanted = Number(maxStreams);
    const limit = Number.isFinite(wanted) && wanted > 0 ? Math.max(1, Math.floor(wanted)) : SCENE_MAX_STREAMS;
    const wantedAge = maxStaleMs !== undefined ? maxStaleMs : maxAgeMs;
    const ageNum = Number(wantedAge);
    const liveMaxAgeMs = Number.isFinite(ageNum) && ageNum >= 0 ? ageNum : SCENE_LIVE_MAX_AGE_MS;
    const wantedFuture = Number(maxFutureMs);
    const liveMaxFutureMs = Number.isFinite(wantedFuture) && wantedFuture >= 0 ? wantedFuture : SCENE_LIVE_FUTURE_SKEW_MS;
    const optOutHook = typeof isOptedOut === 'function' ? isOptedOut : null;
    const streams = new Map();      // String(streamId) → { id, description, tags, key (visual only) }
    const pendingTokens = new Map(); // String(streamId) → latest poll token
    const optedOut = new Set();      // local optOut()/erasure marks awaiting optIn()
    let nextToken = 0;

    function invalidate(key) {
        streams.delete(key);
        pendingTokens.delete(key);
    }

    function finish(key, token) {
        if (pendingTokens.get(key) === token) pendingTokens.delete(key);
    }

    function remember(key, state) {
        streams.delete(key);
        streams.set(key, state);
        while (streams.size > limit) streams.delete(streams.keys().next().value);
    }

    async function currentConsent(streamId, key, stream) {
        if (optedOut.has(key) || streamOptedOut(stream) || !streamIsLive(stream)) return null;
        try {
            const current = useStore ? await store().getCurrentSceneStream(streamId) : stream;
            if (!streamIsLive(current) || streamOptedOut(current)) return null;
            if (optOutHook && await optOutHook(streamId, stream)) return null;
            return current;
        } catch {
            return null;   // a missing session, consent, or erasure lookup fails closed
        }
    }

    async function poll(stream, options = {}) {
        if (!stream || typeof stream !== 'object' || stream.id == null) return null;
        const streamId = stream.id;
        const streamKey = String(streamId).trim();
        if (!streamKey) return null;
        if (optedOut.has(streamKey) || streamOptedOut(stream)) {
            invalidate(streamKey);
            return null;
        }
        if (!streamIsLive(stream)) return null;

        const token = ++nextToken;
        pendingTokens.set(streamKey, token);
        try {
            const nowMs = resolveNowMs(options, clock);
            const readOptions = { maxAgeMs: liveMaxAgeMs, nowMs, maxFutureMs: liveMaxFutureMs };
            const before = await currentConsent(streamId, streamKey, stream);
            if (pendingTokens.get(streamKey) !== token) return null;
            if (!before) { invalidate(streamKey); return null; }
            const beforeGeneration = consentGenerationOf(before);
            const prior = streams.get(streamKey) || null;
            // An opt-out/opt-in generation change invalidates the old baseline even when the channel
            // is enabled again before the next poll, so re-enabling starts from a fresh baseline.
            if (prior && beforeGeneration !== null && prior.generation !== null
                && prior.generation !== beforeGeneration) {
                streams.delete(streamKey);
            }

            const row = await reader(streamId, readOptions);
            if (pendingTokens.get(streamKey) !== token) return null;
            const current = await currentConsent(streamId, streamKey, stream);
            if (pendingTokens.get(streamKey) !== token) return null;
            const currentGeneration = consentGenerationOf(current);
            if (!current || !sameConsentGeneration(beforeGeneration, currentGeneration)
                || !sameScenePart(before, current)) {
                invalidate(streamKey);
                return null;
            }
            if (row?.stream_id != null && String(row.stream_id) !== streamKey) return null;
            if (!validateProvenance(row, { ...readOptions, nowMs: resolveNowMs(options, clock) })) return null;
            const observedAt = capturedAtMs(row);
            const memory = normalizeMemory(row);
            if (!memory) return null;

            const broadcast = broadcastOf(current);
            const observedBroadcast = broadcastOf(row);
            const startedAt = parseCreatedAt(current.started_at);
            if ((broadcast != null && observedBroadcast != null && observedBroadcast !== broadcast)
                || (startedAt != null && observedAt < startedAt)) return null;

            let prev = streams.get(streamKey) || null;
            if (prev && currentGeneration !== null && prev.generation !== null
                && prev.generation !== currentGeneration) prev = null;
            const observation = { ...memory, observedAt, broadcast, generation: currentGeneration };
            if (prev && prev.broadcast === broadcast && isOlder(observation, prev)) return null;
            remember(streamKey, observation);
            if (!prev || prev.broadcast !== broadcast || prev.key === memory.key) return null;
            if (!memory.description && !memory.tags.length) return null;
            return {
                source: 'vision',
                kind: 'scene_change',
                text: memory.description,
                tags: memory.tags.slice(),
                visualChange: true,
                at: observedAt,
                streamId,
            };
        } catch { return null; }
        finally { finish(streamKey, token); }
    }

    return {
        poll,
        forget(streamId) {
            if (streamId == null) return;
            invalidate(String(streamId).trim());
        },
        optOut(streamId) {
            if (streamId == null) return;
            const key = String(streamId).trim();
            if (!key) return;
            optedOut.add(key);
            invalidate(key);
        },
        optIn(streamId) {
            if (streamId == null) return;
            optedOut.delete(String(streamId).trim());
        },
        clear() {
            streams.clear();
            pendingTokens.clear();
        },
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
    normalizeTags,
    parseCreatedAt,
    SCENE_MAX_STREAMS,
    SCENE_TEXT_MAX,
    SCENE_MAX_TAGS,
    SCENE_TAG_MAX,
    SCENE_MAX_KEY_TAGS,
    SCENE_LIVE_MAX_AGE_MS,
    SCENE_LIVE_FUTURE_SKEW_MS,
};
