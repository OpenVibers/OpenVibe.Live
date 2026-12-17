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

/** Plain-words summary from the stream's reconnects, shapes and studio health events. */
function summarize(stream, { reconnects = [], shapes = [], events = [] } = {}) {
    const streamId = stream && stream.id != null ? Number(stream.id) : null;
    const evs = (Array.isArray(events) ? events : []).filter((e) => e && KINDS.has(e.kind));
    const clientDrops = evs.filter((e) => e.kind === 'reconnect');
    // Server signaling reconnects already know every drop and its gap; client reconnect events add the
    // network type where the browser reported it. Prefer client events when present, else server rows.
    const drops = clientDrops.length ? clientDrops : (Array.isArray(reconnects) ? reconnects : [])
        .filter((r) => r && Number.isFinite(Number(r.gap_s)))
        .map((r) => ({ kind: 'reconnect', gap_s: Math.max(1, Math.round(Number(r.gap_s))), at: r.at }));
    const dropCount = drops.length;
    const longest = drops.reduce((m, d) => Math.max(m, Number(d.gap_s) || 0), 0);
    const netCounts = {};
    for (const d of drops) {
        const n = NETWORKS.has(d.network) ? d.network : 'unknown';
        netCounts[n] = (netCounts[n] || 0) + 1;
    }
    const knownNets = Object.entries(netCounts).filter(([n]) => n !== 'unknown');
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
    let tip = null;
    if (mobileDrops >= 2) tip = `Wi-Fi would have avoided ${mobileDrops} drops`;
    else if (switches.filter((s) => /^Turned /.test(s.line)).length >= 3) tip = 'Lock the orientation to keep the picture steady';
    else if (switches.filter((s) => /^Switched .*→/.test(s.line)).length >= 3) tip = 'Switching devices or sources interrupted the stream';
    const hasData = dropCount > 0 || switches.length > 0;
    return { stream_id: streamId, has_data: hasData, drops: { count: dropCount, longest_gap_s: longest, networks: netCounts }, lines, tip };
}
function atMs(stream, atSec) {
    if (!stream || !stream.started_at || atSec == null) return null;
    const t = Date.parse(String(stream.started_at).replace(' ', 'T') + (/[zZ]|[+-]\d\d:?\d\d$/.test(String(stream.started_at)) ? '' : 'Z'));
    return Number.isFinite(t) ? t + Number(atSec) * 1000 : null;
}

module.exports = { KINDS, DEVICES, ORIENTATIONS, SOURCES, NETWORKS, normalizeEvent, summarize };
