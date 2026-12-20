'use strict';
/**
 * ai.activity producer (plan-ai-activity-1217, step 3): when the AI cuts a clip of a
 * public stream, Live queues one `ai.activity` event (kind ai_clip, site live) through
 * its Events outbox for Network's consent-safe rollups. Only verified public work is
 * emitted: a deduplicated clip is somebody else's cut, and an unlisted clip is never
 * public activity. The actor is always null — Live does not verify the streamer's
 * "Show my AI activity" switch here, so nobody is named. No titles, descriptions or
 * stream ids leave Live in the payload; the clip id is the event subject only.
 */
const EVENT_TYPE = 'ai.activity';

/** UTC timestamp rounded down to the minute, as the ai.activity contract requires. */
function minuteFloor(at = new Date()) {
    const d = new Date(at);
    d.setUTCSeconds(0, 0);
    return d.toISOString().replace(/\.\d{3}Z$/, 'Z');
}

function envelopeFor({ clipId, at } = {}) {
    const id = String(clipId == null ? '' : clipId);
    if (!/^\d+$/.test(id)) return null;
    return {
        event_type: EVENT_TYPE,
        actor: { type: 'service', id: 'live' },
        subject: { type: 'clip', id },
        visibility: 'public',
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
 * event was queued (false also while publishing is off).
 */
async function emitAiClipActivity({ clip, visibility, at } = {}, deps = {}) {
    try {
        if (!clip || clip.deduplicated || visibility !== 'public') return false;
        const env = envelopeFor({ clipId: clip.id, at });
        if (!env) return false;
        const events = deps.events || require('../events/stream-events');
        const tx = deps.tx || require('../db/database').tx;
        const queued = await tx(async () => events.enqueue(env));
        if (queued && typeof events.kick === 'function') events.kick();
        return !!queued;
    } catch (e) {
        console.warn('[AI-Activity] clip event failed:', e.message);
        return false;
    }
}

module.exports = { EVENT_TYPE, minuteFloor, envelopeFor, emitAiClipActivity };
