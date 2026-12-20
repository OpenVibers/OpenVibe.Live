/**
 * AI viewers — stream milestone moments (plan-ai-viewers-1219 §1: "stream milestones (going live, a new title, a
 * long silence ending)").
 *
 * The owner, 12-19: "the entire AI viewer system needs to be completely recoded and made more realistic and not
 * less spammy and more reactiony, and also like use all the AI features and analysis and transcriptions and all
 * the other data together." A stream milestone is one of the sources moments.js accepts: this tracker watches a
 * stream's `is_live` / `title` snapshots and its speech timestamps, and emits one
 * `{ source: 'milestone', kind: 'milestone', streamId, at, text }` event only on a real change:
 *   - going live (first live snapshot, or live after offline, unless a durable broadcast id proves it is the
 *     same broadcast resuming/reconnecting on a new stream id);
 *   - a new non-empty title while already live, compared on the full cleaned title before display clipping
 *     (case/whitespace-only edits are ignored, and an empty title never erases the last known title);
 *   - speech resuming after at least `silenceMs` (default 90 s) of quiet, within the current live session.
 * Snapshots are ordered per state by their own timestamp, so duplicate/out-of-order/stale snapshots never rewind
 * live/title state or repeat cues. Timestamps must be strict finite numbers (`null`, strings, booleans, objects,
 * symbols, NaN and Infinity are rejected without changing state or throwing). State is keyed by broadcast id when
 * present (aliased by stream id, migrating when a broadcast id is learned) and bounded LRU; `snapshot`/`forget`/
 * `clear`/`size` stay exposed for the engine. Wiring into the engine's moments loop waits on the open engine/moments
 * changes.
 */
'use strict';

const MILESTONE_MAX_STREAMS = 200;
const MILESTONE_SILENCE_MS = 90_000;
const MILESTONE_TITLE_MAX = 2000;
const MILESTONE_TITLE_DISPLAY = 140;

const textOf = (value) => {
    if (value == null) return '';
    try { return String(value); } catch { return ''; }
};
const cleanText = (value) => textOf(value).replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
const clip = (value, n) => cleanText(value).slice(0, n);
const fullTitleOf = (value) => cleanText(value).slice(0, MILESTONE_TITLE_MAX);
const titleKey = (value) => cleanText(value).toLowerCase();

const strictTimestamp = (value) => (typeof value === 'number' && Number.isFinite(value) ? value : null);
const readNow = (now) => {
    try { return strictTimestamp(now()); } catch { return null; }
};
const resolveAt = (at, now) => (at === undefined ? readNow(now) : strictTimestamp(at));

const idKey = (value) => {
    if (typeof value === 'number') return Number.isFinite(value) ? String(value) : null;
    if (typeof value === 'string') {
        const s = value.trim();
        return s || null;
    }
    if (typeof value === 'bigint') return String(value);
    return null;
};
const broadcastIdKey = (stream) => {
    if (!stream || typeof stream !== 'object') return null;
    const raw = stream.broadcast_id != null ? stream.broadcast_id : stream.broadcastId;
    return idKey(raw);
};
const isLive = (stream) => {
    if (!stream || typeof stream !== 'object') return false;
    const value = stream.is_live;
    if (value === true || value === 1) return true;
    if (typeof value === 'string') return value.trim() === '1';
    return false;
};
const startedAtMs = (stream) => {
    if (!stream || typeof stream !== 'object') return null;
    const raw = stream.started_at != null ? stream.started_at : stream.startedAt;
    if (raw == null) return null;
    if (typeof raw === 'number') return Number.isFinite(raw) ? raw : null;
    if (raw instanceof Date) {
        try {
            const ms = raw.getTime();
            return Number.isFinite(ms) ? ms : null;
        } catch { return null; }
    }
    if (typeof raw !== 'string') return null;
    const s = raw.trim();
    if (!s) return null;
    if (/^-?\d+(?:\.\d+)?$/.test(s)) {
        const n = Number(s);
        return Number.isFinite(n) ? n : null;
    }
    let candidate = s;
    if (/^\d{4}-\d{2}-\d{2} \d/.test(s)) {
        candidate = s.replace(' ', 'T');
        if (/[+-]\d{2}$/.test(candidate)) candidate += ':00';
        else if (!/[zZ]$/.test(candidate) && !/[+-]\d{2}:\d{2}$/.test(candidate)) candidate += 'Z';
    }
    let ms = Date.parse(candidate);
    if (!Number.isFinite(ms)) ms = Date.parse(s);
    return Number.isFinite(ms) ? ms : null;
};

function formatGap(ms) {
    const s = Math.max(1, Math.round(ms / 1000));
    if (s < 60) return `${s}s`;
    const m = Math.floor(s / 60);
    const r = s % 60;
    return r ? `${m}m ${r}s` : `${m}m`;
}

function eventFor(streamId, at, text) {
    const t = clip(text, 240);
    return t ? { source: 'milestone', kind: 'milestone', streamId, at, text: t } : null;
}

function createMilestoneTracker({ now = () => Date.now(), maxStreams = MILESTONE_MAX_STREAMS, silenceMs = MILESTONE_SILENCE_MS } = {}) {
    const streams = new Map();          // canonical key → { id, live, title, fullTitle, ..., snapshotAt, sessionStart, announced }
    const streamAliases = new Map();    // String(stream id) → canonical key
    const broadcastAliases = new Map(); // String(broadcast id) → canonical key
    const limit = Math.max(1, Math.min(2000, Number(maxStreams) || MILESTONE_MAX_STREAMS));
    const quietGap = Math.max(1, Number(silenceMs) || MILESTONE_SILENCE_MS);
    const canonicalKey = (streamKey, bKey) => (bKey != null ? `b:${bKey}` : `s:${streamKey}`);

    function removeState(state) {
        if (!state) return;
        if (streams.get(state.key) === state) streams.delete(state.key);
        for (const streamKey of state.streamAliases) {
            if (streamAliases.get(streamKey) === state.key) streamAliases.delete(streamKey);
        }
        if (state.broadcastKey != null && broadcastAliases.get(state.broadcastKey) === state.key) {
            broadcastAliases.delete(state.broadcastKey);
        }
    }

    function touch(state) {
        streams.delete(state.key);
        streams.set(state.key, state);
        while (streams.size > limit) removeState(streams.values().next().value);
    }

    function findState(bKey, streamKey) {
        if (bKey != null) {
            const key = broadcastAliases.get(bKey);
            if (key != null) {
                const state = streams.get(key);
                if (state) return state;
                broadcastAliases.delete(bKey);
            }
        }
        if (streamKey != null) {
            const key = streamAliases.get(streamKey);
            if (key != null) {
                const state = streams.get(key);
                if (state) return state;
                streamAliases.delete(streamKey);
            }
        }
        return null;
    }

    function findById(streamId) {
        const key = idKey(streamId);
        if (key == null) return null;
        const canonical = streamAliases.get(key) || broadcastAliases.get(key);
        return canonical == null ? null : (streams.get(canonical) || null);
    }

    function createState(streamKey, bKey) {
        const state = {
            key: canonicalKey(streamKey, bKey),
            id: null,
            streamKey: null,
            broadcastKey: bKey,
            streamAliases: new Set(),
            live: false,
            title: '',
            fullTitle: '',
            fullTitleKey: '',
            lastSpeechAt: null,
            at: null,
            snapshotAt: null,
            sessionStart: null,
            announced: false,
        };
        streams.set(state.key, state);
        if (bKey != null) broadcastAliases.set(bKey, state.key);
        return state;
    }

    function adoptBroadcast(state, bKey) {
        if (bKey == null || state.broadcastKey === bKey || state.broadcastKey != null) return;
        const oldKey = state.key;
        const newKey = canonicalKey(null, bKey);
        streams.delete(oldKey);
        state.key = newKey;
        state.broadcastKey = bKey;
        broadcastAliases.set(bKey, newKey);
        for (const streamKey of state.streamAliases) streamAliases.set(streamKey, newKey);
        streams.set(newKey, state);
    }

    function attachStreamAlias(state, streamKey) {
        state.streamAliases.add(streamKey);
        streamAliases.set(streamKey, state.key);
    }

    function detachStreamAlias(state, streamKey) {
        if (!state) return;
        state.streamAliases.delete(streamKey);
        if (streamAliases.get(streamKey) === state.key) streamAliases.delete(streamKey);
    }

    /**
     * Observe a stream snapshot ({ id, is_live, title, broadcast_id?, broadcastId?, started_at? }).
     * → one milestone event or null. Snapshots with a non-finite/invalid `at` or an older/duplicate timestamp for
     * the same logical broadcast are rejected without changing any state. A broadcast_id links reconnects and new
     * stream ids to one state so a resumed broadcast does not emit `stream went live` twice.
     */
    function observe(stream, options) {
        if (!stream || typeof stream !== 'object') return null;
        const streamKey = idKey(stream.id);
        if (streamKey == null) return null;
        const rawAt = options != null && (typeof options === 'object' || typeof options === 'function') ? options.at : undefined;
        const ts = resolveAt(rawAt, now);
        if (ts == null) return null;
        const bKey = broadcastIdKey(stream);
        let state = findState(bKey, streamKey);
        if (state) {
            const sameBroadcast = bKey == null || state.broadcastKey == null || state.broadcastKey === bKey;
            if (!sameBroadcast) {
                detachStreamAlias(state, streamKey);
                state = null;
            }
        }
        if (!state) state = createState(streamKey, bKey);
        if (state.snapshotAt != null && ts <= state.snapshotAt) return null;
        if (bKey != null) {
            if (state.broadcastKey == null) adoptBroadcast(state, bKey);
            else broadcastAliases.set(bKey, state.key);
        }
        const wasLive = !!state.live;
        const prevStreamKey = state.streamKey;
        const live = isLive(stream);
        const fullTitle = fullTitleOf(stream.title);
        const hasTitle = fullTitle !== '';
        const incomingTitleKey = hasTitle ? titleKey(fullTitle) : '';
        const sameTitle = !!(state.fullTitle && hasTitle && state.fullTitleKey === incomingTitleKey);
        const titleChanged = hasTitle && !sameTitle;
        let event = null;
        if (live && !wasLive) {
            const sameBroadcastProof = state.announced && (state.broadcastKey != null || bKey != null);
            if (!sameBroadcastProof) event = eventFor(stream.id, ts, 'stream went live');
            state.announced = true;
        } else if (live && wasLive) {
            if (titleChanged) event = eventFor(stream.id, ts, `new title: "${fullTitle.slice(0, MILESTONE_TITLE_DISPLAY)}"`);
        }
        if (titleChanged) {
            state.fullTitle = fullTitle;
            state.fullTitleKey = incomingTitleKey;
            state.title = fullTitle.slice(0, MILESTONE_TITLE_DISPLAY);
        }
        const livePart = live && (!wasLive || (prevStreamKey != null && prevStreamKey !== streamKey));
        if (livePart) {
            const started = startedAtMs(stream);
            state.sessionStart = started != null ? started : ts;
            state.lastSpeechAt = null;
        } else if (!live) {
            state.lastSpeechAt = null;
        }
        state.id = stream.id;
        state.streamKey = streamKey;
        state.live = live;
        state.snapshotAt = ts;
        state.at = ts;
        attachStreamAlias(state, streamKey);
        touch(state);
        return event;
    }

    /**
     * Note speech at `at` (ms) for a stream (object or id; objects may carry broadcast_id/broadcastId).
     * → a "speaking again after …" milestone when the gap since the previous speech in this live session is at
     * least `silenceMs`, else null. Malformed timestamps, offline streams, delayed prior-session speech, and
     * out-of-order/duplicate times do not move the clock or emit.
     */
    function speech(streamOrId, at) {
        if (streamOrId == null) return null;
        let rawId = streamOrId;
        let bKey = null;
        if (typeof streamOrId === 'object') {
            rawId = streamOrId.id;
            bKey = broadcastIdKey(streamOrId);
        }
        const streamKey = rawId == null ? null : idKey(rawId);
        if (streamKey == null && bKey == null) return null;
        const t = resolveAt(at, now);
        if (t == null) return null;
        const state = findState(bKey, streamKey);
        if (!state || !state.live) return null;
        if (state.sessionStart != null && t < state.sessionStart) return null;
        if (state.lastSpeechAt != null) {
            if (t <= state.lastSpeechAt) return null;
            const gap = t - state.lastSpeechAt;
            state.lastSpeechAt = t;
            state.at = t;
            touch(state);
            if (gap >= quietGap) return eventFor(state.id, t, `speaking again after ${formatGap(gap)} of silence`);
            return null;
        }
        state.lastSpeechAt = t;
        state.at = t;
        touch(state);
        return null;
    }

    return {
        observe,
        speech,
        forget(streamId) {
            const state = findById(streamId);
            if (state) removeState(state);
        },
        clear() {
            streams.clear();
            streamAliases.clear();
            broadcastAliases.clear();
        },
        size: () => streams.size,
        snapshot(streamId) {
            const state = findById(streamId);
            return state ? { live: state.live, title: state.title, lastSpeechAt: state.lastSpeechAt, at: state.at } : null;
        },
    };
}

module.exports = { createMilestoneTracker, formatGap, MILESTONE_MAX_STREAMS, MILESTONE_SILENCE_MS };
