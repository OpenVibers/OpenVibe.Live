'use strict';
/**
 * ai.activity producer (plan-ai-activity-1217, step 3): when the AI cuts a clip of a
 * public stream, Live queues one INTERNAL `ai.activity` event (kind ai_clip, site live)
 * through its Events outbox for Network's consent-safe rollups. Only verified public work
 * is emitted: a deduplicated clip is somebody else's cut, and an unlisted clip is never
 * public activity. The actor in the payload is always null — Live does not verify the
 * streamer's "Show my AI activity" switch here, so nobody is named.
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

/**
 * Queue the ai.activity event for a freshly cut AI clip. Runs the outbox enqueue inside
 * a short transaction (the SDK outbox joins the ambient transaction), then kicks the
 * relay. Never throws: activity reporting must not break clipping. Returns whether an
 * event was queued (false while AI_ACTIVITY_PUBLISH is off or Events publishing is off).
 */
async function emitAiClipActivity({ clip, visibility, at } = {}, deps = {}) {
    try {
        const enabled = deps.enabled != null ? !!deps.enabled : activityEnabled();
        if (!enabled) return false;
        if (!clip || clip.deduplicated || visibility !== 'public') return false;
        const env = envelopeFor({ clipId: clip.id, at });
        if (!env) return false;
        const events = deps.events || require('../events/stream-events');
        const tx = deps.tx || require('../db/database').tx;
        const queued = await tx(async () => events.enqueue(env));
        // kick() runs after tx() resolved, outside our transaction, so the event has committed.
        // It still goes through db.afterCommit: with no ambient transaction open, openvibe-sdk/db
        // runs the callback on the next turn (setImmediate), which is what makes this safe here;
        // were a caller ever to wrap us in its own transaction, the kick would wait for that commit.
        if (queued && typeof events.kick === 'function') events.kick();
        return !!queued;
    } catch (e) {
        console.warn('[AI-Activity] clip event failed:', e.message);
        return false;
    }
}

module.exports = { EVENT_TYPE, minuteFloor, activityEnabled, envelopeFor, emitAiClipActivity };
