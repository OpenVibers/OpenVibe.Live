'use strict';
/**
 * The one seam Live's chat producers call (T3 J2; Live's own ChatServer is deleted).
 *
 * OpenVibe.Chat runs chat; its typed ingress (chat-client.js) persists, broadcasts, speaks and moderates in one
 * call per operation. This is the only path to Chat: the old ordered-calls bridge and its outbox are gone, Live
 * runs no chat server, and there is no mode switch (CHAT_AUTHORITY is retired, compatibility register C-01).
 * When Live cannot ask Chat (no service credentials or an empty OV_CHAT_INTERNAL_URL, as in development and
 * tests, or LIVE_DRILL), chat-client.js drops each call and logs it once. This module also carries the ChatServer surface Live's remaining modules still use.
 *
 * A Chat 4xx/5xx is logged and counted by chat-client.js and never thrown into the caller.
 *
 *   message(body)                  a chat line (Chat's /messages body) → Promise<real id | null>
 *   messageOutcome(body)           the same line → Promise<{ ok, status, id, terminal }> (an ack, a refusal or a failure)
 *   event(target, frame, opts)     a transient frame; target { kind: stream|channel|global|all|user | Chat's own kinds }
 *   moderate(action, fields)       Chat's /moderation actions → Promise<Chat's answer | null>
 *   logModeration(entry)           a moderation-log row (Chat's moderation_actions shape)
 *   disconnect({ userId, ip, streamId })
 *   invalidate(hint)               a cache hint ({ user, user_data, decor, approvals, bans, channel })
 *   after(value, fn)               fn(value) now for a plain value, after it resolves for a promise
 *
 * The pushes Live's modules used to make on the chat server keep their names here — broadcastToStream,
 * broadcastToChannelRoom, broadcastGlobal, broadcastAll, sendUserUpdate, disconnectUser — and go
 * to the same ingress. None pushes to one person: Chat's events ingress has no one-user target (a DM is a
 * message with `dm:{to_user_id}`, persisted and checked by Chat). A push Chat's ingress has no target for
 * (forwardToGlobal, forwardToStreamerRooms,
 * triggerChannelSound, synthesizeAndBroadcastTTS — Chat speaks a message's `tts` field and plays channel
 * sounds from its own settings) is dropped and logged once, exactly as the old RemoteChatServer did.
 *
 * Synchronous reads came from Chat's presence snapshot (GET /internal/chat/presence), polled every few
 * seconds by init()/close() (called from server/index.js at boot and drain): connection and viewer counts,
 * slow modes, a connected user's address. Live's own address/anon helpers live here too (Chat's
 * /internal/chat-effects/anon), along with Live's writes to data Chat caches (IP approvals, bans)
 * which send Chat a cache hint instead of waiting for its cache to expire.
 */
const db = require('../db/database');
const client = require('./chat-client');

function defined(o) {
    const out = {};
    for (const [k, v] of Object.entries(o || {})) if (v !== undefined) out[k] = v;
    return out;
}

// Chat's ingress takes these as positive integers; route params and bodies hand Live strings.
const INT_FIELDS = ['id', 'user_id', 'stream_id', 'channel_id', 'channel_user_id', 'reply_to_id', 'reviewed_by', 'actor_user_id', 'target_user_id', 'created_by', 'set_by'];
function ints(o) {
    for (const k of INT_FIELDS) if (typeof o[k] === 'string' && /^\d+$/.test(o[k])) o[k] = Number(o[k]);
    return o;
}

// owns_channel: true (the sender owns the outside room a log code was typed in; integrations/room-owner.js). Chat
// refuses a field it does not know ("Invalid fields"), so this field goes only while Chat takes it: a refusal sends the
// same line once more, with the same key, without the field, and the field rests ten minutes for that kind of call.
// It is never sent false, and no line is lost over it.
const OWNS_REST_MS = 10 * 60 * 1000;
const ownsRest = new Map();   // 'messages' | 'moderation' → resting until (ms)
function withoutOwns(body) { const { owns_channel: _, ...rest } = body; return rest; }
function refusedOwns(r) {
    const error = r && r.data && typeof r.data.error === 'string' ? r.data.error : '';
    return !!r && !r.ok && r.status === 400 && (error === 'Invalid fields' || /\bowns_channel\b/.test(error));
}
async function sendOwns(family, body, outcome, plain) {
    if (body.owns_channel !== true || typeof outcome !== 'function' || (ownsRest.get(family) || 0) > Date.now()) return await plain(withoutOwns(body));
    const r = await outcome(body);
    if (refusedOwns(r)) {
        ownsRest.set(family, Date.now() + OWNS_REST_MS);
        return await plain(withoutOwns(body));
    }
    return r && r.ok ? (r.data || { ok: true }) : null;
}

function messageBody(body) {
    const b = ints(defined(body));
    if (b.owns_channel !== true) delete b.owns_channel;
    else if (!b.key) b.key = client.key('messages');   // one key for the line, if it is sent again without the field
    if (b.key) b.key = client.key('messages', b.key);
    if (b.is_global != null) b.is_global = !!b.is_global;
    if (b.frame) b.frame = defined(b.frame);
    if (b.tts) b.tts = defined(b.tts);
    return b;
}

// opts.prepare(body) → the body each attempt sends, awaited right before it leaves (chat-client request()).
function message(body, opts = {}) {
    const o = opts.prepare ? { prepare: opts.prepare } : {};
    return sendOwns('messages', messageBody(body), client.messageOutcome && ((b) => client.messageOutcome(b, o)), (b) => client.message(b, o))
        .then((r) => (r && r.id != null ? Number(r.id) : null));
}

/** A chat line with Chat's whole answer: { ok, status, id, terminal } (id: the persisted message, only when Chat
 *  acknowledged it; terminal: a final refusal, never retried; 409 means the key already holds another line). */
async function messageOutcome(body, opts = {}) {
    const b = messageBody(body);
    const o = opts.prepare ? { prepare: opts.prepare } : {};
    const r = typeof client.messageOutcome === 'function'
        ? await client.messageOutcome(b, o)
        : await client.message(b, o).then((d) => (d ? { ok: true, status: 200, data: d } : { ok: false, status: 0, data: null, terminal: false }));
    const data = r && r.data && typeof r.data === 'object' ? r.data : null;
    const id = r && r.ok && data && data.ok !== false && data.id != null ? Number(data.id) : null;
    return { ok: id != null, status: Number(r && r.status) || 0, id, terminal: Boolean(r && !r.ok && r.terminal) };
}

// Pushes with no Chat ingress target: logged once per name, never synthesised.
const _dropped = new Set();
function dropped(name, why = 'has no Chat ingress target and was dropped') {
    if (_dropped.has(name)) return;
    _dropped.add(name);
    console.warn(`[Chat] ${name} ${why}`);
}

async function event(target, frame, { key, outcome = false, once = false } = {}) {
    const t = { kind: target.kind };
    if (target.id != null) t.id = Number(target.id);
    const body = { key: key ? client.key('events', key) : undefined, target: t, frame: defined(frame) };
    if (once && outcome && typeof client.eventOutcomeOnce === 'function') return await client.eventOutcomeOnce(body);
    if (outcome && typeof client.eventOutcome === 'function') return await client.eventOutcome(body);
    return await client.event(body);
}

// The optional native id can arrive before Chat understands it. Give it its own
// compatibility rest, without changing the existing owns_channel handling.
let relayIdRest = 0;
function withoutRelayId(body) { const { platform_message_id: _, ...rest } = body; return rest; }
async function relayIdOutcome(body) {
    const b = relayIdRest > Date.now() ? withoutRelayId(body) : body;
    const r = await client.moderationOutcome(b);
    const error = r && r.data && typeof r.data.error === 'string' ? r.data.error : '';
    if ('platform_message_id' in b && r && !r.ok && r.status === 400 && (error === 'Invalid fields' || /\bplatform_message_id\b/.test(error))) {
        relayIdRest = Date.now() + OWNS_REST_MS;
        return await client.moderationOutcome(withoutRelayId(b));
    }
    return r;
}
async function relayIdPlain(body) {
    if (typeof client.moderationOutcome !== 'function') return await client.moderation(withoutRelayId(body));
    const r = await relayIdOutcome(body);
    return r && r.ok ? (r.data || { ok: true }) : null;
}

async function moderate(action, fields, { key } = {}) {
    const b = ints({ ...defined(fields), action, key: key ? client.key('moderation', key) : undefined });
    if (action === 'relay-log' && typeof b.platform_message_id === 'string') {
        if (!b.key) b.key = client.key('moderation');
        return await sendOwns('moderation', b, client.moderationOutcome && relayIdOutcome, relayIdPlain);
    }
    if (b.owns_channel !== true) return await client.moderation(withoutOwns(b));
    if (!b.key) b.key = client.key('moderation');
    return await sendOwns('moderation', b, client.moderationOutcome, client.moderation);
}

const LOG_FIELDS = ['scope_type', 'scope_id', 'actor_user_id', 'target_user_id', 'action_type', 'details'];
// Chat owns the moderation log (its moderation_actions; Live keeps no copy), so this always goes
// through Chat's ingress — in every mode, like every other moderation write.
async function logModeration(entry) {
    const fields = {};
    for (const k of LOG_FIELDS) if (entry[k] != null) fields[k] = entry[k];
    if (typeof fields.scope_id === 'string' && fields.scope_type !== 'room' && /^\d+$/.test(fields.scope_id)) fields.scope_id = Number(fields.scope_id);
    return await moderate('log', fields);
}

async function disconnect({ userId, ip, streamId } = {}) {
    return await moderate('disconnect', { user_id: userId || undefined, ip: ip || undefined, stream_id: streamId || undefined });
}
const disconnectUser = disconnect;

async function invalidate(hint) {
    return await client.invalidate(defined(hint));
}

function after(value, fn) {
    return value && typeof value.then === 'function' ? value.then(fn) : fn(value);
}

// ── The pushes modules still make on the chat server (names kept from ChatServer) ─────────────
async function broadcastToStream(streamId, frame) { return await event({ kind: 'stream', id: streamId }, frame); }
async function broadcastToChannelRoom(channelUserId, streamId, frame) { return await event({ kind: 'channel', id: channelUserId }, frame); }
async function broadcastGlobal(frame) { return await event({ kind: 'global' }, frame); }
async function broadcastAll(frame) { return await event({ kind: 'all' }, frame); }
async function sendUserUpdate(userId, u) {
    const id = Number(userId) || undefined;
    const userData = u ? { id, username: u.username, display_name: u.display_name || null, role: u.role || null, avatar_url: u.avatar_url || null, profile_color: u.profile_color || null } : undefined;
    return await invalidate({ user: id, user_data: userData });
}
// No ingress target — the old ChatServer forwarded these to Live's own other rooms/slots; Chat fans a
// channel event out to the channel's rooms itself, and speaks/sounds from the message's own fields.
function forwardToGlobal() { dropped('forwardToGlobal'); }
function forwardToStreamerRooms() { dropped('forwardToStreamerRooms'); }
function triggerChannelSound() { dropped('triggerChannelSound'); }
function synthesizeAndBroadcastTTS() { dropped('synthesizeAndBroadcastTTS'); return Promise.resolve(); }

// ── Presence: Chat's snapshot, polled (the synchronous reads health, diagnostics and moderation use) ──
const OBSERVED_DB = {
    approveIp: (a) => ({ approvals: Number(a[0]) || undefined }),
    revokeIpApproval: (a) => ({ approvals: Number(a[0]) || undefined }),
    forgiveBan: () => ({ bans: true }),
};
const PRESENCE_MS = 3000;
const slowModeByStream = new Map();
let _presence = { total: 0, streams: {}, slow_mode: {}, users: [], anons: [], at: null };
let _presenceSeenAt = 0;   // Live's clock when the snapshot above arrived (0: never)
let _presenceTimer = null;
let _dbObserved = false;

// Live-owned data Chat caches, written by Live's own routes (IP approvals, bans): after the write Chat is
// told to reload it instead of waiting for its cache to expire.
function _observeDb() {
    for (const [fn, hint] of Object.entries(OBSERVED_DB)) {
        const orig = db[fn];
        if (typeof orig !== 'function' || orig._chatObserved) continue;
        const observed = async (...args) => {
            const result = await orig(...args);
            try { await invalidate(hint(args)); } catch { /* non-critical */ }
            return result;
        };
        observed._chatObserved = true;
        db[fn] = observed;
    }
}

async function _pollPresence() {
    try {
        const p = await client.presence();
        if (!p) return;
        _presence = p;
        _presenceSeenAt = Date.now();
        slowModeByStream.clear();
        for (const [k, v] of Object.entries(p.slow_mode || {})) slowModeByStream.set(Number(k), Number(v) || 0);
    } catch { /* keep the last snapshot */ }
}

/** Start the presence poll (and the cache-hint observers). Called once at startup; off when Live cannot ask Chat
 *  (LIVE_DRILL included). */
async function init() {
    if (!client.available()) return null;
    if (!_dbObserved) { _dbObserved = true; _observeDb(); }
    if (_presenceTimer) return null;
    _pollPresence().catch((e) => console.warn('[Chat] presence:', e.message));
    _presenceTimer = setInterval(() => _pollPresence().catch((e) => console.warn('[Chat] presence:', e.message)), PRESENCE_MS);
    if (_presenceTimer.unref) _presenceTimer.unref();
    console.log('[Chat] chat runs in OpenVibe.Chat; Live delivers through its ingress');
    return null;
}

function close() {
    if (_presenceTimer) clearInterval(_presenceTimer);
    _presenceTimer = null;
}

function getTotalConnections() { return Number(_presence.total) || 0; }
function getStreamViewerCount(streamId) { return Number((_presence.streams || {})[streamId]) || 0; }
function getConnectedUserIp(userId) {
    const hit = (_presence.users || []).find((u) => u.user_id === userId);
    return hit ? hit.ip : null;
}
// Chat's guest label (plan 139, CHAT_GUEST_LABELS): the name people see of a guest in one room for one UTC day, like
// Guest-7Q4KM. It is not the anon id and links nothing across rooms; Chat's presence snapshot carries it beside the
// anon id, so a moderator who only sees the label can still act on that guest.
const GUEST_LABEL = /^Guest-[0-9A-HJKMNP-TV-Z]{5}$/i;
const isGuestLabel = (name) => typeof name === 'string' && GUEST_LABEL.test(name);

// A label is only good while the snapshot that carries it is: a failed poll keeps the last snapshot (the counts and
// slow modes may lag), but a label from it may name a guest who has left, or yesterday's guest. So a label is read from
// a snapshot at most LABEL_FRESH_MS old, taken on today's UTC day (labels change at UTC midnight).
const LABEL_FRESH_MS = 5 * PRESENCE_MS;
const _utcDay = (ms) => new Date(ms).toISOString().slice(0, 10);
function _labelSnapshotFresh() {
    const now = Date.now();
    if (!_presenceSeenAt || now - _presenceSeenAt > LABEL_FRESH_MS) return false;
    const taken = Date.parse(_presence.at || '');
    return _utcDay(Number.isFinite(taken) ? taken : _presenceSeenAt) === _utcDay(now);
}

/** The guest a label names in one room now: { guest } or { reason } — 'stale' (no fresh snapshot of today), 'absent'
 *  (no one holds it there) or 'ambiguous' (two different guests hold it there: a five-letter label can repeat, and
 *  picking one would act on the wrong guest). One guest's several sockets are one guest. */
function findGuestByLabel(label, streamId) {
    if (!isGuestLabel(label) || streamId == null) return { reason: 'absent' };
    if (!_labelSnapshotFresh()) return { reason: 'stale' };
    const name = label.toUpperCase();
    const hits = (_presence.anons || []).filter((a) => typeof a.label === 'string' && a.label.toUpperCase() === name
        && (a.stream_id ?? null) === streamId);
    if (!hits.length) return { reason: 'absent' };
    if (new Set(hits.map((a) => a.anon_id)).size > 1) return { reason: 'ambiguous' };
    const hit = hits[0];
    return { guest: { anonId: hit.anon_id, ip: hit.ip, streamId: hit.stream_id || null, user: null } };
}

function findClientByAnonId(anonId, streamId) {
    // The socket's stream must equal streamId; with no streamId given (a moderator looking an anon up by id alone),
    // any of that anon's sockets answers. A label names a guest in one room only, so it needs the room: without one,
    // from a stale snapshot, or when two guests there hold it, it finds no one (findGuestByLabel says which).
    if (isGuestLabel(anonId)) return streamId === undefined ? null : (findGuestByLabel(anonId, streamId).guest || null);
    const hit = (_presence.anons || []).find((a) => a.anon_id === anonId && (streamId === undefined || (a.stream_id ?? null) === streamId));
    return hit ? { anonId: hit.anon_id, ip: hit.ip, streamId: hit.stream_id || null, user: null } : null;
}

// ── Live's own address / anon helpers (Chat's /internal/chat-effects/anon) ──
const _openvibeToolsUrl = process.env.OV_NETWORK_INTERNAL_URL || 'http://127.0.0.1:3100';
const anonMap = new Map();          // IP → number
const pendingResolves = new Map();  // IP → pending resolve promise (dedup concurrent)
let nextAnonId = 1;
let _anonDbLoaded = false;

function normalizeIp(ip) {
    let normalized = String(ip || 'unknown').trim();
    if (!normalized) normalized = 'unknown';
    if (normalized === '::1') return '127.0.0.1';
    if (normalized.startsWith('::ffff:')) return normalized.slice(7);
    return normalized;
}

/**
 * Extract the real client IP from Express/WS request.
 * Prefers CF-Connecting-IP (set by Cloudflare, unforgeable through proxy),
 * then X-Forwarded-For first entry, then socket remote address.
 */
function getClientIp(req) {
    const raw = req.headers?.['cf-connecting-ip']
        || req.headers?.['x-forwarded-for']?.split(',')[0]?.trim()
        || req.socket?.remoteAddress
        || req.connection?.remoteAddress
        || 'unknown';
    return normalizeIp(raw);
}

/** Warm the in-memory anonMap from DB on first use, so anon numbers survive server restarts. */
async function _loadAnonMappings() {
    if (_anonDbLoaded) return;
    _anonDbLoaded = true;
    try {
        const { maxNum, mappings } = await db.loadAnonMappings();
        for (const [ip, num] of mappings) anonMap.set(ip, num);
        nextAnonId = maxNum + 1;
        if (mappings.size > 0) {
            console.log(`[Chat] Loaded ${mappings.size} persistent anon mappings (next: anon${nextAnonId})`);
        }
    } catch (e) {
        console.warn('[Chat] Failed to load anon mappings from DB:', e.message);
    }
}

/** Resolve anon number from openvibe.network unified API. Returns a Promise<number>; falls back to local DB. */
async function _resolveUnifiedAnonNum(ip) {
    if (anonMap.has(ip)) return anonMap.get(ip);
    if (pendingResolves.has(ip)) return pendingResolves.get(ip);

    const promise = (async () => {
        try {
            const auth = await require('../net/network-principal').headersFor('/internal/resolve-anon');
            const res = await fetch(`${_openvibeToolsUrl}/internal/resolve-anon`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', ...auth },
                body: JSON.stringify({ ip }),
            });
            if (res.ok) {
                const data = await res.json();
                const num = data.anon_number;
                anonMap.set(ip, num);
                if (num >= nextAnonId) nextAnonId = num + 1;
                try { await db.getOrCreateAnonNum(ip); } catch { /* ok */ }   // warmup cache
                return num;
            }
            throw new Error(`HTTP ${res.status}`);
        } catch (e) {
            console.warn(`[Chat] Unified anon resolve failed for ${ip}, falling back to local:`, e.message);
            try {
                const num = await db.getOrCreateAnonNum(ip);
                anonMap.set(ip, num);
                if (num >= nextAnonId) nextAnonId = num + 1;
                return num;
            } catch {
                const num = nextAnonId++;
                anonMap.set(ip, num);
                return num;
            }
        } finally {
            pendingResolves.delete(ip);
        }
    })();

    pendingResolves.set(ip, promise);
    return promise;
}

async function getAnonIdForIp(ip) {
    await _loadAnonMappings();
    const anonKey = normalizeIp(ip);
    if (anonMap.has(anonKey)) return `anon${anonMap.get(anonKey)}`;
    // Synchronous fallback for immediate use — kick off the unified resolve in the background.
    _resolveUnifiedAnonNum(anonKey).catch(() => {});
    try {
        const num = await db.getOrCreateAnonNum(anonKey);
        anonMap.set(anonKey, num);
        if (num >= nextAnonId) nextAnonId = num + 1;
        return `anon${num}`;
    } catch {
        const num = nextAnonId++;
        anonMap.set(anonKey, num);
        return `anon${num}`;
    }
}

async function getAnonIdForConnection(ip, streamId = null) {
    const key = normalizeIp(ip);
    const hit = (_presence.anons || []).find((a) => a.ip === key && (streamId == null || (a.stream_id || null) === streamId));
    return hit ? hit.anon_id : await getAnonIdForIp(key);
}

/** The anon number for an address (Network's unified resolve, else Live's table) — for Chat. */
async function resolveAnon(ip) {
    const key = normalizeIp(ip);
    const num = await _resolveUnifiedAnonNum(key);
    return { anon_number: num, first_seen: await db.getAnonFirstSeen(key) };
}

module.exports = { message, messageOutcome, event, moderate, logModeration, disconnect, disconnectUser, invalidate, after, client,
    broadcastToStream, broadcastToChannelRoom, broadcastGlobal, broadcastAll, sendUserUpdate,
    forwardToGlobal, forwardToStreamerRooms, triggerChannelSound, synthesizeAndBroadcastTTS,
    init, close, slowModeByStream, getTotalConnections, getStreamViewerCount, getConnectedUserIp, findClientByAnonId, findGuestByLabel, isGuestLabel,
    pollPresence: _pollPresence, _ownsRest: ownsRest,
    normalizeIp, getClientIp, getAnonIdForIp, getAnonIdForConnection, resolveAnon,
};
