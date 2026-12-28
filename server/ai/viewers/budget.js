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
 * spentWithHolds: today's ai_usage for them, every held look-run ceiling included (what a look's admission counts).
 * spentToday: the same less the ceilings of look runs this process is sending right now (the ladder: a look's own run
 * in flight does not silence that look's next check; once over, a run's known cost or, unknown, its ceiling counts).
 * @returns {{ useShared:boolean, active:boolean, reason:string|null,
 *             spentToday:number, spentWithHolds:number, capUsd:number, cfg:object }}
 */
async function budgetStatus(userId) {
    const cfg = await db.getChannelAiConfig(userId);
    const useShared = !!cfg.use_shared_key;
    const seq = _runSeq;
    const spentWithHolds = await db.getAiCostTodayForUser(userId, SOURCE);
    const spentToday = Math.max(0, spentWithHolds - _runningSince(seq, Number(userId)));
    const capUsd = (cfg.daily_budget_cents || 0) / 100;
    let active = false;
    let reason = null;
    if (useShared) {
        // A budget of $0 (or none) on the site's AI spends nothing: a saved budget is at least 1¢ now (database.js),
        // and a row saved before that with 0 meant "nothing", never "no limit".
        if (!await ai.sharedKeyReady()) reason = 'shared_ai_disabled';
        else if (!(capUsd > 0)) reason = 'no_budget';
        else if (spentToday >= capUsd) reason = 'over_daily_cap';
        else active = true;
    } else if (byoUsable(cfg)) {
        active = true;
    } else {
        reason = 'no_byo_key';
    }
    // "Nothing leaves this computer": only a model on their own computer may think (viewers/local-only.js).
    if (!require('./local-only').allows('think', cfg)) { active = false; reason = 'local_only'; }
    return { useShared, active, reason, spentToday, spentWithHolds, capUsd, cfg };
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
 * 'shared' stopped counting anything once AI_SERVICE=remote went live. A look's runs are in it from before they are
 * sent (their held ceilings, migration 0086). → USD, or null when it could not be read: a cap check treats null as no
 * room (12-22, review of #1612 on 819923ce: a failed read counted as $0 and opened the global cap).
 */
async function globalViewerSpendToday() {
    try {
        const r = await db.get("SELECT COALESCE(SUM(cost_usd),0)::float8 AS c FROM ai_usage WHERE source = ? AND COALESCE(provider,'shared') <> 'byo' AND created_at >= to_char(ov_ts(ov_now()), 'YYYY-MM-DD')", [SOURCE]);
        const c = Number(r && r.c);
        return r && Number.isFinite(c) ? c : null;
    } catch { return null; }
}

/**
 * v3 status with the degradation ladder. mode ∈ normal | economy | replies_only | streamer_only | silent.
 *   normal        < 60% of the daily cap spent
 *   economy       60–80%   (longer cadence, one fewer line per pass)
 *   replies_only  80–95%   (only replies to real viewers / the streamer)
 *   streamer_only 95–100%  (only the streamer fast path)
 *   silent        cap reached, no budget ($0), AI disabled, kill switch, or global viewers cap reached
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
        const seq = _runSeq;
        const gSpent = gcap > 0 ? await globalViewerSpendToday() : 0;
        if (gcap > 0 && (gSpent === null || gSpent - _runningSince(seq, null) >= gcap)) { mode = 'silent'; reason = 'global_viewers_cap'; }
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
// OpenVibe.AI's per-streamer quota (viewer-quota.js covers live.viewers.* only), and their cost is known only once they
// settle. 12-22 (review of #1612 on 819923ce): a run was sent with nothing that bounded it, so one run could settle past
// the cap, and what a lost run held lived only in this process, so a restart forgot it. Now:
//   - one reservation per look, taken before its frame grab: an amount (LOOK_RUNS × the run estimate) that must fit
//     under the streamer's daily cap (settled + held in ai_usage + every look held for them + this one) and under the
//     global viewers cap (the same, site-wide), checked and taken in one step with no await between them. A spend that
//     cannot be read admits nothing.
//   - each run of the look is sent with a ceiling: all the look has left (at least one run estimate), sent to
//     OpenVibe.AI as the run's max_cost_usd, so what the look's runs may cost together never exceeds what was admitted;
//     and never more than the caps leave at that moment (12-23: a cap lowered after the look was admitted bounds it)
//   - before a run is sent, its ceiling is written to ai_usage (db.holdAiUsage, migration 0086) with the idempotency
//     key the run is sent with, so every cap read counts it, in every process and after a restart; once the run is over
//     its known cost replaces the ceiling (a paid failure's too). A run whose cost never became known (no answer, a
//     timeout, a 5xx, still running) keeps its ceiling counted for the day.
//   - a run that settles above the ceiling it was sent with stops every look on the site's AI for the rest of the day
//     (the row says so, so this holds across a restart too): the ceilings are then not being kept, and a look is only
//     admitted while they are
// The run estimate is the largest look run settled in the last seven days (ai_usage), at least LOOK_RUN_FLOOR_USD. A
// streamer's own key is billed by their provider, under no Live cap, so it reserves and holds nothing here.
const crypto = require('crypto');
const LOOK_RUN_FLOOR_USD = 0.01;
const LOOK_RUNS = 2;
const LOOK_KIND = 'stream_memory';
const _ownerHeld = new Map();    // owner id → USD held by their open looks, not yet written to ai_usage
let _globalHeld = 0;             // USD held by every open look on the site's AI, not yet written to ai_usage
let _runEstimate = LOOK_RUN_FLOOR_USD;
let _settledGen = 0;             // bumped whenever a hold moves into ai_usage: a spend read from before it may miss it
// Look runs this process has held in ai_usage and not settled yet: hold id → { owner, ceiling, seq }. A spend read that
// started after a run's row was written (seq ≤ the seq read before it) may leave that run's ceiling out of the ladder;
// one settled during the read is simply counted (never less than the truth).
const _running = new Map();
let _runSeq = 0;
function _runningSince(seq, owner) {
    let usd = 0;
    for (const r of _running.values()) if (r.seq <= seq && (owner == null || r.owner === owner)) usd += r.ceiling;
    return usd;
}
const _EPS = 1e-12;
// A ceiling in whole nano-USD, never above the amount (OpenVibe.AI reads max_cost_usd in nano-USD).
function _floorNano(usd) { return Math.floor(usd * 1e9 + 1e-6) / 1e9; }

/** The largest look run settled in the last seven days (a held ceiling is not a cost), at least the floor. */
async function lookRunEstimate() {
    const r = await db.get(`SELECT COALESCE(MAX(cost_usd),0)::float8 AS c FROM ai_usage WHERE source = ? AND kind = ? AND COALESCE(provider,'shared') <> 'byo'
        AND (cost_ceiling_usd IS NULL OR settled_at IS NOT NULL) AND created_at >= substr(datetime('now', '-7 days'), 1, 10)`, [SOURCE, LOOK_KIND]);
    const c = Number(r && r.c);
    if (!r || !Number.isFinite(c)) throw new Error('the look run estimate could not be read');
    if (c > _runEstimate) _runEstimate = c;
    return _runEstimate;
}

/** Did a look run settle above the ceiling it was sent with today? */
async function _ceilingBrokenToday() {
    return !!await db.get(`SELECT 1 AS x FROM ai_usage WHERE source = ? AND cost_ceiling_usd IS NOT NULL AND settled_at IS NOT NULL
        AND cost_usd > cost_ceiling_usd + 1e-9 AND created_at >= substr(ov_now(), 1, 10) LIMIT 1`, [SOURCE]);
}

function _look(ownerId, amount, est) {
    let open = true;
    let mem = amount === Infinity ? 0 : amount;   // this look's part of _ownerHeld/_globalHeld
    let committed = 0;                            // what its runs hold in ai_usage: ceilings, then known costs
    const move = (usd) => {                       // + takes into the in-memory hold, − gives back
        if (ownerId != null) {
            const left = (_ownerHeld.get(ownerId) || 0) + usd;
            if (left > _EPS) _ownerHeld.set(ownerId, left); else _ownerHeld.delete(ownerId);
        }
        _globalHeld = Math.max(0, _globalHeld + usd);
        mem += usd;
    };
    return {
        amount,
        /**
         * One run of the look is about to be built and sent → { key, maxCostUsd, holdId, settle(info, run) } (send the
         * run with that idempotency key and max_cost_usd; settle it once it is over), or null: what the look has left
         * does not cover one run estimate, or its hold could not be written.
         */
        async begin({ role = null } = {}) {
            if (!open) return null;
            if (amount === Infinity) return { key: null, maxCostUsd: null, holdId: null, async settle() {} };
            if (amount - committed + _EPS < est) return null;
            // The caps as they are now (12-23): a streamer who lowers their daily cap, or an admin who lowers the global
            // viewers cap, after this look was admitted bounds its next run too. Nothing awaits between this and the
            // ceiling taken below.
            const room = await _capRoom(ownerId, () => (open ? mem : 0));
            if (!open || room === null) return null;
            const left = Math.min(amount - committed, room);
            if (left + _EPS < est) return null;
            const ceiling = _floorNano(left);
            if (!(ceiling > 0)) return null;
            const key = `live.look.${crypto.randomUUID()}`;
            committed += ceiling;
            let holdId = null;
            try { holdId = await db.holdAiUsage({ kind: LOOK_KIND, owner_user_id: ownerId, source: SOURCE, role, provider: 'openvibe-ai', run_key: key, cost_ceiling_usd: ceiling }); } catch { holdId = null; }
            if (holdId == null) { committed -= ceiling; return null; }
            // The row counts the ceiling now, so the in-memory hold gives it back: after the write, never before it.
            if (open) move(-Math.min(ceiling, mem));
            _settledGen++;
            _running.set(String(holdId), { owner: ownerId, ceiling, seq: ++_runSeq });
            let done = false;
            return {
                key, maxCostUsd: ceiling, holdId,
                /** { known, cost }: known → its cost replaces the ceiling in ai_usage; not known → the ceiling stays. */
                async settle(info, run) {
                    if (done) return;
                    done = true;
                    _running.delete(String(holdId));
                    const c = info && info.known === true ? Number(info.cost) : NaN;
                    if (!(Number.isFinite(c) && c >= 0)) return;
                    if (c > _runEstimate) _runEstimate = c;
                    if (c <= ceiling + _EPS) {
                        // What the run did not use is held in memory before the row goes down (a read never sees neither).
                        committed -= ceiling - c;
                        if (open) move(ceiling - c);
                    } else {
                        committed += c - ceiling;
                        console.warn(`[AI viewers] a look run settled $${c} above its ceiling $${ceiling} (${key}): no look on the site's AI until tomorrow`);
                    }
                    const usage = (run && run.usage) || {};
                    try {
                        await db.settleAiUsageHold(holdId, { cost_usd: c, model: (run && run.provenance && run.provenance.model) || null, input_tokens: usage.tokens_in || 0, output_tokens: usage.tokens_out || 0 });
                    } catch { /* the ceiling stays counted */ }
                    _settledGen++;
                },
            };
        },
        /** The look is over: what it still holds in memory goes back. Its runs' rows stay as they are. Once. */
        close() {
            if (!open) return;
            if (mem > 0) move(-mem);
            open = false;
            _settledGen++;
        },
    };
}

/**
 * The room the caps leave NOW for one more run of a look on the site's AI (12-23): the streamer's daily cap less
 * everything in ai_usage today (settled costs and held ceilings, this look's own runs included) and every other look's
 * in-memory hold, and the same against the global viewers cap. `ownMem()` is this look's in-memory part, which the run
 * draws from. → USD (0 with no daily budget), or null when a spend or a cap could not be read.
 */
async function _capRoom(ownerId, ownMem) {
    for (let attempt = 0; attempt < 3; attempt++) {
        const gen = _settledGen;
        let capUsd = 0, spent = 0, gcap = 0, gSpent = 0;
        try {
            const cfg = await db.getChannelAiConfig(ownerId);
            capUsd = (Number(cfg && cfg.daily_budget_cents) || 0) / 100;
            if (!(capUsd > 0)) return 0;              // no budget on the site's AI: no room, never "no limit"
            spent = Number(await db.getAiCostTodayForUser(ownerId, SOURCE));
            if (!Number.isFinite(spent)) return null;
            gcap = parseFloat(await db.getSetting('ai_viewers_global_cap_usd_per_day')) || 0;
            if (gcap > 0) {
                gSpent = await globalViewerSpendToday();
                if (gSpent === null) return null;
            }
        } catch { return null; }
        if (gen !== _settledGen) continue;           // a hold moved into ai_usage while we read: the read may miss it
        const mine = ownMem();
        let room = Infinity;
        if (capUsd > 0) room = Math.min(room, capUsd - spent - Math.max(0, (_ownerHeld.get(ownerId) || 0) - mine));
        if (gcap > 0) room = Math.min(room, gcap - gSpent - Math.max(0, _globalHeld - mine));
        return room;
    }
    return null;
}

/**
 * Reserve one AI viewers' look (its frame run and the overview it may roll up), before its frame grab. → a look
 * (begin() before each run, close() once when the look is over) or null: the streamer's budget or the global viewers
 * cap has no room for it now, a spend could not be read, or a look run broke its ceiling today.
 */
async function reserveLook(userId) {
    const uid = Number(userId);
    for (let attempt = 0; attempt < 3; attempt++) {
        const gen = _settledGen;
        let st, gcap = 0, gSpent = 0, est = LOOK_RUN_FLOOR_USD;
        try {
            st = await status(uid);
            if (!st || !st.active || st.mode === 'silent') return null;
            if (st.useShared) {
                gcap = parseFloat(await db.getSetting('ai_viewers_global_cap_usd_per_day')) || 0;
                if (gcap > 0) {
                    gSpent = await globalViewerSpendToday();
                    if (gSpent === null) return null;
                }
                if (await _ceilingBrokenToday()) return null;
                est = await lookRunEstimate();
            }
        } catch { return null; }
        if (gen !== _settledGen) continue;           // a hold moved into ai_usage while we read: the read may miss it
        // From here on nothing awaits: the check and the hold are one step.
        if (!st.useShared) return _look(null, Infinity, 0);
        est = Math.max(est, _runEstimate);
        const amount = LOOK_RUNS * est;
        const ownerCapped = st.capUsd > 0;
        if (ownerCapped && (Number(st.spentWithHolds) || 0) + (_ownerHeld.get(uid) || 0) + amount > st.capUsd + _EPS) return null;
        if (gcap > 0 && gSpent + _globalHeld + amount > gcap + _EPS) return null;
        _ownerHeld.set(uid, (_ownerHeld.get(uid) || 0) + amount);
        _globalHeld += amount;
        return _look(uid, amount, est);
    }
    return null;
}

module.exports = { budgetStatus, status, byoUsable, byoProvider, globalViewerSpendToday, reserveLook, lookRunEstimate, LOOK_RUN_FLOOR_USD, LOOK_RUNS, SOURCE };
