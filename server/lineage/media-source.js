'use strict';
/**
 * What the lineage resolver reads from OpenVibe.Media: VODs and clips (API v1, the ids Live uses)
 * and canonical objects (API v2, `GET /api/v2/<app>/objects/<med_… | legacy:…>`), all as this app
 * with no acting user. Every read answers { value } | { not_found } | { unavailable }, so the
 * resolver can tell "Media says no such record" from "Media could not be asked".
 */
const media = require('../media-client');

function classify(err) {
    const status = err && err.name === 'MediaApiError' ? err.status : 0;
    return [400, 404, 410, 422].includes(status) ? { not_found: true } : { unavailable: true, detail: (err && err.message) || 'Media unavailable' };
}

async function read(fn) {
    try {
        const value = await fn();
        return value ? { value } : { not_found: true };
    } catch (err) {
        return classify(err);
    }
}

/** GET /api/v2/<app>/objects/<id>: the canonical object (legacy_ref, kind, owner { subject, user_id }). */
async function fetchObject(id, { timeoutMs = 10000 } = {}) {
    // This read establishes lineage/ownership. It may share a simultaneous
    // verified public response, but never substitutes a kept or stale result
    // for Media's current answer.
    return media.getObjectV2(id, { timeoutMs, fresh: true });
}

module.exports = {
    appId: media.MEDIA_APP_ID,
    getVod: async (id) => await read(async () => await media.getVod(id)),
    getClip: async (id) => await read(async () => await media.getClip(id)),
    getObject: async (id) => await read(async () => await fetchObject(id)),
    _classify: classify,
};
