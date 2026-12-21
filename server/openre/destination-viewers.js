/**
 * Destination viewer counts through OpenRestream (12-16, the owner: viewers by destination).
 *
 * OpenRestream answers, per active destination of a live slot, {platform, viewers, at} (viewers null with a
 * reason where the platform cannot answer). This module caches that answer 60 seconds per broadcast (the
 * stream id, never the slot: a restarted slot must not inherit the old broadcast's counts, 12-17), turns it
 * into viewer-places breakdown entries for platforms the legacy restream list does not already count (so a
 * platform is never added twice, once per system), and keeps each numeric count as the stream's peak for
 * that platform — but only from a sample taken inside this broadcast (at >= the stream's start), so a stale
 * or carried-over sample can never become the new broadcast's peak. OpenRestream being off or down answers
 * [] (or this broadcast's own last good sample) and the counts Live already has stand.
 */
'use strict';

const { viewerCount } = require('../streaming/viewer-measurement');
const { placeUrl } = require('../streaming/viewer-places');

const CACHE_MS = 60_000;
const cache = new Map();   // cache key (stream:<id>, or slot:<id> without one) -> { until, destinations }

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
        const platform = String(d.platform || '').toLowerCase();
        if (!['twitch', 'kick', 'youtube', 'custom'].includes(platform)) continue;
        if (have.has(platform)) continue;
        have.add(platform);
        out.push({
            platform,
            name: NAMES[platform] || String(d.name || 'Restream').slice(0, 40),
            count: d.viewers == null ? null : Math.max(0, Math.floor(Number(d.viewers)) || 0),
            url: channelUrl(platform, d.channel_ref || null),
        });
    }
    return out;
}

const sampleKey = (d, at) => JSON.stringify([d?.platform, d?.channel_ref, at]);
// Internal projection for the site-wide analytics sampler, not part of the reader's wire shape.
const withHistory = (result, rows) => Object.defineProperty(result, 'historyDestinations', { value: rows });

function receipt(destinations, from, observedAt, rejectedFuture, excluded) {
    const now = Date.now();
    // A future observation may still be displayed as an incomplete subtotal, but neither
    // an expiry/retry nor the clock catching up makes it valid for durable history.
    const historyDestinations = destinations.filter((d) => {
        const at = atMs(d?.at);
        return at == null || (at <= observedAt && !rejectedFuture.has(sampleKey(d, at)));
    });
    const peakDestinations = historyDestinations.filter((d) => {
        const at = atMs(d?.at);
        return viewerCount(d?.viewers) != null && from != null && at != null
            && at >= from && now - at <= CACHE_MS;
    });
    return withHistory({ destinations, peakDestinations, complete: !excluded && peakDestinations.length === destinations.length }, historyDestinations);
}

async function destinationsForSlot(managedStreamId, { streamId = null, startedAt = null, injected = null } = {}) {
    if (!managedStreamId) return { destinations: [], complete: true };
    const client = injected || require('./openre-client');
    if (!injected && typeof client.enabled === 'function' && !client.enabled()) return { destinations: [], complete: true };
    // Keyed by the broadcast (stream id), not the slot: restarting a slot within the minute must fetch
    // fresh, never serve the previous broadcast's cached destinations under the new stream (12-17).
    const key = streamId != null ? `stream:${streamId}` : `slot:${managedStreamId}`;
    const from = atMs(startedAt);
    // A sample from before this broadcast started is not this broadcast's audience (a carried-over or
    // stale upstream answer), whatever cache it arrived in.
    const belongs = (list) => (from == null ? list : list.filter((d) => { const a = atMs(d && d.at); return a == null || a >= from; }));
    const t = Date.now();
    const hit = cache.get(key);
    if (hit && hit.until > t) {
        return receipt(hit.destinations, from, hit.observedAt, hit.rejectedFuture, hit.excluded);
    }
    const unavailable = () => {
        const prior = hit && receipt(belongs(hit.destinations), from, hit.observedAt, hit.rejectedFuture, hit.excluded);
        return withHistory({ destinations: prior?.destinations ?? [], peakDestinations: [], complete: false }, prior?.historyDestinations ?? []);
    };
    try {
        const r = await client.destinationViewers(managedStreamId);
        if (!r || !Array.isArray(r.destinations)) return unavailable();
        const destinations = belongs(r.destinations);
        const excluded = destinations.length !== r.destinations.length;
        const observedAt = Date.now();
        // Retain an impossible timestamp across refetches, not just when it appears in
        // consecutive responses. Once past the freshness limit it cannot be a peak anyway.
        const rejectedFuture = new Set((cache.get(key) || hit)?.rejectedFuture);
        for (const sample of rejectedFuture) {
            if (JSON.parse(sample)[2] < observedAt - CACHE_MS) rejectedFuture.delete(sample);
        }
        for (const d of destinations) {
            const at = atMs(d?.at);
            if (at != null && at > observedAt) rejectedFuture.add(sampleKey(d, at));
        }
        while (rejectedFuture.size > 64) rejectedFuture.delete(rejectedFuture.values().next().value);
        cache.set(key, { until: t + CACHE_MS, destinations, excluded, observedAt, rejectedFuture });
        return receipt(destinations, from, observedAt, rejectedFuture, excluded);
    } catch {
        return unavailable();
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

module.exports = { CACHE_MS, destinationsForSlot, placesFromDestinations, notePeaks, _reset, _atMs: atMs };
