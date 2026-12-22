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

// ── Holds on the AI viewers' looks (12-21, review of #1612 on e5386dfa) ───────────────
// A look's runs (live.stream.describe_frame, live.stream.summarize) are not capped by OpenVibe.AI, and their cost is
// known only once they settle into ai_usage. Admission read only settled spend, so two slots of one streamer looking
// at once both passed under a $0.01 cap and settled $0.012. Each run now takes a hold before it is sent and gives it
// back once it has settled (its ai_usage row is written) or failed:
//   - per streamer (the site's AI, a daily cap set): one run at a time; an unsettled run holds the rest of the day's
//     cap, since what it costs is not known yet
//   - across all streamers (the global viewers cap): an unsettled run holds the largest look run settled so far (at
//     least LOOK_HOLD_FLOOR_USD); a run is admitted beside others only while settled + held + its own hold fits
// A streamer's own key is billed by their provider, under no Live cap, so it holds nothing here.
const LOOK_HOLD_FLOOR_USD = 0.01;
const _ownerHolds = new Set();   // owner ids with an unsettled look run
let _globalHeld = 0;
let _lookEstimate = LOOK_HOLD_FLOOR_USD;
let _settledGen = 0;             // bumped on every settle/release: a spend read from before it may miss that run

function _ticket(ownerId, globalHold) {
    let open = true;
    return {
        /** The run settled (its ai_usage row is written) or never ran: give the hold back. `costUsd`: what it cost. */
        release(costUsd) {
            if (!open) return;
            open = false;
            if (ownerId != null) _ownerHolds.delete(ownerId);
            _globalHeld = Math.max(0, _globalHeld - globalHold);
            const c = Number(costUsd);
            if (Number.isFinite(c) && c > _lookEstimate) _lookEstimate = c;
            _settledGen++;
        },
    };
}

/**
 * Take a hold for one run of an AI viewers' look, right before it is sent. → a ticket (release it once the run has
 * settled or failed) or null: the streamer's budget or the global viewers cap has no room for it now.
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
        if (gen !== _settledGen) continue;           // a run settled while we read: its row may be missing from the read
        // From here on nothing awaits: the check and the hold are one step.
        if (!st.useShared) return _ticket(null, 0);
        if (st.capUsd > 0 && _ownerHolds.has(uid)) return null;
        const est = _lookEstimate;
        if (gcap > 0 && (gSpent >= gcap || (_globalHeld > 0 && gSpent + _globalHeld + est > gcap))) return null;
        if (st.capUsd > 0) _ownerHolds.add(uid);
        const hold = gcap > 0 ? est : 0;
        _globalHeld += hold;
        return _ticket(st.capUsd > 0 ? uid : null, hold);
    }
    return null;
}

module.exports = { budgetStatus, status, byoUsable, byoProvider, globalViewerSpendToday, reserveLook, LOOK_HOLD_FLOOR_USD, SOURCE };
