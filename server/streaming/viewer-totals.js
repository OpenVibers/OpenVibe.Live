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
 *
 * Task CO (the owner): the channel's running AI chat viewers are `ai`, beside `native` (people on OpenVibe) and
 * `external` (restream platforms + RobotStreamer). The shown total is native + external + ai; humans stay separate
 * where counts are stored (streams.peak_viewers / viewer_snapshots.viewer_count vs the ai_* columns).
 */
const { viewerCount } = require('./viewer-measurement');

const aiViewerCount = (streamId) => {
    try {
        const n = Number(require('../ai/viewers/engine').activeViewerCount(streamId));
        return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
    } catch { return 0; }
};
/** The channel's streamer setting: count AI viewers in the viewer number (default counted; failures keep today's count). */
const aiCountedFor = async (userId) => {
    if (userId == null) return true;
    try {
        const settings = require('../ai/viewers/settings');
        if (typeof settings.countAiViewers === 'function') return (await settings.countAiViewers(userId)) !== false;
        return (await settings.getSettings(userId)).count_ai_viewers !== false;
    } catch { return true; }
};

/** A live stream's counts by place: the shape the channel page and the overlay use (viewer-places.js lists them). */
async function liveCounts(ls) {
    const robotStreamerService = require('../integrations/robotstreamer-service');
    const slotId = ls.managed_stream_id || null;
    const hasBridge = robotStreamerService.chatBridges.has(ls.id);
    let hasPublish = robotStreamerService._activePublish?.has(ls.id);
    try { hasPublish = hasPublish || require('../integrations/rs-passthrough-relay').status(ls.id)?.state === 'live'; } catch { /* ignore */ }
    const rsActive = !!(hasBridge || hasPublish);
    // RobotStreamer on with no count from it in the last two minutes (its poll failing, slow, or not run yet): its count is
    // unknown (null, added as 0), so the total is a floor, not every place counted. readRsViewerCount also asks that the
    // count was measured for this broadcast and the slot's saved robot.
    const reading = rsActive ? await robotStreamerService.readRsViewerCount(ls).catch(() => ({ count: null, complete: false })) : { count: 0, complete: true };
    const rsVc = reading.count;
    let externalComplete = reading.complete;
    const ext = await require('./restream-manager').getExternalViewerCountsForUser(ls.user_id, slotId, ls);
    if (ext && ext.complete === false) externalComplete = false;
    let historyExternal = Number(ext?.total) || 0;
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
        if (destinations.some((d) => viewerCount(d?.viewers) == null)) externalComplete = false;
        if (destinations.length) {
            const existingPlatforms = (ext.breakdown || []).map((b) => b.platform);
            const extra = destViewers.placesFromDestinations(destinations, existingPlatforms);
            const ambiguous = destViewers.ambiguousPlatforms(destinations, existingPlatforms);
            if (ambiguous.size) externalComplete = false;
            const history = destViewers.placesFromDestinations(result?.historyDestinations ?? destinations, existingPlatforms);
            const legacyPlatforms = new Set(existingPlatforms.map((p) => String(p).toLowerCase()));
            historyExternal += history.reduce((n, p) => n + (p.count || 0), 0);
            if (extra.length) {
                ext.breakdown = [...(ext.breakdown || []), ...extra];
                ext.total = (Number(ext.total) || 0) + extra.reduce((n, p) => n + (p.count || 0), 0);
            }
            await destViewers.notePeaks(ls.id, (result?.peakDestinations ?? [])
                .filter((d) => !legacyPlatforms.has(String(d.platform).toLowerCase())), ls.started_at);
        }
    } catch { externalComplete = false; /* OpenRestream data was unavailable */ }
    let sockets = 0;
    try { sockets = require('./broadcast-server').getViewerCount(ls.id) || 0; } catch { /* no signaling */ }
    const ai = aiViewerCount(ls.id);
    // When no AI viewers are running the setting cannot change the number, so skip the read.
    const aiCounted = ai > 0 ? await aiCountedFor(ls.user_id) : true;
    return { slotId, rsVc, hasBridge, hasPublish: !!hasPublish, rsActive, ext, externalComplete, historyExternal, sockets, ai, aiCounted };
}

/** One live stream's counts: display total may exclude opted-out AI; aiIncluded is included AI; sampleTotal is the analytics contract (people + external + all AI). */
async function detailForStream(ls) {
    if (!ls) return { native: 0, external: 0, ai: 0, aiIncluded: 0, total: 0, sampleTotal: 0, complete: true };
    let c;
    try { c = await liveCounts(ls); } catch { c = { rsActive: false, rsVc: 0, ext: { total: 0 }, externalComplete: false, sockets: 0, ai: 0 }; }
    const native = Math.max(Number(ls.viewer_count) || 0, Number(c.sockets) || 0);
    const robot = c.rsActive ? Number(c.rsVc) || 0 : 0;
    const outside = Number(c.ext?.total) || 0;
    const external = outside + robot;
    const ai = Math.max(0, Number(c.ai) || 0);
    const aiIncluded = c.aiCounted === false ? 0 : ai;
    const complete = c.externalComplete !== false;
    // The AI share stays in `ai` either way; only the viewer number follows the streamer's setting. The
    // five-minute analytics sample keeps its own contract: viewers = people + external + all AI, ai_viewers = all AI.
    return { native, external, ai, aiIncluded, total: native + external + aiIncluded,
        sampleTotal: native + (c.historyExternal ?? outside) + robot + ai, complete };
}

/** { native, external, ai, total } for one live stream row (needs id, user_id, managed_stream_id, viewer_count). */
async function forStream(ls) {
    const c = await detailForStream(ls);
    return { native: c.native, external: c.external, ai: c.ai, total: c.total, complete: c.complete };
}

async function detailsById(streams) {
    const rows = streams || await require('../db/database').getListedStreams() || [];
    const out = new Map();
    await Promise.all(rows.map(async (s) => { out.set(Number(s.id), await detailForStream(s)); }));
    return out;
}

/** Map of stream id → { native, external, ai, total (known subtotal), complete } for the given live streams. */
async function totalsInfoById(streams) {
    const out = new Map();
    for (const [id, c] of await detailsById(streams)) {
        out.set(id, { native: c.native, external: c.external, ai: c.ai, total: c.total, complete: c.complete });
    }
    return out;
}

/** Map of stream id → total known viewers for the given live streams (default: every live stream). */
async function totalsById(streams) {
    const info = await totalsInfoById(streams);
    return new Map([...info].map(([id, c]) => [id, c.total]));
}

/** Everyone watching any live stream right now, every place counted (native + external + ai). */
async function liveTotal(streams) {
    let n = 0;
    for (const v of (await totalsById(streams)).values()) n += v;
    return n;
}

/** The site-wide live reading split apart: { native, external, ai, total } (Task CO). */
async function liveBreakdown(streams) {
    const out = { native: 0, external: 0, ai: 0, aiIncluded: 0, total: 0, sampleTotal: 0 };
    for (const v of (await detailsById(streams)).values()) {
        out.native += v.native; out.external += v.external; out.ai += v.ai;
        out.aiIncluded += v.aiIncluded; out.total += v.total; out.sampleTotal += v.sampleTotal;
    }
    // Keep the public shape exact; the separate included/sample readings are readable non-enumerably.
    const result = { native: out.native, external: out.external, ai: out.ai, total: out.total };
    Object.defineProperties(result, {
        aiIncluded: { value: out.aiIncluded, enumerable: false },
        sampleTotal: { value: out.sampleTotal, enumerable: false },
    });
    return result;
}

/** The analytics five-minute sample contract: { total (people + external + all AI), ai (all AI) }. */
async function liveSampleTotals(streams) {
    const out = { native: 0, external: 0, ai: 0, aiIncluded: 0, total: 0, sampleTotal: 0 };
    for (const v of (await detailsById(streams)).values()) {
        out.native += v.native; out.external += v.external; out.ai += v.ai;
        out.aiIncluded += v.aiIncluded; out.total += v.total; out.sampleTotal += v.sampleTotal;
    }
    return { total: out.sampleTotal, ai: out.ai };
}

/** Give live stream rows their `total_viewer_count` (and OpenVibe's own as `viewer_count`), in place; returns them. */
async function attach(rows) {
    await Promise.all((rows || []).map(async (s) => {
        if (!s || s.id == null) return;
        const c = await detailForStream(s);
        s.viewer_count = c.native;
        s.external_viewer_count = c.external;
        s.ai_viewer_count = c.ai;
        s.ai_counted = c.aiIncluded === c.ai;
        s.total_viewer_count = c.total;
        s.viewer_count_complete = c.complete;
        s.viewer_counts = { native: c.native, external: c.external, ai: c.ai, total: c.total };
    }));
    return rows;
}

module.exports = { liveCounts, forStream, totalsById, totalsInfoById, liveTotal, liveBreakdown, liveSampleTotals, attach };
