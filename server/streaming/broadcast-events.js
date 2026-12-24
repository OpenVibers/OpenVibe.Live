'use strict';
/**
 * Broadcast timeline events on Live's side (Task AA): validation of what the broadcaster's studio
 * reports and the one-card-a-minute-per-kind limit enforced again at the server (per stream).
 * The event is forwarded to OpenVibe.Chat's timeline ingress (chat_timeline_events, scope 'stream').
 */
const KINDS = new Set(['device', 'orientation', 'source', 'reconnect']);
const DEVICES = new Set(['desktop', 'phone', 'tablet']);
/** The logical broadcast id: the durable streams.broadcast_id chain across resumed parts, else the stream row.
 *  A reusable slot carries many shows, so keying by the slot would let a new show inherit the last show's device
 *  and report a false switch; a resumed part joins its predecessor's broadcast instead of starting a false baseline. */
function broadcastKey(stream) {
    const positive = (v) => { const n = Number(v); return Number.isSafeInteger(n) && n > 0 ? n : null; };
    const id = positive(stream && stream.broadcast_id) ?? positive(stream && stream.id);
    return id == null ? null : `s:${id}`;
}
/** The durable chain key to stamp on a forwarded event (Chat attaches replay to the broadcast), else null. */
function chainIdOf(stream) {
    const id = stream && Number(stream.broadcast_id);
    return Number.isSafeInteger(id) && id > 0 ? id : null;
}
/**
 * The switch for stamping that key: off unless LIVE_CHAT_EVENT_CHAIN=1. Chat refuses any frame field
 * outside its list, so a stamped frame is dropped ("Invalid stream event") until Chat accepts
 * broadcast_id (OpenVibe.Chat #955) and is deployed. Read per call so turning it on needs no code change.
 */
function chainStampOn(env = process.env) { return env.LIVE_CHAT_EVENT_CHAIN === '1'; }
/** The `stream-event` frame forwarded to Chat; carries broadcast_id only when the switch is on and the key is resolved. */
function chatFrame(stream, event, env = process.env) {
    const frame = { type: 'stream-event', ...event };
    delete frame.broadcast_id;
    const chainId = chainStampOn(env) ? chainIdOf(stream) : null;
    if (chainId) frame.broadcast_id = chainId;
    return frame;
}
const ORIENTATIONS = new Set(['portrait', 'landscape']);
const SOURCES = new Set(['camera', 'screen', 'audio', 'app']);
const FIELDS = ['kind', 'name', 'device', 'from_device', 'to_device', 'orientation', 'from_source', 'to_source', 'gap_s', 'timestamp'];
const LIMIT_MS = 60000;
const last = new Map();

const cleanText = (v, max = 80) => {
    if (typeof v !== 'string') return null;
    const s = v.replace(/[\u0000-\u001f\u007f<>]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
    return s || null;
};

/** Validate and normalize a studio event body; null when invalid. */
function normalize(body) {
    if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
    if (Object.keys(body).some((k) => !FIELDS.includes(k))) return null;
    if (!KINDS.has(body.kind)) return null;
    const ev = { kind: body.kind };
    if (body.name != null) { const n = cleanText(body.name); if (!n) return null; ev.name = n; }
    if (body.timestamp != null) {
        if (typeof body.timestamp !== 'string' || !Number.isFinite(Date.parse(body.timestamp))) return null;
        ev.timestamp = new Date(body.timestamp).toISOString();
    } else ev.timestamp = new Date().toISOString();
    const pick = (k, set) => {
        if (body[k] == null) return null;
        if (typeof body[k] !== 'string' || body[k].length > 24 || !set.has(body[k])) return undefined;
        return body[k];
    };
    if (body.kind === 'device') {
        const device = pick('device', DEVICES);
        if (!device) return null;
        ev.device = device;
        const from = pick('from_device', DEVICES);
        if (from === undefined) return null;
        if (from) ev.from_device = from;
        const ori = pick('orientation', ORIENTATIONS);
        if (ori === undefined) return null;
        if (ori) ev.orientation = ori;
        if (body.to_device != null) return null;
    } else if (body.kind === 'orientation') {
        const ori = pick('orientation', ORIENTATIONS);
        if (!ori) return null;
        ev.orientation = ori;
        if (body.device != null || body.from_device != null || body.to_device != null) return null;
    } else if (body.kind === 'source') {
        const from = pick('from_source', SOURCES);
        const to = pick('to_source', SOURCES);
        if (!from || !to || from === to) return null;
        ev.from_source = from;
        ev.to_source = to;
        if (body.device != null || body.from_device != null || body.to_device != null || body.orientation != null) return null;
    } else {
        if (!Number.isSafeInteger(body.gap_s) || body.gap_s < 1 || body.gap_s > 86400) return null;
        ev.gap_s = body.gap_s;
        if (body.device != null || body.from_device != null || body.to_device != null || body.orientation != null || body.from_source != null || body.to_source != null) return null;
    }
    return ev;
}

/** True when an event of this kind may be sent for this broadcast now (one a minute per kind). */
function allow(streamId, kind, now = Date.now()) {
    const scope = typeof streamId === 'string' && streamId.startsWith('s:') ? streamId : String(Number(streamId));
    const key = `${scope}:${kind}`;
    const prev = last.get(key);
    if (prev != null && now - prev < LIMIT_MS) return false;
    last.set(key, now);
    if (last.size > 20000) {
        for (const [k, at] of last) if (now - at >= LIMIT_MS) last.delete(k);
        while (last.size > 20000) last.delete(last.keys().next().value);
    }
    return true;
}
function _reset() { last.clear(); }

module.exports = { KINDS, DEVICES, ORIENTATIONS, SOURCES, FIELDS, LIMIT_MS, broadcastKey, chainIdOf, chainStampOn, chatFrame, normalize, allow, _reset };
