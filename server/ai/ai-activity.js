'use strict';
/**
 * Live's ai.activity@1 producer for AI clips (plan-ai-activity-1217, order item 3).
 *
 * One newly created public auto-clip emits one counts-only event:
 *   { kind: 'ai_clip', site: 'live', at: <UTC minute rounded down>, counts: { actions: 1 }, actor: null }
 *
 * Only verified public work is emitted: unlisted/private clips, Media duplicates of a person's clip and
 * anything without a clip id produce no event. The payload never carries a clip id, title, description,
 * channel, words or person; the envelope actor is the live service and the subject is the clip. Events
 * off (no outbox initialized) is a no-op, so cutting a clip never depends on OpenVibe.Events.
 */
const db = require('../db/database');
const streamEvents = require('../events/stream-events');

const EVENT_TYPE = 'ai.activity';
const SUBJECT_ID = /^[A-Za-z0-9._:-]{1,80}$/;

/** True when this clip is eligible for public AI activity (public and not a person's deduplicated clip). */
function eligible({ visibility, deduplicated } = {}) {
    return visibility === 'public' && deduplicated !== true;
}

/** The contract-exact payload; `now` is rounded down to its UTC minute. */
function payloadFor(now = Date.now()) {
    const at = new Date(Math.floor(Number(now) / 60000) * 60000);
    if (!Number.isFinite(at.getTime())) throw new TypeError('now must be a valid epoch time');
    return { kind: 'ai_clip', site: 'live', at: at.toISOString(), counts: { actions: 1 }, actor: null };
}

/** The raw envelope Live's outbox completes (adds event_id, version, source and timestamp). */
function envelopeFor({ clipId, now = Date.now() } = {}) {
    const id = String(clipId == null ? '' : clipId).trim();
    if (!SUBJECT_ID.test(id)) throw new TypeError('clipId must be a non-empty clip id');
    return {
        event_type: EVENT_TYPE,
        actor: { type: 'service', id: 'live' },
        subject: { type: 'clip', id },
        visibility: 'internal',
        priority: 'low',
        payload: payloadFor(now),
    };
}

/**
 * Queue one verified public AI clip in Live's transactional outbox. Returns the stored envelope (or null
 * while Events is off / ineligible / a queue error, which never fails the clip that was already cut).
 */
async function recordPublicClip({ visibility, clipId, deduplicated = false, now = Date.now() } = {}) {
    if (!eligible({ visibility, deduplicated })) return null;
    const id = String(clipId == null ? '' : clipId).trim();
    if (!SUBJECT_ID.test(id)) return null;
    try {
        if (!streamEvents.status().enabled) return null;
        const env = envelopeFor({ clipId: id, now });
        const stored = await db.tx(async () => await streamEvents.enqueue(env));
        if (!stored) return null;
        streamEvents.kick();
        return stored;
    } catch (err) {
        console.warn('[AI Activity] clip event not queued:', err && err.message);
        return null;
    }
}

module.exports = { EVENT_TYPE, eligible, payloadFor, envelopeFor, recordPublicClip };
