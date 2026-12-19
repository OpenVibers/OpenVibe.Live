'use strict';
/**
 * The live DVR highlights track (plan-dvr §4/§5): the canonical recording timeline is the marker feed.
 * The per-VOD frame snapshot is a D15 physical projection and omits the saved markers; the recording
 * object's timeline carries them, spans every part (earlier parts included), and maps canonical elapsed
 * time to stream time through the verified recording parts. Each bound marker remembers its recording
 * object, revision, part VOD id and local offset.
 *
 * Loaded by the channel feature after stream-player.js. Embed and popout pages have no DVR bar and do
 * not load this file (keeps the embed script budget).
 */

if (typeof dvrState !== 'undefined') {
    Object.assign(dvrState, {
        markers: null, markerFeed: null, markerFeedKey: null, markerObjectId: null,
        markerRevision: null, markerGen: 0, markerFlight: null, markerReadAt: 0, _mr: null, _mkey: null,
    });
}

function _resetDvrMarkers() {
    dvrState.markerGen++;
    if (dvrState.markerFlight) { try { dvrState.markerFlight.abort(); } catch { /* */ } dvrState.markerFlight = null; }
    dvrState.markers = null;
    dvrState.markerFeed = null;
    dvrState.markerFeedKey = null;
    dvrState.markerObjectId = null;
    dvrState.markerRevision = null;
    dvrState.markerReadAt = 0;
    dvrState._mr = null;
    dvrState._mkey = null;
}

/** A verified Media recording marker feed from live-info, or null when anything is missing or malformed. */
function _dvrMarkerFeedFromInfo(info) {
    const f = info && info.marker_feed;
    if (!f || typeof f !== 'object') return null;
    const url = typeof f.url === 'string' ? f.url : '';
    const objectId = String(f.object_id || '');
    if (!/^med_[0-9A-HJKMNP-TV-Z]{26}$/.test(objectId) || !url.startsWith('https://')) return null;
    try {
        const u = new URL(url);
        if (u.protocol !== 'https:' || u.username || u.password || u.search || u.hash || u.pathname !== `/v1/timelines/${objectId}`) return null;
    } catch { return null; }
    if (!Array.isArray(f.parts) || !f.parts.length) return null;
    const parts = [];
    const seen = new Set();
    const scalar = (v) => (v === null || v === undefined || v === '' ? NaN : Number(v));
    for (const p of f.parts) {
        if (!p || typeof p !== 'object') return null;
        const vodId = scalar(p.vod_id);
        if (!Number.isSafeInteger(vodId) || vodId <= 0 || seen.has(vodId)) return null;
        seen.add(vodId);
        const start = scalar(p.start_sec), duration = scalar(p.duration_sec), offset = scalar(p.stream_offset_sec);
        // A new part starting (zero duration, not yet indexed, or unknown stream offset) must not hide
        // the earlier verified parts' highlights: drop only that unverified part from the marker map.
        if (!Number.isFinite(start) || start < 0 || !Number.isFinite(duration) || duration <= 0
            || !Number.isFinite(offset) || offset < 0) continue;
        parts.push({ vod_id: vodId, start_sec: start, duration_sec: duration, stream_offset_sec: offset });
    }
    if (!parts.length) return null;
    parts.sort((a, b) => a.start_sec - b.start_sec);
    for (let i = 1; i < parts.length; i++) {
        if (parts[i].start_sec < parts[i - 1].start_sec + parts[i - 1].duration_sec - 1e-6) return null;
    }
    return { url, objectId, parts, key: JSON.stringify([url, objectId, parts]) };
}

/** Sorted nonoverlapping half-open integer-ms spans, or null when the proof is malformed. */
function _dvrVerifiedSpans(rows) {
    if (!Array.isArray(rows)) return null;
    const out = [];
    let edge = 0;
    for (const r of rows) {
        const from = Number(r && r.from_ms), to = Number(r && r.to_ms);
        if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to) || from < 0 || from < edge || to <= from) return null;
        out.push({ from, to, ...(r && typeof r.reason === 'string' ? { reason: r.reason } : {}) });
        edge = to;
    }
    return out;
}

/**
 * Which feed parts are proven to be the indexed parts of the canonical timeline: Media's elapsed markers
 * are measured over its indexed fragments, while Live/Media part lengths can fall back to full file
 * durations. A part maps only when the verified ranges start at its start and (except for the growing
 * last part) end at its end; an unindexed earlier part shifts every part after it and proves no boundary.
 */
function _dvrIndexedParts(feed, ranges) {
    const aligned = (ms, edge) => ranges.some((r) => Math.abs(r[edge] - ms) <= 1);
    return feed.parts.map((p, i) => {
        const startMs = Math.round(p.start_sec * 1000);
        const endMs = Math.round((p.start_sec + p.duration_sec) * 1000);
        return aligned(startMs, 'from') && (i === feed.parts.length - 1 || aligned(endMs, 'to'));
    });
}

/** Bind a marker feed's markers to their verified indexed part and local offset; unproven/gap markers are left out. */
function _dvrBindMarkers(rawMarkers, feed, ranges, gaps, revision) {
    if (!Array.isArray(rawMarkers)) return null;
    const indexed = _dvrIndexedParts(feed, ranges);
    if (!indexed.some(Boolean)) return [];
    const seen = new Set();
    const rows = [];
    for (const m of rawMarkers) {
        if (!m || typeof m.id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(m.id) || seen.has(m.id)) return null;
        seen.add(m.id);
        const atMs = Number(m.at_ms);
        if (!Number.isSafeInteger(atMs) || atMs < 0) return null;
        if (!['highlight', 'chapter', 'restart'].includes(m.kind)) return null;
        if (!ranges.some((r) => r.from <= atMs && atMs < r.to)) continue;
        if (gaps.some((g) => g.from <= atMs && atMs < g.to)) continue;
        // Canonical recording time is on the recording object; only parts proven indexed on that
        // timeline may bind their local offset (withhold the marker otherwise, never click an earlier part).
        const recSec = atMs / 1000;
        const idx = feed.parts.findIndex((p) => recSec >= p.start_sec && recSec < p.start_sec + p.duration_sec);
        if (idx < 0 || !indexed[idx]) continue;
        const part = feed.parts[idx];
        const localSec = recSec - part.start_sec;
        const streamSec = part.stream_offset_sec + localSec;
        if (!Number.isFinite(localSec) || !Number.isFinite(streamSec)) continue;
        rows.push({
            id: m.id, atMs, recordingId: feed.objectId, revision, partVodId: part.vod_id,
            partStartSec: part.start_sec, streamOffsetSec: part.stream_offset_sec, localSec, streamSec,
            kind: m.kind, label: m.label || m.title ? String(m.label || m.title) : '',
        });
    }
    rows.sort((a, b) => a.streamSec - b.streamSec || (a.kind < b.kind ? -1 : a.kind > b.kind ? 1 : 0) || a.id.localeCompare(b.id));
    return rows;
}

function _clearDvrMarkerRows() {
    dvrState.markers = null;
    dvrState.markerObjectId = null;
    dvrState.markerRevision = null;
    dvrState._mr = null;
    dvrState._mkey = null;
    if (dvrState.active) {
        try { _dvrMarkersPaint(_dvrModel()); } catch { /* no active model yet */ }
    }
}

function _setDvrMarkerFeed(feed) {
    dvrState.markerGen++;
    if (dvrState.markerFlight) { try { dvrState.markerFlight.abort(); } catch { /* */ } dvrState.markerFlight = null; }
    dvrState.markerFeed = feed || null;
    dvrState.markerFeedKey = feed ? feed.key : null;
    dvrState.markerReadAt = 0;
    _clearDvrMarkerRows();
    if (feed) _loadDvrMarkers();
}

function _updateDvrMarkerFeed(feed) {
    const next = feed || null;
    if (!next) {
        if (dvrState.markerFeed || dvrState.markers || dvrState.markerFeedKey) _setDvrMarkerFeed(null);
        return;
    }
    if (!dvrState.markerFeed || dvrState.markerFeed.key !== next.key) {
        _setDvrMarkerFeed(next);
        return;
    }
    // Same URL and verified part map: refresh on the existing DVR poll (never only the first success).
    if (!dvrState.markerFlight && !document.hidden) _loadDvrMarkers();
}

async function _loadDvrMarkers() {
    const feed = dvrState.markerFeed;
    if (!feed || !feed.url || dvrState.markerFlight) return;
    const gen = dvrState.markerGen;
    const streamId = dvrState.streamId;
    const epoch = dvrState.epoch;
    const isCurrent = () => dvrState.markerGen === gen && dvrState.streamId === streamId && dvrState.epoch === epoch
        && dvrState.markerFeed && dvrState.markerFeed.key === feed.key && dvrState.markerFeed.objectId === feed.objectId;
    const ctrl = new AbortController();
    const timer = setTimeout(() => { try { ctrl.abort(); } catch { /* */ } }, 6000);
    dvrState.markerFlight = ctrl;
    dvrState.markerReadAt = Date.now();
    try {
        const r = await fetch(feed.url, { credentials: 'omit', cache: 'no-store', redirect: 'error',
            headers: { accept: 'application/json' }, signal: ctrl.signal });
        if (!isCurrent()) return;
        if (!r.ok) { _clearDvrMarkerRows(); return; }
        const body = await r.json().catch(() => null);
        if (!isCurrent()) return;
        if (!body || typeof body !== 'object' || body.object_id !== feed.objectId
            || !Number.isSafeInteger(Number(body.revision)) || Number(body.revision) < 1
            || !Array.isArray(body.ranges) || !Array.isArray(body.gaps) || !Array.isArray(body.markers)) {
            _clearDvrMarkerRows();
            return;
        }
        if (body.started_at != null && !Number.isFinite(Date.parse(String(body.started_at)))) { _clearDvrMarkerRows(); return; }
        const ranges = _dvrVerifiedSpans(body.ranges), gaps = _dvrVerifiedSpans(body.gaps);
        if (!ranges || !gaps) { _clearDvrMarkerRows(); return; }
        let ri = 0;
        const disjoint = gaps.every((g) => {
            while (ri < ranges.length && ranges[ri].to <= g.from) ri++;
            return !(ranges[ri] && ranges[ri].from < g.to);
        });
        if (!disjoint) { _clearDvrMarkerRows(); return; }
        const rows = _dvrBindMarkers(body.markers, feed, ranges, gaps, Number(body.revision));
        if (rows === null) { _clearDvrMarkerRows(); return; }
        dvrState.markers = rows;
        dvrState.markerObjectId = feed.objectId;
        dvrState.markerRevision = Number(body.revision);
        if (dvrState.active) updateDVRUI();
    } catch {
        if (isCurrent()) _clearDvrMarkerRows();
    } finally {
        clearTimeout(timer);
        if (dvrState.markerFlight === ctrl) dvrState.markerFlight = null;
    }
}

/** The nearest validated marker within 15 s of a stream moment, or null (for the preview naming). */
function _dvrNearMarker(streamSec) {
    if (streamSec == null || !Array.isArray(dvrState.markers)) return null;
    const m = _dvrModel();
    let best = null, bestD = Infinity;
    for (const marker of dvrState.markers) {
        const row = _dvrMarkerTarget(m, marker);
        if (!row) continue;
        const d = Math.abs(row.streamSec - streamSec);
        if (d <= 15 && d < bestD) { bestD = d; best = row; }
    }
    return best;
}

/**
 * A bound marker validated against the current model: its recording object/revision must match the
 * loaded feed, its resolver must land on the same verified part and local offset (not in a gap, the
 * pending tail or a clamped/previous moment), and the moment must be watchable.
 */
function _dvrMarkerTarget(m, marker) {
    if (!marker || marker.recordingId !== dvrState.markerObjectId || marker.revision !== dvrState.markerRevision) return null;
    if (!Number.isFinite(marker.streamSec) || !Number.isFinite(marker.localSec)) return null;
    const r = m.resolve(marker.streamSec);
    if (!r || r.toLive || r.pending) return null;
    const part = r.partRef || null;
    const vodId = part ? (part.vodId != null ? part.vodId : (part.ref && part.ref.vodId)) : dvrState.vodId;
    if (String(vodId) !== String(marker.partVodId)) return null;
    if (!Number.isFinite(r.local) || Math.abs(r.local - marker.localSec) > 0.25) return null;
    const landed = m.at(part, r.local);
    if (!Number.isFinite(landed) || Math.abs(landed - marker.streamSec) > 0.25) return null;
    if (landed < m.start || landed >= m.dvrEnd) return null;
    return { ...marker, at_ms: marker.atMs, streamSec: landed, fraction: m.fraction(landed) };
}

/** Bound markers on the bar in stream seconds, each verified through the actual seek resolver. */
function _dvrMarkerRows(m) {
    if (!Array.isArray(dvrState.markers) || !dvrState.markers.length) return [];
    const rows = [];
    for (const marker of dvrState.markers) {
        const row = _dvrMarkerTarget(m, marker);
        if (row) rows.push(row);
    }
    rows.sort((a, b) => a.streamSec - b.streamSec || (a.kind < b.kind ? -1 : a.kind > b.kind ? 1 : 0) || a.id.localeCompare(b.id));
    return rows;
}

/** The previous/next highlight around the playhead (live edge while live; the playing part's clock while rewound). */
function _dvrMarkerNav(m, rows) {
    const video = document.getElementById('video-element');
    const pos = dvrState.isLive ? m.live : m.at(dvrState.playingPart || null, video ? video.currentTime : 0);
    let prev = null, next = null;
    for (const row of rows) {
        if (row.streamSec < pos - 0.25) prev = row;
        else if (!next && row.streamSec > pos + 0.25) next = row;
    }
    return { prev, next };
}

/** One tap skips to the next/previous highlight on the bar; false when there is none in that direction. */
function _dvrStepMarker(dir) {
    if (!dvrState.active || !(dvrState.seekable || dvrState.earlier.length)) return false;
    const m = _dvrModel();
    const rows = _dvrMarkerRows(m);
    const target = _dvrMarkerNav(m, rows)[dir > 0 ? 'next' : 'prev'];
    if (!target) return false;
    // Re-resolve the clicked target now; never seek a moment the model would clamp to another one.
    const r = m.resolve(target.streamSec);
    if (!r || r.toLive || r.pending) return false;
    const part = r.partRef || null;
    const vodId = part ? (part.vodId != null ? part.vodId : (part.ref && part.ref.vodId)) : dvrState.vodId;
    const landed = m.at(part, r.local);
    if (!Number.isFinite(landed) || Math.abs(landed - target.streamSec) > 0.25 || Math.abs(r.local - target.localSec) > 0.25
        || String(vodId) !== String(target.partVodId)) return false;
    _dvrGo(m, r);
    return true;
}

function _dvrMarkersPaint(m) {
    const rows = _dvrMarkerRows(m);
    const nav = _dvrMarkerNav(m, rows);
    const rail = document.getElementById('dvr-progress-markers');
    if (rail) {
        const key = rows.map((r) => `${r.streamSec}:${r.kind}:${r.label}`).join('|');
        if (dvrState._mr !== dvrState.markers || dvrState._mkey !== key || (rail.children ? rail.children.length : 0) !== rows.length) {
            dvrState._mr = dvrState.markers;
            dvrState._mkey = key;
            while (rail.firstChild) rail.removeChild(rail.firstChild);
            for (const row of rows) {
                const tick = document.createElement('span');
                const kind = row.kind.toLowerCase().replace(/[^a-z0-9_-]/g, '');
                tick.className = 'dvr-marker' + (kind ? ' is-' + kind : '');
                rail.appendChild(tick);
            }
        }
        const ticks = rail.children || [];
        for (let i = 0; i < rows.length && i < ticks.length; i++) ticks[i].style.left = (rows[i].fraction * 100) + '%';
    }
    const prev = document.getElementById('dvr-prev-marker');
    const next = document.getElementById('dvr-next-marker');
    if (prev) {
        prev.hidden = !rows.length;
        prev.disabled = !nav.prev;
        prev.title = `Previous highlight${nav.prev && nav.prev.label ? ': ' + nav.prev.label : ''}`;
    }
    if (next) {
        next.hidden = !rows.length;
        next.disabled = !nav.next;
        next.title = `Next highlight${nav.next && nav.next.label ? ': ' + nav.next.label : ''}`;
    }
}
