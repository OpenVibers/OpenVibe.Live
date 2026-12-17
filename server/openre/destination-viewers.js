/**
 * Destination viewer counts through OpenRestream (12-16, the owner: viewers by destination).
 *
 * OpenRestream answers, per active destination of a live slot, {platform, viewers, at} (viewers null with a
 * reason where the platform cannot answer). This module caches that answer 60 seconds per slot, turns it
 * into viewer-places breakdown entries for platforms the legacy restream list does not already count (so a
 * platform is never added twice, once per system), and keeps each numeric count as the stream's peak for
 * that platform. OpenRestream being off or down answers [] and the counts Live already has stand.
 */
'use strict';

const { placeUrl } = require('../streaming/viewer-places');

const CACHE_MS = 60_000;
const cache = new Map();   // managedStreamId -> { until, destinations }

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

async function destinationsForSlot(managedStreamId, injected = null) {
    if (!managedStreamId) return [];
    const client = injected || require('./openre-client');
    if (!injected && typeof client.enabled === 'function' && !client.enabled()) return [];
    const t = Date.now();
    const hit = cache.get(managedStreamId);
    if (hit && hit.until > t) return hit.destinations;
    try {
        const r = await client.destinationViewers(managedStreamId);
        const destinations = r && Array.isArray(r.destinations) ? r.destinations : [];
        cache.set(managedStreamId, { until: t + CACHE_MS, destinations });
        return destinations;
    } catch {
        return hit ? hit.destinations : [];
    }
}

/** Keep each numeric platform count as the stream's peak there (the dashboard's per-destination peak). */
async function notePeaks(streamId, destinations) {
    if (!streamId || !destinations || !destinations.length) return;
    const db = require('../db/database');
    for (const d of destinations) {
        if (d.viewers == null) continue;
        await db.recordDestinationPeak(streamId, String(d.platform || '').toLowerCase(), d.viewers).catch(() => {});
    }
}

function _reset() { cache.clear(); }

module.exports = { CACHE_MS, destinationsForSlot, placesFromDestinations, notePeaks, _reset };
