'use strict';
/**
 * Stream health in plain words (Task AC): after a broadcast, turn the studio's session events
 * (device, orientation, source, network, reconnect with gap; the same facts Task AA reports) and
 * the existing stream_history reconnects/shapes into a short, kind summary for the streamer.
 * No new tracking: only events from the streamer's own authenticated studio session.
 */
const DEVICES = new Set(['desktop', 'phone', 'tablet']);
const ORIENTATIONS = new Set(['portrait', 'landscape']);
const SOURCES = new Set(['camera', 'screen', 'audio', 'app']);
const NETWORKS = new Set(['wifi', 'mobile', 'other', 'unknown']);
const KINDS = new Set(['device', 'orientation', 'source', 'network', 'reconnect']);

const cleanText = (v, max = 40) => {
    if (typeof v !== 'string') return null;
    const s = v.replace(/[\u0000-\u001f\u007f<>]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
    return s || null;
};
const deviceLabel = (d) => ({ desktop: 'desktop', phone: 'phone', tablet: 'tablet' }[d] || 'device');
const sourceLabel = (s) => ({ camera: 'Camera', screen: 'screen share', audio: 'Audio', app: 'App' }[s] || 'source');
const networkLabel = (n) => ({ mobile: 'mobile data', wifi: 'Wi-Fi', other: 'another network' }[n] || null);

/** Validate and normalize one studio health event; null when invalid. */
function normalizeEvent(body) {
    if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
    const kind = body.kind;
    if (!KINDS.has(kind)) return null;
    const ev = { kind };
    const pick = (key, set) => {
        if (body[key] == null) return null;
        if (typeof body[key] !== 'string' || !set.has(body[key])) return undefined;
        return body[key];
    };
    const net = body.network == null ? null : (typeof body.network === 'string' && NETWORKS.has(body.network) ? body.network : undefined);
    if (net === undefined) return null;
    if (net) ev.network = net;
    if (body.timestamp != null) {
        if (typeof body.timestamp !== 'string' || !Number.isFinite(Date.parse(body.timestamp))) return null;
        ev.timestamp = new Date(body.timestamp).toISOString();
    }
    const allowedKeys = { device: ['kind', 'device', 'from_device', 'orientation', 'network', 'timestamp'],
        orientation: ['kind', 'orientation', 'network', 'timestamp'],
        source: ['kind', 'from_source', 'to_source', 'network', 'timestamp'],
        network: ['kind', 'network', 'from_network', 'timestamp'],
        reconnect: ['kind', 'gap_s', 'network', 'timestamp'] };
    if (Object.keys(body).some((k) => !allowedKeys[kind].includes(k))) return null;
    if (kind === 'device') {
        const device = pick('device', DEVICES);
        if (!device) return null;
        ev.device = device;
        const from = pick('from_device', DEVICES);
        if (from === undefined) return null;
        if (from) ev.from_device = from;
        const ori = pick('orientation', ORIENTATIONS);
        if (ori === undefined) return null;
        if (ori) ev.orientation = ori;
    } else if (kind === 'orientation') {
        const ori = pick('orientation', ORIENTATIONS);
        if (!ori) return null;
        ev.orientation = ori;
    } else if (kind === 'source') {
        const from = pick('from_source', SOURCES);
        const to = pick('to_source', SOURCES);
        if (!from || !to || from === to) return null;
        ev.from_source = from;
        ev.to_source = to;
    } else if (kind === 'network') {
        const to = pick('network', NETWORKS);
        if (!to || to === 'unknown') return null;
        ev.network = to;
        const from = body.from_network == null ? null : (typeof body.from_network === 'string' && NETWORKS.has(body.from_network) ? body.from_network : undefined);
        if (from === undefined) return null;
        if (from) ev.from_network = from;
    } else {
        if (!Number.isSafeInteger(body.gap_s) || body.gap_s < 1 || body.gap_s > 86400) return null;
        ev.gap_s = body.gap_s;
    }
    return ev;
}

function hhmm(ms) {
    const d = new Date(ms);
    if (!Number.isFinite(d.getTime())) return null;
    return d.toISOString().slice(11, 16);
}
function atOfEvent(ev, stream) {
    if (ev.timestamp && Number.isFinite(Date.parse(ev.timestamp))) return Date.parse(ev.timestamp);
    const start = stream && stream.started_at ? Date.parse(String(stream.started_at).replace(' ', 'T') + (/[zZ]|[+-]\d\d:?\d\d$/.test(String(stream.started_at)) ? '' : 'Z')) : NaN;
    if (Number.isFinite(start) && ev.at != null) return start + Number(ev.at) * 1000;
    return null;
}
const fmtGap = (s) => {
    const n = Math.round(Number(s) || 0);
    if (n >= 60) { const m = Math.floor(n / 60), r = n % 60; return r ? `${m} min ${r} s` : `${m} min`; }
    return `${Math.max(0, n)} s`;
};

/** Plain-words summary from the stream's reconnects, recording parts, shapes and studio health events. */
function summarize(stream, { reconnects = [], shapes = [], events = [], parts = [] } = {}) {
    const streamId = stream && stream.id != null ? Number(stream.id) : null;
    const evs = (Array.isArray(events) ? events : []).filter((e) => e && KINDS.has(e.kind));
    // Keep the persisted stream clock (`at`, seconds since started_at) and raw duration. All clock comparisons and
    // interval overlap use integer milliseconds (persisted values carry tenths of a second); display values round only
    // when formatted below. A browser timestamp is only a fallback when no persisted `at` exists.
    const startMs = stream && stream.started_at
        ? Date.parse(String(stream.started_at).replace(' ', 'T') + (/[zZ]|[+-]\d\d:?\d\d$/.test(String(stream.started_at)) ? '' : 'Z'))
        : NaN;
    const msOf = (v) => { if (v == null || v === '') return null; const n = Number(v); return Number.isFinite(n) ? Math.round(n * 1000) : null; };
    const clientDrops = evs.filter((e) => e.kind === 'reconnect' && Number.isFinite(Number(e.gap_s)) && Number(e.gap_s) > 0).map((e) => {
        const persisted = msOf(e.at);
        const fromTimestamp = e.timestamp && Number.isFinite(Date.parse(e.timestamp)) && Number.isFinite(startMs)
            ? Math.round(Date.parse(e.timestamp) - startMs) : null;
        const reconnectId = e.reconnect_id != null ? String(e.reconnect_id) : (e.id != null ? String(e.id) : null);
        return {
            kind: 'reconnect', gap_s: Number(e.gap_s), gapMs: msOf(e.gap_s),
            ...(persisted != null ? { at: Number(e.at), atMs: persisted } : {}),
            clockMs: persisted != null ? persisted : fromTimestamp, reconnectId,
            network: NETWORKS.has(e.network) ? e.network : 'unknown', timestamp: e.timestamp,
        };
    });
    const serverDrops = (Array.isArray(reconnects) ? reconnects : [])
        .filter((r) => r && Number.isFinite(Number(r.gap_s)) && Number(r.gap_s) > 0)
        .map((r) => {
            const atMs = msOf(r.at);
            const reconnectId = r.reconnect_id != null ? String(r.reconnect_id) : (r.id != null ? String(r.id) : null);
            return { kind: 'reconnect', gap_s: Number(r.gap_s), gapMs: msOf(r.gap_s), at: r.at, atMs, clockMs: atMs, reconnectId, network: 'unknown', _server: true };
        });
    // Server signaling reconnects are the baseline (every drop and its measured gap). Browser
    // reconnect observations join the matching server drop to add the network label where reported;
    // they never replace the baseline. Without server rows (e.g. a client-only recording), the
    // browser observations are the drops. Matching uses the persisted stream clock (milliseconds) and
    // a toleranced raw gap; an observation without a usable clock never borrows an unrelated interval's reason.
    let drops;
    if (serverDrops.length) {
        drops = serverDrops;
        for (const c of clientDrops) {
            let best = null;
            let bestScore = Infinity;
            for (const d of drops) {
                if (!d._server || d._joined) continue;
                const gapDiff = Math.abs(d.gapMs - c.gapMs);
                const gapOk = gapDiff <= Math.max(2000, d.gapMs * 0.25);
                const timeDiff = d.clockMs != null && c.clockMs != null ? Math.abs(d.clockMs - c.clockMs) : null;
                const sharedId = d.reconnectId != null && c.reconnectId != null && d.reconnectId === c.reconnectId;
                if (!sharedId) {
                    if (timeDiff == null || timeDiff > 15000 || !gapOk) continue;
                    const overlap = d.clockMs != null && c.clockMs != null
                        && Math.min(d.clockMs, c.clockMs) > Math.max(d.clockMs - d.gapMs, c.clockMs - c.gapMs);
                    if (!overlap) continue;   // a disjoint interval never lends its reason, even nearby
                }
                const score = (timeDiff != null ? timeDiff / 1000 : 0) + gapDiff / 1000 * 0.1;
                if (score < bestScore) { best = d; bestScore = score; }
            }
            if (best) {
                best._joined = true;
                if (c.network !== 'unknown') best.network = c.network;
            }
        }
    } else {
        drops = clientDrops;
    }
    const dropCount = drops.length;
    const longest = drops.reduce((m, d) => Math.max(m, Number(d.gap_s) || 0), 0);
    const longestDisplay = Math.round(longest);
    const netCounts = {};
    for (const d of drops) {
        const n = NETWORKS.has(d.network) ? d.network : 'unknown';
        netCounts[n] = (netCounts[n] || 0) + 1;
    }
    const knownNets = Object.entries(netCounts).filter(([n]) => n !== 'unknown');
    // Interruptions between recording parts (a broadcast restarted/resumed as another part): count, total and longest.
    // Coverage uses the furthest end reached so far (overlapping parts are continuous). Causes come from a reconnect
    // overlapping the gap or a recorded reason we understand; an unproven gap stays `unknown`, never a guessed restart.
    const dropBackMs = (d) => (d.atMs != null ? d.atMs : (d.clockMs != null ? d.clockMs : null));
    const causeFromWhy = (why) => {
        if (!why) return 'unknown';
        const w = String(why).toLowerCase();
        if (/microphone|camera/.test(w)) return 'source';
        if (/re-produced video|new transport/.test(w)) return 'transport';
        if (/reconnect|network|wifi|wi-fi|mobile|signal/.test(w)) return 'network';
        if (/restart|crash|deploy/.test(w)) return 'restart';
        if (/\baway\b/.test(w)) return 'away';
        return 'unknown';
    };
    const partsAt = (Array.isArray(parts) ? parts : [])
        .map((p) => ({ atMs: msOf(p && p.at), endMs: msOf(p && p.end), why: cleanText(p && p.why, 140) }))
        .filter((p) => p.atMs != null)
        .sort((a, b) => a.atMs - b.atMs);
    const breaks = [];
    let coveredEndMs = null;
    for (const part of partsAt) {
        if (coveredEndMs == null) { coveredEndMs = part.endMs; continue; }
        if (part.atMs > coveredEndMs) {
            const gapMs = part.atMs - coveredEndMs;
            const gap_s = Math.round(gapMs / 100) / 10;
            if (gapMs > 0) {
                const whyCause = causeFromWhy(part.why);
                let cause = whyCause !== 'unknown' ? whyCause : null, network = 'unknown';
                // Gap attribution uses every evidence source independently: server reconnect rows and browser
                // observations, not only the deduplicated drop totals (an unrelated server drop would otherwise hide
                // a browser-reported reconnect spanning this gap). Integer milliseconds make endpoint touches exact.
                const hit = cause ? null : [...serverDrops, ...clientDrops].find((d) => {
                    const backMs = dropBackMs(d);
                    if (backMs == null) return false;
                    const leftMs = backMs - Math.max(0, d.gapMs || 0);
                    return leftMs < part.atMs && backMs > coveredEndMs;   // the reconnect interval must overlap the gap's interior
                });
                if (hit) {
                    cause = 'network';
                    if (NETWORKS.has(hit.network) && hit.network !== 'unknown') network = hit.network;
                }
                if (!cause) cause = 'unknown';
                breaks.push({ from_s: coveredEndMs / 1000, to_s: part.atMs / 1000, gap_s, cause, ...(part.why ? { why: part.why } : {}), ...(network !== 'unknown' ? { network } : {}) });
            }
            coveredEndMs = part.endMs;
        } else if (part.endMs != null) {
            coveredEndMs = Math.max(coveredEndMs, part.endMs);
        }
    }
    const causeCounts = { restart: 0, network: 0, away: 0, source: 0, transport: 0, unknown: 0 };
    for (const b of breaks) causeCounts[b.cause] = (causeCounts[b.cause] || 0) + 1;
    const breaksTotal = Math.round(breaks.reduce((n, b) => n + b.gap_s, 0) * 10) / 10;
    const breaksLongest = breaks.reduce((m, b) => Math.max(m, b.gap_s), 0);
    const lines = [];
    if (dropCount) {
        let text = `Dropped ${dropCount} ${dropCount === 1 ? 'time' : 'times'}`;
        if (knownNets.length === 1 && knownNets[0][1] === dropCount) {
            text += `, all on ${networkLabel(knownNets[0][0])}`;
        } else if (knownNets.length) {
            const [topNet, topN] = knownNets.sort((a, b) => b[1] - a[1])[0];
            text += `, ${topN} on ${networkLabel(topNet)}`;
        }
        if (longest > 0) text += ` · longest gap ${fmtGap(longest)}`;
        lines.push(text);
    }
    if (breaks.length) {
        let text = `Interrupted ${breaks.length} ${breaks.length === 1 ? 'time' : 'times'} between parts · total ${fmtGap(breaksTotal)} · longest ${fmtGap(breaksLongest)}`;
        const causeBits = [];
        if (causeCounts.network) causeBits.push(`${causeCounts.network} on network`);
        if (causeCounts.restart) causeBits.push(`${causeCounts.restart} on a recording restart`);
        if (causeCounts.source) causeBits.push(`${causeCounts.source} on a source change`);
        if (causeCounts.transport) causeBits.push(`${causeCounts.transport} on a new transport`);
        if (causeCounts.away) causeBits.push(`${causeCounts.away} while away`);
        if (causeCounts.unknown) causeBits.push(`${causeCounts.unknown} with an unknown cause`);
        if (causeBits.length) text += ` · ${causeBits.join(', ')}`;
        lines.push(text);
    }
    // Device / source / orientation switches, newest first then chronological for display? Keep chronological
    // and cap the lines so the summary stays short.
    const switches = [];
    for (const e of evs) {
        const ms = atOfEvent(e, stream);
        const time = ms != null ? hhmm(ms) : null;
        const suffix = time ? ` at ${time}` : '';
        if (e.kind === 'device' && e.device && DEVICES.has(e.device)) {
            const from = e.from_device && DEVICES.has(e.from_device) ? e.from_device : null;
            const line = from && from !== e.device
                ? `Switched ${deviceLabel(from)} → ${deviceLabel(e.device)}${suffix}`
                : `Switched to ${deviceLabel(e.device)}${suffix}`;
            switches.push({ order: ms == null ? 0 : ms, line });
        } else if (e.kind === 'source' && SOURCES.has(e.from_source) && SOURCES.has(e.to_source) && e.from_source !== e.to_source) {
            switches.push({ order: ms == null ? 0 : ms, line: `${sourceLabel(e.from_source)} → ${sourceLabel(e.to_source)}${suffix}` });
        } else if (e.kind === 'orientation' && ORIENTATIONS.has(e.orientation)) {
            switches.push({ order: ms == null ? 0 : ms, line: `Turned ${e.orientation}${suffix}` });
        }
    }
    // Client orientation events already cover turns; shapes fill in when the client reported none.
    if (!switches.some((x) => /^Turned /.test(x.line))) {
        let last = null;
        for (const sh of (Array.isArray(shapes) ? shapes : [])) {
            if (!sh || !sh.width || !sh.height) continue;
            const ori = Number(sh.width) > Number(sh.height) ? 'landscape' : 'portrait';
            if (last && ori !== last) {
                const ms = atMs(stream, sh.at);
                switches.push({ order: ms == null ? 0 : ms, line: `Turned ${ori}${ms != null ? ` at ${hhmm(ms)}` : ''}` });
            }
            last = ori;
        }
    }
    switches.sort((a, b) => a.order - b.order);
    for (const s of switches.slice(0, 3)) if (!lines.includes(s.line)) lines.push(s.line);
    const mobileDrops = netCounts.mobile || 0;
    const turns = switches.filter((s) => /^Turned /.test(s.line)).length;
    const switchCount = switches.filter((s) => /^Switched .*→/.test(s.line)).length;
    let tip = null;
    // Advice is phrased from what was observed, not as a counterfactual we cannot measure: we saw
    // which network the drops happened on, not that another network would have prevented them.
    if (mobileDrops >= 2) tip = `${mobileDrops} of ${dropCount} drops were on mobile data — try Wi-Fi or another connection if you can`;
    else if (turns >= 3) tip = `The picture turned ${turns} times — consider locking the orientation`;
    else if (switchCount >= 3) tip = `Switched devices or sources ${switchCount} times — consider fewer switches during a stream`;
    const hasData = dropCount > 0 || switches.length > 0 || breaks.length > 0;
    return {
        stream_id: streamId, has_data: hasData,
        drops: { count: dropCount, longest_gap_s: longestDisplay, networks: netCounts },
        interruptions: { count: breaks.length, total_s: breaksTotal, longest_s: breaksLongest, causes: causeCounts, breaks: breaks.slice(0, 20) },
        lines, tip,
    };
}
function atMs(stream, atSec) {
    if (!stream || !stream.started_at || atSec == null) return null;
    const t = Date.parse(String(stream.started_at).replace(' ', 'T') + (/[zZ]|[+-]\d\d:?\d\d$/.test(String(stream.started_at)) ? '' : 'Z'));
    return Number.isFinite(t) ? t + Number(atSec) * 1000 : null;
}

module.exports = { KINDS, DEVICES, ORIENTATIONS, SOURCES, NETWORKS, normalizeEvent, summarize };
