/**
 * AI Chat Viewers — budget + cost routing.
 *
 * Every bot line is a run on OpenVibe.AI (viewers/ai-run.js, templates live.viewers.*), either way:
 *   - the site's AI (default), metered + capped per streamer at
 *     channel_ai_config.daily_budget_cents (default 20¢/day). Over the cap → bots
 *     go quiet (returns null). Also respects the admin master switch + global cap.
 *   - the streamer's own key, stored in OpenVibe.AI (byo_in_ai; their provider bills
 *     them, within the budget they set there). Usage is still recorded for display.
 *     A key that never moved there is not used: Live calls no provider itself.
 *
 * Spend is attributed to the streamer via ai_usage.owner_user_id with
 * source='ai_viewers', which is the foundation for per-streamer budgets + billing.
 */
const db = require('../../db/database');
const ai = require('../ai-analysis');

const SOURCE = 'ai_viewers';

// Only a key stored in OpenVibe.AI runs; a key (or keyless self-hosted address) left in Live's
// database would need Live to call the provider itself, which it no longer does.
function byoUsable(cfg) { return !!cfg.byo_in_ai; }

/**
 * Snapshot of a streamer's AI-viewer budget state.
 * @returns {{ useShared:boolean, active:boolean, reason:string|null,
 *             spentToday:number, capUsd:number, cfg:object }}
 */
async function budgetStatus(userId) {
    const cfg = await db.getChannelAiConfig(userId);
    const useShared = !!cfg.use_shared_key;
    const spentToday = await db.getAiCostTodayForUser(userId, SOURCE);
    const capUsd = (cfg.daily_budget_cents || 0) / 100;
    let active = false;
    let reason = null;
    if (useShared) {
        if (!await ai.sharedKeyReady()) reason = 'shared_ai_disabled';
        else if (capUsd > 0 && spentToday >= capUsd) reason = 'over_daily_cap';
        else active = true;
    } else if (byoUsable(cfg)) {
        active = true;
    } else {
        reason = 'no_byo_key';
    }
    return { useShared, active, reason, spentToday, capUsd, cfg };
}

/**
 * The provider for a streamer's own-key settings (column fields + settings_json.byo). A key stored in OpenVibe.AI
 * (byo_in_ai, WS-O task 2) is named by the streamer's subject, for viewers/ai-run.js; the key itself never comes back
 * here. Otherwise the typed key, address and models, which only llm.testProvider uses ("test connection" before
 * the key is saved to OpenVibe.AI).
 */
async function byoProvider(cfg) {
    if (cfg.byo_in_ai) {
        const subject = await require('../byo-credentials').subjectOf(cfg.user_id);
        return subject ? { credentialSubject: subject } : null;
    }
    let extra = {};
    try { extra = (JSON.parse(cfg.settings_json || '{}') || {}).byo || {}; } catch { extra = {}; }
    const models = {};
    for (const role of ['chat', 'vision', 'director', 'summary']) {
        const m = extra[`model_${role}`] || (extra.models && extra.models[role]);
        if (m) models[role] = String(m);
    }
    return {
        baseUrl: cfg.byo_base_url || extra.base_url || '',
        apiKey: cfg.byo_key || '',
        model: cfg.byo_model || extra.model || 'gpt-4o-mini',
        models,
        kind: extra.provider === 'anthropic' ? 'anthropic' : undefined,
    };
}

/**
 * Today's spend of the site's AI on AI viewers across ALL channels (global viewers cap): every row but a streamer's
 * own key. Runs on OpenVibe.AI are recorded as 'openvibe-ai' (the old direct calls were 'shared'), so counting only
 * 'shared' stopped counting anything once AI_SERVICE=remote went live.
 */
async function globalViewerSpendToday() {
    try { return (await db.get("SELECT COALESCE(SUM(cost_usd),0)::float8 AS c FROM ai_usage WHERE source = ? AND COALESCE(provider,'shared') <> 'byo' AND created_at >= to_char(ov_ts(ov_now()), 'YYYY-MM-DD')", [SOURCE]))?.c || 0; } catch { return 0; }
}

/**
 * v3 status with the degradation ladder. mode ∈ normal | economy | replies_only | streamer_only | silent.
 *   normal        < 60% of the daily cap spent
 *   economy       60–80%   (longer cadence, one fewer line per pass)
 *   replies_only  80–95%   (only replies to real viewers / the streamer)
 *   streamer_only 95–100%  (only the streamer fast path)
 *   silent        cap reached, AI disabled, kill switch, or global viewers cap reached
 */
async function status(userId) {
    const st = await budgetStatus(userId);
    const kill = await (async () => { const v = await db.getSetting('ai_viewers_enabled'); return v === false || v === 'false' || v === 0 || v === '0'; })();
    let mode = 'normal';
    let reason = st.reason;
    if (kill) { mode = 'silent'; reason = 'kill_switch'; }
    else if (!st.active) mode = 'silent';
    else if (st.useShared) {
        const gcap = parseFloat(await db.getSetting('ai_viewers_global_cap_usd_per_day')) || 0;
        if (gcap > 0 && await globalViewerSpendToday() >= gcap) { mode = 'silent'; reason = 'global_viewers_cap'; }
        else if (st.capUsd > 0) {
            const ratio = st.spentToday / st.capUsd;
            mode = ratio >= 1 ? 'silent' : ratio >= 0.95 ? 'streamer_only' : ratio >= 0.8 ? 'replies_only' : ratio >= 0.6 ? 'economy' : 'normal';
            if (mode === 'silent') reason = 'over_daily_cap';
        }
    }
    return { ...st, mode, reason, active: st.active && mode !== 'silent' };
}

// ── Holds on the AI viewers' looks ─────────────────────────────────────────────────────
// A look's runs (live.stream.describe_frame, then the live.stream.summarize overview it may roll up) are not capped by
// OpenVibe.AI, and their cost is known only once they settle. 12-21 (review of #1612 on 93a58326): a hold per run, with
// the streamer's side counted as "one run at a time" and the global side only beside other holds, let a look's frame
// and its overview each pass on settled spend and together settle past both caps; and a run that failed after it was
// sent gave its hold back without its cost being counted anywhere. Now:
//   - one reservation per look, taken before its frame grab: an amount (LOOK_RUNS × the run estimate) that must fit
//     under the streamer's daily cap (settled + every look held for them + this one) and under the global viewers cap
//     (settled + every look held + this one), checked and taken in one step with no await between them
//   - each run of the look is sent only while what the look has left covers one run estimate, so the frame and the
//     overview together stay inside the amount that was admitted (a frame that cost more than the estimate leaves no
//     room for the overview)
//   - it is reconciled once, when the look ends: a run whose cost is known has been written to ai_usage (ai-service
//     meters a paid failure too) and its share of the hold goes back; a run that was sent and whose cost is not known
//     (no answer, a timeout, a 5xx, a run still running) keeps its estimate held until the day's spend resets, since
//     OpenVibe.AI may still bill it
// The run estimate is the largest look run settled so far, at least LOOK_RUN_FLOOR_USD. A streamer's own key is billed
// by their provider, under no Live cap, so it reserves nothing here.
const LOOK_RUN_FLOOR_USD = 0.01;
const LOOK_RUNS = 2;
const _ownerHeld = new Map();    // owner id → USD held by their open looks
let _globalHeld = 0;             // USD held by every open look on the site's AI
let _runEstimate = LOOK_RUN_FLOOR_USD;
let _settledGen = 0;             // bumped on every reconcile: a spend read from before it may miss that look's rows
// Runs sent whose cost never became known: held until the day changes (ai_usage's day is UTC: ov_now()).
let _unknown = { day: '', owner: new Map(), global: 0 };

function _today() { return new Date().toISOString().slice(0, 10); }
function _unknownNow() {
    const day = _today();
    if (_unknown.day !== day) _unknown = { day, owner: new Map(), global: 0 };
    return _unknown;
}
function _ownerHeldNow(uid) { return (_ownerHeld.get(uid) || 0) + (_unknownNow().owner.get(uid) || 0); }
function _globalHeldNow() { return _globalHeld + _unknownNow().global; }
const _EPS = 1e-12;

function _look(ownerId, amount, onGlobal) {
    let open = true;
    let used = 0;        // known cost of this look's runs (already in ai_usage)
    let pending = 0;     // estimates of runs sent and not settled yet
    let unknown = 0;     // estimates of runs sent whose cost never became known
    return {
        amount,
        /**
         * One run of the look is about to be built and sent → a run handle (settle it once the run is over) or null:
         * what the look has left does not cover one run estimate.
         */
        begin() {
            if (!open) return null;
            const est = _runEstimate;
            if (amount !== Infinity && used + pending + unknown + est > amount + _EPS) return null;
            pending += est;
            let done = false;
            return {
                /** { known, cost }: known → its cost is in ai_usage; not known → its estimate stays held for the day. */
                settle(info) {
                    if (done) return;
                    done = true;
                    pending = Math.max(0, pending - est);
                    const c = info && info.known === true ? Number(info.cost) : NaN;
                    if (Number.isFinite(c) && c >= 0) {
                        used += c;
                        if (c > _runEstimate) _runEstimate = c;
                    } else unknown += est;
                },
            };
        },
        /** The look is over: give its hold back, keeping what was sent and never settled held for the day. Once. */
        close() {
            if (!open) return;
            open = false;
            const late = unknown + pending;          // a run still unsettled at close is unknown too
            if (amount !== Infinity) {
                if (ownerId != null) {
                    const left = (_ownerHeld.get(ownerId) || 0) - amount;
                    if (left > _EPS) _ownerHeld.set(ownerId, left); else _ownerHeld.delete(ownerId);
                }
                if (onGlobal) _globalHeld = Math.max(0, _globalHeld - amount);
                if (late > 0) {
                    const u = _unknownNow();
                    if (ownerId != null) u.owner.set(ownerId, (u.owner.get(ownerId) || 0) + late);
                    if (onGlobal) u.global += late;
                }
            }
            _settledGen++;
        },
    };
}

/**
 * Reserve one AI viewers' look (its frame run and the overview it may roll up), before its frame grab. → a look
 * (begin() before each run, close() once when the look is over) or null: the streamer's budget or the global viewers
 * cap has no room for it now.
 */
async function reserveLook(userId) {
    const uid = Number(userId);
    for (let attempt = 0; attempt < 3; attempt++) {
        const gen = _settledGen;
        let st, gcap = 0, gSpent = 0;
        try {
            st = await status(uid);
            if (!st || !st.active || st.mode === 'silent') return null;
            if (st.useShared) {
                gcap = parseFloat(await db.getSetting('ai_viewers_global_cap_usd_per_day')) || 0;
                if (gcap > 0) gSpent = await globalViewerSpendToday();
            }
        } catch { return null; }
        if (gen !== _settledGen) continue;           // a look reconciled while we read: its rows may be missing from the read
        // From here on nothing awaits: the check and the hold are one step.
        if (!st.useShared) return _look(null, Infinity, false);
        const amount = LOOK_RUNS * _runEstimate;
        const ownerCapped = st.capUsd > 0;
        if (ownerCapped && (Number(st.spentToday) || 0) + _ownerHeldNow(uid) + amount > st.capUsd + _EPS) return null;
        if (gcap > 0 && gSpent + _globalHeldNow() + amount > gcap + _EPS) return null;
        _ownerHeld.set(uid, (_ownerHeld.get(uid) || 0) + amount);
        _globalHeld += amount;
        return _look(uid, amount, true);
    }
    return null;
}

module.exports = { budgetStatus, status, byoUsable, byoProvider, globalViewerSpendToday, reserveLook, LOOK_RUN_FLOOR_USD, LOOK_RUNS, SOURCE };
