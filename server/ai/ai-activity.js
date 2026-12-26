'use strict';
/**
 * ai.activity producer (plan-ai-activity-1217, step 3): when the AI cuts a clip of a
 * public stream, Live queues one INTERNAL `ai.activity` event (kind ai_clip, site live)
 * through its Events outbox for Network's consent-safe rollups. Only verified public work
 * is emitted: a deduplicated clip is somebody else's cut, and an unlisted clip is never
 * public activity. The actor in the payload is always null — Live does not verify the
 * streamer's "Show my AI activity" switch here, so nobody is named.
 *
 * What Live asked for is not what Media made: Media lowers a clip's visibility to its
 * recording's (an owner who makes the recording private after Live read it gets a private
 * clip), and a cut answered `processing` can still fail. So the event waits for Media to
 * confirm the clip: a ready, public clip, in Media's own answer (a virtual clip is ready
 * at once) or in its clip.ready event (media-proxy/outcomes.js); a clip.ready applied before the
 * AI's log entry landed is caught by reading the clip again after the log write (settleAiCut).
 * The first ready word decides, once per clip (an inbox receipt keyed by the clip): a later
 * clip.ready (a trim, a restored cut) never counts the clip again, and one that was ready but
 * not public never becomes AI activity because a person published it later.
 *
 * Raw ai.activity events are never public (pinned ai.activity@1: never publish or replay
 * them publicly): a public envelope would reach every realtime viewer, developer apps and
 * home stats as a per-clip, per-minute feed below Network's cohort floor. So, like the AI
 * producer (OpenVibe.AI server/events.js), the envelope is `visibility: 'internal'`, its
 * actor and subject are this service itself (never the clip: an id there would identify
 * it in internal reads, replay and delivery), and a fresh random trace_id keeps the row
 * unlinkable to any sibling event. No titles, descriptions, stream or clip ids leave Live.
 *
 * Off unless AI_ACTIVITY_PUBLISH=on (and Events publishing is on): keep it off until
 * Events enforces internal ai.activity envelopes (Events#523) and Network's consumer is live.
 */
const crypto = require('crypto');

const EVENT_TYPE = 'ai.activity';
const SERVICE = { type: 'service', id: 'live' };
// The once-per-clip receipt (idempotency_receipts, the SDK inbox's table): consumer and key.
const CONSUMER = 'live-ai-activity';
const CLIP_LOG_SETTING = 'auto_clip_log';   // auto-clip-job.js: the AI's own cuts
const NOT_QUEUED = Symbol('not queued');

/** UTC timestamp rounded down to the minute, as the ai.activity contract requires. */
function minuteFloor(at = new Date()) {
    const d = new Date(at);
    d.setUTCSeconds(0, 0);
    return d.toISOString().replace(/\.\d{3}Z$/, 'Z');
}

/** Whether ai.activity publishing is switched on (AI_ACTIVITY_PUBLISH=on; off by default). */
function activityEnabled(env = process.env) {
    return env.AI_ACTIVITY_PUBLISH === 'on';
}

/** The internal envelope for one AI clip. The clip id only proves the cut happened; it never leaves Live. */
function envelopeFor({ clipId, at } = {}) {
    const id = String(clipId == null ? '' : clipId);
    if (!/^\d+$/.test(id)) return null;
    return {
        event_type: EVENT_TYPE,
        actor: { ...SERVICE },
        subject: { ...SERVICE },
        trace_id: crypto.randomBytes(16).toString('hex'),
        visibility: 'internal',
        priority: 'low',
        payload: {
            kind: 'ai_clip',
            site: 'live',
            at: minuteFloor(at || new Date()),
            counts: { actions: 1 },
            actor: null,
        },
    };
}

/** Media's word on a clip (its answer or clip.ready payload): ready, and public by every field it carries. */
function confirmedReady(clip) {
    return !!clip && clip.status === 'ready' && !clip.deduplicated;
}
function confirmedPublic(clip) {
    if (!clip || clip.visibility !== 'public') return false;
    if (clip.is_public === false || clip.is_public === 0) return false;
    if (clip.audience != null && clip.audience !== 'public') return false;
    return clip.auto_generated !== false;   // Media says a person made it: not the AI's work
}

let inbox = null;
function defaultInbox() {
    if (inbox) return inbox;
    const { createPgInbox } = require('openvibe-sdk/events');
    inbox = createPgInbox(require('../db/database').getDb());
    return inbox;
}

/** The AI's own log entry for a clip it cut (not a duplicate Media handed back), or null. */
async function aiCutOf(clipId, deps = {}) {
    const getState = deps.getState || ((k) => require('../db/database').getState(k));
    let log = [];
    try { const l = JSON.parse(await getState(CLIP_LOG_SETTING) || '[]'); if (Array.isArray(l)) log = l; } catch { return null; }
    return log.find((e) => e && !e.dedup && e.clip_id != null && String(e.clip_id) === String(clipId)) || null;
}

/**
 * Settle one AI clip from Media's word on it (`clip`: Media's answer to the cut, or its clip.ready payload).
 * Nothing happens until Media says the clip is ready. The first ready word claims the clip's receipt; the
 * event is queued with it only when the AI asked for public (`requested`) and Media confirms a public clip.
 * Runs in its own transaction, or a savepoint of the caller's (the clip.ready apply), so the receipt and
 * the event commit together; the relay is kicked after that commit. Never throws: activity reporting must
 * not break clipping. Returns whether an event was queued.
 */
async function emitAiClipActivity({ clip, requested, at } = {}, deps = {}) {
    try {
        const enabled = deps.enabled != null ? !!deps.enabled : activityEnabled();
        if (!enabled) return false;
        if (!confirmedReady(clip)) return false;   // processing (may still fail), failed, or someone else's cut
        const env = envelopeFor({ clipId: clip.id, at });
        if (!env) return false;
        const events = deps.events || require('../events/stream-events');
        const box = deps.inbox || defaultInbox();
        const emit = requested === 'public' && confirmedPublic(clip);
        const out = await box.once(CONSUMER, `clip:${clip.id}`, async () => {
            if (!emit) return false;   // decided: this clip is not public AI work, now or after a later clip.ready
            const queued = await events.enqueue(env);
            if (!queued) throw NOT_QUEUED;   // Events publishing is off: give the receipt back
            return true;
        });
        if (out.duplicate || !out.result) return false;
        // kick() waits for the commit through db.afterCommit (the next turn when no transaction is open).
        if (typeof events.kick === 'function') events.kick();
        return true;
    } catch (e) {
        if (e !== NOT_QUEUED) console.warn('[AI-Activity] clip event failed:', e.message);
        return false;
    }
}

/**
 * The cut path (auto-clip-job.js), after the AI's log entry is written: settle the clip on Media's answer to the cut.
 * When that answer is not ready yet (`processing`), Media's clip.ready may already have been applied before the log
 * entry landed: onClipReady found no AI cut then and its delivery's receipt is spent, so Events never sends it again.
 * So the clip is read from Media once more, now that the log names it: ready there means its clip.ready came (or is
 * coming) and settles it here; still processing means clip.ready has not been sent yet and will find the log entry.
 * Either way the clip's receipt keeps it to one event. Never throws. Returns whether an event was queued.
 */
async function settleAiCut({ clip, requested, at } = {}, deps = {}) {
    try {
        const enabled = deps.enabled != null ? !!deps.enabled : activityEnabled();
        if (!enabled || !clip || clip.id == null || clip.deduplicated) return false;
        const settle = (c) => emitAiClipActivity({ clip: c, requested, at }, { ...deps, enabled: true });
        if (clip.status === 'ready' || requested !== 'public' || !envelopeFor({ clipId: clip.id })) return await settle(clip);
        const getClip = deps.getClip || ((id) => require('../media-client').getClip(id, { timeoutMs: 10_000, headers: { 'x-ov-fresh-read': '1' } }));
        const now = await getClip(clip.id);
        if (!now || typeof now !== 'object' || (now.id != null && String(now.id) !== String(clip.id))) return false;
        return await settle({ ...now, id: clip.id });
    } catch (e) {
        console.warn('[AI-Activity] cut settle failed:', e.message);
        return false;
    }
}

/**
 * clip.ready from Media (media-proxy/outcomes.js, inside its inbox transaction): an AI clip the cut
 * answered `processing` for is settled here, on Media's payload. A clip that is not in the AI's log
 * (a person's, or one whose log write has not landed) is left alone.
 */
async function onClipReady(data, deps = {}) {
    try {
        const enabled = deps.enabled != null ? !!deps.enabled : activityEnabled();
        if (!enabled || !data || data.id == null) return false;
        const cut = await aiCutOf(data.id, deps);
        if (!cut) return false;
        return await emitAiClipActivity({ clip: data, requested: cut.visibility }, { ...deps, enabled: true });
    } catch (e) {
        console.warn('[AI-Activity] clip.ready check failed:', e.message);
        return false;
    }
}

module.exports = { EVENT_TYPE, CONSUMER, minuteFloor, activityEnabled, envelopeFor, confirmedPublic, aiCutOf, emitAiClipActivity, settleAiCut, onClipReady };
