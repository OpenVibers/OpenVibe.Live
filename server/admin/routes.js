/**
 * OpenVibe.Live — Admin Panel API Routes
 * 
 * All routes require admin role.
 * 
 * GET    /api/admin/stats                  - Dashboard statistics
 * GET    /api/admin/users                  - List all users
 * PUT    /api/admin/users/:id              - Update user (role, ban)
 * POST   /api/admin/users/:id/ban          - Ban a user
 * DELETE /api/admin/users/:id/ban          - Unban a user
 * GET    /api/admin/streams                - All active streams
 * DELETE /api/admin/streams/:id            - Force end a stream
 * GET    /api/admin/bans                   - List all bans
 * GET    /api/admin/money                  - Money authority (OpenVibe.Billing), freeze state, Billing health
 * POST   /api/admin/money/freeze           - Owner: freeze/unfreeze Live money writes { on, reason }
 * POST   /api/admin/money/actions/:id/resolve - Owner: re-send a Billing action whose outcome is unknown
 * GET    /api/admin/security/stream-key-exposure - Owner: slots whose key may still be one exposed until 2026-09-17
 * GET    /api/admin/ai/live-pieces         - Live speech pieces per stream: p50/p95 delay, sent, cached, silent, failed
 * GET    /api/admin/settings               - Get all site settings
 * PUT    /api/admin/settings               - Update site settings (bulk)
 * PUT    /api/admin/settings/:key          - Update a single setting
 * DELETE /api/admin/settings/:key          - Delete a setting
 * GET    /api/admin/moderators             - List global moderators
 * POST   /api/admin/moderators             - Promote user to mod
 * DELETE /api/admin/moderators/:id         - Demote mod to user
 * GET    /api/admin/verification-keys      - List verification keys
 * POST   /api/admin/verification-keys      - Generate a verification key
 * DELETE /api/admin/verification-keys/:id  - Revoke a verification key
 * GET    /api/admin/storage                - Disk usage & per-directory breakdown
 * GET    /api/admin/storage/vods           - Detailed VOD file listing
 * DELETE /api/admin/storage/vods/bulk      - Bulk-delete VODs by ID
 * GET    /api/admin/storage/tiers          - Storage tier status (hot/cold)
 * PUT    /api/admin/storage/tiers/settings - Update tier settings
 * POST   /api/admin/storage/tiers/sweep    - Trigger manual sweep
 * POST   /api/admin/storage/tiers/move     - Move single VOD between tiers
 * POST   /api/admin/storage/tiers/bulk-move - Bulk move VODs between tiers
 */
const express = require('express');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');
const db = require('../db/database');
const { requireAuth } = require('../auth/auth');
const delivery = require('../chat/chat-delivery');
const chatReads = require('../chat/chat-reads');
const permissions = require('../auth/permissions');
const money = require('../monetization/money-authority');
const { liftSiteAccountBans } = require('./site-bans');

const router = express.Router();

// All admin routes require admin role
router.use(requireAuth, permissions.requireAdmin);

// ── Process diagnostics (event-loop delay, memory, sockets, jobs, queues, migrations) ──
// Unresolved lineage references (D20: the operator view). ?reason=conflict|source_unavailable|not_found|display_name_only…
router.get('/lineage/unresolved', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const reason = typeof req.query.reason === 'string' && /^[a-z_]{1,60}$/.test(req.query.reason) ? req.query.reason : null;
    res.json(await require('../lineage/unresolved').list({ reason, limit: req.query.limit }));
});

router.get('/diagnostics', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json(await require('../diagnostics').snapshot({
        db,
        chatDelivery: require('../chat/chat-delivery'),
        broadcastServer: require('../streaming/broadcast-server'),
        restreamManager: (() => { try { return require('../streaming/restream-manager'); } catch { return null; } })(),
    }));
});

// ── Dashboard Stats ──────────────────────────────────────────
router.get('/stats', async (req, res) => {
    try {
        // VODs live in OpenVibe.Media (null when it does not answer); Live's vods table is frozen.
        const vodCounts = await require('../media-proxy/lookups').vodCounts();
        // Chat's message total comes from OpenVibe.Chat (Live holds no chat copy in Chat mode).
        const chatStats = await chatReads.siteStats();
        const stats = {
            users: {
                total: (await db.get('SELECT COUNT(*) as c FROM users')).c,
                streamers: (await db.get("SELECT COUNT(*) as c FROM users WHERE role IN ('streamer', 'admin')")).c,
                banned: (await db.get('SELECT COUNT(*) as c FROM users WHERE is_banned = 1')).c,
            },
            streams: {
                live: (await db.get('SELECT COUNT(*) as c FROM streams WHERE is_live = 1')).c,
                total: (await db.get('SELECT COUNT(*) as c FROM streams')).c,
                totalViewers: (await db.get('SELECT COALESCE(SUM(viewer_count), 0)::bigint as c FROM streams WHERE is_live = 1')).c,
            },
            // OpenVibe.Billing keeps the money (its staff console and reconciliation report have the numbers).
            openvibeBucks: { authority: 'billing', totalCirculating: null, totalTransactions: null, pendingCashouts: null, totalDonated: null },
            vods: {
                total: vodCounts.total,
                public: vodCounts.public,
            },
            chat: {
                totalMessages: chatStats ? chatStats.messages : null,
            },
        };

        // Recent activity
        stats.recentUsers = await db.all(
            'SELECT id, username, display_name, role, created_at FROM users ORDER BY created_at DESC LIMIT 10'
        );

        stats.recentStreams = await db.all(`
            SELECT s.id, s.title, s.protocol, s.viewer_count, s.started_at, u.username
            FROM streams s JOIN users u ON s.user_id = u.id
            WHERE s.is_live = 1
            ORDER BY s.viewer_count DESC LIMIT 20
        `);

        res.json(stats);
    } catch (err) {
        console.error('[Admin] Stats error:', err.message);
        res.status(500).json({ error: 'Failed to get stats' });
    }
});

// ── List Users ───────────────────────────────────────────────
router.get('/users', async (req, res) => {
    try {
        const limit = Math.min(parseInt(req.query.limit || '50'), 200);
        const offset = parseInt(req.query.offset || '0');
        const search = req.query.search || '';

        // No email here: the OpenVibe account keeps it (Network's admin finds people by address), and Live
        // no longer reads users.email (WS-B task 2). Staff find people by username or display name.
        let sql = `SELECT u.id, u.username, u.display_name, u.role,
                    u.is_banned, u.ban_reason, u.created_at, u.last_seen,
                    COALESCE(c.force_vod_recording_disabled, 0) AS force_vod_recording_disabled
                    FROM users u
                    LEFT JOIN channels c ON c.user_id = u.id`;
        const params = [];

        if (search) {
            sql += ' WHERE u.username ILIKE ? OR u.display_name ILIKE ?';
            params.push(`%${search}%`, `%${search}%`);
        }

        const countSql = search
            ? `SELECT COUNT(*) as c FROM users WHERE username ILIKE ? OR display_name ILIKE ?`
            : `SELECT COUNT(*) as c FROM users`;
        const countParams = search ? [`%${search}%`, `%${search}%`] : [];

        sql += ' ORDER BY u.created_at DESC LIMIT ? OFFSET ?';
        params.push(limit, offset);

        const users = await db.all(sql, params);
        const total = (await db.get(countSql, countParams)).c;
        for (const u of users) u.openvibe_bucks_balance = null;   // Live's old column; Billing holds Vibes

        res.json({ users, total });
    } catch (err) {
        res.status(500).json({ error: 'Failed to list users' });
    }
});

// ── Update User ──────────────────────────────────────────────
router.put('/users/:id', async (req, res) => {
    try {
        let { role, display_name, username, max_managed_streams } = req.body;
        const updates = [];
        const params = [];
        // The owner is out of reach of other admins, and only the owner hands out or takes away the
        // admin role — the same boundary POST/DELETE /admins already enforce. This route used to
        // accept any role from any admin, so an admin could demote the owner or promote a sock account.
        const target = await db.getUserById(req.params.id);
        if (!target) return res.status(404).json({ error: 'User not found' });
        if (target.is_owner && !permissions.isOwner(req.user)) {
            return res.status(403).json({ error: 'Only the owner can change the owner account' });
        }
        if (role && role !== target.role && (role === 'admin' || target.role === 'admin') && !permissions.canGrantAdmin(req.user)) {
            return res.status(403).json({ error: 'Only the owner can grant or remove the admin role' });
        }

        if (role) {
            const validRoles = ['user', 'streamer', 'global_mod', 'admin'];
            if (!validRoles.includes(role)) {
                return res.status(400).json({ error: `Invalid role. Must be one of: ${validRoles.join(', ')}` });
            }
            updates.push('role = ?'); params.push(role);
        }
        if (max_managed_streams !== undefined) {
            // A number of stream slots (1 to 1000), or "unlimited" (stored as -1; 12-02, the owner: "maticus can have
            // way more than 3 stream slots he can have infinite").
            const unlimited = max_managed_streams === 'unlimited' || Number(max_managed_streams) === -1;
            const parsed = unlimited ? -1 : parseInt(max_managed_streams);
            if (!unlimited && (isNaN(parsed) || parsed < 1 || parsed > 1000)) {
                return res.status(400).json({ error: 'max_managed_streams must be 1-1000 or "unlimited"' });
            }
            updates.push('max_managed_streams = ?'); params.push(parsed);
        }
        if ((username !== undefined && username !== target.username)
            || (display_name !== undefined && display_name !== target.display_name)) {
            return res.status(409).json({ code: 'identity.network_required', error: 'Manage usernames and capitalization on OpenVibe.Network.' });
        }

        if (updates.length > 0) {
            params.push(req.params.id);
            await db.run(`UPDATE users SET ${updates.join(', ')} WHERE id = ?`, params);
        }

        // No chat-name update here: OpenVibe.Chat owns the chat rows and keeps stored message
        // names current via ctx_users; the delivery.invalidate() below tells it this user changed.

        const user = await db.getUserById(req.params.id);
        // Sanitize — never expose password_hash, email (legacy columns, WS-B task 2) or stream_key
        const { password_hash, email, stream_key, ...safeUser } = user;

        // Push real-time update to the affected user's chat connections
        if (updates.length > 0) {
            const id = parseInt(req.params.id);
            // Chat ingress: a typed account hint; Chat updates the sockets and stored message names.
            await delivery.invalidate({
                user: id,
                user_data: { id, username: safeUser.username, display_name: safeUser.display_name || null, role: safeUser.role || null, avatar_url: safeUser.avatar_url || null, profile_color: safeUser.profile_color || null },
            });
        }

        res.json({ user: safeUser });
    } catch (err) {
        res.status(500).json({ error: 'Failed to update user' });
    }
});

// ── Ban User ─────────────────────────────────────────────────
router.post('/users/:id/ban', async (req, res) => {
    try {
        const { reason, duration_hours } = req.body;
        // An admin banning their own account locks them out; there is no one above them to undo it.
        if (Number(req.params.id) === req.user.id) return res.status(400).json({ error: 'You cannot ban yourself' });
        // Nor may an admin ban the owner, or another admin unless they are the owner.
        const banTarget = await db.getUserById(req.params.id);
        if (!banTarget) return res.status(404).json({ error: 'User not found' });
        if ((banTarget.is_owner || banTarget.role === 'admin') && !permissions.isOwner(req.user)) {
            return res.status(403).json({ error: 'Only the owner can ban an admin' });
        }
        const expires = duration_hours
            ? new Date(Date.now() + duration_hours * 3600000).toISOString()
            : null;

        await db.run('UPDATE users SET is_banned = 1, ban_reason = ? WHERE id = ?',
            [reason || 'Banned by admin', req.params.id]);
        require('../auth/usernames').invalidateChannels();

        await db.run(
            `INSERT INTO bans (user_id, reason, banned_by, expires_at) VALUES (?, ?, ?, ?)`,
            [req.params.id, reason || 'Banned by admin', req.user.id, expires]
        );
        // Their OBS through OpenRestream's door is closed there; its reconnect is asked of Live again and refused.
        require('../streaming/rtmp-door').soon((door) => door.endForUser(req.params.id, 'ban'));

        await delivery.logModeration({
            scope_type: 'site',
            actor_user_id: req.user.id,
            target_user_id: Number(req.params.id),
            action_type: 'site_ban',
            details: { reason: reason || 'Banned by admin', duration_hours: duration_hours || null },
        });

        res.json({ message: 'User banned' });
    } catch (err) {
        res.status(500).json({ error: 'Failed to ban user' });
    }
});

// ── Unban User ───────────────────────────────────────────────
// Lifting a site-wide ban is the owner's alone (the owner, 2026-11-13: "admins can't unban … only owner rank, but they can view").
router.delete('/users/:id/ban', permissions.requireOwner, async (req, res) => {
    try {
        const userId = /^\d+$/.test(String(req.params.id)) ? Number(req.params.id) : 0;
        if (!userId) return res.status(400).json({ error: 'Invalid user id' });
        // The account's site rows, the address rows written with its bans (site-bans.js), and its stream rows, as
        // before: all in one transaction, so a failure part way leaves every row and the same unban can be retried.
        try {
            await db.tx(async () => {
                await liftSiteAccountBans(userId);
                await db.run('DELETE FROM bans WHERE user_id = ?', [userId]);
            });
        } finally {
            db.invalidateIpBanCache();
            require('../auth/usernames').invalidateChannels();
        }

        await delivery.logModeration({
            scope_type: 'site',
            actor_user_id: req.user.id,
            target_user_id: userId,
            action_type: 'site_unban',
        });

        res.json({ message: 'User unbanned' });
    } catch (err) {
        res.status(500).json({ error: 'Failed to unban user' });
    }
});

// ── List All Active Streams ──────────────────────────────────
router.get('/streams', async (req, res) => {
    try {
        const streams = await db.all(`
            SELECT s.*, u.username, u.display_name,
                   c.id AS channel_id,
                   COALESCE(c.force_vod_recording_disabled, 0) AS force_vod_recording_disabled,
                   COALESCE(c.vod_recording_enabled, 1) AS vod_recording_enabled
            FROM streams s JOIN users u ON s.user_id = u.id
            LEFT JOIN channels c ON c.user_id = s.user_id
            WHERE s.is_live = 1
            ORDER BY s.viewer_count DESC
        `);
        res.json({ streams });
    } catch (err) {
        res.status(500).json({ error: 'Failed to list streams' });
    }
});

// ── Force End Stream ─────────────────────────────────────────
router.delete('/streams/:id', async (req, res) => {
    try {
        const stream = await db.getStreamById(parseInt(req.params.id, 10));
        if (!stream) return res.status(404).json({ error: 'Stream not found' });

        // Only the owner ends someone's broadcast (plan §K.12, the owner 11-13); a streamer may end their own. It
        // was every admin and global mod, all but the owner's stream.
        const target = await db.getUserById(stream.user_id);
        if (!permissions.isOwner(req.user) && req.user.id !== stream.user_id) {
            return res.status(403).json({ error: "Only the owner can end someone's broadcast" });
        }

        await db.endStream(req.params.id, 'staff');
        // A force-end must actually take the stream down everywhere, not just flip is_live:
        // outbound forwarders (ffmpeg restreams, chat relays), the
        // signaling room and its viewers, the SFU room and any voice channel.
        try { require('../streaming/restream-manager').stopAllForStream(stream.id); } catch (e) { console.warn('[Admin] restream stop failed:', e.message); }
        try { require('../integrations/chat-relay-service').stopForStream(stream.id); } catch { /* non-critical */ }
        try { require('../integrations/ai-chatbot-service').stopForStream(stream.id); } catch { /* non-critical */ }
        try { require('../streaming/broadcast-server').endStream(stream.id); } catch { /* no room */ }
        try { require('../streaming/webrtc-sfu').closeRoom(`stream-${stream.id}`); } catch { /* no room */ }
        try { await require('../streaming/calls-authority').removeStreamChannel(stream.id); } catch { /* no channel */ }
        // OBS through OpenRestream's door is closed there too (not waited for).
        require('../streaming/rtmp-door').soon((door) => door.endStream(stream, 'force end'));

        // Accountability: force-ending someone's live stream is a moderation action
        // and MUST be logged (previously it left no trace at all).
        try {
            await delivery.logModeration({
                scope_type: 'stream',
                scope_id: stream.id,
                actor_user_id: req.user.id,
                target_user_id: stream.user_id,
                action_type: 'stream_force_end',
                details: { title: stream.title || null },
            });
        } catch (e) { console.warn('[Admin] force-end log failed:', e.message); }

        console.log(`[Admin] Stream ${stream.id} force-ended by ${req.user.username} (${req.user.id}); owner=${target?.username}`);
        res.json({ message: 'Stream force-ended' });
    } catch (err) {
        res.status(500).json({ error: 'Failed to end stream' });
    }
});

// ── Force NSFW on a Channel ──────────────────────────────────
router.put('/channels/:id/force-nsfw', async (req, res) => {
    try {
        const { force } = req.body; // true or false
        const forceVal = force ? 1 : 0;
        await db.run('UPDATE channels SET force_nsfw = ?, is_nsfw = CASE WHEN ? = 1 THEN 1 ELSE is_nsfw END, updated_at = ov_now() WHERE id = ?',
            [forceVal, forceVal, req.params.id]);
        // Also update any currently live streams for this channel
        if (forceVal) {
            await db.run('UPDATE streams SET is_nsfw = 1 WHERE channel_id = ? AND is_live = 1', [req.params.id]);
        }
        res.json({ message: force ? 'Channel force-marked as NSFW' : 'Force-NSFW removed from channel' });
    } catch (err) {
        res.status(500).json({ error: 'Failed to update NSFW status' });
    }
});

// ── Force Disable VOD Recording on a User Channel ───────────
router.put('/users/:id/force-vod-recording', async (req, res) => {
    try {
        const targetUserId = parseInt(req.params.id, 10);
        if (!Number.isFinite(targetUserId) || targetUserId <= 0) {
            return res.status(400).json({ error: 'Invalid user id' });
        }

        const user = await db.getUserById(targetUserId);
        if (!user) return res.status(404).json({ error: 'User not found' });

        const channel = await db.ensureChannel(targetUserId);
        const forceVal = req.body?.force ? 1 : 0;
        await db.run(
            'UPDATE channels SET force_vod_recording_disabled = ?, updated_at = ov_now() WHERE id = ?',
            [forceVal, channel.id],
        );

        res.json({
            message: forceVal
                ? 'Forced VOD recording disabled for user channel'
                : 'Forced VOD recording disable removed for user channel',
            user_id: targetUserId,
            channel_id: channel.id,
            force_vod_recording_disabled: !!forceVal,
        });
    } catch (err) {
        res.status(500).json({ error: 'Failed to update forced VOD recording policy' });
    }
});

// ── Force NSFW on a Stream ───────────────────────────────────
router.put('/streams/:id/nsfw', async (req, res) => {
    try {
        const { is_nsfw } = req.body;
        await db.run('UPDATE streams SET is_nsfw = ? WHERE id = ?', [is_nsfw ? 1 : 0, req.params.id]);
        res.json({ message: is_nsfw ? 'Stream marked as NSFW' : 'NSFW removed from stream' });
    } catch (err) {
        res.status(500).json({ error: 'Failed to update stream NSFW' });
    }
});

// ── Live pictures looked at (server/ai/live-picture-check.js) ──
// GET /api/admin/live-pictures: the switch and the last 30 days' numbers. DELETE …/hold/:id: staff show a stream's
// preview to the public again after looking (a person decides; the machine only ever hides).
router.get('/live-pictures', async (req, res) => {
    try { res.json(await require('../ai/live-picture-check').summary()); } catch (err) {
        res.status(500).json({ error: 'Failed to read the live picture numbers' });
    }
});
// GET /api/admin/live-pictures/notes: each streamer's answer to the 18+ note, beside Vision's review of the picture.
router.get('/live-pictures/notes', async (req, res) => {
    try { res.json({ notes: await require('../ai/live-picture-note').staffList() }); } catch (err) {
        res.status(500).json({ error: 'Failed to read the 18+ notes' });
    }
});
router.delete('/live-pictures/hold/:id', async (req, res) => {
    try {
        const r = await db.run('UPDATE streams SET preview_hold = NULL WHERE id = ? AND preview_hold IS NOT NULL', [Number(req.params.id) || 0]);
        if (!r.changes) return res.status(404).json({ error: 'No hidden preview on that stream' });
        console.warn(`[Admin] ${req.user.username} showed stream ${req.params.id}'s preview again`);
        res.json({ message: 'The preview is shown again' });
    } catch (err) {
        res.status(500).json({ error: 'Failed to show the preview again' });
    }
});

// ── List Bans ────────────────────────────────────────────────
// What the admin's Bans list needs to name each ban (UI note #308, Codex 12-09: 15 of 28 rows read "user null", and
// "Allow access again" could not say whose): its kind (an account, a network address, a guest, or an account since
// deleted), the account's name, the channel for a channel's own ban, and for an address only its last part, never the
// address itself. The ban's id lifts it (DELETE /api/mod/ban/:id: a site-wide one by the owner).
const { banRow } = require('./ban-rows');
router.get('/bans', async (req, res) => {
    try {
        const bans = await db.all(`
            SELECT b.id, b.stream_id, b.user_id, b.ip_address, b.anon_id, b.reason, b.expires_at, b.created_at,
                   u.username AS banned_username, m.username AS banned_by_username, s.title AS stream_title, o.username AS channel_username
            FROM bans b
            LEFT JOIN users u ON b.user_id = u.id
            LEFT JOIN users m ON b.banned_by = m.id
            LEFT JOIN streams s ON b.stream_id = s.id
            LEFT JOIN users o ON s.user_id = o.id
            ORDER BY b.created_at DESC LIMIT 100
        `);
        res.json({ bans: bans.map(banRow) });
    } catch (err) {
        res.status(500).json({ error: 'Failed to list bans' });
    }
});

// The VPN approval queue left 2026-10-22: IP approval is OpenVibe.Chat's (pending_ip_messages), nothing has written
// vpn_approvals since the chat cutover (0 rows in production), and Network's admin dropped its tab (Network#299). The
// table goes with a later contract migration.

// ═══════════════════════════════════════════════════════════════
// Site Settings
// ═══════════════════════════════════════════════════════════════

// ── Money: who holds it, the freeze, and Billing health (roadmap Wave 8) ──────
// Every admin can see the state; only the owner can freeze/unfreeze or resolve an action.
router.get('/money', async (req, res) => {
    const out = { authority: money.authority(), ...await money.freezeState() };
    try { out.billing = await require('../monetization/billing-actions').adminStatus(); }
    catch (err) { out.billing = { error: err.message }; }
    res.json(out);
});
router.post('/money/freeze', permissions.requireOwner, async (req, res) => {
    const on = req.body && req.body.on;
    if (typeof on !== 'boolean') return res.status(400).json({ error: 'on must be true or false' });
    const state = await money.setFrozen(on, { reason: req.body.reason || null, by: req.user.username || `user:${req.user.id}` });
    res.json({ authority: money.authority(), ...state });
});
router.post('/money/actions/:id/resolve', permissions.requireOwner, async (req, res) => {
    const billingActions = require('../monetization/billing-actions');
    try {
        const r = await billingActions.resolveAction(parseInt(req.params.id, 10));
        res.status(r.status).json(r.body);
    } catch (err) {
        if (billingActions.sendError(res, err)) return;
        res.status(500).json({ error: err.message });
    }
});

// ── Stream keys exposed until 2026-09-17: which slots have not had a new key since (read-only, no keys) ──
router.get('/security/stream-key-exposure', permissions.requireOwner, async (req, res) => {
    res.set('Cache-Control', 'no-store');
    try {
        res.json(await require('./stream-key-exposure').report());
    } catch (err) {
        console.error('[Admin] Stream key exposure check failed:', err.message);
        res.status(503).json({ error: 'Could not read the slots: nothing is verified', verified: null });
    }
});

// ── Get All Settings ─────────────────────────────────────────
router.get('/settings', async (req, res) => {
    try {
        // Non-owners get API keys / secrets / money settings redacted.
        const settings = permissions.redactSettingsForUser(await db.getAllSettings(), req.user);
        res.json({ settings });
    } catch (err) {
        console.error('[Admin] Settings error:', err.message);
        res.status(500).json({ error: 'Failed to get settings' });
    }
});

// AI usage + estimated cost breakdown (for the openvibe.network admin AI tab).
router.get('/ai/usage', async (req, res) => {
    try {
        const days = Math.min(365, Math.max(1, parseInt(req.query.days, 10) || 30));
        res.json({ days, usage: await db.getAiUsageSummary(days), budget: await require('../ai/llm').budgetToday() });
    } catch (err) {
        res.status(500).json({ error: 'Failed to get AI usage' });
    }
});

// Batch against ordinary: the cost of completed runs by the tier AI says they ran on (server/ai/batch-savings.js).
// Read this before claiming a batch saving; a failed read is an error, never "no saving".
router.get('/ai/batch-savings', async (req, res) => {
    try {
        res.json(await require('../ai/batch-savings').compare(parseInt(req.query.days, 10) || 30));
    } catch (err) {
        console.error('[Admin] Batch savings error:', err.message);
        res.status(500).json({ error: 'Failed to compare batch and ordinary AI costs' });
    }
});

// AI viewers fleet (admin): running workers + per-channel spend/status, kill controls.
router.get('/ai/viewers/status', async (req, res) => {
    try {
        const viewers = require('../ai/viewers');
        const running = [];
        for (const w of viewers.engine.workers.values()) {
            const u = await db.getUserById(w.userId);
            running.push({ engine: 'v3', user_id: w.userId, username: u && u.username, stream_id: w.streamId, bots: w.bots.length, mode: w.mode, paused: w.paused, stats: w.stats, started_at: w.startedAt });
        }
        const channels = (await Promise.all((await db.all(`SELECT c.user_id, u.username, c.enabled, c.use_shared_key, c.daily_budget_cents, c.settings_json,
            (SELECT COUNT(*) FROM channel_ai_bots b WHERE b.channel_user_id = c.user_id AND b.is_active = 1) AS bots
            FROM channel_ai_config c JOIN users u ON u.id = c.user_id ORDER BY c.enabled DESC, u.username`)).map(async r => {
            let sj = {}; try { sj = JSON.parse(r.settings_json || '{}') || {}; } catch { /* */ }
            let spent = 0; try { spent = await db.getAiCostTodayForUser(r.user_id, 'ai_viewers'); } catch { /* */ }
            return { user_id: r.user_id, username: r.username, enabled: !!r.enabled, shared_key: !!r.use_shared_key, cap_usd: (r.daily_budget_cents || 0) / 100, spent_today_usd: spent, bots: r.bots, activity: sj.activity || null };
        })));
        res.json({ kill_switch: await db.getSetting('ai_viewers_enabled') === false, global_spend_today_usd: await require('../ai/viewers/budget').globalViewerSpendToday(), running, channels });
    } catch (err) { res.status(500).json({ error: err.message }); }
});
router.post('/ai/viewers/:userId/:action', async (req, res) => {
    try {
        const viewers = require('../ai/viewers');
        const userId = parseInt(req.params.userId, 10);
        const action = String(req.params.action || '');
        if (action === 'stop') { viewers.stopForUser(userId); await db.upsertChannelAiConfig(userId, { enabled: 0 }); return res.json({ ok: true, message: 'Stopped and disabled' }); }
        if (['pause', 'resume', 'nudge'].includes(action)) return res.json({ ok: true, message: await viewers.onModCommand(userId, null, [action], { by: `admin:${req.user.username}` }) });
        res.status(400).json({ error: 'Unknown action' });
    } catch (err) { res.status(500).json({ error: err.message }); }
});
router.get('/ai/viewers/:userId/log', async (req, res) => {
    try { res.json({ rows: await db.getAiViewerLog(parseInt(req.params.userId, 10), { afterId: parseInt(req.query.after, 10) || 0, limit: parseInt(req.query.limit, 10) || 80 }) }); }
    catch (err) { res.status(500).json({ error: err.message }); }
});

// ── AI Explorer + status tools (admin AI tab) ────────────────
const aiAnalysis = require('../ai/ai-analysis');

// AI health/config + optional live provider probe.
router.get('/ai/status', async (req, res) => {
    try {
        const probe = req.query.probe !== '0' && req.query.probe !== 'false';
        res.json({ status: await aiAnalysis.testStatus({ probe }) });
    } catch (err) {
        res.status(500).json({ error: err.message || 'AI status check failed' });
    }
});

// Live speech pieces (LIVE_ASR_CUT=silence, server/ai/live-pieces.js), for the admin AI tab: for each stream it holds
// now, the delay from speech to words (p50, p95 of its last 500 words, ms) and its pieces sent, answered from the cache,
// silent and failed — what the [AI-Timeline] log line says. It only reads; nothing is turned on here. A stream dropped
// while this runs (before the list or while the names are read) is left out, never shown as zeros or with old numbers. Names that could not be read say so (names_read: false); the
// numbers are shown anyway.
router.get('/ai/live-pieces', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const pieces = require('../ai/live-pieces');
    const held = pieces.live();
    const streams = [];
    for (const id of held.ids()) {
        const stats = held.stats(id);
        if (stats) streams.push({ stream_id: id, username: null, is_live: null, stats });
    }
    let namesRead = true;
    const ids = streams.map((s) => Number(s.stream_id)).filter(Number.isSafeInteger);
    if (ids.length) {
        try {
            const rows = await db.all(`SELECT s.id, s.is_live, u.username FROM streams s JOIN users u ON u.id = s.user_id
                WHERE s.id IN (${ids.map(() => '?').join(', ')})`, ids);
            const byId = new Map(rows.map((r) => [Number(r.id), r]));
            for (const s of streams) {
                const r = byId.get(Number(s.stream_id));
                if (r) { s.username = r.username; s.is_live = Number(r.is_live) === 1; }
            }
        } catch (err) {
            console.warn('[Admin] live pieces: stream names not read:', err.message);
            namesRead = false;
        }
    }
    // The names are read across an await, and a stream can be written and dropped meanwhile: each one's stats are read
    // again now, after the lookup (whether it worked or not), and a stream no longer held is left out.
    const shown = [];
    for (const s of streams) {
        const stats = held.stats(s.stream_id);
        if (stats) shown.push({ ...s, stats });
    }
    shown.sort((a, b) => Number(a.stream_id) - Number(b.stream_id));
    res.json({ cut: pieces.enabled() ? 'silence' : 'off', names_read: namesRead, streams: shown });
});

// Browse a streamer's AI-relevant data: memories, AI-analyzed pastes, VODs, overview.
// Pastes come from OpenVibe.Community and VODs/clips from OpenVibe.Media, any visibility (staff).
router.get('/ai/explorer/:userId', async (req, res) => {
    try {
        const userId = parseInt(req.params.userId, 10);
        const user = await db.getUserById(userId);
        if (!user) return res.status(404).json({ error: 'User not found' });
        const memories = (await db.getStreamMemoriesByUser(userId, 80)).map(m => ({
            id: m.id, stream_id: m.stream_id, description: m.description,
            tags: m.tags, created_at: m.created_at, thumbnail_url: m.thumbnail_url,
        }));
        const lookups = require('../media-proxy/lookups');
        const [pastes, userVods, userClips] = await Promise.all([
            lookups.userPastesForAi(user, 40),
            lookups.userVods(userId, { includePrivate: true, limit: 40 }),
            lookups.userClips(userId, { includePrivate: true, limit: 40 }),
        ]);
        const vods = userVods.map(v => ({
            id: v.id, title: v.title, category: v.category, created_at: v.created_at,
            duration_seconds: v.duration_seconds, ai_overview: v.ai_overview || null,
            ai_transcript: (v.ai_transcript && v.ai_transcript.trim()) ? v.ai_transcript : null,
        }));
        const clips = userClips.map(c => ({
            id: c.id, title: c.title, created_at: c.created_at,
            duration_seconds: c.duration_seconds, ai_overview: c.ai_overview || null,
            ai_transcript: (c.ai_transcript && c.ai_transcript.trim()) ? c.ai_transcript : null,
        }));
        res.json({
            user: { id: user.id, username: user.username, display_name: user.display_name, bio: user.bio },
            overview: await db.getStreamerOverview(userId) || null,
            counts: { memories: memories.length, pastes: pastes.length, vods: vods.length, clips: clips.length },
            memories, pastes, vods, clips,
        });
    } catch (err) {
        res.status(500).json({ error: err.message || 'AI explorer failed' });
    }
});

// List all stored per-streamer overviews.
router.get('/ai/overviews', async (req, res) => {
    try {
        res.json({ overviews: await db.getAllStreamerOverviews(200) });
    } catch (err) {
        res.status(500).json({ error: 'Failed to list overviews' });
    }
});

// Generate (or regenerate) the AI overview for a streamer.
router.post('/ai/streamer/:userId/overview', async (req, res) => {
    try {
        const userId = parseInt(req.params.userId, 10);
        const user = await db.getUserById(userId);
        if (!user) return res.status(404).json({ error: 'User not found' });
        if (!await aiAnalysis.isEnabled()) return res.status(400).json({ error: 'AI is disabled — enable it in AI Config first.' });
        const overview = await aiAnalysis.generateStreamerOverview(userId);
        if (!overview) return res.status(422).json({ error: 'Could not generate an overview — no AI-analyzable data for this streamer yet, or the provider returned nothing.' });
        res.json({ overview: await db.getStreamerOverview(userId) });
    } catch (err) {
        res.status(500).json({ error: err.message || 'Overview generation failed' });
    }
});

// ── Update Settings (bulk) ───────────────────────────────────
// Configuration keys are one revision of live.site_settings (server/admin/site-config.js: who, why,
// history, rollback); keys that are not configuration (job state) are written as before.
const siteConfig = require('./site-config');
const configError = (res, err) => (err && err.status && err.code ? res.status(err.status).json({ error: err.message, code: err.code, errors: err.errors || undefined }) : null);
router.put('/settings', async (req, res) => {
    try {
        const { settings } = req.body;
        if (!settings || typeof settings !== 'object') {
            return res.status(400).json({ error: 'Invalid settings payload' });
        }
        const owner = permissions.isOwner(req.user);
        const existing = new Map((await db.getAllSettings()).map(s => [s.key, s]));
        const looksJson = (v) => typeof v === 'string' && /^\s*[\[{]/.test(v);
        const parsesJson = (v) => { try { const o = JSON.parse(v); return o !== null && typeof o === 'object'; } catch { return false; } };
        // Validate EVERYTHING before touching the DB: a single bad field (e.g. a JSON blob that
        // got truncated to '{' by a form) must not clobber the stored value, and no partial writes.
        const rejected = {};
        const writes = [];
        let blocked = 0, unchanged = 0;
        for (const [key, rawValue] of Object.entries(settings)) {
            if (typeof key !== 'string' || key.length > 100) continue;
            if (!owner && permissions.isSensitiveSettingKey(key)) { blocked++; continue; }
            const value = (rawValue !== null && typeof rawValue === 'object') ? JSON.stringify(rawValue) : String(rawValue ?? '');
            const cur = existing.get(key);
            if (cur && cur.value === value) { unchanged++; continue; }
            // Untouched redaction mask from a non-owner UI — never persist it.
            if (/^•{4,}/.test(value)) { unchanged++; continue; }
            if (cur && (cur.type === 'json' || (looksJson(cur.value) && parsesJson(cur.value)))) {
                if (value !== '' && !parsesJson(value)) { rejected[key] = 'Invalid JSON (stored value is a JSON document; refusing to overwrite it with something that does not parse)'; continue; }
            } else if (cur && cur.type === 'number') {
                if (value.trim() === '' || !Number.isFinite(Number(value))) { rejected[key] = 'Must be a number'; continue; }
            } else if (cur && cur.type === 'boolean') {
                if (value !== 'true' && value !== 'false') { rejected[key] = 'Must be true or false'; continue; }
            } else if (looksJson(value) && !parsesJson(value)) {
                rejected[key] = 'Looks like JSON but does not parse';
                continue;
            }
            writes.push([key, value]);
        }
        if (Object.keys(rejected).length) {
            return res.status(400).json({ error: `Rejected ${Object.keys(rejected).length} invalid setting(s): ${Object.keys(rejected).join(', ')}`, rejected, saved: [] });
        }
        const configWrites = writes.filter(([k]) => siteConfig.isConfigKey(k));
        const otherWrites = writes.filter(([k]) => !siteConfig.isConfigKey(k));
        let revision = null;
        if (configWrites.length) {
            const snap = await siteConfig.change({ set: Object.fromEntries(configWrites) }, { actor: siteConfig.actorOf(req.user), reason: String(req.body.reason || `admin settings: ${configWrites.map((w) => w[0]).join(', ')}`).slice(0, 300) });
            revision = snap.revision;
        }
        if (otherWrites.length) await db.getDb().tx(async () => { for (const [k, v] of otherWrites) await db.setSetting(k, v); });
        if (writes.length) console.log(`[Admin] Settings updated by ${req.user?.username || req.user?.id}: ${writes.map(w => w[0]).join(', ')}${revision ? ` (revision ${revision})` : ''}`);
        const parts = [`${writes.length} updated`];
        if (unchanged) parts.push(`${unchanged} unchanged`);
        if (blocked) parts.push(`${blocked} owner-only setting${blocked === 1 ? '' : 's'} skipped`);
        res.json({
            message: `Settings updated (${parts.join(', ')})`,
            saved: writes.map(w => w[0]),
            rejected,
            revision,
            settings: permissions.redactSettingsForUser(await db.getAllSettings(), req.user),
        });
    } catch (err) {
        if (configError(res, err)) return;
        console.error('[Admin] Settings update error:', err.message);
        res.status(500).json({ error: 'Failed to update settings' });
    }
});

// ── Update Single Setting ────────────────────────────────────
router.put('/settings/:key', async (req, res) => {
    try {
        const { value } = req.body;
        if (value === undefined) {
            return res.status(400).json({ error: 'Value is required' });
        }
        if (permissions.isSensitiveSettingKey(req.params.key) && !permissions.isOwner(req.user)) {
            return res.status(403).json({ error: 'Only the owner can change API keys / money settings' });
        }
        if (siteConfig.isConfigKey(req.params.key)) {
            await siteConfig.change({ set: { [req.params.key]: value } }, { actor: siteConfig.actorOf(req.user), reason: String(req.body.reason || `admin setting ${req.params.key}`).slice(0, 300) });
        } else await db.setSetting(req.params.key, value);
        res.json({ message: 'Setting updated', setting: await db.getSettingRow(req.params.key) });
    } catch (err) {
        if (configError(res, err)) return;
        res.status(500).json({ error: 'Failed to update setting' });
    }
});

// ── Delete Setting ───────────────────────────────────────────
router.delete('/settings/:key', async (req, res) => {
    try {
        if (permissions.isSensitiveSettingKey(req.params.key) && !permissions.isOwner(req.user)) {
            return res.status(403).json({ error: 'Only the owner can change API keys / money settings' });
        }
        if (siteConfig.isConfigKey(req.params.key)) {
            await siteConfig.change({ unset: [req.params.key] }, { actor: siteConfig.actorOf(req.user), reason: String((req.body && req.body.reason) || `admin deleted ${req.params.key}`).slice(0, 300) });
        } else await db.deleteSetting(req.params.key);
        res.json({ message: 'Setting deleted' });
    } catch (err) {
        if (configError(res, err)) return;
        res.status(500).json({ error: 'Failed to delete setting' });
    }
});

// ── Configuration history (openvibe-shared/config, namespace live.site_settings) ──
// GET /api/admin/config (current revision, values with secrets as fingerprints), GET /config/:namespace,
// GET /config/:namespace/history, POST /config/:namespace/rollback { to?, reason } — the rollback first
// records rows changed outside the journal, so it only undoes configuration changes.
let configRoutes = null;
const configHandlers = async () => (configRoutes || (configRoutes = require('openvibe-shared/config').adminRoutes([await siteConfig.getStore()], {
    requireAdmin: (_q, _s, next) => next(), basePath: '/config', actor: (q) => siteConfig.actorOf(q.user),
})));
router.get('/config', async (req, res, next) => (await configHandlers()).list(req, res, next));
router.get('/config/:namespace', async (req, res, next) => (await configHandlers()).get(req, res, next));
router.get('/config/:namespace/history', async (req, res, next) => (await configHandlers()).history(req, res, next));
router.post('/config/:namespace/rollback', async (req, res) => {
    try {
        if (req.params.namespace !== 'live.site_settings') return res.status(404).json({ error: 'No such configuration namespace' });
        if (!permissions.isOwner(req.user)) return res.status(403).json({ error: 'Only the owner can roll the site configuration back' });
        const to = req.body && req.body.to != null ? Number(req.body.to) : undefined;
        const snap = await siteConfig.rollback({ actor: siteConfig.actorOf(req.user), reason: String((req.body && req.body.reason) || 'rollback').slice(0, 300), to });
        res.json(snap);
    } catch (err) {
        if (configError(res, err)) return;
        res.status(500).json({ error: 'Failed to roll back' });
    }
});

// ═══════════════════════════════════════════════════════════════
// Global Moderators
// ═══════════════════════════════════════════════════════════════

// ── List Mods ────────────────────────────────────────────────
router.get('/moderators', async (req, res) => {
    try {
        const mods = await db.all(
            "SELECT id, username, display_name, avatar_url, created_at, last_seen FROM users WHERE role IN ('mod', 'global_mod') ORDER BY username"
        );
        res.json({ moderators: mods });
    } catch (err) {
        res.status(500).json({ error: 'Failed to list moderators' });
    }
});

// ── Promote to Global Mod ────────────────────────────────────
router.post('/moderators', async (req, res) => {
    try {
        const { username } = req.body;
        if (!username) return res.status(400).json({ error: 'Username is required' });

        const user = await require('../auth/usernames').activeUser(username, req.body.subject_id);
        if (!user) return res.status(404).json({ error: 'User not found' });
        if (user.role === 'admin') return res.status(400).json({ error: 'Cannot change admin role' });
        if (user.role === 'global_mod') return res.status(400).json({ error: 'User is already a global moderator' });

        await db.run("UPDATE users SET role = 'global_mod' WHERE id = ?", [user.id]);

        await delivery.logModeration({
            scope_type: 'site',
            actor_user_id: req.user.id,
            target_user_id: user.id,
            action_type: 'global_mod_promote',
            details: { username: user.username },
        });

        res.json({ message: `${user.username} promoted to global moderator` });
    } catch (err) {
        res.status(500).json({ error: 'Failed to promote user' });
    }
});

// ── Demote Global Mod ────────────────────────────────────────
router.delete('/moderators/:id', async (req, res) => {
    try {
        const user = await db.getUserById(req.params.id);
        if (!user) return res.status(404).json({ error: 'User not found' });
        if (user.role !== 'global_mod') return res.status(400).json({ error: 'User is not a global moderator' });

        await db.run("UPDATE users SET role = 'user' WHERE id = ?", [user.id]);

        await delivery.logModeration({
            scope_type: 'site',
            actor_user_id: req.user.id,
            target_user_id: user.id,
            action_type: 'global_mod_demote',
            details: { username: user.username },
        });

        res.json({ message: `${user.username} demoted to user` });
    } catch (err) {
        res.status(500).json({ error: 'Failed to demote moderator' });
    }
});

// ═══════════════════════════════════════════════════════════════
// Admins (OWNER only — admins can add mods, but not other admins)
// ═══════════════════════════════════════════════════════════════

router.get('/admins', permissions.requireOwner, async (req, res) => {
    try {
        const admins = await db.all("SELECT id, username, display_name, avatar_url, is_owner FROM users WHERE role = 'admin' ORDER BY is_owner DESC, username ASC");
        res.json({ admins });
    } catch (err) {
        res.status(500).json({ error: 'Failed to list admins' });
    }
});

// ── Promote to Admin (owner only) ────────────────────────────
router.post('/admins', permissions.requireOwner, async (req, res) => {
    try {
        const { username } = req.body;
        if (!username) return res.status(400).json({ error: 'Username is required' });
        const user = await require('../auth/usernames').activeUser(username, req.body.subject_id);
        if (!user) return res.status(404).json({ error: 'User not found' });
        if (user.role === 'admin') return res.status(400).json({ error: 'User is already an admin' });
        await db.run("UPDATE users SET role = 'admin' WHERE id = ?", [user.id]);
        await delivery.logModeration({
            scope_type: 'site', actor_user_id: req.user.id, target_user_id: user.id,
            action_type: 'admin_promote', details: { username: user.username },
        });
        res.json({ message: `${user.username} promoted to admin` });
    } catch (err) {
        res.status(500).json({ error: 'Failed to promote user to admin' });
    }
});

// ── Revoke Admin (owner only; cannot demote an owner) ────────
router.delete('/admins/:id', permissions.requireOwner, async (req, res) => {
    try {
        const user = await db.getUserById(req.params.id);
        if (!user) return res.status(404).json({ error: 'User not found' });
        if (user.role !== 'admin') return res.status(400).json({ error: 'User is not an admin' });
        if (user.is_owner) return res.status(400).json({ error: 'Cannot demote an owner' });
        await db.run("UPDATE users SET role = 'user' WHERE id = ?", [user.id]);
        await delivery.logModeration({
            scope_type: 'site', actor_user_id: req.user.id, target_user_id: user.id,
            action_type: 'admin_demote', details: { username: user.username },
        });
        res.json({ message: `${user.username} demoted from admin` });
    } catch (err) {
        res.status(500).json({ error: 'Failed to demote admin' });
    }
});

// ═══════════════════════════════════════════════════════════════
// Verification Keys (legacy RS-Companion username claims)
// ═══════════════════════════════════════════════════════════════

// ── List All Keys ────────────────────────────────────────────
router.get('/verification-keys', async (req, res) => {
    try {
        const keys = await db.getAllVerificationKeys();
        res.json({ keys });
    } catch (err) {
        res.status(500).json({ error: 'Failed to list verification keys' });
    }
});

// ── Generate Key ─────────────────────────────────────────────
router.post('/verification-keys', async (req, res) => {
    try {
        if (process.env.LIVE_NETWORK_HANDLES === '1') return res.status(410).json({ error: 'Manage protected usernames on OpenVibe.Network.' });
        const { target_username, note } = req.body;
        if (!target_username) {
            return res.status(400).json({ error: 'Target username is required' });
        }
        if (!/^[a-zA-Z0-9_]+$/.test(target_username) || target_username.length < 3 || target_username.length > 24) {
            return res.status(400).json({ error: 'Invalid username format (3-24 chars, alphanumeric + underscore)' });
        }

        // Check if username already taken by a real user
        const existingUser = await db.getUserByUsername(target_username);
        if (existingUser) {
            return res.status(409).json({ error: `Username "${target_username}" is already registered` });
        }

        // Check for duplicate active key for same username
        const existingKey = await db.getVerificationKeyByUsername(target_username);
        if (existingKey) {
            return res.status(409).json({ error: `Active key already exists for "${target_username}"` });
        }

        // Generate a readable key: OPENVIBE-XXXX-XXXX-XXXX
        const key = 'OPENVIBE-' + [4, 4, 4].map(() =>
            crypto.randomBytes(2).toString('hex').toUpperCase()
        ).join('-');

        await db.createVerificationKey({
            key,
            target_username,
            note: note || '',
            created_by: req.user.id,
        });

        const created = await db.getVerificationKeyByKey(key);
        res.status(201).json({ key: created });
    } catch (err) {
        console.error('[Admin] Verification key error:', err.message);
        res.status(500).json({ error: 'Failed to generate key' });
    }
});

// ── Revoke Key ───────────────────────────────────────────────
router.delete('/verification-keys/:id', async (req, res) => {
    try {
        const result = await db.revokeVerificationKey(req.params.id);
        if (result.changes === 0) {
            return res.status(404).json({ error: 'Key not found or already used/revoked' });
        }
        res.json({ message: 'Verification key revoked' });
    } catch (err) {
        res.status(500).json({ error: 'Failed to revoke key' });
    }
});

// ═══════════════════════════════════════════════════════════════
// Storage / Data Management
// ═══════════════════════════════════════════════════════════════

/**
 * Recursively compute total size (bytes) and file count for a directory.
 * Returns { bytes, files }.
 */
function dirStats(dirPath) {
    let bytes = 0, files = 0;
    try {
        const resolved = path.resolve(dirPath);
        if (!fs.existsSync(resolved)) return { bytes: 0, files: 0 };
        const entries = fs.readdirSync(resolved, { withFileTypes: true });
        for (const entry of entries) {
            const full = path.join(resolved, entry.name);
            if (entry.isDirectory()) {
                const sub = dirStats(full);
                bytes += sub.bytes;
                files += sub.files;
            } else if (entry.isFile()) {
                try {
                    bytes += fs.statSync(full).size;
                    files++;
                } catch { /* permission / race */ }
            }
        }
    } catch { /* dir doesn't exist or inaccessible */ }
    return { bytes, files };
}

/**
 * Get disk usage for the volume containing a path.
 * Returns { total, used, available } in bytes.
 */
function diskUsage(targetPath) {
    try {
        const resolved = path.resolve(targetPath);
        // `df -B1` gives bytes; last line of output has the numbers
        const output = execSync(`df -B1 "${resolved}" 2>/dev/null | tail -1`, { encoding: 'utf8' });
        const parts = output.trim().split(/\s+/);
        // Format: Filesystem 1B-blocks Used Available Use% Mounted
        if (parts.length >= 6) {
            return {
                total: parseInt(parts[1], 10) || 0,
                used: parseInt(parts[2], 10) || 0,
                available: parseInt(parts[3], 10) || 0,
                usePct: parts[4] || '0%',
                mount: parts[5] || '/',
            };
        }
    } catch { /* not Linux / df not available */ }
    return { total: 0, used: 0, available: 0, usePct: '0%', mount: '/' };
}

// ── GET /api/admin/storage ───────────────────────────────────
// Full disk overview + per-directory breakdown
router.get('/storage', async (req, res) => {
    try {
        const paths = require('../paths');
        const dataRoot = paths.dataDir();
        const disk = diskUsage(dataRoot);

        // Per-directory breakdown
        // VODs/clips/pastes/thumbnails moved to OpenVibe.Media — only Live-local dirs remain.
        const directories = [
            { name: 'Live thumbs', path: paths.data('live-thumbs'),  icon: 'fa-image' },
            { name: 'Avatars',    path: paths.data('avatars'),       icon: 'fa-user-circle' },
            { name: 'Emotes',     path: paths.data('emotes'),        icon: 'fa-face-smile' },
            { name: 'Offline screens', path: paths.data('offline'),  icon: 'fa-tv' },
        ];

        const breakdown = directories.map(d => {
            const stats = dirStats(d.path);
            return { name: d.name, icon: d.icon, bytes: stats.bytes, files: stats.files };
        });

        // Database size (PostgreSQL)
        let dbBytes = 0;
        try { dbBytes = Number(await db.getDb().value('SELECT pg_database_size(current_database())')) || 0; } catch { /* the size is informational */ }

        // Total data directory
        const dataTotal = dirStats(dataRoot);

        // VOD/clip stats live in OpenVibe.Media now — report the move instead.
        const vodDbStats = { count: 0, totalSize: 0, oldest: '', newest: '', moved_to: 'openvibe.media' };
        const clipDbStats = { count: 0, moved_to: 'openvibe.media' };

        res.json({
            disk,
            dataTotal: { bytes: dataTotal.bytes, files: dataTotal.files },
            database: { bytes: dbBytes },
            breakdown,
            vodStats: vodDbStats,
            clipStats: clipDbStats,
        });
    } catch (err) {
        console.error('[Admin] Storage error:', err.message);
        res.status(500).json({ error: 'Failed to analyze storage' });
    }
});

// ═══════════════════════════════════════════════════════════════
// Media storage administration — moved to OpenVibe.Media
// ═══════════════════════════════════════════════════════════════
// VOD/clip files, storage tiering (local/B2/R2) and the yt-dlp media tools all
// live in the OpenVibe.Media service now. The listing/delete endpoints below
// proxy the Media API; the tiering + media-tools endpoints return a stub note
// so the admin SPA shows where the controls went instead of erroring.
const mediaClient = require('../media-client');
const purge = require('../media-proxy/purge');   // what Live drops once Media deleted an item

// ── GET /api/admin/storage/vods — proxied VOD listing ────────
router.get('/storage/vods', async (req, res) => {
    try {
        const limit = Math.min(parseInt(req.query.limit || '100'), 500);
        const offset = parseInt(req.query.offset || '0');
        const out = await mediaClient.listVods({ limit, offset, include_private: 1, sort: req.query.sort, order: req.query.order });
        const rows = out?.vods || (Array.isArray(out) ? out : []);
        // Media stores Live user IDs. Resolve them in one batch, never via a saved handle.
        // Explicit null tells Network not to try an unverified label if this lookup fails.
        const labels = require('../auth/request-labels');
        const ownerId = v => v.app_id == null || v.app_id === mediaClient.MEDIA_APP_ID ? labels.labelUserId(v.user_id) : null;
        const owners = await labels.verifiedNamesByUserId(rows.map(ownerId)).catch(() => new Map());
        const vods = rows.map(v => ({
            ...v,
            owner_display_name: owners.get(ownerId(v))?.display_name || null,
            diskSize: v.file_size || 0,
            fileExists: v.status !== 'failed',
            actualTier: v.storage_provider && v.storage_provider !== 'local' ? v.storage_provider : 'hot',
        }));
        res.json({ vods, total: out?.total ?? vods.length, userSummary: out?.userSummary || [] });
    } catch (err) {
        console.error('[Admin] VOD storage error:', err.message);
        res.status(502).json({ error: 'Media service unavailable' });
    }
});

// ── DELETE /api/admin/storage/vods/bulk ──────────────────────
// Deleting from storage is the owner's alone (plan §K.10, the owner 11-13): admins see every service's storage to
// moderate it; the owner deletes. (A recording someone reports is still taken down through moderation.)
router.delete('/storage/vods/bulk', permissions.requireOwner, async (req, res) => {
    try {
        const { ids } = req.body;
        if (!Array.isArray(ids) || ids.length === 0) return res.status(400).json({ error: 'ids array required' });
        if (ids.length > 200) return res.status(400).json({ error: 'Max 200 VODs per bulk delete' });
        let deleted = 0, freed = 0; const errors = [];
        for (const id of ids) {
            try {
                const vod = await mediaClient.getVod(id).catch(() => null);
                if (!vod) { errors.push(`VOD ${id} not found`); continue; }
                // Owner-rank users' content is protected from admins.
                if (!permissions.canModerateContentOwner(req.user, vod.user_id ? await db.getUserById(vod.user_id) : null)) {
                    errors.push(`VOD ${id}: protected (owner content)`); continue;
                }
                freed += vod.file_size || 0;
                await mediaClient.deleteVod(id);
                await purge.afterDelete('vod', id);
                deleted++;
            } catch (err) {
                errors.push(`VOD ${id}: ${err.message}`);
            }
        }
        console.log(`[Admin] Bulk VOD delete by ${req.user.username}: ${deleted}/${ids.length} deleted`);
        res.json({ deleted, freed, errors: errors.length ? errors : undefined });
    } catch (err) {
        console.error('[Admin] Bulk VOD delete error:', err.message);
        res.status(500).json({ error: 'Bulk delete failed' });
    }
});

// ── DELETE /api/admin/storage/clips/bulk ─────────────────────
router.delete('/storage/clips/bulk', permissions.requireOwner, async (req, res) => {
    try {
        const { ids } = req.body;
        if (!Array.isArray(ids) || ids.length === 0) return res.status(400).json({ error: 'ids array required' });
        if (ids.length > 200) return res.status(400).json({ error: 'Max 200 clips per bulk delete' });
        let deleted = 0; const errors = [];
        for (const id of ids) {
            try {
                const clip = await mediaClient.getClip(id).catch(() => null);
                if (!clip) { errors.push(`Clip ${id} not found`); continue; }
                let clipStreamOwner = null;
                if (clip.stream_id) { const s = await db.getStreamById(clip.stream_id); if (s) clipStreamOwner = await db.getUserById(s.user_id); }
                if (!permissions.canModerateContentOwner(req.user, clip.user_id ? await db.getUserById(clip.user_id) : null) ||
                    !permissions.canModerateContentOwner(req.user, clipStreamOwner)) {
                    errors.push(`Clip ${id}: protected (owner content)`); continue;
                }
                await mediaClient.deleteClip(id);
                await purge.afterDelete('clip', id);
                deleted++;
            } catch (err) {
                errors.push(`Clip ${id}: ${err.message}`);
            }
        }
        console.log(`[Admin] Bulk clip delete by ${req.user.username}: ${deleted}/${ids.length} deleted`);
        res.json({ deleted, errors: errors.length ? errors : undefined });
    } catch (err) {
        console.error('[Admin] Bulk clip delete error:', err.message);
        res.status(500).json({ error: 'Bulk delete failed' });
    }
});

// ── Storage tiering → proxied to OpenVibe.Media (app-key auth) ──
for (const [method, route, upstream] of [
    ['get',  '/storage/tiers',           '/admin/storage/tiers'],
    ['get',  '/storage/buckets',         '/admin/storage/buckets'],
    ['put',  '/storage/tiers/settings',  '/admin/storage/tiers/settings'],
    ['post', '/storage/tiers/sweep',     '/admin/storage/tiers/sweep'],
    ['post', '/storage/tiers/move',      '/admin/storage/tiers/move'],
    ['post', '/storage/tiers/bulk-move', '/admin/storage/tiers/bulk-move'],
]) {
    router[method](route, async (req, res) => await mediaClient.proxy(req, res, upstream, { method: method.toUpperCase() }));
}

// ═══════════════════════════════════════════════════════════════
// Media Tools — yt-dlp cookies, diagnostics, test extraction
// ═══════════════════════════════════════════════════════════════
const downloader = require('../media/media-downloader');

// GET  /api/admin/media-tools/status — yt-dlp availability + cookies status
router.get('/media-tools/status', async (req, res) => {
    try {
        const cookiesPath = downloader.getCookiesPath();
        let cookiesExist = false;
        let cookiesSize = 0;
        try {
            const stat = fs.statSync(cookiesPath);
            cookiesExist = stat.size > 0;
            cookiesSize = stat.size;
        } catch {}
        const extraArgs = downloader.getExtraArgs();
        let ytdlpVersion = null;
        let potProviders = [];
        let potAvailable = false;
        if (downloader.isAvailable()) {
            try { ytdlpVersion = await downloader.getVersion(); } catch {}
            try {
                const pot = await downloader.checkPotProvider();
                potProviders = pot.providers;
                potAvailable = pot.hasExternal;
            } catch {}
        }
        res.json({
            ytdlp_available: downloader.isAvailable(),
            ytdlp_path: downloader.getYtdlpPath(),
            ytdlp_version: ytdlpVersion,
            cookies_configured: cookiesExist,
            cookies_size: cookiesSize,
            cookies_path: cookiesPath,
            extra_args: extraArgs,
            extra_args_configured: extraArgs.trim().length > 0,
            pot_available: potAvailable,
            pot_providers: potProviders,
        });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// PUT  /api/admin/media-tools/cookies — Upload/paste cookies.txt content
//
// Validates and then actually USES the cookies before reporting success. This used to
// accept any string over 10 characters and reply "Cookies saved", so a jar that could
// never work — e.g. one holding only third-party __Secure-3P* cookies — looked exactly
// like a good one while every request kept failing YouTube's bot check.
router.put('/media-tools/cookies', async (req, res) => {
    try {
        const { cookies, force } = req.body;
        if (!cookies || typeof cookies !== 'string' || cookies.trim().length < 10) {
            return res.status(400).json({ error: 'Cookies content is required (Netscape cookies.txt format)' });
        }

        const { inspectCookies } = require('../media/cookie-inspector');
        const check = inspectCookies(cookies);

        // Refuse a jar we can already tell is unusable, unless explicitly forced.
        if (!check.ok && !force) {
            return res.status(422).json({
                error: check.errors[0] || 'These cookies will not work',
                check,
                hint: 'Export cookies.txt from a browser tab where you are SIGNED IN to YouTube (not incognito). Send force:true to save anyway.',
            });
        }

        const cookiesPath = downloader.getCookiesPath();
        const dir = path.dirname(cookiesPath);
        try { fs.mkdirSync(dir, { recursive: true }); } catch {}
        // Keep the old jar so a failed live test can be rolled back rather than leaving
        // the service worse off than before the save.
        let previous = null;
        try { previous = fs.readFileSync(cookiesPath, 'utf8'); } catch { /* none yet */ }
        fs.writeFileSync(cookiesPath, cookies.trim() + '\n', 'utf8');

        // Prove they work against a real video rather than trusting the shape.
        let test = { ran: false };
        try {
            const url = String(req.body.test_url || '').trim() || 'https://www.youtube.com/watch?v=dQw4w9WgXcQ';
            const info = await downloader.getInfo(url);
            test = { ran: true, ok: true, title: info?.title || null, duration: info?.duration || null, url };
        } catch (e) {
            test = { ran: true, ok: false, error: String(e.message || e).slice(0, 400) };
        }

        if (test.ran && !test.ok && !force) {
            // Put the previous jar back — a save that breaks extraction is worse than no save.
            try {
                if (previous != null) fs.writeFileSync(cookiesPath, previous, 'utf8');
                else fs.unlinkSync(cookiesPath);
            } catch { /* */ }
            return res.status(422).json({
                error: 'Cookies saved cleanly but a live extraction still failed — they are not being accepted by YouTube.',
                check, test, restored: previous != null,
                hint: 'Re-export while signed in. Send force:true to keep them anyway.',
            });
        }

        console.log(`[Admin] yt-dlp cookies updated by ${req.user.username} (${cookies.length} bytes, live test ${test.ok ? 'PASSED' : 'failed'})`);
        res.json({ message: 'Cookies saved', size: cookies.length, check, test });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// POST /api/admin/media-tools/cookies/check — validate + live-test the CURRENT jar
router.post('/media-tools/cookies/check', async (req, res) => {
    try {
        const { inspectCookies } = require('../media/cookie-inspector');
        const cookiesPath = downloader.getCookiesPath();
        let content = '';
        try { content = fs.readFileSync(cookiesPath, 'utf8'); } catch { /* none */ }
        const check = content ? inspectCookies(content) : { ok: false, errors: ['No cookies file saved'], warnings: [], cookieCount: 0 };
        let test = { ran: false };
        try {
            const url = String(req.body?.test_url || '').trim() || 'https://www.youtube.com/watch?v=dQw4w9WgXcQ';
            const info = await downloader.getInfo(url);
            test = { ran: true, ok: true, title: info?.title || null, duration: info?.duration || null, url };
        } catch (e) {
            test = { ran: true, ok: false, error: String(e.message || e).slice(0, 400) };
        }
        res.json({ check, test });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// DELETE /api/admin/media-tools/cookies — Remove cookies file
router.delete('/media-tools/cookies', (req, res) => {
    try {
        const cookiesPath = downloader.getCookiesPath();
        try { fs.unlinkSync(cookiesPath); } catch {}
        console.log(`[Admin] yt-dlp cookies removed by ${req.user.username}`);
        res.json({ message: 'Cookies removed' });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// PUT  /api/admin/media-tools/extra-args — Save extra yt-dlp CLI arguments
// Owner only, and only flags from an allow-list: yt-dlp options such as --exec, --downloader and
// --config-location run programs or read files, so free-form arguments were a shell for any admin.
router.put('/media-tools/extra-args', permissions.requireOwner, async (req, res) => {
    try {
        const { extra_args } = req.body;
        if (typeof extra_args !== 'string') {
            return res.status(400).json({ error: 'extra_args must be a string' });
        }
        const rejected = require('../media/media-downloader').validateExtraArgs(extra_args);
        if (rejected.length) {
            return res.status(400).json({ error: `Not allowed: ${rejected.join(', ')}` });
        }
        await db.setSetting('ytdlp_extra_args', extra_args.trim());
        console.log(`[Admin] yt-dlp extra args updated by ${req.user.username}`);
        res.json({ message: 'Extra args saved' });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// DELETE /api/admin/media-tools/extra-args — Clear extra yt-dlp CLI arguments
router.delete('/media-tools/extra-args', async (req, res) => {
    try {
        await db.setSetting('ytdlp_extra_args', '');
        console.log(`[Admin] yt-dlp extra args cleared by ${req.user.username}`);
        res.json({ message: 'Extra args cleared' });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// POST /api/admin/media-tools/test — Test yt-dlp extraction on a URL
router.post('/media-tools/test', async (req, res) => {
    try {
        const { url } = req.body;
        if (!url || typeof url !== 'string') {
            return res.status(400).json({ error: 'URL is required' });
        }
        const results = { url, steps: [] };

        // Step 1: Check yt-dlp availability
        results.steps.push({ name: 'yt-dlp available', ok: downloader.isAvailable() });
        if (!downloader.isAvailable()) {
            return res.json(results);
        }

        // Step 2: Get info
        try {
            const info = await downloader.getInfo(url);
            results.steps.push({ name: 'getInfo', ok: true, data: { title: info.title, duration: info.duration, extractor: info.extractor } });
        } catch (err) {
            results.steps.push({ name: 'getInfo', ok: false, error: err.message });
        }

        // Step 3: Extract stream URL
        try {
            const stream = await downloader.extractStreamUrl(url);
            const previewUrl = stream?.streamUrl || stream?.embedUrl || null;
            if (!previewUrl) throw new Error('No playable URL returned');
            results.steps.push({
                name: 'extractStreamUrl',
                ok: true,
                data: {
                    streamUrl: previewUrl.substring(0, 120) + '...',
                    transport: stream?.transport || (stream?.embedUrl ? 'embed' : 'direct'),
                },
            });
        } catch (err) {
            results.steps.push({ name: 'extractStreamUrl', ok: false, error: err.message });
        }

        res.json(results);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

module.exports = router;
