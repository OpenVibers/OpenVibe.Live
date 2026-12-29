'use strict';

const db = require('../db/database');
const media = require('../media-client');
const drill = require('../drill');
const access = require('./access');

const VISIBILITY = new Set(['public', 'unlisted', 'private']);
const INPUTS = new Set(['rtmp', 'webrtc', 'browser', 'screen', 'whip']);
const TIERS = new Set(['ram', 'disk', 'archive']);
const MARKERS = new Set(['highlight', 'chapter', 'restart']);
const GAPS = new Set(['restart', 'unavailable']);
const UTC = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,3}))?Z$/;

function enabled() {
    return process.env.LIVE_TIMELINE_ENABLED === '1' && !drill.enabled && media.MEDIA_APP_ID === 'live';
}

function streamId(input) {
    const s = String(input == null ? '' : input);
    if (!/^[1-9]\d{0,15}$/.test(s)) return null;
    const n = Number(s);
    return Number.isSafeInteger(n) ? n : null;
}

function toMs(utc) {
    if (typeof utc !== 'string') return NaN;
    const m = UTC.exec(utc);
    if (!m) return NaN;
    const ms = Date.parse(utc);
    return Number.isFinite(ms) && new Date(ms).toISOString() === `${m[1]}.${(m[2] || '').padEnd(3, '0')}Z` ? ms : NaN;
}

function mediaUrl(raw, objectId, leaf, publicBase) {
    if (typeof raw !== 'string') return null;
    try {
        if (!raw.startsWith('https://') && !/^\/\w/.test(raw)) return null;
        const url = new URL(raw, publicBase);
        const path = `/v1/timelines/${objectId}/${leaf}`;
        if (url.protocol !== 'https:' || url.origin !== new URL(publicBase).origin || url.username || url.password || url.search || url.hash ||
            (url.pathname !== path && url.pathname !== `/api${path}`)) return null;
        return url.href;
    } catch { return null; }
}

// Forward only the wire fields and matching Media links. The browser never sees a service token,
// an origin selected by Media data, a disk path, or an approximate legacy timestamp.
const elapsed = (n) => Number.isSafeInteger(n) && n >= 0;
function verifySnapshot(raw, objectId, publicBase = media.MEDIA_PUBLIC_URL) {
    if (!raw || typeof objectId !== 'string' || !media.UTC_TIMELINE_OBJECT_ID.test(objectId) || raw.object_id !== objectId ||
        !Number.isSafeInteger(raw.revision) || raw.revision <= 0) return null;
    const snapshotMs = toMs(raw.snapshot_at);
    const startMs = raw.started_at === null ? -Infinity : toMs(raw.started_at);
    const edgeUtc = raw.live_edge_at === null ? null : toMs(raw.live_edge_at);
    if (!Number.isFinite(snapshotMs) || !(startMs <= snapshotMs) || (edgeUtc !== null && !(startMs <= edgeUtc && edgeUtc <= snapshotMs)) ||
        (raw.live_edge_ms !== null && !elapsed(raw.live_edge_ms)) ||
        !Array.isArray(raw.ranges) || !Array.isArray(raw.gaps) || !Array.isArray(raw.markers)) return null;

    const edges = (rows, isRange) => {
        const out = [];
        let previous = 0;
        for (const row of rows) {
            const from = row?.from_ms, to = row?.to_ms;
            if (!elapsed(from) || !elapsed(to) || !(previous <= from && from < to)) return null;
            previous = to;
            const hasUtc = Object.hasOwn(row, 'from') || Object.hasOwn(row, 'to');
            if (hasUtc && !(startMs <= toMs(row.from) && toMs(row.from) < toMs(row.to) && toMs(row.to) <= snapshotMs)) return null;
            if (isRange && (!Array.isArray(row.sources) || row.sources.length === 0 || row.sources.length > TIERS.size ||
                new Set(row.sources).size !== row.sources.length || !row.sources.every((s) => TIERS.has(s)))) return null;
            if (!isRange && !GAPS.has(row.reason)) return null;
            out.push({ from, to, value: { from_ms: from, to_ms: to, ...(hasUtc ? { from: row.from, to: row.to } : {}),
                ...(isRange ? { sources: row.sources } : { reason: row.reason }) } });
        }
        return out;
    };
    const ranges = edges(raw.ranges, true), gaps = edges(raw.gaps, false);
    if (!ranges || !gaps || (ranges.at(-1)?.to ?? null) !== raw.live_edge_ms ||
        (edgeUtc !== null && (!ranges.length || (ranges.at(-1).value.to && toMs(ranges.at(-1).value.to) !== edgeUtc)))) return null;
    let nextRange = 0;
    for (const g of gaps) {
        while (nextRange < ranges.length && ranges[nextRange].to <= g.from) nextRange++;
        if (ranges[nextRange]?.from < g.to) return null;
    }
    const markers = [], seen = new Set();
    for (const m of raw.markers) {
        if (!elapsed(m?.at_ms) || typeof m.id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(m.id) ||
            seen.has(m.id) || !MARKERS.has(m.kind)) return null;
        const hasUtc = Object.hasOwn(m, 'at');
        if (hasUtc && !(startMs <= toMs(m.at) && toMs(m.at) <= snapshotMs)) return null;
        seen.add(m.id);
        markers.push({ id: m.id, at_ms: m.at_ms, kind: m.kind, ...(hasUtc ? { at: m.at } : {}) });
    }
    const hls = raw.hls === null ? null : mediaUrl(raw.hls?.url, objectId, 'hls.m3u8', publicBase);
    const vtt = raw.thumbnails === null ? null : mediaUrl(raw.thumbnails?.vtt_url, objectId, 'thumbs.vtt', publicBase);
    const cadence = raw.thumbnails?.interval_seconds;
    if ((raw.hls !== null && !hls) || (raw.thumbnails !== null && (!vtt || typeof cadence !== 'number' || !(5 <= cadence && cadence <= 10))) ||
        (!ranges.length && (hls || vtt))) return null;
    return { object_id: objectId, started_at: raw.started_at, snapshot_at: raw.snapshot_at, revision: raw.revision,
        live_edge_ms: raw.live_edge_ms, live_edge_at: raw.live_edge_at, ranges: ranges.map((r) => r.value), gaps: gaps.map((g) => g.value), markers,
        hls: hls ? { url: hls } : null, thumbnails: vtt ? { vtt_url: vtt, interval_seconds: cadence } : null };
}

// The VOD policy (not raw live-feed visibility) bounds discovery. In particular a public live
// stream can have a private recording. Unlike the legacy live DVR, the new API cannot default to
// public or enable retention when a channel/slot's settings could not be resolved.
async function readPolicy(id) {
    const row = await db.get(`SELECT s.id, s.user_id, s.protocol, s.managed_stream_id,
               c.vod_recording_enabled, c.force_vod_recording_disabled, c.default_vod_visibility,
               m.id AS slot_id, m.slot_vod_recording_enabled, m.default_vod_visibility AS slot_visibility,
               m.kind AS slot_kind, a.visibility AS agent_visibility
        FROM streams s JOIN channels c ON c.user_id = s.user_id
        LEFT JOIN managed_streams m ON m.id = s.managed_stream_id AND m.user_id = s.user_id
        LEFT JOIN agent_streams a ON a.managed_stream_id = m.id
        WHERE s.id = ?`, [id]);
    if (!row || !INPUTS.has(row.protocol) || Number(row.vod_recording_enabled) !== 1 ||
        row.force_vod_recording_disabled == null || Number(row.force_vod_recording_disabled) !== 0 ||
        (row.managed_stream_id != null && (!row.slot_id || Number(row.slot_vod_recording_enabled) !== 1))) return null;
    // An agent stream that is not public records private, as db.resolveStreamVodVisibility decides (plan 319).
    const visibility = row.slot_kind === 'agent' && row.agent_visibility !== 'public' ? 'private'
        : row.slot_visibility ?? row.default_vod_visibility;
    return VISIBILITY.has(visibility) ? { user_id: row.user_id, stream_id: id, visibility } : null;
}

async function canDiscover(user, id, policy = readPolicy) {
    const row = await policy(id);
    return !!row && await access.canView(user, row);
}

function noStore(res) {
    res.set('Cache-Control', 'private, no-store').vary('Authorization').vary('Cookie');
    return res;
}
function notFound(res) { return noStore(res).status(404).json({ error: 'Timeline not found' }); }
function unavailable(res) { return noStore(res).status(503).json({ error: 'Timeline unavailable', code: 'timeline.unavailable' }); }

function gate(req, res, next) {
    if (!enabled() || streamId(req.params.id) === null) return notFound(res);
    const auth = req.get('authorization');
    if (auth !== undefined && !/^Bearer \S+$/.test(auth)) return notFound(res);
    return next();
}

function makeHandler({ policy = readPolicy, read = media.getUtcTimeline, publicBase = media.MEDIA_PUBLIC_URL } = {}) {
    return async (req, res) => {
        const id = streamId(req.params.id);
        // Optional auth must not downgrade an invalid presented Bearer credential to a guest.
        if (id === null || (req.get('authorization') !== undefined && !req.user)) return notFound(res);
        try {
            const scope = await policy(id);
            if (!scope || !await access.canView(req.user, scope)) return notFound(res);
            const actor = req.user ? streamId(req.user.id) : null;
            if (req.user && actor === null) return notFound(res);
            const { objectId, snapshot: body } = await read(id, { actingUser: actor });
            // Signed-in viewers may see private timing when allowed, but this adapter does not
            // yet provide a protected playlist/bytes proxy or give their browser an app credential.
            const snapshot = verifySnapshot(scope.visibility === 'public' ? body :
                { ...body, hls: null, thumbnails: null }, objectId, publicBase);
            return snapshot ? noStore(res).json(snapshot) : unavailable(res);
        } catch (error) {
            if (error && [403, 404].includes(error.status)) return notFound(res);
            return unavailable(res);
        }
    };
}

module.exports = { enabled, streamId, gate, makeHandler, canDiscover, readPolicy, verifySnapshot };
