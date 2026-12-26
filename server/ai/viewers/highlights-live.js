/**
 * AI viewers — live highlight bridge (plan-ai-viewers-1219 §1, follow-up to Live#1653).
 *
 * The auto-clip detector's kept clip-score (server/ai/clip-score.js) is a real, deterministic
 * signal that something highlight-worthy happened on a live stream. This bridge is the gated path
 * from that detector result into the running AI viewers worker (server/ai/viewers/engine.js):
 *   - live-source eligibility: valid stream/user ids, the stream is live and not ended, public
 *     visibility, channel AI viewers enabled, AI derivation enabled (fail-closed strict channel
 *     read), global kill switch off;
 *   - timestamp gate: the detector's moment time must be an explicit strict finite number (ms) > 0,
 *     within maxAgeMs of now and not beyond maxFutureMs (150s detector window; 10m stale bound,
 *     60s future skew). Missing/malformed times stay quiet — the poll clock is never a fallback;
 *   - privacy gate: only the fixed highlight event { source, kind, salience, streamId, at } crosses
 *     the bridge; no chat, transcript, title, description, scene or handle text is read out;
 *   - budget gate: budget.status(userId) must be active in normal or economy mode. replies_only,
 *     streamer_only, silent, inactive, disabled/no-provider, over daily/global cap, missing or
 *     errored status (including a tally read failure) fail closed (an ambient highlight wake is
 *     neither a reply nor streamer-only);
 *   - worker gate: a running worker for the stream must exist; the engine rechecks current,
 *     pause/kill, quiet/mode/budget, consent and permission when onHighlightMoment() is called;
 *   - cross-poll dedupe key: recent emitted moments are remembered per stream in a bounded LRU
 *     for dedupeWindowMs so a re-bucketed/overlapping peak wakes once; source.fromRated still
 *     dedupes non-increasing timestamps. Every gate and dedupe check runs before source.fromRated;
 *     a rejected (`false`) or throwing delivery rolls the source state back and remembers nothing.
 *
 * The bridge makes no provider/AI call and no DB write, logs no raw content, and never throws:
 * every dependency read error or malformed input suppresses the emission so auto-clip is intact.
 * All dependencies are injectable for deterministic tests; defaults are lazy DB/budget/engine reads.
 */
'use strict';

const db = require('../../db/database');
const { createHighlightMomentSource } = require('./highlights');

const HIGHLIGHT_MAX_AGE_MS = 10 * 60 * 1000;   // 10 minutes: well beyond the 150s detector window
const HIGHLIGHT_MAX_FUTURE_MS = 60 * 1000;     // tolerate a minute of clock skew, no more
const HIGHLIGHT_DEDUPE_WINDOW_MS = 60 * 1000;  // same/re-bucketed peak overlap window (bounded LRU)
const HIGHLIGHT_WIRE_MAX_STREAMS = 200;

const isOn = (v) => v === true || v === 1 || v === '1' || v === 'true';
const isOff = (v) => v === false || v === 0 || v === '0' || v === 'false';

function isPositiveId(v) {
    if (typeof v === 'number') return Number.isInteger(v) && v > 0;
    if (typeof v === 'string') return /^\d+$/.test(v) && Number(v) > 0;
    if (typeof v === 'bigint') return v > 0n;
    return false;
}

function explicitPublic(v) {
    return typeof v === 'string' && v.trim().toLowerCase() === 'public';
}

function isPublicStream(stream) {
    const isPrivate = stream.is_private;
    if (isPrivate != null && !isOff(isPrivate)) return false;
    const isPublic = stream.is_public;
    if (isPublic != null && !isOn(isPublic)) return false;
    for (const key of ['visibility', 'privacy', 'stream_visibility', 'live_visibility', 'agent_visibility', 'agent_stream_visibility']) {
        const v = stream[key];
        if (v != null && !explicitPublic(v)) return false;
    }
    for (const key of ['is_unlisted', 'unlisted', 'is_hidden', 'hidden']) {
        const v = stream[key];
        if (v != null && !isOff(v)) return false;
    }
    let kind = stream.managed_stream_kind;
    if (kind == null) kind = stream.managed_kind;
    if (kind == null) kind = stream.slot_kind;
    if (kind == null) kind = stream.kind;
    if (typeof kind === 'string' && kind.toLowerCase() === 'agent') {
        // agent_streams.visibility defaults to private; only an explicit public value is eligible.
        const av = stream.agent_visibility != null ? stream.agent_visibility
            : stream.agent_stream_visibility != null ? stream.agent_stream_visibility
                : stream.visibility != null ? stream.visibility
                    : stream.privacy;
        if (!explicitPublic(av)) return false;
    }
    return true;
}

/** Live-source eligibility gate: fail closed on missing, ended, offline or non-public streams. */
function isEligibleLiveStream(stream) {
    try {
        if (!stream || typeof stream !== 'object' || Array.isArray(stream)) return false;
        const streamId = stream.id;
        const userId = stream.user_id != null ? stream.user_id : stream.userId;
        if (!isPositiveId(streamId) || !isPositiveId(userId)) return false;
        const live = stream.is_live;
        if (!(live === true || Number(live) === 1)) return false;
        const endedAt = stream.ended_at;
        if (endedAt != null && endedAt !== '') return false;
        for (const key of ['ended', 'is_ended', 'has_ended', 'offline', 'is_offline']) {
            const v = stream[key];
            if (v != null && !isOff(v)) return false;
        }
        if (typeof stream.state === 'string' && ['ended', 'offline', 'not_live', 'stopped'].includes(stream.state.toLowerCase())) return false;
        if (!isPublicStream(stream)) return false;
        return true;
    } catch { return false; }
}

function strictMomentAt(at) {
    return typeof at === 'number' && Number.isFinite(at) && at > 0 ? at : null;
}

function configEnabled(cfg) {
    if (!cfg || typeof cfg !== 'object') return false;
    return isOn(cfg.enabled);
}

function slotEnabled(cfg, stream) {
    let managed = stream.managed_stream_id;
    if (managed == null) managed = stream.managedStreamId;
    if (managed == null || managed === '') return true;
    let settings = cfg.settings_json;
    if (settings == null || settings === '') return true;
    if (typeof settings === 'string') {
        try { settings = JSON.parse(settings || '{}'); } catch { return false; }
    }
    if (settings == null || typeof settings !== 'object' || Array.isArray(settings)) return false;
    const slots = settings.slots;
    if (!slots || typeof slots !== 'object' || Array.isArray(slots)) return true;
    return slots[String(managed)] !== false;
}

/** Only an active normal/economy budget allows the ambient highlight wake; everything else is fail-closed. */
function budgetAllows(st) {
    if (!st || typeof st !== 'object') return false;
    if (st.active !== true) return false;
    if (st.mode !== 'normal' && st.mode !== 'economy') return false;
    if (st.kill_switch === true || st.killed === true) return false;
    if (['over_daily_cap', 'global_viewers_cap', 'kill_switch', 'shared_ai_disabled', 'no_byo_key'].includes(st.reason)) return false;
    return true;
}

/**
 * Strict AI-derivation consent read through the channel row (which throws on a DB error): no row
 * or a null flag is the default on, an explicit 0 is off. Callers catch failures and fail closed —
 * never fall back to isAiDerivationEnabled(), whose error path answers true.
 */
async function isDerivationEnabledStrict(userId) {
    if (userId == null || userId === '') return false;
    if (typeof db.getChannelByUserId !== 'function') return false;
    const row = await db.getChannelByUserId(userId);
    if (!row) return true;
    return row.ai_derivation_enabled == null || Number(row.ai_derivation_enabled) !== 0;
}

async function defaultIsKilled() {
    try {
        const v = await db.getSetting('ai_viewers_enabled');
        return v === false || v === 'false' || v === 0 || v === '0';
    } catch { return true; }
}

function defaultHasWorker(streamId) {
    try {
        const engine = require('./engine');
        if (!engine || typeof engine.hasWorker !== 'function' || !engine.hasWorker(streamId)) return false;
        const workers = engine.workers;
        const w = workers && typeof workers.get === 'function'
            ? (workers.get(streamId) || workers.get(Number(streamId)))
            : null;
        if (w && w.stopped) return false;
        return true;
    } catch { return false; }
}

function finiteBound(v, def) {
    return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : def;
}

function createLiveHighlightWire(options = {}) {
    const opts = options && typeof options === 'object' ? options : {};
    const source = opts.source && typeof opts.source.fromRated === 'function'
        ? opts.source
        : createHighlightMomentSource();
    const nowFn = typeof opts.now === 'function' ? opts.now : () => Date.now();
    const getConfig = typeof opts.getConfig === 'function' ? opts.getConfig : async (userId) => await db.getChannelAiConfig(userId);
    const isDerivationEnabled = typeof opts.isDerivationEnabled === 'function'
        ? opts.isDerivationEnabled
        : async (userId) => await isDerivationEnabledStrict(userId) === true;
    const isKilled = typeof opts.isKilled === 'function' ? opts.isKilled : defaultIsKilled;
    const budgetStatus = typeof opts.budgetStatus === 'function'
        ? opts.budgetStatus
        : async (userId) => await require('./budget').status(userId);
    const hasWorker = typeof opts.hasWorker === 'function' ? opts.hasWorker : defaultHasWorker;
    const deliver = typeof opts.deliver === 'function'
        ? opts.deliver
        : async (streamId, moment) => await require('./index').onHighlightMoment(streamId, moment);
    const maxAgeMs = finiteBound(opts.maxAgeMs, HIGHLIGHT_MAX_AGE_MS);
    const maxFutureMs = finiteBound(opts.maxFutureMs, HIGHLIGHT_MAX_FUTURE_MS);
    const dedupeWindowMs = finiteBound(opts.dedupeWindowMs, HIGHLIGHT_DEDUPE_WINDOW_MS);
    const recent = new Map();   // String(streamId) → { at, bucket } bounded LRU of emitted moments

    function restoreSource(streamId, prev) {
        try {
            if (typeof source.forget === 'function') source.forget(streamId);
            if (prev && typeof source.fromRated === 'function') {
                source.fromRated({ id: streamId }, { verdict: 'unlisted', score: prev.salience }, { at: prev.at });
            }
        } catch { /* rollback is best effort; the next gate still applies */ }
    }

    /**
     * Gate a kept auto-clip result into the running viewers engine. Returns the emitted moment, or
     * null when any gate rejects, the source dedups, or a dependency/deliver fails (never throws).
     */
    async function notify(stream, rated, atMs) {
        try {
            if (!isEligibleLiveStream(stream)) return null;
            const at = strictMomentAt(atMs);
            if (at == null) return null;
            let nowMs;
            try { nowMs = nowFn(); } catch { return null; }
            if (typeof nowMs !== 'number' || !Number.isFinite(nowMs)) return null;
            if (at < nowMs - maxAgeMs || at > nowMs + maxFutureMs) return null;
            const streamId = stream.id;
            const userId = stream.user_id != null ? stream.user_id : stream.userId;

            // Cross-poll dedupe key: non-increasing timestamps and overlapping/re-bucketed peaks
            // inside the cooldown window stay quiet before any source state or wake is touched.
            const recentKey = String(streamId);
            const recentLast = recent.get(recentKey);
            if (recentLast && (at <= recentLast.at || at - recentLast.at < dedupeWindowMs)) return null;

            let cfg;
            try { cfg = await getConfig(userId); } catch { return null; }
            if (!configEnabled(cfg)) return null;
            if (!slotEnabled(cfg, stream)) return null;

            let derivation;
            try { derivation = await isDerivationEnabled(userId); } catch { return null; }
            if (!isOn(derivation)) return null;

            let killed;
            try { killed = await isKilled(); } catch { return null; }
            if (killed) return null;

            let budgetState;
            try { budgetState = await budgetStatus(userId); } catch { return null; }
            if (!budgetAllows(budgetState)) return null;

            let running;
            try { running = await hasWorker(streamId); } catch { return null; }
            if (!running) return null;

            const prevState = typeof source.snapshot === 'function' ? source.snapshot(streamId) : undefined;
            let accepted;
            try { accepted = source.fromRated(stream, rated, { at }); } catch { return null; }
            if (!accepted || typeof accepted !== 'object') return null;
            if (accepted.source !== 'highlight' || accepted.kind !== 'salient' || accepted.streamId == null) { restoreSource(streamId, prevState); return null; }
            if (typeof accepted.salience !== 'number' || !Number.isFinite(accepted.salience) || accepted.salience < 0 || accepted.salience > 1) { restoreSource(streamId, prevState); return null; }
            if (typeof accepted.at !== 'number' || !Number.isFinite(accepted.at) || accepted.at !== at) { restoreSource(streamId, prevState); return null; }

            // Only the fixed highlight event crosses the bridge; never extra detector or stream fields.
            const moment = {
                source: 'highlight',
                kind: 'salient',
                salience: accepted.salience,
                streamId: accepted.streamId,
                at: accepted.at,
            };
            try {
                const delivered = await deliver(streamId, moment);
                if (delivered === false) { restoreSource(streamId, prevState); return null; }
            } catch { restoreSource(streamId, prevState); return null; }
            recent.delete(recentKey);
            recent.set(recentKey, { at, bucket: Math.floor(at / 15000) });
            while (recent.size > HIGHLIGHT_WIRE_MAX_STREAMS) recent.delete(recent.keys().next().value);
            return moment;
        } catch { return null; }
    }

    return { notify, source };
}

const defaultWire = createLiveHighlightWire();

module.exports = {
    createLiveHighlightWire,
    notifyLiveHighlight: (stream, rated, atMs) => defaultWire.notify(stream, rated, atMs),
    isEligibleLiveStream,
    strictMomentAt,
    isDerivationEnabledStrict,
    isOn,
    isOff,
    isPublicStream,
    configEnabled,
    slotEnabled,
    budgetAllows,
    HIGHLIGHT_MAX_AGE_MS,
    HIGHLIGHT_MAX_FUTURE_MS,
    HIGHLIGHT_DEDUPE_WINDOW_MS,
};
