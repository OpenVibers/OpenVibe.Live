'use strict';
/**
 * OpenVibe.Chat's typed service-token ingress (T3 J2): Live's only delivery path to Chat.
 *
 *   message(body)   POST /internal/chat/messages    chat.message.send       persist + broadcast a line (or a DM)
 *   event(body)     POST /internal/chat/events      chat.event.publish      a transient card, alert, sound, notice
 *   moderation(body) POST /internal/chat/moderation chat.moderation.write   deletes, IP reviews, relay hides, log, disconnect
 *   invalidate(body) POST /internal/chat/invalidate chat.cache.invalidate   a cache hint (user, user_data, decor, approvals, bans, channel)
 *   presence()      GET  /internal/chat/presence    chat.presence.read      the connection snapshot
 *   soundAsset(body) POST /internal/chat/sounds/asset chat.sounds.write     record where Live's asset sync put a channel sound
 *
 * Reads (Read Live's chat stats, queues and history from Chat — server/chat/chat-reads.js is the mode-aware
 * layer the callers use; these are the raw asks):
 *   readStats(body)   POST /internal/chat/stats                  chat.stats.read             counts, or top chatters
 *   readMessages(q)   GET  /internal/chat/messages               chat.messages.read          a page of messages
 *   readTimeline(q)   GET  /internal/chat/timeline               chat.analysis.read          time-bucketed message counts
 *   readFirstChat(q)  GET  /internal/chat/first-chat             chat.analysis.read          has this identity ever chatted here
 *   readFirstChats(q) GET  /internal/chat/first-chats            chat.analysis.read          first-time chatters in a window
 *   readModerationMessageScope(id) GET /internal/chat/moderation/message-scope chat.moderation.write stored delete authorization scope
 *   readPendingIp(q)  GET  /internal/chat/moderation/pending-ip  chat.moderation.queue.read  held IP-approval messages
 *   readRelayUsers(q) GET  /internal/chat/moderation/relay-users chat.moderation.queue.read  hidden relay users
 *   readRelayUser(id) GET  /internal/chat/moderation/relay-users/:id chat.moderation.queue.read one hidden relay user
 *   readTtsOverride(q) GET /internal/chat/moderation/tts-override chat.moderation.queue.read a voice override
 *   readArchiveRemovalRequests(q) GET /internal/chat/moderation/archive-removal-requests chat.moderation.queue.read the public archive removal review queue
 *   readSounds(q)     GET  /internal/chat/sounds                 chat.sounds.read            a channel's sound count, or its pending assets
 *   readSoundByCommand(q) GET /internal/chat/sounds/by-command   chat.sounds.read            the approved sound a !command plays
 *   readDmBlockState(q) GET /internal/chat/dm/block-state        chat.messages.read          has either user blocked the other (either direction)
 *
 * Auth: Live's Network service principal (client_credentials, audience openvibe.chat, server/net/network-principal.js).
 * Every POST carries one idempotency `key` made when the operation is created and reused on every retry, so Chat
 * applies it once (Chat answers the first result again; see OpenVibe.Chat docs/chat-ingress.md).
 *
 * Errors are logged and counted (`stats`), never thrown into the caller: every POST resolves to Chat's answer or
 * null. A 4xx is final (Chat refused the body; retrying cannot help). A 5xx, a timeout or Chat being unreachable
 * is retried with the same key on a back-off that outlasts Chat's five-minute delivery lease, then dropped. There
 * is deliberately no second path: it would deliver twice.
 * Retries live in memory only (a Live restart drops the ones still waiting). Off under LIVE_DRILL.
 */
const crypto = require('crypto');
const principal = require('../net/network-principal');

/** OpenVibe.Chat's loopback address (default 127.0.0.1:4400): the ingress, the reads and Chat's internal APIs.
 *  Set empty, there is no Chat to ask (the test preload does this): every call is dropped and logged once. */
const CHAT_URL = (process.env.OV_CHAT_INTERNAL_URL ?? 'http://127.0.0.1:4400').replace(/\/+$/, '');

const AUDIENCE = 'openvibe.chat';
const TIMEOUT_MS = 5000;
const RETRY_MS = [1000, 5000, 30000, 120000, 360000];
const MAX_WAITING = 2000;
const KEY_RE = /[^A-Za-z0-9:._-]/g;

const stats = { sent: 0, refused: 0, failed: 0, retried: 0, dropped: 0, byFamily: {}, lastError: null };
let waiting = 0;
let lastLog = null;
let retryMs = RETRY_MS;
let timeoutMs = TIMEOUT_MS;   // how long one call waits for Chat (a test whose Chat is in its own process may wait longer)

function drill() { try { return require('../drill').enabled; } catch { return false; } }
/** Whether Live can ask Chat at all: a Chat address, Live's service credentials, and not a restore drill. */
function available() { return !!CHAT_URL && principal.configured() && !drill(); }

function count(family, result) {
    const f = stats.byFamily[family] || (stats.byFamily[family] = { sent: 0, refused: 0, failed: 0, dropped: 0 });
    f[result]++;
    stats[result]++;
}

function note(message) {
    stats.lastError = message;
    if (message === lastLog) return;   // log once until it changes
    lastLog = message;
    console.warn(`[ChatIngress] ${message}`);
}

/** A stable idempotency key: `live:<family>:<natural id or a fresh uuid>`, safe for Chat's key pattern. */
function key(family, natural) {
    const tail = natural == null || natural === '' ? crypto.randomUUID() : String(natural);
    return `live:${family}:${tail}`.replace(KEY_RE, '_').slice(0, 160);
}

// prepare(body): the caller's last word on what this attempt sends, awaited after the service token and right before
// the request leaves (the first try, the 401 retry and each backoff retry); its answer is the body sent. One that throws
// sends nothing: the call rejects with err.withdrawn.
async function request(method, path, body, retried = false, prepare = null) {
    const auth = await principal.serviceHeaders(AUDIENCE);
    let sent = body;
    if (prepare) {
        try { sent = await prepare(body); } catch (e) { const err = new Error(`withdrawn before it was sent: ${e.message}`); err.withdrawn = true; throw err; }
    }
    const res = await fetch(`${CHAT_URL}${path}`, {
        method,
        headers: { Accept: 'application/json', ...(sent ? { 'Content-Type': 'application/json' } : {}), ...auth },
        body: sent ? JSON.stringify(sent) : undefined,
        signal: AbortSignal.timeout(timeoutMs),
    });
    if (res.status === 401 && !retried) { principal.invalidate(AUDIENCE); return await request(method, path, body, true, prepare); }
    let data = null;
    try { data = await res.json(); } catch { /* not JSON */ }
    return { status: res.status, data };
}

const sleep = (ms) => new Promise((resolve) => { const t = setTimeout(resolve, ms); if (t.unref) t.unref(); });

/**
 * POST one operation to /internal/chat/<family>, retrying 5xx/unreachable with the same key. Never rejects.
 * detailed=true returns { ok, status, data, terminal } so a caller can tell a final 4xx refusal from
 * a retryable transport/5xx failure instead of seeing only null.
 */
async function send(family, body, path = `/internal/chat/${family}`, detailed = false, maxAttempts = null, { prepare = null } = {}) {
    const result = (ok, status, data, extra = {}) => detailed
        ? { ok, status, data, terminal: Boolean(extra.terminal), reason: extra.reason || null }
        : (ok ? (data || { ok: true }) : null);
    const retryLimit = maxAttempts == null ? retryMs.length : Math.max(0, Number(maxAttempts) - 1);
    if (drill()) return result(false, 0, null, { reason: 'drill' });
    if (!principal.configured()) { count(family, 'dropped'); note(`${family}: not configured (OV_OAUTH_CLIENT_SECRET unset); dropped`); return result(false, 0, null, { reason: 'unconfigured' }); }
    if (!CHAT_URL) { count(family, 'dropped'); note(`${family}: no Chat address (OV_CHAT_INTERNAL_URL is empty); dropped`); return result(false, 0, null, { reason: 'no-url' }); }
    const payload = { ...body, key: body.key || key(family) };
    if (waiting >= MAX_WAITING) { count(family, 'dropped'); note(`${family}: ${waiting} operations already waiting for Chat; dropped`); return result(false, 0, null, { reason: 'busy' }); }
    waiting++;
    try {
        for (let attempt = 0; ; attempt++) {
            let status = 0;
            let data = null;
            let why;
            try {
                ({ status, data } = await request('POST', path, payload, false, prepare));
                why = `answered ${status}${data && data.error ? ` (${data.error})` : ''}`;
            } catch (err) {
                if (err && err.withdrawn) { count(family, 'dropped'); note(`${family} ${payload.key}: ${err.message}`); return result(false, 0, null, { terminal: true, reason: 'withdrawn' }); }
                why = err.message;
            }
            if (status >= 200 && status < 300) { count(family, 'sent'); lastLog = null; return result(true, status, data || { ok: true }); }
            if (status >= 400 && status < 500) {
                count(family, 'refused');
                note(`${family} ${payload.key}: Chat ${why}; not retried`);
                // 404 can be a transient Chat-side cache miss for a stream Live just created: retryable.
                return result(false, status, data, { terminal: ![404, 408, 425, 429].includes(status), reason: why });
            }
            if (attempt >= retryLimit) {
                count(family, 'failed');
                note(`${family} ${payload.key}: Chat ${why}; gave up after ${attempt + 1} attempts`);
                return result(false, status, data, { terminal: false, reason: why });
            }
            stats.retried++;
            note(`${family}: Chat ${why}; retrying with the same key`);
            await sleep(retryMs[attempt]);
        }
    } finally { waiting--; }
}

/** Chat's presence snapshot ({ total, streams, slow_mode, users, anons }), or null. */
async function presence() {
    if (!available()) return null;
    try {
        const { status, data } = await request('GET', '/internal/chat/presence');
        if (status === 200 && data) return data;
        note(`presence: Chat answered ${status}`);
    } catch (err) { note(`presence: ${err.message}`); }
    return null;
}

// ── Reads (Chat's internal read API; see the header) ─────────────────────────
// All of these degrade like presence(): Chat's answer, or null plus one logged warning. A caller
// that can only show the data answers with its own cached or empty value — never a 500.

/** Query string for a GET read; arrays become Chat's comma lists, booleans its 1/0 flags. */
function qs(params) {
    const u = new URLSearchParams();
    for (const [k, v] of Object.entries(params || {})) {
        if (v == null || v === '') continue;
        if (Array.isArray(v)) u.set(k, v.join(','));
        else if (typeof v === 'boolean') u.set(k, v ? '1' : '0');
        else u.set(k, String(v));
    }
    const s = u.toString();
    return s ? `?${s}` : '';
}

/** GET one Chat read; its JSON body or null. Ordinary failures are logged and answered null. */
async function read(name, path) {
    if (!available()) return null;
    try {
        const { status, data } = await request('GET', path);
        if (status === 200 && data && data.ok !== false) return data;
        note(`${name}: Chat answered ${status}${data && data.error ? ` (${data.error})` : ''}`);
    } catch (err) { note(`${name}: ${err.message}`); }
    return null;
}

/** POST /internal/chat/stats — message/chatter counts, or the top chatters of a room. */
async function readStats(body) {
    if (!available()) return null;
    try {
        const { status, data } = await request('POST', '/internal/chat/stats', body || {});
        if (status === 200 && data && data.ok !== false) return data;
        note(`stats: Chat answered ${status}${data && data.error ? ` (${data.error})` : ''}`);
    } catch (err) { note(`stats: ${err.message}`); }
    return null;
}

// Clip-title context uses Chat's public replay policy, not the moderation read API
// (whose rows omit filter/expiry status). No credentials go on this public read.
async function readClipReplay(streamId, fromMs, toMs) {
    if (!available() || !Number.isSafeInteger(streamId) || streamId <= 0 ||
        !Number.isFinite(fromMs) || !Number.isFinite(toMs) || !(toMs > fromMs) || toMs - fromMs > 60_000) return null;
    const utc = (ms) => new Date(ms).toISOString().slice(0, 19).replace('T', ' ');
    const from = utc(Math.floor(fromMs / 1000) * 1000);
    const to = utc(Math.ceil(toMs / 1000) * 1000);
    try {
        const res = await fetch(CHAT_URL + '/api/chat/' + streamId + '/replay' + qs({ from, to }), {
            headers: { Accept: 'application/json' }, redirect: 'error', signal: AbortSignal.timeout(TIMEOUT_MS),
        });
        if (!res.ok || !res.body) { await res.body?.cancel(); return null; }
        // A crowded second may contain far more rows than we need. Bound the entire
        // replay body; partial/oversized answers supply no context.
        const chunks = [];
        let bytes = 0;
        for await (const chunk of res.body) {
            bytes += chunk.byteLength;
            if (bytes > 256 * 1024) return null;
            chunks.push(chunk);
        }
        return JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch { return null; }
}

const readMessages = async (params) => await read('messages', `/internal/chat/messages${qs(params)}`);
const readViewerStyleMessages = async (params) => await read('viewer-style-messages', `/internal/chat/viewer-style/messages${qs(params)}`);
const readTimeline = async (params) => await read('timeline', `/internal/chat/timeline${qs(params)}`);
const readFirstChat = async (params) => await read('first-chat', `/internal/chat/first-chat${qs(params)}`);
const readFirstChats = async (params) => await read('first-chats', `/internal/chat/first-chats${qs(params)}`);
const readModerationMessageScope = async (id) => await read('moderation-message-scope', `/internal/chat/moderation/message-scope${qs({ id })}`);
const readPendingIp = async (params) => await read('pending-ip', `/internal/chat/moderation/pending-ip${qs(params)}`);
const readRelayUsers = async (params) => await read('relay-users', `/internal/chat/moderation/relay-users${qs(params)}`);
const readRelayUser = async (id) => await read('relay-user', `/internal/chat/moderation/relay-users/${Number(id)}`);
const readTtsOverride = async (params) => await read('tts-override', `/internal/chat/moderation/tts-override${qs(params)}`);
const readArchiveRemovalRequests = async (params) => await read('archive-removal-requests', `/internal/chat/moderation/archive-removal-requests${qs(params)}`);
// The admin voice editor (12-02): the person's voice now, every catalog voice and the bounds; and a preview clip.
const readTtsVoice = async (params) => await read('tts-voice', `/internal/chat/moderation/tts-voice${qs(params)}`);
async function previewTtsVoice(body) {
    if (!available()) return null;
    try {
        const { status, data } = await request('POST', '/internal/chat/moderation/tts-preview', body || {});
        if (status === 200 && data && data.ok !== false) return data;
        note(`tts-preview: Chat answered ${status}${data && data.error ? ` (${data.error})` : ''}`);
    } catch (err) { note(`tts-preview: ${err.message}`); }
    return null;
}
const readSounds = async (params) => await read('sounds', `/internal/chat/sounds${qs(params)}`);
const readDmBlockState = async (params) => await read('dm-block-state', `/internal/chat/dm/block-state${qs(params)}`);
/**
 * GET /internal/chat/sounds/by-command — the approved sound a !command plays. Chat answers its own 404 body
 * `{ ok: false, error: 'Sound not found' }` for a definitive "no such sound", surfaced as `{ sound: null }`; any
 * other 404 (an older Chat without the route, a proxy page) and every other failure answer null, so the caller
 * falls back to Live's table rather than silencing every !sound.
 */
async function readSoundByCommand(params) {
    if (!available()) return null;
    try {
        const { status, data } = await request('GET', `/internal/chat/sounds/by-command${qs(params)}`);
        if (status === 200 && data && data.ok !== false && data.sound) return data;
        if (status === 404 && data && data.ok === false && data.error === 'Sound not found') return { sound: null };
        note(`sound-by-command: Chat answered ${status}${data && data.error ? ` (${data.error})` : ''}`);
    } catch (err) { note(`sound-by-command: ${err.message}`); }
    return null;
}
/** How many listed watch parties a public agent stream has (S7). The answer is a count; Chat never names the people. */
async function partyCount(agentStreamId) {
    if (!available()) return null;
    try {
        const { status, data } = await request('GET', `/internal/chat/parties/count${qs({ agent_stream: agentStreamId })}`);
        if (status === 200 && data && data.ok !== false) return data;
        note(`party-count: Chat answered ${status}${data && data.error ? ` (${data.error})` : ''}`);
    } catch (err) { note(`party-count: ${err.message}`); }
    return null;
}

/** Record where Live's asset sync uploaded a channel sound (idempotent; Chat applies the same write once). */
async function soundAsset(body) {
    if (!available()) return null;
    try {
        // Chat's /sounds/asset takes exactly { id, media_url, media_asset_id } — no idempotency key.
        const { status, data } = await request('POST', '/internal/chat/sounds/asset', body);
        if (status === 200 && data && data.ok !== false) return data;
        note(`sounds-asset: Chat answered ${status}${data && data.error ? ` (${data.error})` : ''}`);
    } catch (err) { note(`sounds-asset: ${err.message}`); }
    return null;
}

/**
 * Make (or close) a Co-pilot room on Chat for an agent stream: Live owns the room's creation (Agent Streams S5).
 * Chat answers with the room; a failure is logged in Chat's keys and returns null (the stream still works).
 */
async function agentRoom(body) {
    return await send('agent-room', body, '/internal/chat/agent-room');
}

/** POST /internal/chat/moderation with the final status kept, so a console can tell a refusal (4xx) from an outage. */
async function moderationOutcome(body) {
    return await send('moderation', body, '/internal/chat/moderation', true);
}

module.exports = {
    CHAT_URL,
    available,
    AUDIENCE,
    key,
    stats,
    /** opts.prepare: see request(); the AI viewers re-check Chat's voice there before every attempt. */
    message: async (body, opts = {}) => await send('messages', body, '/internal/chat/messages', false, null, opts),
    /** { ok, status, data, terminal }: lets a caller tell Chat's acknowledged id from a final refusal or a retryable failure. */
    messageOutcome: async (body, opts = {}) => await send('messages', body, '/internal/chat/messages', true, null, opts),
    event: async (body) => await send('events', body),
    eventOutcome: async (body) => await send('events', body, '/internal/chat/events', true),
    /** One bounded attempt (no retry/backoff loop) for a durable queue that owns its own scheduling. */
    eventOutcomeOnce: async (body) => await send('events', body, '/internal/chat/events', true, 1),
    moderation: async (body) => await send('moderation', body),
    moderationOutcome,
    invalidate: async (body) => await send('invalidate', body),
    presence,
    readStats, readMessages, readClipReplay, readViewerStyleMessages, readTimeline, readFirstChat, readFirstChats, readModerationMessageScope, readPendingIp, readRelayUsers, readRelayUser, readTtsOverride, readArchiveRemovalRequests, readTtsVoice, previewTtsVoice,
    readSounds, readSoundByCommand, readDmBlockState, soundAsset, agentRoom, partyCount,
    _setRetryMs(ms) { retryMs = ms || RETRY_MS; },
    _setTimeoutMs(ms) { timeoutMs = ms || TIMEOUT_MS; },
};
