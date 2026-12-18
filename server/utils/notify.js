'use strict';

/**
 * Shared notification helpers for OpenVibe.Live.
 * Pushes notifications to openvibe.network (the ONE notification store) via its internal API.
 *
 * Identity: callers pass LIVE user ids (req.user.id). The store is keyed by NETWORK user
 * ids, so every id is translated through linked_accounts(service='network') here. Users
 * who never signed in through the network have no linked row and are skipped (logged),
 * rather than being delivered to whichever unrelated network account shares the integer —
 * which is what used to happen.
 */

const config = require('../config');

const OV_NETWORK_INTERNAL_URL = (config.openvibeToolsInternalUrl || process.env.OV_NETWORK_INTERNAL_URL || 'http://127.0.0.1:4000').replace(/\/$/, '');

let _db = null;
function db() { if (!_db) _db = require('../db/database'); return _db; }

/** Live user id → Network user id (or null). */
async function toNetworkId(liveUserId) {
    if (liveUserId == null) return null;
    try {
        const row = await db().get("SELECT service_user_id FROM linked_accounts WHERE service = 'network' AND user_id = ?", [liveUserId]);
        const n = row && parseInt(row.service_user_id, 10);
        return Number.isInteger(n) && n > 0 ? n : null;
    } catch { return null; }
}
/** Batch translate; returns { ids: number[] (unique network ids), unlinked: number } */
async function toNetworkIds(liveUserIds) {
    const ids = new Set(); let unlinked = 0;
    for (const id of (liveUserIds || [])) { const n = await toNetworkId(id); if (n) ids.add(n); else unlinked++; }
    return { ids: [...ids], unlinked };
}

async function _post(path, body, retried = false) {
    const principal = require('../net/network-principal');
    if (!principal.configured()) return null;
    const auth = await principal.headersFor(path);  // Live's service token (every /internal route Live calls takes one)
    const res = await fetch(`${OV_NETWORK_INTERNAL_URL}${path}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...auth },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(15000),   // a held POST must not stall callers forever (02:47)
    });
    if (res.status === 401 && auth.Authorization && !retried) {
        principal.tokenRejected();
        return await _post(path, body, true);
    }
    return res;
}

// Translate a Live-id payload into the Network-side body (recipient + sender), or null when the
// recipient has no linked network account. Shared by push and the keyed upsert/resolve below.
async function _networkBody(payload, verb) {
    const networkId = payload.network_user_id || await toNetworkId(payload.user_id);
    if (!networkId) { if (payload.user_id) console.log(`[Notify] user ${payload.user_id} has no linked network account — skipped ${payload.type || verb}`); return null; }
    const { user_id, network_user_id, ...rest } = payload;
    void user_id; void network_user_id;
    // sender_id is shown/deduped on the network side — translate it too when it is a Live id.
    if (rest.sender_id != null && !rest.sender_network_id) rest.sender_id = await toNetworkId(rest.sender_id) || null;
    delete rest.sender_network_id;
    return { networkId, rest };
}

/**
 * Push a single notification to a (LIVE) user. Fire-and-forget — does not block or throw.
 * Pass `network_user_id` instead of `user_id` to skip translation.
 */
async function _pushNotification(payload) {
    if (!payload) return false;
    const body = await _networkBody(payload, 'notification');
    if (!body) return false;
    try {
        const r = await _post('/internal/notifications/push', { ...body.rest, user_id: body.networkId, service: body.rest.service || 'live' });
        if (r && !r.ok) console.warn(`[Notify] Push failed: ${r.status}`);
        return Boolean(r && r.ok);   // false = not delivered (callers gating a cooldown must see it, 03:10)
    } catch (err) { console.warn('[Notify] Push error:', err.message); return false; }
}
function pushNotification(payload) { return _pushNotification(payload).catch(err => { console.warn('[Notify] Push error:', err.message); return false; }); }

/**
 * Keyed notifications (M28; network.notification-upsert-request@1): the same (recipient, key) is ONE
 * row on Network, updated in place — a repeating condition is one alert with a sightings count, not N
 * rows. The payload carries `key` (e.g. 'stream-no-sound:alice') plus the push fields, an optional
 * state ('active'|'resolved'), severity and actions. Fire-and-forget, like push.
 */
async function _upsertNotification(payload) {
    if (!payload || !payload.key) return false;
    const body = await _networkBody(payload, 'upsert');
    if (!body) return false;
    // Awaited (02:05): the returned promise settles only when the POST settles, so a
    // caller chaining resolve-after-upsert cannot let a slow upsert land afterwards
    // and resurrect the alert the resolve just settled.
    try {
        const r = await _post('/internal/notifications/upsert', { ...body.rest, user_id: body.networkId, service: body.rest.service || 'live' });
        if (r && r.ok) return true;
        if (!r) return false;   // never sent (unconfigured): a definite pre-write refusal
        console.warn(`[Notify] Upsert failed: ${r.status}`);
        // A 5xx can follow the commit (07:52): unknown outcome, not a refusal. Only a 4xx
        // answer is a definite refusal -- the write was rejected before it could land.
        return r.status >= 500 ? 'unknown' : false;
    } catch (err) {
        // No answer at all (timeout/abort/network): the write may still land server-side.
        // 'unknown' is NOT a refusal (07:42) -- callers must keep the outcome pending
        // until a late write is ruled out, not fall back as if refused.
        console.warn('[Notify] Upsert error:', err.message); return 'unknown';
    }
}
function upsertNotification(payload) { return _upsertNotification(payload).catch(err => { console.warn('[Notify] Upsert error:', err.message); return 'unknown'; }); }

/** Settle one keyed row for a (LIVE) user: { user_id | network_user_id, key, expires_at? }. A row that
 *  was never created answers 404 on Network — that is fine here, not a failure. */
async function _resolveNotification(payload) {
    if (!payload || !payload.key) return false;
    const networkId = payload.network_user_id || await toNetworkId(payload.user_id);
    if (!networkId) return false;
    try {
        const r = await _post('/internal/notifications/resolve', { key: payload.key, user_id: networkId, ...(payload.expires_at ? { expires_at: payload.expires_at } : {}) });
        if (r && r.ok) return true;
        if (r && r.status === 404) return true;   // never created: settled by construction
        console.warn(`[Notify] Resolve failed: ${r && r.status}`);
        return false;
    } catch (err) { console.warn('[Notify] Resolve error:', err.message); return false; }
}
function resolveNotification(payload) { return _resolveNotification(payload).catch(err => { console.warn('[Notify] Resolve error:', err.message); return false; }); }

// Register this user as having a linked OpenVibe.Live account on openvibe.network so it
// appears under their Linked Services. Fire-and-forget + deduped per process.
const _linkedReported = new Map();   // live user id → what was last reported (so a new avatar or name is sent again)
async function _reportLinkedAccount(user) {
    if (!user?.id || !require('../net/network-principal').configured()) return;
    // The Network adopts this picture and name when the account has none of its own, which is what makes the
    // same face appear on every OpenVibe site. Relative upload paths are made absolute against this site.
    let avatar = user.avatar_url || null;
    if (avatar && avatar.startsWith('/')) avatar = `${String(config.baseUrl || 'https://openvibe.live').replace(/\/$/, '')}${avatar}`;
    const sig = `${avatar || ''}|${user.display_name || ''}|${user.username || ''}`;
    if (_linkedReported.get(user.id) === sig) return;
    _linkedReported.set(user.id, sig);
    const networkId = await toNetworkId(user.id);
    if (!networkId) { _linkedReported.delete(user.id); return; }
    _post('/internal/link-account', {
        user_id: networkId,
        service: 'live',
        service_user_id: String(user.id),
        service_username: user.username || user.display_name || null,
        avatar_url: avatar,
        display_name: user.display_name || null,
    }).catch(() => { _linkedReported.delete(user.id); });
}
function reportLinkedAccount(user) { _reportLinkedAccount(user).catch(err => console.warn('[Notify] Link error:', err.message)); }

/**
 * The user picked a new avatar here. The avatar belongs to the network account, so say so explicitly: unlike the
 * sign-in report above (which only fills an empty picture), this one replaces whatever the Network had.
 */
async function _reportAvatarChange(user) {
    if (!user?.id || !require('../net/network-principal').configured()) return null;
    const networkId = await toNetworkId(user.id);
    if (!networkId) return null;
    // A path Live serves through its Media proxy (/f/<key>, an older upload) is sent as its openvibe.media address.
    const avatar = user.avatar_url && String(user.avatar_url).startsWith('/') ? require('../media-client').publicUrl(user.avatar_url) : (user.avatar_url || null);
    const r = await _post('/internal/user-avatar', { user_id: networkId, avatar_url: avatar, origin: 'live' });
    if (!r) return null;
    if (!r.ok) { console.warn(`[Notify] avatar sync refused (${r.status})`); return null; }
    // Network copies the picture into the person's own avatar object and answers the address to store: Live keeps
    // that object, never the source (a paste screenshot another product may clean up).
    try { return await r.json(); } catch { return null; }
}
/** Awaited form: how the avatar routes learn the copied address. → { avatar_url } or null. */
function syncAvatarChange(user) { return _reportAvatarChange(user).catch(err => { console.warn('[Notify] Avatar error:', err.message); return null; }); }
function reportAvatarChange(user) { syncAvatarChange(user).catch(() => {}); }

/**
 * Push the same notification to many LIVE users (translated, deduped, chunked to the
 * network's 1000-per-call limit).
 */
async function _pushBulkNotification(userIds, data, { alreadyNetworkIds = false } = {}) {
    if (!userIds?.length) return;
    const { ids, unlinked } = alreadyNetworkIds ? { ids: [...new Set(userIds)], unlinked: 0 } : await toNetworkIds(userIds);
    if (unlinked) console.log(`[Notify] ${unlinked} of ${userIds.length} recipient(s) have no linked network account — skipped`);
    if (!ids.length) return;
    const body = { ...data, service: data.service || 'live' };
    // A Live id never goes as a Network id: without a mapping there is no sender (a block check on Network would match the wrong person).
    if (body.sender_id != null && !alreadyNetworkIds) body.sender_id = await toNetworkId(body.sender_id) || null;
    for (let i = 0; i < ids.length; i += 1000) {
        const chunk = ids.slice(i, i + 1000);
        _post('/internal/notifications/push-bulk', { ...body, user_ids: chunk })
            .then(r => { if (r && !r.ok) console.warn(`[Notify] Bulk push failed: ${r.status}`); else if (r) console.log(`[Notify] Bulk ${body.type || 'notification'} sent to ${chunk.length} user(s)`); })
            .catch(err => console.warn('[Notify] Bulk push error:', err.message));
    }
}
function pushBulkNotification(userIds, data, options) { _pushBulkNotification(userIds, data, options).catch(err => console.warn('[Notify] Bulk push error:', err.message)); }

/** Build sender info object from a (Live) user row. */
function actorInfo(user, fallback = 'Someone') {
    return {
        sender_id: user?.id || null,
        sender_name: user ? (user.display_name || user.username) : fallback,
        sender_avatar: user?.avatar_url || null,
    };
}

/**
 * Mark notifications as read on openvibe.network by type and optional URL pattern.
 * @param {number} userId  LIVE user id
 */
async function _markNotificationsRead(userId, type, urlPattern) {
    if (!userId || !type) return;
    const networkId = await toNetworkId(userId);
    if (!networkId) return;
    _post('/internal/notifications/mark-read', { user_id: networkId, type, url_pattern: urlPattern || null })
        .catch(err => console.warn('[Notify] Mark-read error:', err.message));
}
function markNotificationsRead(userId, type, urlPattern) { _markNotificationsRead(userId, type, urlPattern).catch(err => console.warn('[Notify] Mark-read error:', err.message)); }

module.exports = { reportAvatarChange, syncAvatarChange, pushNotification, pushBulkNotification, upsertNotification, resolveNotification, actorInfo, markNotificationsRead, reportLinkedAccount, toNetworkId, toNetworkIds, OV_NETWORK_INTERNAL_URL };
