'use strict';
/**
 * What OpenVibe.Chat asks of Live (roadmap Wave 6). Chat owns chat; Live still owns accounts,
 * streams, channels, bans, cosmetics, coins, AI viewers, the arena, the media queue and hardware.
 * Chat's single adapter (OpenVibe.Chat server/live-context.js) calls these with a Network service
 * token for audience openvibe.live (server/net/service-guard.js); nothing here is routed by nginx.
 *
 * /internal/chat-context/*   capability live.chat_context.read — projections Chat caches
 *   POST /auth {token}                       → { user, expires_at, reason } (Live's own token rules)
 *   GET  /users?after_id&limit               → { rows }   users projection (paged by id)
 *   POST /users/lookup {ids?, usernames?}    → { users }
 *   GET  /users/:id/follows                  → { streamer_ids }
 *   GET  /subscriber?user_id|subject&streamer_id → { subscriber } (an active channel subscription: sub-only chat)
 *   GET  /users/profile?username&viewer_id   → the /api/chat/user/:username/profile card
 *   GET  /streams?after_id&limit, /streams/active, /streams/:id (every stream; each row says unlisted 1/0, and carries archive_public computed from actual public publication: unpublished OpenRestream reservations, private/unlisted agent streams, unlisted slots and their kept sessions, withdrawn accounts and rows with no publication evidence (first media, a signed binding, or speech/sound Live heard) are 0; active/ended listed public streams with that evidence are 1)
 *   GET  /managed-streams?after_id&limit (unlisted 1/0), /channels?after_id&limit, /channels/by-user/:userId
 *   GET  /channels/:id/policy                → { channel, settings, moderator_ids, language }
 *   GET  /channels/:id/approved-ip?ip        → { approved }
 *   GET  /bans?version                       → { version, bans } | { version, unchanged: true }
 *   POST /decor {user_ids}                   → { decor: { id: { cosmetic } } } (from OpenVibe.Inventory, 100 per read)
 *   GET  /settings                           → { settings } (tts_*, GIF and soundboard keys only)
 *   GET  /anon/:num, /anon-first-seen?ip     → { first_seen }
 *   GET  /tts-audio/:file                    → a clip from the arena voice cache
 *
 * /internal/chat-effects/*   capability live.chat_effects.write — side effects
 *   anon, ip-log, viewer-counts, viewer-snapshots, user-color, ban, approve-ip, channel-settings,
 *   alert-sound, ensure-channel, site-settings, chat-message, ai/mod-command, arena-command,
 *   media-queue, hardware, robot-speech, bench-vote, paste, translate, notify/dm, notify/dm-read, notify/call-invite, asset-sync
 *
 * Every effect that acts for a person re-checks that person here (moderator, owner, admin) — Chat
 * checked first; Live does not take its word for it.
 */
const express = require('express');
const fs = require('fs');
const path = require('path');
const db = require('../db/database');
const siteConfig = require('../admin/site-config');
const config = require('../config');
const permissions = require('../auth/permissions');
const { guard } = require('../net/service-guard');

const contextRouter = express.Router();
const effectsRouter = express.Router();

const int = (v, d = 0) => { const n = parseInt(v, 10); return Number.isFinite(n) ? n : d; };
const pageArgs = (req) => ({ after: Math.max(0, int(req.query.after_id)), limit: Math.min(5000, Math.max(1, int(req.query.limit, 1000))) });
const fail = (res, status, error) => res.status(status).json({ error });

// ── Projections ─────────────────────────────────────────────────

const SUBJECT_SQL = "(SELECT la.subject_id FROM linked_accounts la WHERE la.user_id = u.id AND la.service = 'network' AND la.subject_id IS NOT NULL ORDER BY la.id DESC LIMIT 1)";
const USER_SQL = `SELECT u.id, u.username, u.display_name, u.avatar_url, u.profile_color, u.role, u.is_banned, u.ban_reason,
        COALESCE(u.is_owner, 0) AS is_owner, u.created_at, linked.subject_id, p.revision AS identity_revision
    FROM users u
    LEFT JOIN LATERAL (SELECT ${SUBJECT_SQL} AS subject_id) linked ON TRUE
    LEFT JOIN subject_projection p ON p.subject_id = linked.subject_id`;
// Archive eligibility is separate from the stream projection itself. Require publication
// evidence for this row and a known, currently public classification, including for ended streams.
const ARCHIVE_PUBLIC_SQL = `CASE WHEN
    NOT EXISTS (SELECT 1 FROM stream_openre_reservations r WHERE r.stream_id = s.id AND r.published_at IS NULL)
    AND EXISTS (SELECT 1 FROM users u WHERE u.id = s.user_id AND u.deleted_at IS NULL AND u.is_banned = 0 AND u.is_test = 0)
    -- An unlisted slot (0078), or the kept switch of a deleted one (0079), is told to nobody: its chat is not archived.
    AND ${db.listedSql('s')}
    AND (
        EXISTS (SELECT 1 FROM stream_openre_reservations r
                WHERE r.stream_id = s.id AND ov_ts(r.published_at) IS NOT NULL)
        OR EXISTS (SELECT 1 FROM openre_sessions os
                   WHERE os.stream_id = s.id AND os.managed_stream_id = s.managed_stream_id
                     AND os.state IN ('live', 'ended', 'failed') AND ov_ts(os.confirmed_at) IS NOT NULL)
        -- The ingest's first-media stamp, even in the second the stream started (an RTMP publish stamps both).
        -- Migration 0058 copied started_at into older rows: 0090 marks that copy, and a copy is not evidence.
        OR (s.media_seen_at IS NOT NULL AND s.media_seen_copied IS FALSE)
        -- Older streams keep their history when Live's own audio capture heard them: timeline-job writes
        -- speech and sound rows only from the stream's media, decoded on the server.
        OR EXISTS (SELECT 1 FROM stream_timeline_events te
                   WHERE te.stream_id = s.id AND te.kind IN ('speech', 'sound'))
    )
    AND (
        -- Native personal-key sessions may have no slot. Only the protocols that are
        -- not agent protocols identify these rows; an untyped WebRTC row stays unknown.
        (s.managed_stream_id IS NULL AND s.protocol IN ('rtmp', 'jsmpeg'))
        OR EXISTS (
            SELECT 1 FROM managed_streams ms
            WHERE ms.id = s.managed_stream_id AND ms.user_id = s.user_id
              AND (
                  (ms.kind = 'normal' AND NOT EXISTS (
                      SELECT 1 FROM agent_streams a WHERE a.managed_stream_id = ms.id))
                  OR (ms.kind = 'agent' AND EXISTS (
                      SELECT 1 FROM agent_streams a
                      JOIN stream_dataset_eligibility prior ON prior.stream_id = s.id
                      WHERE a.managed_stream_id = ms.id AND a.visibility = 'public' AND a.curtain_up = 0
                        AND prior.eligible_at_start IS TRUE AND prior.public_whole_session IS TRUE))
              )
        )
    )
 THEN 1 ELSE 0 END`;
// broadcast_id joins resumed stream parts into one broadcast; Chat's event chain needs it.
// unlisted (1/0, migration 0078) is the slot's switch, read fresh on every row, and kept on its sessions when an unlisted
// slot is deleted (0079): the rooms, relays and read aloud keep every stream, and Chat's public places (the count, the
// cards, the room list, its page, llms.txt) leave out a 1.
const STREAM_SQL = `SELECT s.id, s.user_id, s.channel_id, s.managed_stream_id, s.broadcast_id, s.title, s.is_live, s.started_at, s.ended_at, s.created_at,
        CASE WHEN ${db.listedSql('s')} THEN 0 ELSE 1 END AS unlisted, ${ARCHIVE_PUBLIC_SQL} AS archive_public FROM streams s`;
const MS_SQL = 'SELECT id, user_id, slug, title, sort_order, created_at, CASE WHEN unlisted THEN 1 ELSE 0 END AS unlisted FROM managed_streams';
const CHANNEL_SQL = 'SELECT id, user_id, title, emote_sources FROM channels';

/** The chat projection of a user row (no secrets: no email, password, stream key, balances). */
async function userProjection(user, subjectId) {
    if (!user) return null;
    // Read names, linked subject, and revision in one snapshot; never stamp an
    // older auth result's names with a revision read after a concurrent rename.
    const projected = await db.get(`${USER_SQL} WHERE u.id = ?`, [user.id]);
    const subject = subjectId || projected?.subject_id || user.subject_id || null;
    const sameSubject = projected && (projected.subject_id || null) === subject;
    return {
        id: user.id, username: sameSubject ? projected.username : user.username,
        display_name: sameSubject ? projected.display_name : user.display_name,
        identity_revision: sameSubject ? projected.identity_revision : null, avatar_url: user.avatar_url || null,
        profile_color: user.profile_color || null, role: user.role, is_banned: user.is_banned ? 1 : 0, ban_reason: user.ban_reason || null,
        is_owner: user.is_owner ? 1 : 0, created_at: user.created_at, subject_id: subject,
    };
}

contextRouter.use(guard('live.chat_context.read'));

// Resolve a browser/bot token exactly as Live's requireAuth / authenticateWs do.
contextRouter.post('/auth', async (req, res) => {
    const token = String((req.body && req.body.token) || '');
    if (!token) return res.json({ user: null, reason: 'invalid' });
    const auth = require('../auth/auth');
    const apiUser = await auth.authenticateApiToken(token);
    if (apiUser) {
        const user = { ...await userProjection(apiUser), auth_source: 'api_token', scopes: apiUser.scopes || [] };
        return res.json({ user, expires_at: null, reason: null });
    }
    const r = await auth.verifyTokenWithReason(token);
    if (!r.ok) return res.json({ user: null, reason: 'invalid' });
    const user = await auth.resolveNetworkUser(r.decoded);
    if (!user) return res.json({ user: null, reason: 'unresolved' });
    res.json({
        user: { ...await userProjection(user, r.decoded.subject_id), auth_source: 'network' },
        expires_at: typeof r.decoded.exp === 'number' ? new Date(r.decoded.exp * 1000).toISOString() : null,
        reason: null,
    });
});

contextRouter.get('/users', async (req, res) => {
    const { after, limit } = pageArgs(req);
    res.json({ rows: await db.all(`${USER_SQL} WHERE u.id > ? ORDER BY u.id LIMIT ?`, [after, limit]) });
});

contextRouter.post('/users/lookup', async (req, res) => {
    const ids = (Array.isArray(req.body?.ids) ? req.body.ids : []).map(Number).filter(Number.isInteger).slice(0, 500);
    const names = (Array.isArray(req.body?.usernames) ? req.body.usernames : []).map(String).slice(0, 100);
    const rows = [];
    if (ids.length) rows.push(...await db.all(`${USER_SQL} WHERE u.id = ANY(?)`, [ids]));
    if (names.length) rows.push(...await db.all(`${USER_SQL} WHERE lower(u.username) = ANY(?)`, [names.map((n) => n.toLowerCase())]));
    res.json({ users: rows });
});

contextRouter.get('/users/profile', async (req, res) => {
    // The same card /api/chat/user/:username/profile built in Live.
    try {
        const name = String(req.query.username || '');
        const user = await db.getUserByUsername(name);
        if (!user) return fail(res, 404, 'User not found');
        const profile = await db.getUserProfile(user.id);
        if (!profile) return fail(res, 404, 'Profile not found');
        // Vibes (real money) and presence stay with the user. No OpenCoins: they are each person's Network wallet.
        const viewerId = int(req.query.viewer_id, 0);
        if (!viewerId || viewerId !== user.id) {
            delete profile.openvibe_bucks_balance;
            delete profile.last_seen;
        }
        // Legacy game skills, read-only (never creates a game_players row)
        const game = await db.getLegacyGameProfile(user.id);
        if (game) profile.game = game;
        const levels = await require('../levels/client').batchForUsers([user.id]);
        if (levels[user.id]) profile.level = levels[user.id];
        res.json(profile);
    } catch (err) {
        fail(res, 500, 'Failed to get profile');
    }
});

contextRouter.get('/users/:id/follows', async (req, res) => {
    res.json({ streamer_ids: (await db.all('SELECT streamer_id FROM follows WHERE follower_id = ?', [int(req.params.id)])).map((r) => r.streamer_id) });
});

// Sub-only chat (OpenVibe.Chat): does this person hold an ACTIVE subscription to this streamer's
// channel? OpenVibe.Billing's entitlement, read fresh here (db.isActiveSubscriber answers from its short cache).
// Network VIP is not a subscription.
// The person by Live user id or by Network subject. Chat caches the answer briefly and treats a
// failed read as "no" for everyone but the room's moderators.
contextRouter.get('/subscriber', async (req, res) => {
    const streamerId = int(req.query.streamer_id);
    let userId = int(req.query.user_id);
    if (!userId && req.query.subject) {
        userId = (await db.get("SELECT user_id FROM linked_accounts WHERE service = 'network' AND subject_id = ? ORDER BY id DESC LIMIT 1", [String(req.query.subject)]))?.user_id || 0;
        if (!userId) return res.json({ subscriber: false, user_id: null, streamer_id: streamerId || null });
    }
    if (!userId || !streamerId) return fail(res, 400, 'user_id (or subject) and streamer_id required');
    try {
        await require('../monetization/billing-actions').refreshEntitlement(userId, streamerId).catch(() => {});
        res.json({ subscriber: !!await db.isActiveSubscriber(userId, streamerId), user_id: userId, streamer_id: streamerId });
    } catch (err) {
        fail(res, 500, 'subscription lookup failed');
    }
});

contextRouter.get('/streams', async (req, res) => {
    const { after, limit } = pageArgs(req);
    res.json({ rows: await db.all(`${STREAM_SQL} WHERE id > ? ORDER BY id LIMIT ?`, [after, limit]) });
});
// Live now, plus anything that ended in the last quarter hour (so Chat sees it go offline).
contextRouter.get('/streams/active', async (req, res) => {
    res.json({ rows: await db.all(`${STREAM_SQL} WHERE is_live = 1 OR (ended_at IS NOT NULL AND ended_at >= datetime('now', '-15 minutes'))`) });
});
contextRouter.get('/streams/:id', async (req, res) => {
    const stream = await db.get(`${STREAM_SQL} WHERE id = ?`, [int(req.params.id)]);
    if (!stream) return res.json({ stream: null });
    res.json({
        stream,
        owner: await db.get(`${USER_SQL} WHERE u.id = ?`, [stream.user_id]) || null,
        managed_stream: stream.managed_stream_id ? (await db.get(`${MS_SQL} WHERE id = ?`, [stream.managed_stream_id]) || null) : null,
        channel: stream.channel_id ? (await db.get(`${CHANNEL_SQL} WHERE id = ?`, [stream.channel_id]) || null) : (await db.get(`${CHANNEL_SQL} WHERE user_id = ?`, [stream.user_id]) || null),
    });
});

contextRouter.get('/managed-streams', async (req, res) => {
    const { after, limit } = pageArgs(req);
    res.json({ rows: await db.all(`${MS_SQL} WHERE id > ? ORDER BY id LIMIT ?`, [after, limit]) });
});

contextRouter.get('/channels', async (req, res) => {
    const { after, limit } = pageArgs(req);
    res.json({ rows: await db.all(`${CHANNEL_SQL} WHERE id > ? ORDER BY id LIMIT ?`, [after, limit]) });
});
contextRouter.get('/channels/by-user/:userId', async (req, res) => {
    res.json({ channel: await db.get(`${CHANNEL_SQL} WHERE user_id = ?`, [int(req.params.userId)]) || null });
});
contextRouter.get('/channels/:id/policy', async (req, res) => {
    // OpenVibe.Chat owns channel_moderation_settings and channel_moderators (roadmap T3) and reads
    // them locally; Live answers only the channel row and the language it owns.
    const channelId = int(req.params.id);
    const channel = await db.get(`${CHANNEL_SQL} WHERE id = ?`, [channelId]) || null;
    let language = 'en';
    try { if (channel) language = await require('../i18n/translate').channelLanguage(channel.user_id) || 'en'; } catch { language = 'en'; }
    res.json({ channel, language });
});
contextRouter.get('/channels/:id/approved-ip', async (req, res) => {
    res.json({ approved: await db.isIpApproved(int(req.params.id), String(req.query.ip || '')) });
});

// Active bans (user, IP and CIDR rows). `version` changes whenever the table does, so an
// unchanged table is one small answer.
contextRouter.get('/bans', async (req, res) => {
    const v = await db.get('SELECT COUNT(*) AS c, COALESCE(MAX(id), 0) AS m, COALESCE(SUM(id * 7 + COALESCE(stream_id, 0) + LENGTH(COALESCE(expires_at, \'\'))), 0)::bigint AS s FROM bans');
    const version = `${v.c}:${v.m}:${v.s}`;
    if (req.query.version && String(req.query.version) === version) return res.json({ version, unchanged: true });
    res.json({
        version,
        bans: await db.all('SELECT id, stream_id, user_id, ip_address, anon_id, expires_at FROM bans WHERE expires_at IS NULL OR datetime(expires_at) > ov_now()'),
    });
});

// The legacy game's chat tags left with it: nothing has equipped one since, so a decor entry is the cosmetics alone
// (OpenVibe.Chat reads a missing tag as none).
contextRouter.post('/decor', async (req, res) => {
    const ids = [...new Set((Array.isArray(req.body?.user_ids) ? req.body.user_ids : []).map(Number).filter(Number.isInteger))].slice(0, 500);
    // Everyone's subject in one read, shared by both lookups. A failed read is an error, not "nobody has decor".
    let subjects;
    try { subjects = await require('../auth/identity-sync').subjectsOf(ids); } catch { return fail(res, 503, 'decor unavailable'); }
    const [profiles, levels] = await Promise.all([require('../monetization/cosmetics').getCosmeticProfiles(ids, { subjects }), require('../levels/client').batchForUsers(ids, { subjects })]);
    const decor = {};
    for (const id of ids) decor[id] = { cosmetic: profiles[id] || {}, ...(levels[id] ? { level: levels[id] } : {}) };
    res.json({ decor });
});

// Site settings chat reads (TTS config, GIF provider keys, the 101soundboards key) — nothing else.
const CHAT_SETTING_KEYS = new Set(['gif_tenor_api_key', 'gif_giphy_api_key', 'soundboard_101_api_key']);
const isChatSetting = (k) => CHAT_SETTING_KEYS.has(k) || /^tts_[a-z0-9_]+$/.test(k);
contextRouter.get('/settings', async (req, res) => {
    const settings = {};
    for (const r of await db.all("SELECT key FROM site_settings WHERE key ILIKE 'tts\\_%' ESCAPE '\\' OR key IN ('gif_tenor_api_key', 'gif_giphy_api_key', 'soundboard_101_api_key')")) {
        if (isChatSetting(r.key)) settings[r.key] = await db.getSetting(r.key);
    }
    res.json({ settings });
});

contextRouter.get('/anon/:num', async (req, res) => {
    res.json({ first_seen: (await db.get('SELECT created_at FROM anon_ip_mappings WHERE anon_num = ?', [int(req.params.num)]))?.created_at || null });
});
contextRouter.get('/anon-first-seen', async (req, res) => {
    res.json({ first_seen: await db.getAnonFirstSeen(String(req.query.ip || '')) });
});

contextRouter.get('/tts-audio/:file', (req, res) => {
    try {
        const hit = require('../rundown/voice').cachedByName(req.params.file);
        if (!hit) return fail(res, 404, 'No such clip');
        res.set({ 'Content-Type': hit.mimeType });
        require('stream').pipeline(require('fs').createReadStream(hit.path), res, () => {});   // closes the file when the listener leaves
    } catch (err) { fail(res, 500, err.message); }
});

// ── Effects ────────────────────────────────────────────────────

// Only a token carrying live.chat_effects.write gets in: a rehearsal Chat without that grant can never
// award coins, post to AI viewers or change Live's rows.
effectsRouter.use(guard('live.chat_effects.write'));

const chatDelivery = () => require('./chat-delivery');
const actorOf = async (id) => (id ? await db.getUserById(id) : null);

effectsRouter.post('/anon', async (req, res) => {
    const ip = String(req.body?.ip || '');
    if (!ip) return fail(res, 400, 'ip required');
    try { res.json(await chatDelivery().resolveAnon(ip)); } catch (err) { fail(res, 500, err.message); }
});

effectsRouter.post('/ip-log', async (req, res) => {
    const entries = Array.isArray(req.body?.entries) ? req.body.entries.slice(0, 1000) : [];
    let ipUtils = null;
    try { ipUtils = require('../admin/ip-utils'); } catch { /* */ }
    for (const e of entries) {
        try {
            const geo = ipUtils ? ipUtils.enrichIp(e.ip) : null;
            await db.logIp({ userId: e.userId || null, anonId: e.anonId || null, ip: e.ip, action: e.action || 'chat', geo });
        } catch { /* non-critical */ }
    }
    res.json({ ok: true, logged: entries.length });
});

effectsRouter.post('/viewer-counts', async (req, res) => {
    for (const [sid, count] of Object.entries(req.body?.counts || {})) {
        try { await db.updateViewerCount(int(sid), Math.max(0, int(count))); } catch { /* */ }
    }
    res.json({ ok: true });
});

// 12-13: each live stream's chat totals are refreshed from Chat beside its snapshot, once a minute at most, so the
// stream-ended event carries them (db.refreshLiveChatTotals). Not awaited: Chat's answer never slows this route.
const chatTotalsAt = new Map();
const CHAT_TOTALS_EVERY_MS = 60_000;
function refreshChatTotals(streamId, now = Date.now()) {
    if (!streamId || now - (chatTotalsAt.get(streamId) || 0) < CHAT_TOTALS_EVERY_MS) return false;
    chatTotalsAt.set(streamId, now);
    if (chatTotalsAt.size > 2000) chatTotalsAt.delete(chatTotalsAt.keys().next().value);
    Promise.resolve().then(() => require('./chat-reads').streamStats(streamId))
        .then((t) => (t ? db.refreshLiveChatTotals(streamId, t.chatters, t.messages) : null))
        .catch(() => { /* the next snapshot tries again */ });
    return true;
}
effectsRouter.post('/viewer-snapshots', async (req, res) => {
    for (const s of (Array.isArray(req.body?.snapshots) ? req.body.snapshots : []).slice(0, 1000)) {
        try {
            const sid = int(s.stream_id);
            const ai = require('../ai/viewers/engine').activeViewerCount(sid);
            await db.insertViewerSnapshot(sid, Math.max(0, int(s.viewer_count)), Math.max(0, int(s.chat_messages_5m)), ai);
        } catch { /* */ }
        refreshChatTotals(int(s.stream_id));
    }
    res.json({ ok: true });
});

// /color: the user changes their own color.
effectsRouter.post('/user-color', async (req, res) => {
    const userId = int(req.body?.user_id);
    const color = String(req.body?.color || '');
    if (!userId || !/^#[0-9a-fA-F]{6}$/.test(color)) return fail(res, 400, 'user_id and a #rrggbb color required');
    await db.run('UPDATE users SET profile_color = ? WHERE id = ?', [color, userId]);
    res.json({ ok: true });
});

// /ban, /timeout, /unban from chat. The moderator is checked again: global staff, or a
// moderator of the stream chat decided on (for an offline channel room, its latest stream).
effectsRouter.post('/ban', async (req, res) => {
    const b = req.body || {};
    const actor = await actorOf(int(b.actor_user_id));
    const modStream = int(b.moderation_stream_id) || null;
    const allowed = actor && !actor.is_banned && (permissions.isGlobalModOrAbove(actor) || (modStream && await permissions.canModerateStream(actor, modStream)));
    if (!allowed) return fail(res, 403, 'You do not have permission.');
    const streamId = b.stream_id != null ? int(b.stream_id) || null : null;
    // A null stream id is a SITE-WIDE ban (or lifts one): global staff only. A channel moderator
    // acts on the stream they moderate, never on another channel's.
    const staff = permissions.isGlobalModOrAbove(actor);
    if (!staff && (!streamId || !(await permissions.canModerateStream(actor, streamId)))) return fail(res, 403, 'You do not have permission.');
    if (b.action === 'unban') {
        const userId = int(b.user_id);
        if (!userId) return fail(res, 400, 'user_id required');
        // Lifting a site-wide ban is the owner's alone (2026-11-13), from chat as from the staff console.
        if (!streamId && !permissions.isOwner(actor)) return fail(res, 403, 'Only the owner can lift a site-wide ban.');
        if (streamId) {
            await db.run('DELETE FROM bans WHERE user_id = ? AND stream_id = ?', [userId, streamId]);
            return res.json({ ok: true });
        }
        // The owner's /unban in global chat lifts a site ban as the staff console does (site-bans.js): the account's
        // site rows, its flag, and the address rows written with its bans, in one transaction. A failure changes nothing
        // and answers 500, so Chat never confirms an unban that did not happen.
        try {
            await db.tx(() => require('../admin/site-bans').liftSiteAccountBans(userId));
        } catch (err) {
            console.error('[Chat effects] site unban failed:', err.message);
            return fail(res, 500, 'Could not lift the ban');
        } finally {
            db.invalidateIpBanCache();
            require('../auth/usernames').invalidateChannels();
        }
        return res.json({ ok: true });
    }
    if (b.action !== 'ban') return fail(res, 400, 'action must be ban or unban');
    if (b.user_id) {
        const target = await db.getUserById(int(b.user_id));
        if (!target) return fail(res, 404, 'User not found');
        // Prevent non-admins from banning admins
        if (permissions.isGlobalModOrAbove(target) && target.role === 'admin' && !permissions.isAdmin(actor)) return fail(res, 403, 'You cannot ban an admin.');
        await db.run('INSERT INTO bans (stream_id, user_id, reason, banned_by, expires_at) VALUES (?, ?, ?, ?, ?)',
            [streamId, target.id, String(b.reason || 'Banned by moderator').slice(0, 200), actor.id, b.expires_at || null]);
    } else if (b.ip_address) {
        await db.run('INSERT INTO bans (stream_id, ip_address, anon_id, reason, banned_by) VALUES (?, ?, ?, ?, ?)',
            [streamId, String(b.ip_address), b.anon_id ? String(b.anon_id) : null, String(b.reason || 'Banned by moderator').slice(0, 200), actor.id]);
    } else {
        return fail(res, 400, 'user_id or ip_address required');
    }
    res.json({ ok: true });
});

// IP approval mode: an address that chatted here before is approved automatically ('auto_existing').
effectsRouter.post('/approve-ip', async (req, res) => {
    const channelId = int(req.body?.channel_id);
    const ip = String(req.body?.ip || '');
    if (!channelId || !ip) return fail(res, 400, 'channel_id and ip required');
    await db.approveIp(channelId, ip, req.body.approved_by ? int(req.body.approved_by) : null, String(req.body.source || 'auto').slice(0, 32));
    res.json({ ok: true });
});

// The channel's emote-source switches (channels.emote_sources, a Live-owned column): OpenVibe.Chat
// persists nothing here itself, its PUT /api/emotes/sources asks Live to write the row.
// (The /channel-settings and /alert-sound effects were retired with roadmap T3: Chat owns
// channel_moderation_settings and writes it locally now.)
effectsRouter.post('/channel-emote-sources', async (req, res) => {
    const userId = int(req.body?.user_id);
    const sources = req.body?.sources;
    if (!userId || !await db.getUserById(userId)) return fail(res, 404, 'User not found');
    if (!sources || typeof sources !== 'object' || Array.isArray(sources)) return fail(res, 400, 'sources object required');
    await db.updateChannel(userId, { emote_sources: JSON.stringify(sources) });
    res.json({ ok: true });
});

effectsRouter.post('/ensure-channel', async (req, res) => {
    const userId = int(req.body?.user_id);
    if (!userId || !await db.getUserById(userId)) return fail(res, 404, 'User not found');
    const ch = await db.ensureChannel(userId);
    res.json({ channel: ch ? { id: ch.id, user_id: ch.user_id, title: ch.title } : null });
});

// TTS admin settings: admins; credentials only the owner (Live's /api/tts/admin/settings rules).
effectsRouter.post('/site-settings', async (req, res) => {
    const actor = await actorOf(int(req.body?.actor_user_id));
    if (!permissions.can(actor, 'staff.site.configure')) return fail(res, 403, 'Admin access required');
    const allowed = ['tts_enabled', 'tts_provider', 'tts_google_api_key', 'tts_google_service_account', 'tts_aws_access_key_id', 'tts_aws_secret_access_key', 'tts_aws_region', 'tts_max_length', 'tts_max_queue_per_user', 'tts_max_queue_global', 'tts_default_voice'];
    const secret = new Set(['tts_google_api_key', 'tts_google_service_account', 'tts_aws_access_key_id', 'tts_aws_secret_access_key']);
    const owner = permissions.isOwner(actor);
    const set = {};
    for (const [key, value] of Object.entries(req.body.settings || {})) {
        if (!allowed.includes(key)) continue;
        if (secret.has(key) && !owner) continue;
        if (secret.has(key) && typeof value === 'string' && /^••••/.test(value)) continue;
        set[key] = value;
    }
    // D11: these are configuration (the credentials are secret-class): one revision in the store, which seals a
    // secret and never writes its value to site_settings.
    if (Object.keys(set).length) await siteConfig.change({ set }, { actor: siteConfig.actorOf(actor), reason: 'Chat TTS settings' });
    try { require('./tts-engine').invalidateSettingsCache(); } catch { /* */ }
    res.json({ ok: true, updated: Object.keys(set).length });
});

// One real chat line: OpenCoins chat bonus, AI chat viewers, the PowerChat overlay relay.
effectsRouter.post('/chat-message', async (req, res) => {
    const b = req.body || {};
    let coin = null;
    if (b.award && b.user_id && b.stream_id) {
        try { coin = await require('../monetization/opencoins').awardChat(int(b.user_id), int(b.stream_id)); } catch { coin = null; }
    }
    if (b.ai && b.stream_id) {
        try {
            await require('../integrations/ai-chatbot-service').onRealChatMessage(int(b.stream_id), {
                username: b.username,
                message: b.message,
                userId: b.user_id || null,
                anonId: b.anon_id || null,
                isStreamer: !!b.is_streamer,
                isMod: !!b.is_mod,
                msgId: b.msg_id || null,
                channelUserId: b.channel_user_id || null,
            });
        } catch { /* non-critical */ }
    }
    if (b.powerchat && b.channel_user_id && b.powerchat_chat) {
        try {
            const pc = require('../integrations/powerchat-platform');
            const channelUserId = int(b.channel_user_id);
            if (await pc.channelRelayEnabled(channelUserId, b.stream_id || null)) {
                let isSub = false;
                try { isSub = !!(b.user_id && await db.isActiveSubscriber(int(b.user_id), channelUserId)); } catch { /* */ }
                const c = b.powerchat_chat;
                await pc.forwardChat(channelUserId, {
                    chatterName: c.chatterName,
                    externalChatterId: c.externalChatterId,
                    message: c.message,
                    // The stored line's id: a repeated effect is deduped, not shown twice.
                    messageId: pc.chatMessageId(b.msg_id),
                    avatarUrl: c.avatarUrl || undefined,
                    isModerator: !!c.isModerator,
                    isSubscriber: isSub,
                });
            }
        } catch { /* non-critical */ }
    }
    // A chat command can be an Element trigger (Elements, stage 1): the same run authorises it, with the
    // chatter as the presser. Commands are rare; a non-command returns after one string check.
    if (b.channel_user_id && b.message) {
        try {
            await require('../elements/press').fromChat({
                channelUserId: int(b.channel_user_id),
                user: { id: b.user_id ? int(b.user_id) : null, isMod: !!b.is_mod, isStreamer: !!b.is_streamer },
                text: String(b.message).slice(0, 400),
            });
        } catch (e) { console.warn('[Elements] chat command:', e && e.message); }
    }
    res.json({ coin });
});

effectsRouter.post('/ai/mod-command', async (req, res) => {
    try {
        const engine = require('../integrations/ai-chatbot-service');
        const reply = engine.onModCommand
            ? await engine.onModCommand(req.body.channel_user_id || null, req.body.stream_id || null, Array.isArray(req.body.args) ? req.body.args : [], { by: req.body.by })
            : 'AI viewers: command not supported by this engine.';
        res.json({ reply: reply || null });
    } catch (err) { fail(res, 400, err.message); }
});

// !hype / !beef / !arena: room lines go to Chat's typed events; the sender-only replies come back in this
// response as `replies` (Chat has no per-connection ingress; Chat sends them to the sender's socket). The
// answer waits for the command's own lookups, so a reply made after one (!arena's fighter card) is in it.
effectsRouter.post('/arena-command', async (req, res) => {
    const client = req.body?.client || {};
    const delivery = require('./chat-delivery');
    const replies = [];
    let work = null;
    const shim = {
        sendTo: (_ws, payload) => { replies.push(payload); },
        broadcastToStream: async (streamId, payload) => await delivery.event({ kind: 'stream', id: streamId }, payload),
        track: (p) => { work = p; },
    };
    let handled = false;
    try { handled = await require('../rundown/chat-commands').handle(shim, null, client, String(req.body.cmd || ''), Array.isArray(req.body.parts) ? req.body.parts : []); } catch (e) { console.warn('[Arena] chat command:', e.message); }
    if (work) { try { await work; } catch { /* the command answers its own errors */ } }
    res.json(replies.length ? { handled: !!handled, replies } : { handled: !!handled });
});

// !sr / !queue / !np / !skip — the media queue is Live's.
effectsRouter.post('/media-queue', async (req, res) => {
    const b = req.body || {};
    const mediaQueue = require('../media/media-queue');
    const streamerId = int(b.streamerId);
    if (!streamerId) return fail(res, 400, 'streamerId required');
    try {
        if (b.op === 'add') {
            // Chat names a viewer signed in with an hbt_ API token (a bot's) `authSource: 'api_token'`: such a request
            // never pays in Vibes or OpenCoins, as at POST /api/media/request (media-queue.addRequest).
            const request = await mediaQueue.addRequest({ streamerId, streamId: int(b.streamId) || null, userId: int(b.userId), username: String(b.username || ''), input: String(b.input || ''),
                apiToken: b.authSource === 'api_token' });
            return res.json({ request });
        }
        if (b.op === 'state') return res.json({ state: await mediaQueue.getState(streamerId) });
        if (b.op === 'skip') {
            const actor = await actorOf(int(b.actorUserId));
            const streamId = int(b.streamId) || null;
            const allowed = actor && (actor.id === streamerId || permissions.isGlobalModOrAbove(actor) || (streamId && await permissions.canModerateStream(actor, streamId)));
            if (!allowed) return fail(res, 403, 'Only the streamer or a moderator can skip media.');
            const ended = await mediaQueue.finishCurrent(streamerId, 'skipped');
            const next = await mediaQueue.startNext(streamerId);
            return res.json({ ended: ended || null, next: next || null });
        }
        fail(res, 400, 'unknown op');
    } catch (err) {
        if (err && err.code === 'api_token_refused') return res.status(403).json({ error: err.message, code: err.code });
        fail(res, 400, err.message || 'Media command failed.');
    }
});

// !forward, !say … : a channel's chat commands drive the OpenVibe.Bot robot the channel is bound to (channels.bot_robot_id),
// through Bot's gate as the viewer who typed them (server/bot/bot-client.js): the robot's access policy, queue, turn
// budget and cooldowns all apply, and Bot audits every one. Live keeps no robot code and no control socket
// (plan T15). OpenVibe.Chat names the viewer by Network subject (`from_subject`); a viewer who is not signed in cannot
// drive a robot. Each motion is a short pulse: Bot clamps `ms` to the profile's max_command_ms and the device stops
// by itself after it. A per-viewer cooldown keeps a chat flood from queueing faster than a held key.
const CHAT_ROBOT_COMMANDS = {
    forward: { kind: 'drive', value: { throttle: 0.6 } },
    backward: { kind: 'drive', value: { throttle: -0.6 } },
    turn_left: { kind: 'drive', value: { steer: -0.7 } },
    turn_right: { kind: 'drive', value: { steer: 0.7 } },
    lift_up: { kind: 'actuator', value: { name: 'lift', value: 1 } },
    lift_down: { kind: 'actuator', value: { name: 'lift', value: -1 } },
};
// The camera words (!headup, !lookleft, !lookcenter …) point the head at a fixed spot on any head: server/bot/chat-look.js.
// A robot made of buttons (OpenVibe.Bot's generic relay, or a local profile: Maticus's Cozmo Hobo, 2026-10-26, "chat
// commands do nothing on my button robot") has no drive or actuator, and Bot refuses those as bot.command_not_allowed
// before anything is spent. The chat word is then pressed as the robot's button of the same name (forward, turn_left,
// head_up …), and `button:<name>` (OpenVibe.Chat's !<word> that is not a channel sound) presses any other button. A
// hold button needs a press and a release: Bot says so (bot.invalid_input) to a plain press, the answer is remembered
// per robot, and the release follows the pulse.
const BUTTON_NAME_RE = /^[a-z0-9][a-z0-9_.-]{0,39}$/;
const buttonHold = new Map();   // `${robot}:${name}` → true for a hold button
const CHAT_ROBOT_MS = 600;
const HARDWARE_COOLDOWN_MS = 250;
const SUBJECT_RE = /^usr_[0-9A-HJKMNP-TV-Z]{26}$/;
const hardwareLast = new Map();   // `${streamer}:${viewer}` → last command ms
effectsRouter.post('/bench-vote', async (req, res) => {
    const streamId = int(req.body?.stream_id);
    const userId = int(req.body?.viewer_user_id);
    const choice = String(req.body?.choice || '');
    try {
        const out = await require('../bench-stream/service').vote({ streamId, userId, choice });
        res.json(out);
    } catch (err) {
        console.warn('[BenchStream] vote:', err.message);
        res.status(503).json({ ok: false, message: 'Bench could not count that vote.' });
    }
});
// What a refusal from Bot means, in chat words: server/bot/robot-refusals.js (the deck's head presets say the same).
const { ROBOT_REFUSALS, refusalWords } = require('../bot/robot-refusals');
async function pressButton(bot, robotId, subject, name) {
    const key = `${robotId}:${name}`;
    const press = (hold) => bot.command(robotId, subject, { id: `chat-${require('crypto').randomUUID()}`, kind: 'button', value: hold ? { name, state: 'down' } : { name }, ...(hold ? { ms: CHAT_ROBOT_MS } : {}) });
    let hold = buttonHold.get(key) === true;
    let out;
    try { out = await press(hold); } catch (err) {
        if (hold || !(err instanceof bot.BotRefusal) || err.code !== 'bot.invalid_input') throw err;
        hold = true;
        buttonHold.set(key, true);
        if (buttonHold.size > 2000) buttonHold.delete(buttonHold.keys().next().value);
        out = await press(true);
    }
    if (hold) {
        // Bot stops it at the deadline anyway; the release ends it on time and frees the button for the next press.
        setTimeout(() => bot.command(robotId, subject, { id: `chat-${require('crypto').randomUUID()}`, kind: 'button', value: { name, state: 'up' } }).catch(() => {}), CHAT_ROBOT_MS).unref();
    }
    return out;
}

// !drive / !join / !line / !turn get the viewer in the robot's line, and !leave takes them out (11-23, LOOI viewer turns),
// on a robot that takes turns: OpenVibe.Chat sends an unknown !word as button:<word>, and these words are the line's
// before any button of the same name. Bot then tells them, through Network's notifications, when their turn starts.
const LINE_WORDS = { drive: 'join', join: 'join', line: 'join', turn: 'join', leave: 'leave' };
function lineWords(queue, action) {
    if (action === 'leave') return 'You left the line for the robot.';
    if (queue && queue.active) {
        const left = queue.turn_ends_at ? Math.max(0, Math.round((Date.parse(queue.turn_ends_at) - Date.now()) / 1000)) : null;
        return `It is your turn at the robot${left != null ? ` for ${left} s` : ''}: drive with !forward, !backward, !turn_left and !turn_right, or the controls under the stream.`;
    }
    if (queue && queue.position > 0) return `You are #${queue.position} in line for the robot. We will tell you when your turn starts.`;
    return 'You are in line for the robot.';
}

// The robot a chat word or TTS clip goes to (streamRobotFor): { robot } (null: none), or { unavailable: true } when a
// lookup it needs failed (the database, Network or Bot did not answer). An outage answers robot_unavailable, never
// no_robot: Chat stays quiet for two minutes on a no and only 20 s on an outage, and tells the chatter which it was.
async function wordRobot(channel, streamId) {
    if (!channel) return { robot: null };
    try { return { robot: await require('../bot/slot-robots').streamRobotFor(channel, streamId) }; }
    catch { return { unavailable: true }; }
}
const ROBOT_UNAVAILABLE = { ok: false, reason: 'robot_unavailable', message: 'The robot service did not answer. Try again in a moment.' };

// The robot is the one over the video the chatter watches (plan card 84): Chat may name that stream (`stream_id`). With
// LIVE_CHAT_STREAM_ROBOT=1 (off by default) a named stream sends only to the robot its slot shows, and only when the
// channel's owner owns or runs that robot on Bot; anything else is no_robot (server/bot/slot-robots.js streamRobotFor). Off,
// or with no stream named, the channel's guess (chatRobotFor) as before.
effectsRouter.post('/hardware', async (req, res) => {
    const command = String(req.body?.command || '');
    const lineWord = /^button:([a-z]+)$/.exec(command);
    const lineAction = lineWord && Object.prototype.hasOwnProperty.call(LINE_WORDS, lineWord[1]) ? LINE_WORDS[lineWord[1]] : null;
    if (lineAction) {
        const owner = await db.getUserById(int(req.body.streamer_user_id));
        const ch = owner ? await db.getChannelByUserId(owner.id) : null;
        const line = await wordRobot(ch, req.body.stream_id);
        if (line.unavailable) return res.json(ROBOT_UNAVAILABLE);
        const lineRobot = line.robot;
        if (!lineRobot) return res.json({ ok: false, reason: 'no_robot', message: 'This channel has no robot. Its owner can bind one from OpenVibe.Bot.' });
        let who = SUBJECT_RE.test(String(req.body.from_subject || '')) ? String(req.body.from_subject) : null;
        if (!who && int(req.body.from_user_id)) who = await require('../auth/identity-sync').subjectOf(int(req.body.from_user_id));
        if (!who) return res.json({ ok: false, reason: 'login_required', message: 'Sign in to take a turn driving the robot.' });
        const bot = require('../bot/bot-client');
        try {
            const out = await bot.queue(lineRobot, who, lineAction);
            return res.json({ ok: true, result: lineAction, message: lineWords(out && out.queue, lineAction) });
        } catch (err) {
            // A robot that does not take turns: the word may still be one of its buttons (fall through to press it).
            if (!(err instanceof bot.BotRefusal) || err.code !== 'bot.not_a_queue') {
                if (err instanceof bot.BotRefusal) {
                    const message = Object.prototype.hasOwnProperty.call(ROBOT_REFUSALS, err.code) ? ROBOT_REFUSALS[err.code] : (err.message || 'The robot refused that.');
                    return res.json({ ok: false, reason: err.code, ...(message ? { message } : {}) });
                }
                return res.json({ ok: false, reason: 'robot_unavailable', message: 'The robot service did not answer. Try again in a moment.' });
            }
        }
    }
    const say = /^say:([\s\S]{1,200})$/.exec(command);
    const button = /^button:(.+)$/.exec(command);
    if (button && !BUTTON_NAME_RE.test(button[1])) return fail(res, 400, 'unknown command');
    const where = require('../bot/chat-look').wordOf(command);
    const mapped = say ? { kind: 'say', value: { text: say[1] } } : where ? { kind: 'look', where, name: button ? button[1] : command }
        : button ? { kind: 'button', name: button[1] } : CHAT_ROBOT_COMMANDS[command];
    if (!mapped) return fail(res, 400, 'unknown command');
    const user = await db.getUserById(int(req.body.streamer_user_id));
    if (!user) return res.json({ ok: false, reason: 'no_user' });
    const channel = await db.getChannelByUserId(user.id);
    const picked = await wordRobot(channel, req.body.stream_id);
    if (picked.unavailable) return res.json(ROBOT_UNAVAILABLE);
    const chatRobot = picked.robot;
    if (!chatRobot) return res.json({ ok: false, reason: 'no_robot', message: 'This channel has no robot. Its owner can bind one from OpenVibe.Bot.' });
    let subject = SUBJECT_RE.test(String(req.body.from_subject || '')) ? String(req.body.from_subject) : null;
    if (!subject && int(req.body.from_user_id)) subject = await require('../auth/identity-sync').subjectOf(int(req.body.from_user_id));
    if (!subject) return res.json({ ok: false, reason: 'login_required', message: 'Sign in to drive the robot.' });
    const key = `${user.id}:${subject}`;
    const now = Date.now();
    if (now - (hardwareLast.get(key) || 0) < HARDWARE_COOLDOWN_MS) return res.json({ ok: false, reason: 'cooldown' });
    hardwareLast.set(key, now);
    if (hardwareLast.size > 5000) hardwareLast.delete(hardwareLast.keys().next().value);
    const bot = require('../bot/bot-client');
    const robotId = chatRobot;
    const chatLook = require('../bot/chat-look');
    try {
        let out;
        if (mapped.kind === 'button' || (mapped.kind === 'look' && button)) {
            // The robot's stage first (12-03): !1 .. !6 or an answer's word votes in its poll, a stage button's chat word
            // presses it. Bot answers in the viewer's words; a word that is not the stage's is the robot's own button,
            // or the camera's for a camera word (!lookleft …). An unreachable stage never stops the button.
            const stage = await bot.stageChat(robotId, subject, mapped.name, req.body.from_user).catch(() => null);
            if (stage && stage.handled) return res.json({ ok: stage.ok !== false, result: 'stage', ...(stage.message ? { message: stage.message } : {}) });
        }
        if (mapped.kind === 'button') out = await pressButton(bot, robotId, subject, mapped.name);
        else {
            try {
                out = mapped.kind === 'look' ? await chatLook.look(bot, robotId, subject, mapped.where)
                    : await bot.command(robotId, subject, { id: `chat-${require('crypto').randomUUID()}`, ...mapped, ...(mapped.kind === 'say' ? {} : { ms: CHAT_ROBOT_MS }) });
            } catch (err) {
                if (!(err instanceof bot.BotRefusal) || err.code !== 'bot.command_not_allowed' || mapped.kind === 'say') throw err;
                // A look the owner's allowlist refuses this viewer is that refusal: never pressed as a button instead
                // (review of 0b327ad8). Only a robot that takes no head commands at all presses its button of the name.
                if (mapped.kind === 'look' && !chatLook.unsupported(err)) throw err;
                // No drive or actuator here: its button of the same name, if it has one; else the first refusal stands.
                // A look's button refused for the person (not your turn …) is that refusal, not "does not do that".
                out = await pressButton(bot, robotId, subject, mapped.name || command).catch((again) => {
                    const missing = mapped.kind === 'look' ? chatLook.unsupported(again) : again instanceof bot.BotRefusal && again.code === 'bot.command_not_allowed';
                    throw missing ? err : again;
                });
            }
        }
        // Only what the robot confirmed is a success: Bot's `nack` or `expired` is said as a failure (review of 7e651443).
        if (!out || out.result !== 'ack') {
            const result = (out && out.result) || null;
            const message = out && out.code && Object.prototype.hasOwnProperty.call(ROBOT_REFUSALS, out.code) && ROBOT_REFUSALS[out.code] ? ROBOT_REFUSALS[out.code]
                : result === 'expired' ? 'The robot did not answer in time.' : 'The robot did not do that.';
            return res.json({ ok: false, reason: (out && out.code) || `robot_${result || 'unconfirmed'}`, result, message });
        }
        return res.json({ ok: true, result: out.result });
    } catch (err) {
        // A newer camera word on the robot came first: this one is dropped, and the newer one says how it went.
        if (err instanceof chatLook.LookSuperseded) return res.json({ ok: false, reason: err.code });
        if (err instanceof bot.BotRefusal) {
            // A look refused to this viewer is said as theirs, not as something the robot cannot do (review of 0b327ad8).
            const message = refusalWords(err, { look: mapped.kind === 'look' });
            return res.json({ ok: false, reason: err.code, ...(message ? { message } : {}) });
        }
        return res.json({ ok: false, reason: 'robot_unavailable', message: 'The robot service did not answer. Try again in a moment.' });
    }
});

// The channel's chat TTS on its robot's speaker (12-02, the owner: "i also plugged in a usb speaker. make it so tts gets
// read outloud off that … the speech should come from openvibe.live site since users equip their voices"). OpenVibe.Chat
// sends each TTS clip as it plays to the room, in the voice the person equipped, and the robot the channel is bound to
// (channels.bot_robot_id) plays it as well: Bot's POST /robots/:id/speech for the channel's owner, where Bot checks the
// robot is theirs (or they are a Mod of it) and has a speaker. A channel with no robot answers `no_robot`, which Chat
// remembers for a while. `{ skip: true }`: a Mod skipped or cleared the channel's TTS, and the robot stops its clip too.
// The robot is the one over the stream the line was said on (plan card 84), the same choice as /hardware: with
// LIVE_CHAT_STREAM_ROBOT=1 (off by default) a `stream_id` from Chat plays the clip, or stops it, only on the robot that
// live stream's slot shows, and only when the owner owns or runs it on Bot; anything else is no_robot, a lookup that failed
// robot_unavailable. Off, or with no stream named, the channel's robot as before (server/bot/slot-robots.js streamRobotFor).
const ROBOT_SPEECH_MAX = 1000 * 1024;
effectsRouter.post('/robot-speech', async (req, res) => {
    const b = req.body || {};
    const skip = b.skip === true;
    const audio = typeof b.audio === 'string' ? b.audio : '';
    if (!skip && (!audio || audio.length > ROBOT_SPEECH_MAX)) return fail(res, 400, 'audio must be base64, at most 1000 KB');
    const owner = await db.getUserById(int(b.streamer_user_id));
    if (!owner) return res.json({ ok: false, reason: 'no_user' });
    const channel = await db.getChannelByUserId(owner.id);
    const picked = await wordRobot(channel, b.stream_id);
    if (picked.unavailable) return res.json({ ok: false, reason: 'robot_unavailable' });
    const speakRobot = picked.robot;
    if (!speakRobot) return res.json({ ok: false, reason: 'no_robot' });
    const subject = await require('../auth/identity-sync').subjectOf(owner.id);
    if (!subject) return res.json({ ok: false, reason: 'no_subject' });
    const bot = require('../bot/bot-client');
    try {
        const out = await bot.speech(speakRobot, subject, skip ? { skip: true } : {
            id: typeof b.tts_key === 'string' || typeof b.tts_key === 'number' ? `tts-${String(b.tts_key).slice(0, 56)}` : undefined,
            text: String(b.text || '').slice(0, 200), audio_b64: audio, mime: String(b.mime || 'audio/mpeg').slice(0, 40),
            from: String(b.username || '').slice(0, 40),
        });
        return res.json({ ok: true, result: (out && out.result) || 'sent' });
    } catch (err) {
        if (err instanceof bot.BotRefusal) return res.json({ ok: false, reason: err.code });
        return res.json({ ok: false, reason: 'robot_unavailable' });
    }
});

// /paste from chat, through Live's pastes client (OpenVibe.Community).
effectsRouter.post('/paste', async (req, res) => {
    const b = req.body || {};
    try {
        const paste = await require('../pastes-client').createPaste({
            title: String(b.title || '').slice(0, 200),
            content: String(b.content || ''),
            language: b.language || 'auto',
            visibility: b.visibility || 'public',
            user_id: b.user_id || undefined,
            stream_id: b.stream_id || undefined,
        });
        res.json({ paste: { slug: paste.slug } });
    } catch (err) { fail(res, 502, err.message); }
});

effectsRouter.post('/translate', async (req, res) => {
    let i18n;
    try { i18n = require('../i18n/translate'); } catch { return res.json({ translation: null }); }
    if (!i18n.available()) return res.json({ translation: null });
    try {
        const tr = await i18n.translateChatMessage(String(req.body?.text || ''), req.body?.channel_user_id || null);
        res.json({ translation: tr && tr.text ? tr : null });
    } catch { res.json({ translation: null }); }
});

effectsRouter.post('/notify/dm', async (req, res) => {
    try {
        const { pushBulkNotification, actorInfo } = require('../utils/notify');
        const sender = await db.getUserById(int(req.body?.sender_id));
        const otherIds = (Array.isArray(req.body?.recipient_ids) ? req.body.recipient_ids : []).map(Number).filter(Boolean).slice(0, 50);
        const convId = int(req.body?.conversation_id);
        if (otherIds.length && convId) {
            const senderName = sender?.display_name || sender?.username || 'Someone';
            // Generic preview — the message itself only travels over the live socket.
            pushBulkNotification(otherIds, {
                type: 'DIRECT_MESSAGE',
                title: `Message from ${senderName}`,
                message: 'Sent you a message',
                url: `https://openvibe.live/?dm=${convId}`,
                ...actorInfo(sender),
            });
        }
    } catch { /* non-critical */ }
    res.json({ ok: true });
});

// A call-user ring from OpenVibe.Chat's call server (CALLS_AUTHORITY=chat): the cross-site
// notification Live's POST /api/streams/voice-channels/call-user pushed itself.
effectsRouter.post('/notify/call-invite', async (req, res) => {
    const caller = await db.getUserById(int(req.body?.caller_id));
    const targetId = int(req.body?.target_id);
    const channelId = String(req.body?.channel_id || '').slice(0, 100);
    const channelName = String(req.body?.channel_name || 'Voice Channel').slice(0, 100);
    if (!caller || !targetId || !await db.getUserById(targetId) || !channelId) return fail(res, 400, 'caller_id, target_id and channel_id required');
    try {
        const { pushNotification, actorInfo } = require('../utils/notify');
        const callerName = caller.display_name || caller.username || 'Someone';
        pushNotification({
            user_id: targetId,
            type: 'VC_CALL_INVITE',
            title: `${callerName} is calling you`,
            message: `Join voice channel: ${channelName}`,
            url: `${config.baseUrl}/?vcInvite=${encodeURIComponent(channelId)}`,
            rich_content: {
                context: {
                    channel_id: channelId,
                    channel_name: channelName,
                    caller_username: caller.username,
                },
            },
            ...actorInfo(caller, callerName),
        });
    } catch { /* non-critical */ }
    res.json({ ok: true });
});

effectsRouter.post('/notify/dm-read', (req, res) => {
    try {
        const { markNotificationsRead } = require('../utils/notify');
        markNotificationsRead(int(req.body?.user_id), 'DIRECT_MESSAGE', `%/dm/${int(req.body?.conversation_id)}`);
    } catch { /* non-critical */ }
    res.json({ ok: true });
});

// Channel sound files are mirrored to OpenVibe.Media from Chat's channel_sounds (Chat owns the
// rows since T3, and Live keeps no copy). Chat sends the Media asset id it holds on `asset_id`.
effectsRouter.post('/asset-sync', (req, res) => {
    try {
        const sync = require('../media-proxy/asset-sync');
        if (req.body?.op === 'syncSoon') sync.syncSoon();
        else if (req.body?.op === 'remove-sound') {
            const assetId = int(req.body.media_asset_id != null ? req.body.media_asset_id : req.body.asset_id);
            if (assetId) sync.removeAsset(assetId);
        }
    } catch { /* best-effort */ }
    res.json({ ok: true });
});

module.exports = { contextRouter, effectsRouter, userProjection, refreshChatTotals };
