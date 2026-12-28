'use strict';
/**
 * OpenVibe.Events → Live: Media's outcomes (roadmap Wave 3 exit, audit item 7).
 *
 *   POST /internal/media-events   the endpoint of Live's OpenVibe.Events subscriptions to
 *                                 media.vod.*, media.clip.* and media.storage.*
 *                                 (scripts/subscribe-media-events.js), signed with
 *                                 MEDIA_EVENTS_SECRET, signature v2 only.
 *
 * This is the only way Media's outcomes reach Live (the direct webhook is gone). ./outcomes.js
 * applies each one once (inbox receipt keyed by Media object + event id), so a redelivery is a no-op.
 *
 * Only Live's own tenant counts: Events carries every Media tenant's VODs and clips, and a
 * vod/clip event whose payload.app_id is not MEDIA_APP_ID is acknowledged and ignored. Storage
 * events are service-wide (app_id null) and apply.
 */
const outcomes = require('./outcomes');
const media = require('../media-client');

/** Express handler (needs req.rawBody from the express.json verify hook). */
async function handler(req, res) {
    const secret = process.env.MEDIA_EVENTS_SECRET || '';
    if (!secret) return res.status(503).json({ error: 'MEDIA_EVENTS_SECRET is not set' });
    const { parseDelivery } = require('openvibe-sdk/events');
    // v2 only: HMAC over "<t>.<raw body>", t within ±300 s; a v1-only or stale delivery is refused.
    const delivery = parseDelivery(req.rawBody, req.headers, secret, { requireV2: true });
    if (!delivery) return res.status(401).json({ error: 'bad signature' });
    const ev = delivery.event;
    // Signed but unusable: acknowledge so it is not redelivered forever.
    if (!ev || !outcomes.EVENT_ID_RE.test(String(ev.event_id || ''))) return res.status(204).end();

    if (ev.source !== 'media') return res.status(204).end();
    const data = ev.payload || {};
    // Every object outcome (including a new kind that has no database action
    // here) invalidates the service cache before acknowledging delivery. The
    // canonical id and legacy ref can name the same record; VOD/clip events
    // sometimes carry only the legacy numeric id.
    const kind = /^media\.(object|vod|clip|file|thumbnail|recording)\./.exec(String(ev.event_type || ''))?.[1];
    const own = String(data.app_id || '') === outcomes.MEDIA_APP_ID;
    if (kind && (own || (!data.app_id && kind === 'object'))) {
        const ids = [data.object_id, data.legacy_ref, data.id, ev.subject?.type === 'object' ? ev.subject.id : null]
            .filter(x => typeof x === 'string' || typeof x === 'number').map(String).filter(Boolean);
        if (own && ['vod', 'clip', 'file', 'thumbnail'].includes(kind)) {
            for (const id of [data.id, ev.subject?.id]) if (id != null && !String(id).startsWith('med_'))
                ids.push(`legacy:${outcomes.MEDIA_APP_ID}:${kind}:${id}`);
        }
        const relevant = own ? ids : ids.filter(id => id.startsWith('med_') || id.startsWith(`legacy:${outcomes.MEDIA_APP_ID}:`));
        if (own || relevant.length) media._forgetObjectReads(relevant);
    }
    const name = outcomes.OUTCOME_NAMES[ev.event_type];
    if (!name) return res.status(204).end();
    if (!name.startsWith('storage.') && String(data.app_id || '') !== outcomes.MEDIA_APP_ID) return res.status(204).end();
    const subject = ev.subject && ev.subject.type && ev.subject.id != null
        ? { type: String(ev.subject.type), id: String(ev.subject.id) }
        : outcomes.subjectOf(name, data);
    try {
        await outcomes.handle({ event: name, data, eventId: ev.event_id, subject });
    } catch (err) {
        console.error('[MediaEvents] apply failed:', err.message);
        return res.status(500).json({ error: 'apply failed' }); // Events retries
    }
    return res.status(204).end();
}

module.exports = { handler };
