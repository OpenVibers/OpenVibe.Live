'use strict';
/**
 * How many people watch a live stream: one count for every place that shows it (owner, 2026-12-17: for one stream the
 * studio said 8, the home page's "Watching" 2 and its Live Now card 3, "not consistent viewer").
 *
 *   OpenVibe's own   the larger of the stream's stored count and the open player sockets
 *   RobotStreamer    when its restream or chat bridge is on for the stream
 *   each restream    Twitch, Kick, YouTube and custom RTMP of the stream's slot (restream-manager)
 *
 * The channel page, the studio (which shows the channel page's places), the viewer-count overlay, /api/streams, the
 * home strip's "Watching", its five-minute samples and Happening Now all read it from here.
 */

/** A live stream's counts by place: the shape the channel page and the overlay use (viewer-places.js lists them). */
async function liveCounts(ls) {
    const robotStreamerService = require('../integrations/robotstreamer-service');
    const slotId = ls.managed_stream_id || null;
    const rsVc = robotStreamerService.getRsViewerCount(ls.user_id, slotId);
    const hasBridge = robotStreamerService.chatBridges.has(ls.id);
    let hasPublish = robotStreamerService._activePublish?.has(ls.id);
    try { hasPublish = hasPublish || require('../integrations/rs-passthrough-relay').status(ls.id)?.state === 'live'; } catch { /* ignore */ }
    const rsActive = !!(hasBridge || hasPublish);
    let externalComplete = true;
    const ext = await require('./restream-manager').getExternalViewerCountsForUser(ls.user_id, slotId);
    if (ext && ext.complete === false) externalComplete = false;
    // OpenRestream destinations of this slot (12-16, the owner: viewers by destination): platforms the legacy
    // restream list does not already count join ext.breakdown (never the same platform twice, so no surface
    // double-counts), and every numeric count from inside this broadcast is kept as this stream's peak there.
    // Cached 60 s per broadcast in destination-viewers (stream id, started_at sample gate, 12-17);
    // OpenRestream off or down adds none and the count without it stands.
    try {
        const destViewers = require('../openre/destination-viewers');
        const result = await destViewers.destinationsForSlot(slotId, { streamId: ls.id, startedAt: ls.started_at });
        const destinations = Array.isArray(result) ? result : (result && Array.isArray(result.destinations) ? result.destinations : []);
        if (!Array.isArray(result) && result && result.complete === false) externalComplete = false;
        if (destinations.some((d) => !d || d.viewers == null || !Number.isFinite(Number(d.viewers)))) externalComplete = false;
        if (destinations.length) {
            const extra = destViewers.placesFromDestinations(destinations, (ext.breakdown || []).map((b) => b.platform));
            if (extra.length) {
                ext.breakdown = [...(ext.breakdown || []), ...extra];
                ext.total = (Number(ext.total) || 0) + extra.reduce((n, p) => n + (p.count || 0), 0);
            }
            await destViewers.notePeaks(ls.id, destinations, ls.started_at);
        }
    } catch { externalComplete = false; /* OpenRestream data was unavailable */ }
    let sockets = 0;
    try { sockets = require('./broadcast-server').getViewerCount(ls.id) || 0; } catch { /* no signaling */ }
    return { slotId, rsVc, hasBridge, hasPublish: !!hasPublish, rsActive, ext, externalComplete, sockets };
}

/** { native, external, total } for one live stream row (needs id, user_id, managed_stream_id, viewer_count). */
async function forStream(ls) {
    if (!ls) return { native: 0, external: 0, total: 0, complete: true };
    let c;
    try { c = await liveCounts(ls); } catch { c = { rsActive: false, rsVc: 0, ext: { total: 0 }, externalComplete: false, sockets: 0 }; }
    const native = Math.max(Number(ls.viewer_count) || 0, Number(c.sockets) || 0);
    const external = (Number(c.ext && c.ext.total) || 0) + (c.rsActive ? Number(c.rsVc) || 0 : 0);
    const complete = c.externalComplete !== false;
    return { native, external, total: native + external, complete };
}

/** Map of stream id → { total (known subtotal), complete } for the given live streams. */
async function totalsInfoById(streams) {
    const rows = streams || await require('../db/database').getLiveStreams() || [];
    const out = new Map();
    await Promise.all(rows.map(async (s) => { const c = await forStream(s); out.set(Number(s.id), { total: c.total, complete: c.complete }); }));
    return out;
}

/** Map of stream id → total known viewers for the given live streams (default: every live stream). */
async function totalsById(streams) {
    const info = await totalsInfoById(streams);
    return new Map([...info].map(([id, c]) => [id, c.total]));
}

/** Everyone watching any live stream right now, every place counted. */
async function liveTotal(streams) {
    let n = 0;
    for (const v of (await totalsById(streams)).values()) n += v;
    return n;
}

/** Give live stream rows their `total_viewer_count` (and OpenVibe's own as `viewer_count`), in place; returns them. */
async function attach(rows) {
    await Promise.all((rows || []).map(async (s) => {
        if (!s || s.id == null) return;
        const c = await forStream(s);
        s.viewer_count = c.native;
        s.total_viewer_count = c.total;
        s.viewer_count_complete = c.complete;
    }));
    return rows;
}

module.exports = { liveCounts, forStream, totalsById, totalsInfoById, liveTotal, attach };
