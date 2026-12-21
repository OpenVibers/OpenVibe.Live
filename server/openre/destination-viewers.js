/**
 * Destination viewer counts through OpenRestream (12-16, the owner: viewers by destination).
 *
 * OpenRestream answers, per active destination of a live slot, {platform, viewers, at} (viewers null with a
 * reason where the platform cannot answer). This module caches that answer 60 seconds per broadcast (the
 * stream id, never the slot: a restarted slot must not inherit the old broadcast's counts, 12-17), turns it
 * into viewer-places breakdown entries without double-counting a platform. Only unambiguous samples
 * from the locally bound live session inside this broadcast can certify totals or write peaks.
 * On an outage the same broadcast's last reading can remain an incomplete display subtotal.
 */
'use strict';

const { viewerCount } = require('../streaming/viewer-measurement');
const { placeUrl } = require('../streaming/viewer-places');

const CACHE_MS = 60_000;
const cache = new Map();   // slot + broadcast → latest request and reading
const PLATFORMS = new Set(['twitch', 'kick', 'youtube', 'custom']);
const platformOf = (d) => typeof d?.platform === 'string' ? d.platform.toLowerCase() : '';

/** Epoch ms for a sample/stream timestamp (ISO string or ms number), or null when unreadable. A
 * zone-less `YYYY-MM-DD HH:MM:SS` (as Postgres hands back started_at) is read as UTC, never local time:
 * the broadcast gate must not shift by hours on a server or test machine outside UTC (12-17, M12b). */
const ZONELESS_RE = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2}(?:\.\d+)?)$/;
const ISO_PARTS_RE = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2}):(\d{2}))?/;
/** Date.parse normalizes impossible calendar dates (2026-02-30 becomes Mar 2); reject them instead
 *  (batch 7 for the timestamp form, re-check for the date-only form, which the time-requiring
 *  pattern used to wave through). */
function calendarValid(s) {
    const m = ISO_PARTS_RE.exec(s);
    if (!m) return true;
    const [y, mo, d] = m.slice(1, 4).map(Number);
    const [h, mi, sec] = [m[4], m[5], m[6]].map((v) => (v === undefined ? 0 : Number(v)));
    const dt = new Date(Date.UTC(y, mo - 1, d, h, mi, sec));
    return dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d
        && dt.getUTCHours() === h && dt.getUTCMinutes() === mi && dt.getUTCSeconds() === sec;
}
function atMs(v) {
    if (v == null || v === '') return null;
    if (typeof v === 'number') return Number.isFinite(v) ? v : null;
    const s = String(v);
    if (!calendarValid(s)) return null;
    const zoneless = ZONELESS_RE.exec(s);
    const t = Date.parse(zoneless ? `${zoneless[1]}T${zoneless[2]}Z` : s);
    return Number.isFinite(t) ? t : null;
}

const NAMES = { twitch: 'Twitch', kick: 'Kick', youtube: 'YouTube' };

function channelUrl(platform, ref) {
    if (!ref) return null;
    if (platform === 'twitch') return `https://twitch.tv/${encodeURIComponent(ref)}`;
    if (platform === 'kick') return `https://kick.com/${encodeURIComponent(ref)}`;
    if (platform === 'youtube') return placeUrl('youtube', `https://youtube.com/channel/${ref}`);
    return null;
}

/** Breakdown entries for the OpenRestream destinations, skipping platforms already counted elsewhere. */
function placesFromDestinations(destinations, existingPlatforms = []) {
    const have = new Set((existingPlatforms || []).map((p) => String(p).toLowerCase()));
    const out = [];
    for (const d of destinations || []) {
        const platform = platformOf(d);
        if (!PLATFORMS.has(platform)) continue;
        if (have.has(platform)) continue;
        have.add(platform);
        out.push({
            platform,
            name: NAMES[platform] || String(d.name || 'Restream').slice(0, 40),
            count: viewerCount(d.viewers),
            url: channelUrl(platform, d.channel_ref || null),
        });
    }
    return out;
}

// Old OpenRestream payloads identify platforms, not output accounts. A platform collision can
// be duplicate transport or distinctly addressed outputs. Preserve one visible subtotal, not
// a claimed complete count, per-platform peak, or new historical contribution from those rows.
function ambiguousPlatforms(destinations, existingPlatforms = []) {
    const seen = new Set(existingPlatforms.map((p) => String(p).toLowerCase()));
    const ambiguous = new Set();
    for (const d of destinations) {
        const platform = platformOf(d);
        if (!PLATFORMS.has(platform)) continue;
        if (seen.has(platform)) ambiguous.add(platform);
        seen.add(platform);
    }
    return ambiguous;
}

const sampleKey = (d, at) => JSON.stringify([d?.platform, d?.channel_ref, at]);
// Internal projection for the site-wide analytics sampler, not part of the reader's wire shape.
const withHistory = (result, rows) => Object.defineProperty(result, 'historyDestinations', { value: rows });

function receipt(destinations, from, observedAt, rejectedFuture, excluded) {
    const now = Date.now();
    // A future observation may still be displayed as an incomplete subtotal, but neither
    // an expiry/retry nor the clock catching up makes it valid for durable history.
    const observed = destinations.filter((d) => {
        const at = atMs(d.at);
        return at == null || (at <= observedAt && !rejectedFuture.has(sampleKey(d, at)));
    });
    const ambiguous = ambiguousPlatforms(observed);
    const historyDestinations = observed.filter((d) => !ambiguous.has(platformOf(d)));
    const peakDestinations = historyDestinations.filter((d) => {
        const at = atMs(d?.at);
        return viewerCount(d?.viewers) != null && from != null && at != null
            && at >= from && now - at <= CACHE_MS;
    });
    return withHistory({ destinations, peakDestinations, complete: !excluded && peakDestinations.length === destinations.length }, historyDestinations);
}

async function destinationsForSlot(managedStreamId, { streamId = null, startedAt = null, injected = null } = {}) {
    const empty = (complete) => ({ destinations: [], peakDestinations: [], complete });
    if (!managedStreamId) return { destinations: [], complete: true };
    const client = injected || require('./openre-client');
    if (typeof client.enabled === 'function' && !client.enabled()) return { destinations: [], complete: true };
    const readSession = (injected?.sessionForStream || require('./mirror').sessionForStream);
    const sessionFor = async () => {
        if (streamId == null) return null;
        const row = await readSession(streamId);
        if (!row) return null;
        return row.state === 'live' && String(row.managed_stream_id) === String(managedStreamId)
            && typeof row.session_id === 'string' && row.session_id.length ? row.session_id : false;
    };

    const key = JSON.stringify([managedStreamId, streamId]);
    const entry = cache.get(key) || { pending: null, reading: null };
    cache.delete(key);
    cache.set(key, entry);
    if (cache.size > 1024) cache.delete(cache.keys().next().value);
    const request = {};
    entry.pending = request;
    const owns = () => cache.get(key) === entry && entry.pending === request;
    const from = atMs(startedAt);
    const belongs = (list) => list.filter((d) => { const a = atMs(d.at); return from == null || a == null || a >= from; });
    const cached = (session, allowStale = false) => {
        if (cache.get(key) !== entry || !entry.reading || entry.reading.session !== session) return null;
        const hit = entry.reading;
        const fresh = hit.until > Date.now();
        if (hit.unavailable || (!fresh && !allowStale)) return null;
        if (hit.unlinked) return fresh ? empty(true) : null;
        const rows = belongs(hit.destinations);
        const result = receipt(rows, from, hit.observedAt, hit.rejectedFuture, hit.excluded || rows.length !== hit.destinations.length);
        return fresh ? result : withHistory({ destinations: rows, peakDestinations: [], complete: false }, result.historyDestinations);
    };

    try {
        const session = await sessionFor();
        if (!owns()) return cached(session, true) ?? empty(false);
        const hit = cached(session);
        if (hit) return hit;
        // A cache entry for a different, ended, or detached session must never be re-used.
        if (entry.reading?.session !== session) entry.reading = null;
        let response;
        let failed = false;
        try { response = await client.destinationViewers(managedStreamId); } catch { failed = true; }
        const current = await sessionFor();
        if (!owns()) return cached(current, true) ?? empty(false);
        if (current !== session) {
            entry.reading = null;
            return empty(false);
        }
        if (failed) return cached(current, true) ?? empty(false);
        const observedAt = Date.now();
        const until = observedAt + CACHE_MS;
        if (session === null && typeof client.NO_DESTINATION_DEFINITION === 'symbol'
            && response === client.NO_DESTINATION_DEFINITION) {
            entry.reading = { session, unlinked: true, until };
            return empty(true);
        }
        if (!session || response?.live !== true || response.session_id !== session || !Array.isArray(response.destinations)) {
            // Do not fall back to old numbers on explicit conflicting state, including a
            // missing or different session. Transport errors alone may retain a subtotal.
            if (entry.reading) entry.reading.unavailable = true;
            return empty(false);
        }
        const candidates = response.destinations.filter((d) => PLATFORMS.has(platformOf(d)));
        const destinations = belongs(candidates);
        const excluded = destinations.length !== response.destinations.length;
        const rejectedFuture = new Set(entry.reading?.rejectedFuture);
        for (const sample of rejectedFuture) {
            if (JSON.parse(sample)[2] < observedAt - CACHE_MS) rejectedFuture.delete(sample);
        }
        for (const d of destinations) {
            const at = atMs(d.at);
            if (at != null && at > observedAt) rejectedFuture.add(sampleKey(d, at));
        }
        while (rejectedFuture.size > 64) rejectedFuture.delete(rejectedFuture.values().next().value);
        entry.reading = { session, until, destinations, excluded, observedAt, rejectedFuture };
        return receipt(destinations, from, observedAt, rejectedFuture, excluded);
    } catch {
        return empty(false);
    }
}

/** Keep each numeric platform count as the stream's peak there (the dashboard's per-destination peak). */
async function notePeaks(streamId, destinations, startedAt = null) {
    if (!streamId || !destinations || !destinations.length) return;
    const from = atMs(startedAt);
    const db = require('../db/database');
    for (const d of destinations) {
        const count = viewerCount(d.viewers);
        const at = atMs(d.at);
        // Only a sample from inside this broadcast may set its peak.
        if (count == null || (at != null && at > Date.now()) || (from != null && (at == null || at < from))) continue;
        await db.recordDestinationPeak(streamId, String(d.platform || '').toLowerCase(), count).catch(() => {});
    }
}

function _reset() { cache.clear(); }

module.exports = { CACHE_MS, destinationsForSlot, placesFromDestinations, ambiguousPlatforms, notePeaks, _reset, _atMs: atMs };
