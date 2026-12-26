/**
 * powerchat-platform.js — PLATFORM direction (OpenVibe.Live sends data INTO PowerChat).
 *
 * When a streamer has connected PowerChat with the relevant scopes, OpenVibe.Live acts
 * like a streaming platform feeding PowerChat's unified overlays:
 *   - chat:write          → real OpenVibe.Live chat merges into the unified chat overlay
 *   - viewcount:write     → OpenVibe.Live's viewer count shows as its own branded chip
 *   - follows:write       → new follows fire PowerChat follow alerts + follow goals
 *   - subscriptions:write → paid channel subs fire sub alerts + credit goals/subathon
 *   - currency:write      → channel-point redemptions fire PowerChat alerts + leaderboards
 *   - tips:write          → on-site Vibes donations fire PowerChat tip alerts + credit
 *                           tip goals/totals (Vibes are bit-style: 100 = $1, so the
 *                           declared currency carries unitsPerUsd=100); with
 *                           LIVE_POWERCHAT_TIPS=1 (off by default) so do tips OpenVibe.Tips
 *                           settled (server/tips/tips-events.js), id tips:<interaction id>
 *
 * Everything is best-effort and scope-gated: a missing scope / sandbox restriction just
 * makes the call a no-op (PowerChat also checks scopes live and 403s, which we surface
 * on the connection's last_error so the dashboard can prompt a reconnect).
 */
'use strict';
const crypto = require('crypto');
const db = require('../db/database');
const oauth = require('./powerchat-oauth');
const config = require('../config');

// Virtual-currency keys the app declares in the PowerChat dashboard.
// - openvibe_points: points-only (no USD rate) — channel-point redemptions.
// - openvibe_vibes:  monetary — MUST be declared with unitsPerUsd=100 (Vibes are
//   bit-style, 100 Vibes = $1) or POST /tips 400s with "no USD rate".
const CURRENCY_KEY = 'openvibe_points';
const TIP_CURRENCY_KEY = 'openvibe_vibes';

// Every scope this module sends (or reads back) under. A grant only carries the scopes the site
// REQUESTS (powerchat_scopes, seeded in migrations/0002_live.sql, fallback in powerchat-oauth.js),
// so a request list without one of these turns that feature off for every streamer, silently.
const PLATFORM_SCOPES = Object.freeze(['chat:write', 'chat:read', 'viewcount:write', 'follows:write',
    'subscriptions:write', 'currency:write', 'tips:write', 'alerts:trigger']);
/** The platform scopes a request list (string or array) leaves out. */
function siteScopeGap(requested) {
    const have = new Set(Array.isArray(requested) ? requested.map(String) : String(requested || '').split(/[\s,]+/));
    return PLATFORM_SCOPES.filter((s) => !have.has(s));
}

// PowerChat's POST /chat requires a messageId and dedupes on it. A stored OpenVibe chat line
// keeps ONE id for its life ("ov-<chat message id>"), so a repeated delivery of the same line is
// one overlay message and the /chat/history read-back matches what was sent. No stored id →
// undefined, and forwardChat falls back to a one-shot UUID.
function chatMessageId(id) {
    if (id == null) return undefined;
    const v = String(id).trim();
    return v && v !== '0' ? `ov-${v}` : undefined;
}

// PowerChat's /chat avatarUrl only renders when it's a full absolute http(s) URL — relative
// paths, data:/blob:, or bare values are silently treated as "no avatar" (an initial-letter
// placeholder shows instead). OpenVibe.Live stores avatars as site-relative paths
// (e.g. /data/avatars/..), so we resolve them against the public base URL and
// prefer https so the avatar actually displays on the overlay.
function _absoluteAvatarUrl(raw) {
    if (!raw || typeof raw !== 'string') return null;
    const url = raw.trim();
    if (!url) return null;
    if (/^https:\/\//i.test(url)) return url;                 // already displayable
    if (/^http:\/\//i.test(url)) {                            // absolute but http
        try {
            const u = new URL(url);
            const baseHost = new URL(config.baseUrl).host;
            if (u.host === baseHost) { u.protocol = 'https:'; return u.toString(); } // upgrade our own host
        } catch { /* fall through */ }
        return url;                                           // foreign http — best effort
    }
    if (url.startsWith('/')) {                                // site-relative → absolutise
        const base = String(config.baseUrl || '').replace(/\/+$/, '');
        if (!base) return null;
        return (base + url).replace(/^http:\/\//i, 'https://'); // public base is https in prod
    }
    return null;                                              // data:/blob:/bare — not displayable
}

// Only a real OAuth app connection (has tokens) with the needed scope may push.
async function _connFor(userId, scopeNeeded) {
    try {
        if (!(await oauth.getConfig()).enabled) return null;
        const conn = await db.getPowerchatConnection(userId);
        if (!conn || !conn.access_token || !conn.refresh_token) return null;
        if (scopeNeeded && conn.scope && !String(conn.scope).split(/\s+/).includes(scopeNeeded)) {
            // The grant was minted without this scope (classic "registered but not
            // requested"). Surface it once so the dashboard can prompt a reconnect —
            // silently skipping here is exactly how "0 viewers on the overlay" happens.
            // A scope the site never requests can't be on any grant: say so, not "reconnect".
            let siteAsks = true;
            try { siteAsks = !siteScopeGap((await oauth.getConfig()).scopes).includes(scopeNeeded); } catch { /* */ }
            await _noteScopeGap(userId, scopeNeeded, siteAsks);
            return null;
        }
        return conn;
    } catch { return null; }
}

// Record a missing-scope condition on the connection at most once per hour per scope,
// so /status can say "reconnect to grant X" instead of the relay failing invisibly.
const _scopeGapNoted = new Map(); // `${userId}:${scope}` → notedAt
async function _noteScopeGap(userId, scope, siteAsks = true) {
    const key = `${userId}:${scope}`;
    const now = Date.now();
    if ((_scopeGapNoted.get(key) || 0) > now - 3600000) return;
    _scopeGapNoted.set(key, now);
    if (!siteAsks) {
        console.warn(`[PowerChat] user ${userId}'s grant is missing scope ${scope}, which the site's powerchat_scopes never requests — a site admin must add it`);
        try { await db.setPowerchatConnectionError(userId, `This site doesn't request the "${scope}" permission from PowerChat, so that part of your overlay stays off until a site admin adds it`); } catch { /* */ }
        return;
    }
    console.warn(`[PowerChat] user ${userId}'s grant is missing scope ${scope} — reconnect (re-consent) required for that feature`);
    try { await db.setPowerchatConnectionError(userId, `Reconnect needed: your PowerChat grant is missing the "${scope}" permission`); } catch { /* */ }
}

// A 403 from PowerChat means the scope was granted but later disabled/shrunk by the
// streamer (or sandbox restriction). Same remedy: surface it, rate-limited.
async function _noteApiError(userId, scope, err) {
    if (err && err.status === 403) await _noteScopeGap(userId, `${scope} (disabled on PowerChat)`);
}

// Undeclared-currency warnings, once per 10 min per key — the earn flusher would
// otherwise print one line per buffered viewer per flush.
const _undeclaredWarned = new Map();
function _warnUndeclared(key, message) {
    const now = Date.now();
    if ((_undeclaredWarned.get(key) || 0) > now - 600000) return;
    _undeclaredWarned.set(key, now);
    console.warn(`[PowerChat] ${message}`);
}

// ── Relay routing preferences ────────────────────────────────
// Streamers choose, per stream slot and per restream destination, which chat is
// merged into their PowerChat overlay (Broadcast page → slot settings / destination
// editor). Everything defaults to ON; a missing row/column means "relay".
// Slot switch: covers the slot's native chat, its RobotStreamer mirror and every
// restream-destination relay attached to it. `streamId` may be null (offline channel
// chat) → allowed.
async function slotRelayEnabled(streamId) {
    if (!streamId) return true;
    try {
        const stream = await db.getStreamById(streamId);
        if (!stream || !stream.managed_stream_id) return true;
        const ms = await db.get('SELECT slot_powerchat_relay FROM managed_streams WHERE id = ?', [stream.managed_stream_id]);
        return !ms || ms.slot_powerchat_relay !== 0;
    } catch { return true; }
}
// Channel-scoped relay check for chat: PowerChat's unified chat is per STREAMER, not
// per stream slot, and viewers can be pinned to a long-expired stream id (a popout
// opened during an earlier session keeps chatting in the same channel). A stale id
// must not decide the relay — when the referenced stream isn't the live one, fall
// back to the channel's CURRENT live stream's slot setting (or allow when offline).
async function channelRelayEnabled(channelUserId, streamId) {
    try {
        let s = streamId ? await db.getStreamById(streamId) : null;
        if (!s || !s.is_live) {
            const live = channelUserId ? (await db.getLiveStreamsByUserId(channelUserId) || []) : [];
            s = live[0] || null;
        }
        if (!s || !s.managed_stream_id) return true;
        const ms = await db.get('SELECT slot_powerchat_relay FROM managed_streams WHERE id = ?', [s.managed_stream_id]);
        return !ms || ms.slot_powerchat_relay !== 0;
    } catch { return true; }
}

// Destination switch: the Twitch/Kick/YouTube relay bridge for one restream destination.
async function destRelayEnabled(destId) {
    if (!destId) return true;
    try {
        const d = await db.get('SELECT powerchat_relay FROM restream_destinations WHERE id = ?', [destId]);
        return !d || d.powerchat_relay !== 0;
    } catch { return true; }
}

// ── chat:write ───────────────────────────────────────────────
const _chatBuckets = new Map(); // userId → { count, resetAt }  (~120/min limit; we cap at 100)
// guard: the caller's check right before the line leaves (apiRequest awaits it before each attempt); a refusal sends
// nothing, returns 'refused' and is not counted as a relay failure.
async function forwardChat(streamerUserId, { chatterName, externalChatterId, message, messageId, avatarUrl, avatarFallback, isModerator, isSubscriber, guard = null } = {}) {
    if (!message || !chatterName) return;
    const conn = await _connFor(streamerUserId, 'chat:write');
    if (!conn) return;
    const now = Date.now();
    let b = _chatBuckets.get(streamerUserId);
    if (!b || now > b.resetAt) { b = { count: 0, resetAt: now + 60000 }; _chatBuckets.set(streamerUserId, b); }
    if (b.count >= 100) return;
    b.count++;
    const absAvatar = _absoluteAvatarUrl(avatarUrl);
    const sentId = String(messageId || crypto.randomUUID()).slice(0, 128);
    try {
        await oauth.apiRequest(streamerUserId, {
            method: 'POST', path: '/chat', guard,
            // Field caps match the PowerChat schema (chatterName 1-48, externalChatterId
            // 1-128, message 1-500) — over-long values 400 with VALIDATION_ERROR.
            // messageId is REQUIRED (idempotency key): a body without it is a 400, so
            // every relay silently failed before this was sent. OpenVibe chat has no
            // retry path, so a generated UUID is a valid one-shot key.
            body: {
                chatterName: String(chatterName).slice(0, 48),
                externalChatterId: String(externalChatterId || chatterName).slice(0, 128),
                message: String(message).slice(0, 500),
                messageId: sentId,
                ...(absAvatar ? { avatarUrl: absAvatar } : {}),
                // Placeholder grapheme when no avatar URL resolves (e.g. 🤖 for AI
                // viewers, or a clean letter for "[RS] name"-style prefixed sources).
                ...(avatarFallback ? { avatarFallback: String(avatarFallback).slice(0, 8) } : {}),
                ...(isModerator ? { isModerator: true } : {}),
                ...(isSubscriber ? { isSubscriber: true } : {}),
            },
        });
        _relayOk(streamerUserId);
        // 202 = ACCEPTED FOR MODERATION, not displayed. Queue the id for read-back.
        _trackAccepted(streamerUserId, sentId);
        return 'accepted';
    } catch (e) {
        if (e && e.refused) return 'refused';
        await _noteApiError(streamerUserId, 'chat:write', e);
        // This used to be silently swallowed, which meant a broken overlay relay looked
        // exactly like a working one. Log the first failure and then at most one per
        // minute per streamer, so a persistent problem is visible without flooding a
        // busy chat with one line per message.
        _relayFail(streamerUserId, e && e.message);
        return false;
    }
}

// ── Display verification: the 202 trap ───────────────────────
// POST /chat answers 202 { accepted: true } — accepted for MODERATION. The message can
// still be dropped by a moderation block, AI moderation, a profanity drop_message
// rule, or duplicate-messageId suppression, with no callback. GET /chat/history
// (scope chat:read) is the only way to know, so accepted ids are queued and read
// back in one history call per streamer per tick — never one read per message.
// Verification is observability, not delivery: a dropped message is counted and
// surfaced on /status (and logged, rate-limited), never re-sent (a resend with a
// new id would bypass the streamer's moderation on purpose).
const VERIFY_DELAY_MS = 2500;      // let moderation + the history ring settle
const VERIFY_TICK_MS = 5000;       // ≤12 history reads / min / streamer, only while pending
const VERIFY_MAX_AGE_MS = 45000;   // not in history by then → dropped
const VERIFY_MAX_PENDING = 200;    // per streamer; beyond that, oldest are marked unverified
const VERIFY_SETTLED_MAX = 2000;   // per streamer: ids already settled, so a replay of one is not counted again
const HISTORY_LIMIT = 100;
let _now = () => Date.now();
// userId → { pending: Map(messageId → sentAt), settled: Map(messageId → outcome), lastCheckAt, stats }
const _verify = new Map();
function _verifyState(userId) {
    let v = _verify.get(userId);
    if (!v) { v = { pending: new Map(), settled: new Map(), lastCheckAt: 0, stats: { accepted: 0, displayed: 0, dropped: 0, unverified: 0, lastDroppedAt: null, lastDroppedId: null, lastCheckAt: null } }; _verify.set(userId, v); }
    return v;
}
// One outcome per message id: displayed, dropped or unverified. Remembered (bounded, oldest
// first out) so a replay of a stored line's stable id ("ov-<id>") after its read-back, or after
// the history ring has rolled past it, is not a second message nor a late "dropped".
function _settle(v, messageId, outcome) {
    v.pending.delete(messageId);
    v.settled.delete(messageId);
    v.settled.set(messageId, outcome);
    if (v.settled.size > VERIFY_SETTLED_MAX) v.settled.delete(v.settled.keys().next().value);
}
function _trackAccepted(userId, messageId) {
    const v = _verifyState(userId);
    // A replay of an id already pending keeps its original send time (its age is the first
    // send's); one already settled keeps its outcome. Neither counts as a new acceptance.
    if (v.pending.has(messageId) || v.settled.has(messageId)) return;
    v.stats.accepted++;
    if (v.pending.size >= VERIFY_MAX_PENDING) {
        _settle(v, v.pending.keys().next().value, 'unverified'); v.stats.unverified++;
    }
    v.pending.set(messageId, _now());
}
// Scope check WITHOUT noting a gap: chat:read is a diagnostic scope — a grant minted
// before it was requested must not flash "Reconnect needed" on every relay; /status's
// missing_scopes diff already prompts the reconnect once.
async function _quietConn(userId, scope) {
    try {
        if (!(await oauth.getConfig()).enabled) return null;
        const conn = await db.getPowerchatConnection(userId);
        if (!conn || !conn.access_token || !conn.refresh_token) return null;
        if (conn.scope && !String(conn.scope).split(/\s+/).includes(scope)) return null;
        return conn;
    } catch { return null; }
}
const _dropWarned = new Map();
function _historyIds(json) {
    const d = json && json.data !== undefined ? json.data : json;
    const rows = Array.isArray(d) ? d : (d && (d.rows || d.messages || d.items)) || [];
    const ids = new Set();
    for (const r of rows) {
        if (!r || typeof r !== 'object') continue;
        for (const k of ['messageId', 'id', 'externalId']) if (r[k] != null) ids.add(String(r[k]));
    }
    return ids;
}
function _historyHas(ids, messageId) {
    if (ids.has(messageId)) return true;
    // PowerChat namespaces app ids server-side: "app:<appId>:<ourId>".
    const suffix = `:${messageId}`;
    for (const id of ids) if (id.endsWith(suffix)) return true;
    return false;
}
async function _verifyTick() {
    const now = _now();
    for (const [userId, v] of _verify) {
        if (!v.pending.size) continue;
        if (now - v.lastCheckAt < VERIFY_TICK_MS) continue;
        let due = false;
        for (const sentAt of v.pending.values()) if (now - sentAt >= VERIFY_DELAY_MS) { due = true; break; }
        if (!due) continue;
        const conn = await _quietConn(userId, 'chat:read');
        if (!conn) {
            // Can't verify without chat:read — count as unverified, don't pretend.
            v.stats.unverified += v.pending.size;
            for (const id of [...v.pending.keys()]) _settle(v, id, 'unverified');
            continue;
        }
        v.lastCheckAt = now;
        let ids;
        try {
            const json = await oauth.apiRequest(userId, { method: 'GET', path: '/chat/history', query: { limit: HISTORY_LIMIT } });
            ids = _historyIds(json);
            v.stats.lastCheckAt = new Date(now).toISOString();
        } catch (e) {
            await _noteApiError(userId, 'chat:read', e);
            continue; // transient — entries stay pending until max age
        }
        for (const [id, sentAt] of v.pending) {
            if (now - sentAt < VERIFY_DELAY_MS) continue;
            if (_historyHas(ids, id)) { _settle(v, id, 'displayed'); v.stats.displayed++; continue; }
            if (now - sentAt >= VERIFY_MAX_AGE_MS) {
                _settle(v, id, 'dropped'); v.stats.dropped++;
                v.stats.lastDroppedAt = new Date(now).toISOString(); v.stats.lastDroppedId = id;
                if ((_dropWarned.get(userId) || 0) < now - 60000) {
                    _dropWarned.set(userId, now);
                    console.warn(`[PowerChat] chat relay for user ${userId}: message ${id} was accepted (202) but never displayed — dropped by moderation/dedupe on PowerChat (${v.stats.dropped} total)`);
                }
            }
        }
    }
}
let _verifyTimer = null;
function startChatVerifier() {
    if (_verifyTimer) return;
    _verifyTimer = setInterval(() => { _verifyTick().catch(() => { }); }, 1000);
    if (_verifyTimer.unref) _verifyTimer.unref();
    console.log('[PowerChat] chat display verifier started (reads /chat/history back for accepted relays)');
}
/** Relay health for /status: what was accepted vs actually shown on the overlay. */
async function chatRelayStats(userId) {
    const v = _verify.get(userId);
    const st = v ? { ...v.stats } : { accepted: 0, displayed: 0, dropped: 0, unverified: 0, lastDroppedAt: null, lastDroppedId: null, lastCheckAt: null };
    st.pending = v ? v.pending.size : 0;
    st.verifiable = !!await _quietConn(userId, 'chat:read');
    return st;
}

// Relay health: quiet on success, but surface failures at a sane rate. The same failure repeats
// for as long as PowerChat refuses the call, so it is logged once an hour per person (with how many
// were held back); a different failure is logged at once.
const RELAY_FAIL_LOG_MS = 60 * 60 * 1000;
const _relayState = new Map();  // userId → { failAt, reason, held }
function _relayOk(userId) {
    const st = _relayState.get(userId);
    if (st && st.failAt) {
        console.log(`[PowerChat] chat relay recovered for user ${userId}`);
        _relayState.delete(userId);
    }
}
function _relayFail(userId, reason, now = Date.now()) {
    const why = reason || 'unknown';
    const st = _relayState.get(userId) || { failAt: 0, reason: null, held: 0 };
    if (why !== st.reason || now - st.failAt >= RELAY_FAIL_LOG_MS) {
        const held = st.reason === why && st.held ? ` (${st.held} more since the last report)` : '';
        console.warn(`[PowerChat] chat relay failed for user ${userId}: ${why}${held}`);
        _relayState.set(userId, { failAt: now, reason: why, held: 0 });
        return true;
    }
    st.held++;
    return false;
}

// ── follows:write ────────────────────────────────────────────
async function forwardFollow(streamerUserId, { followerName, externalId } = {}) {
    if (!followerName) return;
    const conn = await _connFor(streamerUserId, 'follows:write');
    if (!conn) return;
    try {
        await oauth.apiRequest(streamerUserId, {
            method: 'POST', path: '/follows',
            // externalId is REQUIRED (idempotency) — a follow/unfollow/follow cycle
            // reuses the same id, so PowerChat dedupes instead of re-alerting.
            body: {
                followerName: String(followerName).slice(0, 48),
                externalId: String(externalId || crypto.randomUUID()).slice(0, 128),
                occurredAt: new Date().toISOString(),
            },
        });
    } catch (e) { await _noteApiError(streamerUserId, 'follows:write', e); }
}

// ── subscriptions:write ──────────────────────────────────────
// A paid OpenVibe channel subscription → PowerChat sub alert + goal/subathon credit.
// The externalId of a subscription Billing settled: one id per Billing transaction, whichever Live path
// (the subscribe route, or Billing's settled event) sends it, so PowerChat shows one alert even when both do.
const billingExternalId = (transactionId) => `billing:${transactionId}`;
async function forwardSubscription(streamerUserId, { subscriberName, externalId, tier, isResub, isGift, giftCount } = {}) {
    if (!subscriberName) return;
    const conn = await _connFor(streamerUserId, 'subscriptions:write');
    if (!conn) return;
    try {
        await oauth.apiRequest(streamerUserId, {
            method: 'POST', path: '/subscriptions',
            // Schema: subscriberName 1-48, externalId 1-128 (REQUIRED), tier ≤32,
            // isResub/isGift bool, giftCount 1-1000.
            body: {
                subscriberName: String(subscriberName).slice(0, 48),
                externalId: String(externalId || crypto.randomUUID()).slice(0, 128),
                ...(tier ? { tier: String(tier).slice(0, 32) } : {}),
                ...(isResub ? { isResub: true } : {}),
                ...(isGift ? { isGift: true, ...(giftCount >= 1 ? { giftCount: Math.min(1000, Math.round(giftCount)) } : {}) } : {}),
                occurredAt: new Date().toISOString(),
            },
        });
    } catch (e) { await _noteApiError(streamerUserId, 'subscriptions:write', e); }
}

// ── viewcount:write ──────────────────────────────────────────
// Re-push at least this often even when the count is UNCHANGED. PowerChat drops a viewer-count
// slot that hasn't been refreshed (~90s freshness sweep), so a stable count would make our chip
// silently disappear after the first push. A heartbeat inside that window keeps it alive.
const VIEWCOUNT_HEARTBEAT_MS = 60000;
const _lastViewCount = new Map(); // userId → { count, sentAt }
async function sendViewCount(streamerUserId, count) {
    const conn = await _connFor(streamerUserId, 'viewcount:write');
    if (!conn) return;
    // Schema: count is int ≥0, or null = stream ended (clears our chip).
    count = count == null ? null : Math.max(0, Math.round(Number(count) || 0));
    const prev = _lastViewCount.get(streamerUserId);
    const now = Date.now();
    // Push on change, or when the last push is going stale (heartbeat).
    if (prev && prev.count === count && (now - prev.sentAt) < VIEWCOUNT_HEARTBEAT_MS) return;
    _lastViewCount.set(streamerUserId, { count, sentAt: now });
    try {
        await oauth.apiRequest(streamerUserId, { method: 'POST', path: '/view-count', body: { count } });
    } catch (e) {
        _lastViewCount.delete(streamerUserId); // let the next tick retry
        await _noteApiError(streamerUserId, 'viewcount:write', e);
    }
}

// The count pushed to PowerChat is the TOTAL audience of a live stream: OpenVibe
// viewers + each restream platform's viewers (Twitch/Kick/YouTube, from the restream
// manager's cache) + RobotStreamer viewers. Streamers can exclude any restream
// destination (powerchat_count_views) or the slot's RS viewers
// (slot_powerchat_count_rs_views) in the Broadcast page — those still show on
// OpenVibe, they just don't count toward the PowerChat chip.
async function totalViewersForStream(s) {
    // PowerChat's receiver takes one unlabeled number, so keep it without AI viewers until it can show the AI
    // breakdown (Task CO review); the OpenVibe UI and API carry the total including AI.
    let total = s.viewer_count || 0;
    const slotId = s.managed_stream_id || null;
    try {
        const restreamManager = require('../streaming/restream-manager');
        const ext = await restreamManager.getExternalViewerCountsForUser(s.user_id, slotId);
        for (const b of ext.breakdown || []) {
            if (!b.count) continue;
            const d = b.destId ? await db.get('SELECT powerchat_count_views FROM restream_destinations WHERE id = ?', [b.destId]) : null;
            if (d && d.powerchat_count_views === 0) continue;
            total += b.count;
        }
    } catch { /* restream manager unavailable — OpenVibe count only */ }
    try {
        const ms = slotId ? await db.get('SELECT slot_powerchat_count_rs_views FROM managed_streams WHERE id = ?', [slotId]) : null;
        if (!ms || ms.slot_powerchat_count_rs_views !== 0) {
            const rs = require('./robotstreamer-service');
            const rsActive = rs.chatBridges?.has(s.id) || rs._activePublish?.has(s.id);
            if (rsActive) total += rs.getRsViewerCount(s.user_id, slotId) || 0;
        }
    } catch { /* */ }
    return total;
}

// Periodic sweeper: push each connected live streamer's viewer count; push null once
// when they go offline so PowerChat drops the chip.
let _vcTimer = null;
function startViewerCountSweeper() {
    if (_vcTimer) return;
    const seenLive = new Set();
    _vcTimer = setInterval(async () => {
        try {
            if (!(await oauth.getConfig()).enabled) return;
            const live = await db.getLiveStreams() || [];
            const liveOwners = new Map(); // userId → summed viewer count
            for (const s of live) {
                if (!s.user_id) continue;
                liveOwners.set(s.user_id, (liveOwners.get(s.user_id) || 0) + await totalViewersForStream(s));
            }
            for (const [userId, count] of liveOwners) { seenLive.add(userId); await sendViewCount(userId, count); }
            // Owners that were live last tick but aren't now → send null (stream ended).
            for (const userId of Array.from(seenLive)) {
                if (!liveOwners.has(userId)) {
                    seenLive.delete(userId);
                    if (await _connFor(userId, 'viewcount:write')) {
                        _lastViewCount.delete(userId);
                        oauth.apiRequest(userId, { method: 'POST', path: '/view-count', body: { count: null } }).catch(() => {});
                    }
                }
            }
        } catch (e) { /* silent */ }
    }, 30000);
    if (_vcTimer.unref) _vcTimer.unref();
    console.log('[PowerChat] viewer-count sweeper started');
}

// ── currency:write ───────────────────────────────────────────
// Returns true when PowerChat accepted the event (the earn flusher re-buffers on false).
async function sendCurrencyRedemption(streamerUserId, { amount, redeemerName, rewardName, message, externalId } = {}) {
    const conn = await _connFor(streamerUserId, 'currency:write');
    if (!conn) return false;
    const amt = Math.round(Number(amount) || 0);
    if (amt < 1) return false; // schema requires amount 1-1000000000
    try {
        await oauth.apiRequest(streamerUserId, {
            method: 'POST', path: '/currency-events',
            // Caps match the schema: redeemerName 1-48, rewardName ≤64, message ≤250,
            // externalId 1-128. Requires the CURRENCY_KEY declared in the PowerChat dashboard.
            body: {
                currency: CURRENCY_KEY,
                amount: amt,
                redeemerName: String(redeemerName || 'viewer').slice(0, 48),
                ...(rewardName ? { rewardName: String(rewardName).slice(0, 64) } : {}),
                ...(message ? { message: String(message).slice(0, 250) } : {}),
                // externalId is REQUIRED (idempotency) — always send one.
                externalId: String(externalId || crypto.randomUUID()).slice(0, 128),
                occurredAt: new Date().toISOString(),
            },
        });
        return true;
    } catch (e) {
        await _noteApiError(streamerUserId, 'currency:write', e);
        // "Unknown currency" means the key isn't DECLARED on the app in the PowerChat
        // dashboard — that's app config, not auth; surface it distinctly.
        if (e && e.status === 400 && /unknown currency/i.test(e.message || '')) {
            _warnUndeclared(CURRENCY_KEY, `currency "${CURRENCY_KEY}" is not declared on the app — declare it in the PowerChat Developer dashboard`);
        }
        return false;
    }
}

// ── Channel-point EARNS → PowerChat leaderboard feed ─────────
// Redemptions alone can't populate a leaderboard (they're rare); the board lives on
// the steady drip of watch/chat/follow point earning. Every award is buffered per
// (streamer, viewer) and flushed as ONE summed currency event per viewer every few
// minutes — that keeps a busy channel inside the ~60/min currency rate limit and
// avoids machine-gunning the overlay with micro-events.
const EARN_FLUSH_MS = 5 * 60 * 1000;
const EARN_MAX_PER_FLUSH = 40;      // stay well under the rate limit per flush pass
const EARN_MAX_VIEWERS = 500;      // per-streamer buffer cap (drop past this, don't grow)
const _earnBuf = new Map();         // streamerId → Map(viewerId → summed amount)
async function queueCurrencyEarn(streamerUserId, viewerUserId, amount) {
    const amt = Math.round(Number(amount) || 0);
    if (amt < 1 || !streamerUserId || !viewerUserId) return;
    // Only buffer for streamers with a live currency:write connection — otherwise the
    // buffer would grow forever for channels that never flush.
    if (!await _connFor(streamerUserId, 'currency:write')) return;
    let m = _earnBuf.get(streamerUserId);
    if (!m) { m = new Map(); _earnBuf.set(streamerUserId, m); }
    if (!m.has(viewerUserId) && m.size >= EARN_MAX_VIEWERS) return;
    m.set(viewerUserId, (m.get(viewerUserId) || 0) + amt);
}
async function _flushCurrencyEarns() {
    let sent = 0;
    for (const [streamerId, m] of _earnBuf) {
        if (!m.size) { _earnBuf.delete(streamerId); continue; }
        for (const [viewerId, amount] of m) {
            if (sent >= EARN_MAX_PER_FLUSH) return; // leave the rest buffered for next pass
            m.delete(viewerId);
            sent++;
            let name = null;
            try { const u = await db.getUserById(viewerId); name = u ? (u.display_name || u.username) : null; } catch { /* */ }
            const ok = await sendCurrencyRedemption(streamerId, {
                amount,
                redeemerName: name || `viewer ${viewerId}`,
                rewardName: 'Points earned',
                externalId: `earn:${streamerId}:${viewerId}:${Date.now()}`,
            });
            // Transient failure → put the amount back so the points aren't lost.
            if (!ok && await _connFor(streamerId, 'currency:write')) {
                m.set(viewerId, (m.get(viewerId) || 0) + amount);
            }
        }
    }
}
let _earnTimer = null;
function startCurrencyEarnFlusher() {
    if (_earnTimer) return;
    _earnTimer = setInterval(() => { _flushCurrencyEarns().catch(() => { }); }, EARN_FLUSH_MS);
    if (_earnTimer.unref) _earnTimer.unref();
    console.log('[PowerChat] channel-point earn flusher started (leaderboard feed)');
}

// ── tips:write ───────────────────────────────────────────────
// Forward an on-site Vibes donation as a MONETARY tip. amount is in Vibes UNITS;
// PowerChat converts server-side via the declared unitsPerUsd (100 Vibes = $1) and the
// tip then fires PowerChat tip alerts and credits tip goals/subathon/totals.
// externalId MUST be the donation's stable id (retries dedupe; never double-alert).
// amount === null means the supporter hid the amount: PowerChat's /tips needs one (and
// would add it to the streamer's public totals), so the tip goes as a custom alert with
// no amount instead (alerts:trigger). That alert has no idempotency key, so the caller
// sends it once and it is never replayed on a 5xx.
// occurredAt (optional) is when it was paid; guard (optional) runs right before each attempt, and a false answer
// sends nothing.
// Resolves true when PowerChat accepted the call.
async function forwardTip(streamerUserId, { amount, tipperName, message, externalId, occurredAt, guard = null } = {}) {
    if (amount === null) {
        if (!await _connFor(streamerUserId, 'alerts:trigger')) return false;
        try {
            await oauth.apiRequest(streamerUserId, {
                method: 'POST', path: '/alerts/custom', idempotent: false, guard,
                body: { actorName: String(tipperName || 'Someone').slice(0, 32), message: 'sent a tip' },
            });
            return true;
        } catch (e) {
            await _noteApiError(streamerUserId, 'alerts:trigger', e);
            return false;
        }
    }
    const conn = await _connFor(streamerUserId, 'tips:write');
    if (!conn) return false;
    const amt = Math.round(Number(amount) || 0);
    if (amt < 1) return false; // schema: int ≥1
    try {
        await oauth.apiRequest(streamerUserId, {
            method: 'POST', path: '/tips', guard,
            body: {
                currency: TIP_CURRENCY_KEY,
                amount: amt,
                tipperName: String(tipperName || 'Someone').slice(0, 48),
                ...(message ? { message: String(message).slice(0, 250) } : {}),
                externalId: String(externalId || crypto.randomUUID()).slice(0, 128),
                occurredAt: Number.isFinite(Date.parse(occurredAt)) ? new Date(occurredAt).toISOString() : new Date().toISOString(),
            },
        });
        return true;
    } catch (e) {
        await _noteApiError(streamerUserId, 'tips:write', e);
        if (e && e.status === 400 && /unknown currency|no usd rate/i.test(e.message || '')) {
            _warnUndeclared(TIP_CURRENCY_KEY, `tip currency "${TIP_CURRENCY_KEY}" must be declared on the app WITH unitsPerUsd=100 in the PowerChat Developer dashboard`);
        }
        return false;
    }
}

// Fire a display-only custom alert on PowerChat (used by "Send test tip" so the
// streamer sees it render on their real PowerChat overlay). Needs alerts:trigger.
async function sendCustomAlert(streamerUserId, { actorName, message, amountCents } = {}) {
    const conn = await _connFor(streamerUserId, 'alerts:trigger');
    if (!conn) return false;
    try {
        await oauth.apiRequest(streamerUserId, {
            // No idempotency key on custom alerts → a replayed 5xx could double-alert.
            method: 'POST', path: '/alerts/custom', idempotent: false,
            // Schema: actorName 1-32, message ≤250, amountCents 0-100000000.
            body: {
                actorName: String(actorName || 'Test').slice(0, 32),
                ...(message ? { message: String(message).slice(0, 250) } : {}),
                ...(amountCents ? { amountCents: Math.round(amountCents) } : {}),
            },
        });
        return true;
    } catch { return false; }
}

module.exports = {
    slotRelayEnabled, channelRelayEnabled, destRelayEnabled, totalViewersForStream,
    CURRENCY_KEY, TIP_CURRENCY_KEY, PLATFORM_SCOPES, siteScopeGap, chatMessageId,
    forwardChat, forwardFollow, forwardSubscription, forwardTip, billingExternalId,
    sendViewCount, startViewerCountSweeper,
    sendCurrencyRedemption, queueCurrencyEarn, startCurrencyEarnFlusher, sendCustomAlert,
    startChatVerifier, chatRelayStats,
    _test: { relayFail: _relayFail, relayReset: () => _relayState.clear(), verifyTick: _verifyTick, setNow: (fn) => { _now = fn || (() => Date.now()); }, reset: () => _verify.clear() },
};
