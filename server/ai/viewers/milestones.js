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
 *   - speech resuming after at least `silenceMs` (default 90 s) of quiet, within the current live capture part.
 *
 * Broadcast identity and ordering:
 *   - Logical state is keyed by the durable broadcast root id when known, with part stream ids and provisional
 *     root aliases mapped to that same state. A root learned late (same part or a later part, including a
 *     provisional/self id being replaced by an older root) reconciles in place without a second Go Live and
 *     keeps the broadcast's announced/title/speech state; only a different, non-provisional broadcast starts a
 *     fresh state and emits Go Live. The superseded broadcast is retired, so stale snapshots and speech for it
 *     are ignored.
 *   - Snapshots are ordered per broadcast by part start (`started_at`, then `created_at`) and part id, and by
 *     snapshot timestamp (`snapshotAt` guard separate from the speech clock). Older/duplicate snapshots and
 *     snapshots for a retired part never rebind the current capture part, tear down a newer active part, emit a
 *     false title edit, or change state. Going live again on a new part resets the speech boundary; speech only
 *     binds to the current live capture part (`speech(partId, at)` or an object whose `id` matches it), rejecting
 *     retired part ids and old broadcast ids even if they alias the same broadcast. A broadcast id by itself
 *     never proves which capture part produced speech.
 *   - `forget(partId)` detaches an old/retired part alias without touching the active broadcast; forgetting the
 *     current part removes the broadcast state and all of its aliases.
 *   - A Go Live reservation row (`is_live = 1`, `started_at = ov_now()`) is not published until native media or a
 *     signed mirror binding confirms OpenRestream publication. Snapshots carrying pending/unpublished fields
 *     (`reservation_pending`, `openre_reservation_pending`, `pending_publication`, `awaiting_publication`,
 *     `unpublished`, `published`, `published_at`/`reservation_published_at`/`openre_published_at`, or `openre`)
 *     fail closed and are ignored; only a published/live snapshot emits Go Live once. Use `observeStream(id)`
 *     for persisted streams: it projects publication, current part and source time without changing DB state.
 *
 * Timestamps: snapshot/speech `at` values are strict finite numbers (`null`, strings, booleans, objects, symbols,
 * NaN and Infinity are rejected without changing state or throwing). Stream metadata timestamps (`started_at`,
 * `created_at`) accept dates, epochs and SQL `YYYY-MM-DD HH:MM:SS` or ISO strings; naive SQL/ISO values are
 * interpreted as UTC so local timezone/DST never shifts session or part ordering. State is bounded LRU;
 * `snapshot`/`forget`/`clear`/`size` stay exposed for the engine. Wiring into the engine's moments loop waits on
 * the open engine/moments changes.
 */
'use strict';

const MILESTONE_MAX_STREAMS = 200;
const MILESTONE_SILENCE_MS = 90_000;
const MILESTONE_TITLE_MAX = 2000;
const MILESTONE_TITLE_DISPLAY = 140;
const MILESTONE_MAX_PARTS = 64;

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

const safeGet = (obj, key) => {
    if (obj == null || (typeof obj !== 'object' && typeof obj !== 'function')) return undefined;
    try { return obj[key]; } catch { return undefined; }
};
const hasOwnField = (obj, key) => {
    if (obj == null || (typeof obj !== 'object' && typeof obj !== 'function')) return false;
    try { return Object.prototype.hasOwnProperty.call(obj, key); } catch { return false; }
};
const fieldOf = (stream, snake, camel) => {
    if (!stream || typeof stream !== 'object') return undefined;
    const raw = safeGet(stream, snake);
    return raw != null ? raw : safeGet(stream, camel);
};
const broadcastIdKey = (stream) => {
    if (!stream || typeof stream !== 'object') return null;
    const raw = safeGet(stream, 'broadcast_id');
    return idKey(raw != null ? raw : safeGet(stream, 'broadcastId'));
};
const isLive = (stream) => {
    if (!stream || typeof stream !== 'object') return false;
    const value = safeGet(stream, 'is_live');
    if (value === true || value === 1) return true;
    if (typeof value === 'string') return value.trim() === '1';
    return false;
};

// Parse SQL `YYYY-MM-DD HH:MM:SS` (naive UTC), ISO with/without Z or offset, epoch numbers or Date → epoch ms.
// Any string without an explicit zone is UTC; Date.parse() must never see a naive string (it would use local time).
function parseTimestampMs(raw) {
    if (raw == null) return null;
    if (typeof raw === 'number') return Number.isFinite(raw) ? raw : null;
    if (raw instanceof Date) {
        try {
            const ms = raw.getTime();
            return Number.isFinite(ms) ? ms : null;
        } catch { return null; }
    }
    if (typeof raw !== 'string') return null;
    let s = raw.trim();
    if (!s) return null;
    if (/^-?\d+(?:\.\d+)?$/.test(s)) {
        const n = Number(s);
        return Number.isFinite(n) ? n : null;
    }
    if (/^\d{4}-\d{2}-\d{2}\s+\d/.test(s)) s = s.replace(/^(\d{4}-\d{2}-\d{2})\s+/, '$1T');
    s = s.replace(/(\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?)\s+([zZ]|[+-]\d{2}(?::?\d{2})?)$/, '$1$2');
    const parsed = /^(\d{4}-\d{2}-\d{2})(?:T(\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?))?(?:([zZ])|([+-]\d{2})(?::?(\d{2}))?)?$/.exec(s);
    if (!parsed) return null;
    if (!parsed[2] && (parsed[3] || parsed[4])) return null;
    const datePart = parsed[1];
    const timePart = parsed[2] || '00:00:00';
    let zone = 'Z';
    if (parsed[3]) zone = 'Z';
    else if (parsed[4]) zone = `${parsed[4]}:${parsed[5] || '00'}`;
    const ms = Date.parse(`${datePart}T${timePart}${zone}`);
    return Number.isFinite(ms) ? ms : null;
}

const startedAtMs = (stream) => {
    if (!stream || typeof stream !== 'object') return null;
    const raw = fieldOf(stream, 'started_at', 'startedAt');
    return parseTimestampMs(raw);
};
const createdAtMs = (stream) => {
    if (!stream || typeof stream !== 'object') return null;
    const raw = fieldOf(stream, 'created_at', 'createdAt');
    return parseTimestampMs(raw);
};

// Publication vs Go Live reservation markers. A pending reservation row is already is_live = 1 in
// SQL, so every explicitly pending/unpublished marker fails closed; a legacy snapshot with none of these fields
// keeps working.
const trueFlag = (value) => {
    if (value === true || value === 1) return true;
    if (typeof value === 'string') {
        const s = value.trim().toLowerCase();
        return s === '1' || s === 'true' || s === 'yes';
    }
    return false;
};
const falseFlag = (value) => {
    if (value === false || value === 0) return true;
    if (typeof value === 'string') {
        const s = value.trim().toLowerCase();
        return s === '0' || s === 'false' || s === 'no';
    }
    return false;
};
const proofTimestamp = (value) => {
    if (value == null) return false;
    if (value instanceof Date) {
        try { return Number.isFinite(value.getTime()); } catch { return false; }
    }
    if (typeof value === 'number') return Number.isFinite(value);
    if (typeof value === 'string') return parseTimestampMs(value) != null;
    return false;
};
// Returns true when a pending-style field is present and not explicitly cleared.
const pendingBlocks = (value) => {
    if (value === undefined) return false;
    if (falseFlag(value)) return false;
    return true;   // true, 1, null, '', malformed or truthy strings all fail closed
};
const publishedFieldBlocks = (value) => {
    if (value === undefined) return false;
    if (trueFlag(value)) return false;
    return true;   // false, 0, null, '', malformed fail closed
};
const proofFieldBlocks = (value) => {
    if (value === undefined) return false;
    return !proofTimestamp(value);
};
const PENDING_FIELDS = ['reservation_pending', 'openre_reservation_pending', 'pending_publication', 'awaiting_publication'];
const PROOF_FIELDS = ['published_at', 'reservation_published_at', 'openre_published_at'];

function openreBlocks(value) {
    if (value === undefined || value === null || value === false) return false;
    if (value === true) return true;
    if (typeof value === 'number') return value !== 0;
    if (typeof value === 'string') {
        const s = value.trim().toLowerCase();
        return !['published', 'live', 'native', 'confirmed', 'active'].includes(s);
    }
    if (Array.isArray(value) || typeof value !== 'object') return true;
    let proof = false;
    let reservationPresent = false;
    let sawKnown = false;
    try {
        for (const field of [...PENDING_FIELDS, 'pending']) {
            if (!hasOwnField(value, field)) continue;
            sawKnown = true;
            if (pendingBlocks(safeGet(value, field))) return true;
        }
        if (hasOwnField(value, 'unpublished')) {
            sawKnown = true;
            if (pendingBlocks(safeGet(value, 'unpublished'))) return true;
        }
        if (hasOwnField(value, 'published')) {
            sawKnown = true;
            if (publishedFieldBlocks(safeGet(value, 'published'))) return true;
            proof = true;
        }
        for (const field of PROOF_FIELDS) {
            if (!hasOwnField(value, field)) continue;
            sawKnown = true;
            if (proofFieldBlocks(safeGet(value, field))) return true;
            proof = true;
        }
        if (hasOwnField(value, 'state')) {
            sawKnown = true;
            const raw = safeGet(value, 'state');
            const s = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
            if (['live', 'published', 'ended', 'failed', 'confirmed', 'active'].includes(s)) proof = true;
            else return true;   // pending/reserved/unknown states fail closed
        }
        if (hasOwnField(value, 'live')) {
            sawKnown = true;
            const raw = safeGet(value, 'live');
            if (trueFlag(raw)) proof = true;
            else return true;
        }
        if (hasOwnField(value, 'reservation')) {
            sawKnown = true;
            const raw = safeGet(value, 'reservation');
            if (raw !== undefined && raw !== null && !falseFlag(raw)) reservationPresent = true;
            else if (raw !== undefined && raw !== null && raw !== false && raw !== 0) return true;
        }
        if (reservationPresent && !proof) return true;
        if (!sawKnown) return true;
        if (reservationPresent) return false;
        return !proof;
    } catch { return true; }
}

function unpublishedSnapshot(stream) {
    if (!stream || typeof stream !== 'object') return true;
    try {
        for (const field of PENDING_FIELDS) {
            if (!hasOwnField(stream, field)) continue;
            const value = safeGet(stream, field);
            if (value !== undefined && pendingBlocks(value)) return true;
        }
        if (hasOwnField(stream, 'unpublished')) {
            const value = safeGet(stream, 'unpublished');
            if (value !== undefined && pendingBlocks(value)) return true;
        }
        if (hasOwnField(stream, 'published')) {
            const value = safeGet(stream, 'published');
            if (value !== undefined && publishedFieldBlocks(value)) return true;
        }
        for (const field of PROOF_FIELDS) {
            if (!hasOwnField(stream, field)) continue;
            const value = safeGet(stream, field);
            if (value !== undefined && proofFieldBlocks(value)) return true;
        }
        if (hasOwnField(stream, 'openre')) {
            const value = safeGet(stream, 'openre');
            if (value !== undefined && openreBlocks(value)) return true;
        }
    } catch { return true; }
    return false;
}

// Numeric stream ids compare by value; non-numeric ids return 0 (no ordering signal).
function comparePartIds(a, b) {
    const digits = (key) => {
        if (typeof key !== 'string' || !/^\d+$/.test(key)) return null;
        const s = key.replace(/^0+(?=\d)/, '');
        return s;
    };
    const da = digits(a), db = digits(b);
    if (da == null || db == null) return 0;
    if (da.length !== db.length) return da.length < db.length ? -1 : 1;
    if (da === db) return 0;
    return da < db ? -1 : 1;
}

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
    const streams = new Map();          // canonical key → state (LRU order)
    const streamAliases = new Map();    // String(part id) → state
    const retiredParts = new Map();     // forgotten/detached old part id → state (stale snapshots stay rejected)
    const broadcastAliases = new Map(); // String(broadcast/provisional root id) → state
    const activeSlots = new Map();      // managed slot → latest accepted broadcast, even while offline
    const closedParts = new Map();      // bounded tombstones for parts that durably ended
    const reads = new Set();           // outstanding read tokens, removed immediately on a global clear
    // Reset fences (separate from End): forget increments the epoch and fences the affected part, root and slot
    // so an in-flight read started before the reset cannot revive state (including an unseen part that reveals
    // an older root in the same slot). A fresh read token at the current epoch passes; adjacent slots are untouched.
    const forgottenParts = new Map();
    const forgottenRoots = new Map();
    const forgottenSlots = new Map();
    let resetEpoch = 0;

    function noteReset(map, key, epoch) {
        if (key == null) return;
        map.delete(key);
        map.set(key, epoch);
        while (map.size > limit * MILESTONE_MAX_PARTS) map.delete(map.keys().next().value);
    }
    const fencedAt = (map, key, freshEpoch) => {
        if (key == null) return false;
        const epoch = map.get(key);
        return epoch != null && (freshEpoch == null || epoch > freshEpoch);
    };
    const limit = Math.max(1, Math.min(2000, Number(maxStreams) || MILESTONE_MAX_STREAMS));
    const quietGap = Math.max(1, Number(silenceMs) || MILESTONE_SILENCE_MS);
    const canonicalKey = (bKey) => `b:${bKey}`;
    const slotOf = (stream) => {
        const user = idKey(safeGet(stream, 'user_id')), slot = idKey(safeGet(stream, 'managed_stream_id'));
        return user == null || slot == null ? null : JSON.stringify([user, slot]);
    };
    function closePart(key) {
        closedParts.delete(key);
        closedParts.set(key, true);
        while (closedParts.size > limit * MILESTONE_MAX_PARTS) closedParts.delete(closedParts.keys().next().value);
    }

    function removeState(state) {
        if (!state) return;
        if (streams.get(state.key) === state) streams.delete(state.key);
        if (activeSlots.get(state.slotKey) === state) activeSlots.delete(state.slotKey);
        for (const streamKey of state.streamAliases) {
            if (streamAliases.get(streamKey) === state) streamAliases.delete(streamKey);
        }
        for (const bKey of state.broadcastKeys) {
            if (broadcastAliases.get(bKey) === state) broadcastAliases.delete(bKey);
        }
        if (state.broadcastKey != null && broadcastAliases.get(state.broadcastKey) === state) {
            broadcastAliases.delete(state.broadcastKey);
        }
        for (const [partKey, owner] of retiredParts) {
            if (owner === state) retiredParts.delete(partKey);
        }
    }

    function touch(state) {
        streams.delete(state.key);
        streams.set(state.key, state);
        while (streams.size > limit) removeState(streams.values().next().value);
    }

    function rekeyState(state, newKey) {
        if (state.key === newKey) return;
        const existing = streams.get(newKey);
        if (existing && existing !== state) removeState(existing);
        if (streams.get(state.key) === state) streams.delete(state.key);
        state.key = newKey;
        streams.set(newKey, state);
    }

    function createState(streamKey, bKey) {
        const state = {
            key: bKey != null ? canonicalKey(bKey) : `s:${streamKey}`,
            id: null,
            streamKey: null,
            slotKey: null,
            persisted: false,
            broadcastKey: bKey,
            initialStreamKey: streamKey,
            provisionalRoot: bKey == null || bKey === streamKey,
            streamAliases: new Set(),
            broadcastKeys: new Set(),
            parts: new Map(),               // part key → { startedAt, snapshotAt }
            partStartedAt: null,
            retired: false,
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
        if (bKey != null) {
            broadcastAliases.set(bKey, state);
            state.broadcastKeys.add(bKey);
        }
        streams.set(state.key, state);
        return state;
    }

    function attachStreamAlias(state, streamKey) {
        if (streamKey == null) return;
        state.streamAliases.add(streamKey);
        streamAliases.set(streamKey, state);
        retiredParts.delete(streamKey);
    }

    function detachStreamAlias(state, streamKey) {
        if (!state || streamKey == null) return;
        state.streamAliases.delete(streamKey);
        if (streamAliases.get(streamKey) === state) {
            streamAliases.delete(streamKey);
            retiredParts.set(streamKey, state);
            while (retiredParts.size > limit * MILESTONE_MAX_PARTS) retiredParts.delete(retiredParts.keys().next().value);
        }
    }

    function partStateKey(streamKey) {
        if (streamKey == null) return null;
        return streamAliases.get(streamKey) || retiredParts.get(streamKey) || null;
    }

    function adoptRoot(state, bKey, streamKey) {
        if (bKey == null) return;
        if (state.broadcastKey === bKey) {
            broadcastAliases.set(bKey, state);
            state.broadcastKeys.add(bKey);
            return;
        }
        if (state.broadcastKey == null) {
            state.broadcastKey = bKey;
            broadcastAliases.set(bKey, state);
            state.broadcastKeys.add(bKey);
            // A bKey naming a known part is a provisional/self root that may still learn an older root; an
            // external bKey is the durable root learned in this snapshot.
            state.provisionalRoot = state.streamAliases.has(bKey) || bKey === state.initialStreamKey || bKey === streamKey;
            rekeyState(state, canonicalKey(bKey));
            return;
        }
        if (!state.provisionalRoot) return;
        const oldRoot = state.broadcastKey;
        state.broadcastKeys.add(oldRoot);
        broadcastAliases.set(oldRoot, state);
        state.broadcastKey = bKey;
        broadcastAliases.set(bKey, state);
        state.broadcastKeys.add(bKey);
        state.provisionalRoot = state.streamAliases.has(bKey) || bKey === state.initialStreamKey || bKey === streamKey;
        rekeyState(state, canonicalKey(bKey));
    }

    function retireState(state, streamKey) {
        if (!state) return;
        detachStreamAlias(state, streamKey);
        state.retired = true;
        state.live = false;
        state.lastSpeechAt = null;
    }

    // Decide whether an incoming part is older than the current capture part of the same broadcast.
    function partRelation(state, streamKey, orderStart) {
        if (state.streamKey == null) return 'newer';
        if (state.streamKey === streamKey) return 'same';
        // A known previous part cannot become a new part by reporting a later start.
        if (state.parts.has(streamKey) || state.streamAliases.has(streamKey) || retiredParts.get(streamKey) === state) return 'stale';
        const currentStart = state.partStartedAt;
        if (orderStart != null && currentStart != null) {
            if (orderStart < currentStart) return 'stale';
            if (orderStart > currentStart) return 'newer';
        }
        const idCmp = comparePartIds(streamKey, state.streamKey);
        if (idCmp !== 0) return idCmp < 0 ? 'stale' : 'newer';
        return 'newer';
    }

    /**
     * Resolve the logical broadcast state for a snapshot before mutating anything.
     * → { state, reject, supersede }. `supersede` means a known, non-provisional broadcast is being replaced on
     * the same current part by a distinct broadcast id.
     */
    function resolveObserveState(streamKey, bKey) {
        const byBroadcast = bKey != null ? (broadcastAliases.get(bKey) || null) : null;
        const byPart = partStateKey(streamKey);
        const byProvisional = bKey != null && !byBroadcast ? partStateKey(bKey) : null;
        if (byBroadcast) {
            if (byBroadcast.retired) return { state: null, reject: true };
            if (byPart && byPart !== byBroadcast) return { state: null, reject: true };
            return { state: byBroadcast, reject: false };
        }
        if (byProvisional) {
            if (byProvisional.retired) return { state: null, reject: true };
            if (byPart && byPart !== byProvisional) return { state: null, reject: true };
            if (byProvisional.broadcastKey == null || byProvisional.broadcastKey === bKey) {
                return { state: byProvisional, reject: false };
            }
            const rootCmp = comparePartIds(bKey, byProvisional.broadcastKey);
            if (byProvisional.provisionalRoot && (rootCmp < 0 || byProvisional.streamAliases.has(bKey) && rootCmp <= 0)) {
                return { state: byProvisional, reject: false };
            }
            return { state: null, reject: true };
        }
        if (byPart) {
            if (byPart.retired) return { state: null, reject: true };
            if (bKey != null && byPart.broadcastKey != null && byPart.broadcastKey !== bKey) {
                const rootCmp = comparePartIds(bKey, byPart.broadcastKey);
                const rootLearn = byPart.provisionalRoot && (rootCmp < 0 || (rootCmp === 0 && byPart.streamAliases.has(bKey)));
                if (rootLearn) return { state: byPart, reject: false };
                if (streamKey === byPart.streamKey) return { state: byPart, reject: false, supersede: true };
                return { state: null, reject: true };
            }
            return { state: byPart, reject: false };
        }
        return { state: null, reject: false };
    }

    /**
     * Observe a stream snapshot ({ id, is_live, title, broadcast_id?, broadcastId?, started_at?, created_at? }).
     * Publication markers (`published`, `reservation_pending`, `openre`, …) fail closed until real publication.
     * → one milestone event or null. Snapshots with a non-finite/invalid `at`, unpublished reservations, stale
     * parts or older/duplicate timestamps for the same logical broadcast are rejected without changing any state.
     * Broadcast ids link reconnects/new parts to one state (root ids learned late reconcile in place) so a resumed
     * broadcast does not emit `stream went live` twice.
     */
    function observe(stream, options) {
        if (!stream || typeof stream !== 'object') return null;
        const streamKey = idKey(safeGet(stream, 'id'));
        if (streamKey == null) return null;
        const rawAt = options != null && (typeof options === 'object' || typeof options === 'function') ? options.at : undefined;
        let ts = resolveAt(rawAt, now);
        if (ts == null) return null;
        const persisted = hasOwnField(stream, 'current_capture');
        // Raw DB rows cannot distinguish a reserved Go Live from a real publication.
        if (hasOwnField(stream, 'user_id') && hasOwnField(stream, 'protocol') && !persisted) return null;
        const bKey = broadcastIdKey(stream);
        const slotKey = slotOf(stream);
        const freshEpoch = options != null && (typeof options === 'object' || typeof options === 'function')
            && typeof options.freshEpoch === 'number' && Number.isFinite(options.freshEpoch) ? options.freshEpoch : null;
        // Reset fences are separate from End: reject a stale/queued snapshots that predate forget, while a fresh
        // read token at the reset epoch may observe the part again.
        if (persisted && (fencedAt(forgottenParts, streamKey, freshEpoch)
            || fencedAt(forgottenRoots, bKey, freshEpoch)
            || fencedAt(forgottenSlots, slotKey, freshEpoch))) return null;
        const ended = parseTimestampMs(fieldOf(stream, 'ended_at', 'endedAt')) != null;
        const durableEnd = persisted && ended;
        // A terminal DB row fences even a first live read already in flight. An
        // unpublished/cancelled row gets only this part fence, never a slot state.
        if (durableEnd) closePart(streamKey);
        if (unpublishedSnapshot(stream) || persisted && safeGet(stream, 'published') !== true) return null;
        const live = isLive(stream) && !ended;
        if (live && (closedParts.has(streamKey) || persisted && safeGet(stream, 'current_capture') !== true)) return null;
        if (persisted && live && bKey == null) return null; // an unresolved mirror predecessor is not a new broadcast
        const captureStart = parseTimestampMs(safeGet(stream, 'capture_started_at'));
        if (persisted && live && captureStart == null) return null;
        const started = captureStart ?? startedAtMs(stream);
        const created = createdAtMs(stream);
        const orderStart = started ?? created;
        const resolved = resolveObserveState(streamKey, bKey);
        if (resolved.reject) return null;
        let state = resolved.state;
        const slotState = slotKey == null ? null : activeSlots.get(slotKey);
        if (state?.slotKey != null && slotKey != null && state.slotKey !== slotKey) return null;
        if (slotState && state && slotState !== state) return null;
        const current = state || slotState;
        const relation = current && partRelation(current, streamKey, orderStart);
        if (current && (current.retired || relation === 'stale')) return null;
        let closingOlder = false;
        if (current?.snapshotAt != null && ts <= current.snapshotAt) {
            // End proof outlasts a stale live refresh of the same part, or of a
            // prior part when this is a proved later capture in the same slot.
            if (!durableEnd || !current.live || resolved.supersede
                || (relation !== 'same' && (slotState !== current || bKey == null))) return null;
            ts = current.snapshotAt;
            closingOlder = true;
        }
        if (!state && slotState) {
            if ((!live && !durableEnd) || bKey == null) return null; // don't guess new same-slot ancestry
            const lateRoot = slotState.provisionalRoot && comparePartIds(bKey, slotState.initialStreamKey) < 0;
            if (lateRoot) state = slotState;
            else retireState(slotState, slotState.streamKey);
        }
        if (resolved.supersede) {
            retireState(state, streamKey);
            state = null;
        }
        const fresh = state == null;
        if (state) {
            if (bKey != null) {
                if (state.broadcastKey == null) adoptRoot(state, bKey, streamKey);
                else if (state.broadcastKey === bKey) {
                    broadcastAliases.set(bKey, state);
                    state.broadcastKeys.add(bKey);
                } else if (state.provisionalRoot) adoptRoot(state, bKey, streamKey);
                else return null;
            }
        } else {
            state = createState(streamKey, bKey);
        }
        const wasLive = !!state.live;
        const prevStreamKey = state.streamKey;
        const isNewPart = prevStreamKey != null && prevStreamKey !== streamKey;
        const fullTitle = fullTitleOf(safeGet(stream, 'title'));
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
        if (titleChanged && !closingOlder) {
            state.fullTitle = fullTitle;
            state.fullTitleKey = incomingTitleKey;
            state.title = fullTitle.slice(0, MILESTONE_TITLE_DISPLAY);
        }
        const livePart = live && (!wasLive || isNewPart);
        if (livePart) {
            const boundary = started != null ? started : (created != null ? created : ts);
            state.sessionStart = boundary;
            state.lastSpeechAt = null;
        } else if (!live) {
            state.lastSpeechAt = null;
        } else if (started != null && (state.sessionStart == null || started > state.sessionStart)) {
            // Native confirmation can move the very same row's start to its first real media.
            state.sessionStart = started;
            if (state.lastSpeechAt != null && state.lastSpeechAt < started) state.lastSpeechAt = null;
        }
        if (ended && !durableEnd) closePart(streamKey);
        const previousPart = state.parts.get(streamKey);
        let partStart = orderStart;
        if (partStart == null) partStart = previousPart ? previousPart.startedAt : null;
        else if (!fresh && !isNewPart && previousPart && previousPart.startedAt != null && partStart < previousPart.startedAt) {
            partStart = previousPart.startedAt;
        }
        state.id = stream.id;
        state.streamKey = streamKey;
        state.live = live;
        state.snapshotAt = ts;
        state.at = ts;
        state.partStartedAt = partStart;
        state.parts.set(streamKey, { startedAt: partStart, snapshotAt: ts });
        if (state.parts.size > MILESTONE_MAX_PARTS) {
            for (const key of state.parts.keys()) {
                if (state.parts.size <= MILESTONE_MAX_PARTS) break;
                if (key !== streamKey) {
                    state.parts.delete(key);
                    detachStreamAlias(state, key);
                    if (state.persisted) closePart(key);
                }
            }
        }
        attachStreamAlias(state, streamKey);
        if (persisted) state.persisted = true;
        if (slotKey != null) {
            state.slotKey = slotKey;
            activeSlots.set(slotKey, state);
        }
        touch(state);
        return event;
    }

    async function observeStream(streamId, options) {
        const key = idKey(streamId);
        if (key == null) return null;
        // Set the observation time before the read, not when an async snapshot happens to arrive.
        const at = resolveAt(safeGet(options, 'at'), now);
        if (at == null) return null;
        const token = { epoch: resetEpoch };
        reads.add(token);
        try {
            const stream = await require('../../db/database').getViewerMilestoneStream(streamId);
            if (!reads.has(token)) return null;
            const rowKey = idKey(safeGet(stream, 'id'));
            const older = (map, k) => {
                if (k == null) return false;
                const epoch = map.get(k);
                return epoch != null && epoch > token.epoch;
            };
            if (older(forgottenParts, key) || older(forgottenParts, rowKey)
                || older(forgottenRoots, broadcastIdKey(stream))
                || older(forgottenSlots, slotOf(stream))) return null;
            return observe(stream, { at, freshEpoch: token.epoch });
        } finally {
            reads.delete(token);
        }
    }

    function speechState(streamOrId) {
        if (streamOrId == null) return null;
        let state = null;
        if (typeof streamOrId === 'object') {
            const rawId = safeGet(streamOrId, 'id');
            const bKey = broadcastIdKey(streamOrId);
            const streamKey = rawId == null ? null : idKey(rawId);
            if (streamKey == null || bKey == null && fieldOf(streamOrId, 'broadcast_id', 'broadcastId') != null) return null;
            state = streamAliases.get(streamKey) || null;
            if (!state || state.retired || !state.live || state.streamKey !== streamKey) return null;
            if (bKey != null && !(state.broadcastKey === bKey || state.broadcastKeys.has(bKey))) return null;
            return state;
        }
        const streamKey = idKey(streamOrId);
        if (streamKey == null) return null;
        state = streamAliases.get(streamKey) || null;
        if (!state || state.retired || !state.live) return null;
        if (state.streamKey !== streamKey) return null;
        return state;
    }

    /**
     * Note speech at `at` (ms) for the current live capture part (object or id; objects may carry
     * broadcast_id/broadcastId). → a "speaking again after …" milestone when the gap since the previous speech in
     * this live session is at least `silenceMs`, else null. Malformed timestamps, offline streams, speech for a
     * retired part or old broadcast, delayed prior-session speech, and out-of-order/duplicate times do not move
     * the clock or emit.
     */
    function speech(streamOrId, at) {
        if (streamOrId == null) return null;
        const t = resolveAt(at, now);
        if (t == null) return null;
        const state = speechState(streamOrId);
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
        observeStream,
        speech,
        forget(streamId) {
            const key = idKey(streamId);
            if (key == null) return;
            const state = streamAliases.get(key) || broadcastAliases.get(key) || null;
            if (!state) {
                if (reads.size) noteReset(forgottenParts, key, ++resetEpoch);
                return;
            }
            if (state.streamKey === key) {
                const epoch = ++resetEpoch;
                const parts = new Set([key, ...state.parts.keys(), ...state.streamAliases]);
                for (const part of parts) noteReset(forgottenParts, part, epoch);
                const roots = new Set([...state.broadcastKeys]);
                if (state.broadcastKey != null) roots.add(state.broadcastKey);
                for (const root of roots) noteReset(forgottenRoots, root, epoch);
                if (state.slotKey != null) noteReset(forgottenSlots, state.slotKey, epoch);
                removeState(state);
                return;
            }
            // An old/retired part alias only detaches that part; the active broadcast, current part, title,
            // speech clock and broadcast-root alias stay intact.
            if (reads.size) noteReset(forgottenParts, key, ++resetEpoch);
            if (state.streamAliases.has(key)) detachStreamAlias(state, key);
        },
        clear() {
            streams.clear();
            streamAliases.clear();
            retiredParts.clear();
            broadcastAliases.clear();
            activeSlots.clear();
            closedParts.clear();
            reads.clear();
            forgottenParts.clear();
            forgottenRoots.clear();
            forgottenSlots.clear();
            resetEpoch = 0;
        },
        size: () => streams.size,
        snapshot(streamId) {
            const key = idKey(streamId);
            if (key == null) return null;
            let state = streamAliases.get(key) || null;
            if (!state && retiredParts.has(key)) return null;
            if (!state) state = broadcastAliases.get(key) || null;
            return state ? { live: state.live, title: state.title, lastSpeechAt: state.lastSpeechAt, at: state.at } : null;
        },
    };
}

module.exports = { createMilestoneTracker, formatGap, MILESTONE_MAX_STREAMS, MILESTONE_SILENCE_MS };
