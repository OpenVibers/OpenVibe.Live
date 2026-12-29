/**
 * OpenVibe.Live — Moderator API Routes
 *
 * Accessible by global_mod + admin.
 * These are moderator-specific tools that don't belong in the admin panel.
 *
 * GET    /api/mod/bans                    - List stream-scoped bans
 * POST   /api/mod/global-ban              - Global ban (admin + global_mod): site-wide + IP
 * POST   /api/mod/stream-ban              - Local ban (any mod with stream powers)
 * DELETE /api/mod/ban/:id                 - Unban (removes ban entry + clears is_banned if global)
 * GET    /api/mod/chat/search             - Search all chat logs
 * GET    /api/mod/chat/user/:userId       - View a user's chat history
 * POST   /api/mod/delete-message          - Delete a single chat message
 * POST   /api/mod/delete-user-messages    - Bulk-delete all messages from a user/anon/relay
 * POST   /api/mod/relay-user/hide         - Hide or ban a relayed user
 * DELETE /api/mod/relay-user/:id          - Unhide a relayed user
 * GET    /api/mod/relay-users/hidden/:channelId - List hidden relay users for a channel
 * GET    /api/mod/ip/user/:userId         - Get all IPs used by a user
 * GET    /api/mod/ip/anon/:anonId         - Get latest IP + alts for an anon
 * GET    /api/mod/ip/lookup/:ip           - Get all accounts on an IP
 * GET    /api/mod/ip/alts/:userId         - Get linked accounts (alt detection)
 * POST   /api/mod/ip/ban-all              - Ban all accounts on an IP
 * GET    /api/mod/ip/log                  - Search IP history log
 * GET    /api/mod/ip-approval/:channelId/pending  - Get pending IP-approval messages
 * POST   /api/mod/ip-approval/:channelId/approve  - Approve all messages from an IP
 * POST   /api/mod/ip-approval/:channelId/deny     - Deny all messages from an IP
 * POST   /api/mod/ip-approval/:channelId/review   - Review a single pending message
 * GET    /api/mod/transcript-flags            - Flagged speech: windows the hard floor flagged, and refused summaries (admin/transcript-flags.js)
 * POST   /api/mod/transcript-flags/:id        - Staff looked: { status: 'cleared' | 'handled' | 'open' }
 */
const express = require('express');
const db = require('../db/database');
const { requireAuth } = require('../auth/auth');
const permissions = require('../auth/permissions');
const usernames = require('../auth/usernames');
const delivery = require('../chat/chat-delivery');
const chatReads = require('../chat/chat-reads');
const ipUtils = require('./ip-utils');
const transcriptFlags = require('./transcript-flags');

const router = express.Router();

/** A read the console acts on failed against Chat: answer 503 (or the read's own status), never empty data. */
function chatReadError(res, err) {
    if (err && err.status) { res.status(err.status).json({ error: err.message }); return true; }
    if (err && err.unavailable) { res.status(503).json({ error: 'Chat unavailable' }); return true; }
    return false;
}

/**
 * A relay hide or unhide just changed Chat's hidden-user list: drop the cached per-channel list so
 * the next relay line sees it at once instead of waiting out the peek's TTL. A site-wide row
 * (channel_id null) changes every channel's list, so all `hru:` answers are dropped.
 */
function invalidateRelayHidden(channelId) {
    chatReads.invalidate(channelId ? `hru:${Number(channelId)}` : 'hru:');
}

// A guest label (Guest-XXXXX, Chat's CHAT_GUEST_LABELS) is what people see of a guest in one room for one UTC day. It
// names no one by itself: two guests can hold the same label, and the one a moderator sees on a line can be another
// guest's once its holder left. So a label goes with the clicked line (message_id) and the action is on that line's
// author, the anon id Chat keeps beside the row, read now (chat-reads guestLineAuthor). The line must be a guest's,
// said in the room acted in (roomId; undefined: a staff lookup in any room). The line ({ anon_id, stream_id,
// channel_user_id }), or null once it has answered: 400 (no line), 404 (the line is gone or not a guest's), 409
// (another room's line) or 503 (Chat did not answer).
async function guestOfLine(res, label, rawMessageId, roomId) {
    const id = typeof rawMessageId === 'number' || (typeof rawMessageId === 'string' && /^[0-9]+$/.test(rawMessageId)) ? Number(rawMessageId) : NaN;
    if (!Number.isSafeInteger(id) || id < 1) {
        res.status(400).json({ error: `${label} is an anon label: act on it from one of its lines (message_id)` });
        return null;
    }
    let line;
    try { line = await chatReads.guestLineAuthor(id); }
    catch (err) { if (chatReadError(res, err)) return null; throw err; }
    if (!line) { res.status(404).json({ error: `That line of ${label} is not in chat now` }); return null; }
    if (roomId !== undefined && (line.stream_id || null) !== (roomId || null)) {
        res.status(409).json({ error: `That line of ${label} was said in another room` });
        return null;
    }
    return line;
}

// All mod routes require auth (individual routes check specific permissions)
router.use(requireAuth);

// ── Flagged speech (plan §AD.11 item 3) ─────────────────────
// A transcribed window whose words read as one of OpenVibe.AI's hard-floor lines: the recording and the second, never
// the words. Staff open it there, act with the other tools (remove the recording, ban), and mark it.
router.get('/transcript-flags', permissions.requireGlobalMod, async (req, res) => {
    try {
        const status = ['open', 'cleared', 'handled', 'all'].includes(req.query.status) ? req.query.status : 'open';
        res.set('Cache-Control', 'private, no-store').json(await transcriptFlags.list({ status, limit: req.query.limit }));
    } catch (err) {
        res.status(500).json({ error: 'Could not read the flagged speech' });
    }
});
router.post('/transcript-flags/:id', permissions.requireGlobalMod, async (req, res) => {
    try {
        const flag = await transcriptFlags.review(req.params.id, String((req.body && req.body.status) || ''), req.user.id);
        if (!flag) return res.status(404).json({ error: 'No such flag' });
        res.json({ flag });
    } catch (err) {
        res.status(err.status || 500).json({ error: err.status ? err.message : 'Could not mark the flag' });
    }
});

// ── List bans ────────────────────────────────────────────────
router.get('/bans', permissions.requireGlobalMod, async (req, res) => {
    try {
        const limit = Math.min(parseInt(req.query.limit || '100'), 500);
        const streamId = req.query.stream_id ? parseInt(req.query.stream_id) : null;
        const where = streamId ? 'WHERE b.stream_id = ?' : '';
        const params = streamId ? [streamId, limit] : [limit];
        const bans = await db.all(`
            SELECT b.*, u.username as banned_username, m.username as banned_by_username,
                   s.title as stream_title
            FROM bans b
            LEFT JOIN users u ON b.user_id = u.id
            LEFT JOIN users m ON b.banned_by = m.id
            LEFT JOIN streams s ON b.stream_id = s.id
            ${where}
            ORDER BY b.created_at DESC LIMIT ?
        `, params);
        res.json({ bans });
    } catch (err) {
        res.status(500).json({ error: 'Failed to list bans' });
    }
});

// ── Global Ban (admin + global_mod) ──────────────────────────
// Site-wide ban: sets is_banned flag, creates bans entry with no stream_id, adds IP ban.
// Also cascades: bans all other accounts that share this user's IP.
/**
 * Site-wide ban: the account, the IP it was last seen on, and every other account that has used
 * that IP.
 *
 * /global-ban and /users/:id/ban used to be two copies of this code. Neither checked who the
 * cascade was about to hit. getLinkedAccounts() returns every account that ever shared an IP with
 * the target — and on production all three admin accounts share an IP with some other account,
 * because staff browse from the same home and phone networks as people who have been banned. The
 * IP-ban exemption for admins only applies to sessions that are not themselves banned, so a
 * cascade that set is_banned on an admin would have locked them out of their own site.
 *
 * Staff are now never swept up by the cascade, nobody can ban themselves by association, and a
 * moderator cannot ban someone of equal or higher rank directly either.
 */
async function performGlobalBan(req, res, { userId, reason, durationHours, ipAddress }) {
    const targetUser = await db.getUserById(parseInt(userId));
    if (!targetUser) return res.status(404).json({ error: 'User not found' });
    if (targetUser.id === req.user.id) return res.status(400).json({ error: 'You cannot ban yourself' });
    if (permissions.isStaff(targetUser) && permissions.roleRank(targetUser.role) >= permissions.roleRank(req.user.role)) {
        return res.status(403).json({ error: 'You cannot ban staff of equal or higher rank' });
    }

    const banReason = reason || 'Banned by moderator';
    const expires = durationHours
        ? new Date(Date.now() + parseInt(durationHours) * 3600000).toISOString()
        : null;

    // Auto-detect IP from connected WebSocket clients, then fall back to IP log
    let resolvedIp = ipAddress || delivery.getConnectedUserIp(targetUser.id);
    if (!resolvedIp) {
        const latest = await db.getLatestIpForUser(targetUser.id);
        if (latest) resolvedIp = latest.ip_address;
    }

    // Set the site-wide is_banned flag
    await db.run('UPDATE users SET is_banned = 1, ban_reason = ? WHERE id = ?', [banReason, targetUser.id]);
    await db.run(
        `INSERT INTO bans (user_id, ip_address, reason, banned_by, expires_at) VALUES (?, ?, ?, ?, ?)`,
        [targetUser.id, resolvedIp, banReason, req.user.id, expires]
    );

    let cascadeBanned = 0, cascadeSkippedStaff = 0;
    if (resolvedIp) {
        // Standalone IP ban (catches future visits and new alts)
        await db.run(
            `INSERT INTO bans (ip_address, reason, banned_by, expires_at) VALUES (?, ?, ?, ?)`,
            [resolvedIp, banReason + ` (IP of ${targetUser.username})`, req.user.id, expires]
        );
        // Cascade: ban the other accounts that have used this IP — except staff and the moderator
        // doing the banning.
        for (const alt of await db.getLinkedAccounts(targetUser.id)) {
            if (alt.is_banned) continue;
            if (alt.id === req.user.id || permissions.isStaff(alt)) { cascadeSkippedStaff++; continue; }
            await db.run('UPDATE users SET is_banned = 1, ban_reason = ? WHERE id = ?',
                [banReason + ` (alt of ${targetUser.username})`, alt.id]);
            await db.run(`INSERT INTO bans (user_id, reason, banned_by, expires_at) VALUES (?, ?, ?, ?)`,
                [alt.id, banReason + ` (alt of ${targetUser.username})`, req.user.id, expires]);
            await delivery.disconnect({ userId: alt.id });
            cascadeBanned++;
        }
        if (cascadeBanned || cascadeSkippedStaff) {
            console.log(`[Mod] Global ban cascade for ${targetUser.username}: ${cascadeBanned} alt account(s) banned, ${cascadeSkippedStaff} staff account(s) on a shared IP left alone`);
        }
    }

    // Immediately disconnect the user from chat
    await delivery.disconnect({ userId: targetUser.id, ip: resolvedIp });

    await delivery.logModeration({
        scope_type: 'site',
        actor_user_id: req.user.id,
        target_user_id: targetUser.id,
        action_type: 'global_ban',
        details: { reason: banReason, duration_hours: durationHours || null, ip: resolvedIp, cascade_banned: cascadeBanned, cascade_skipped_staff: cascadeSkippedStaff },
    });

    return res.json({ message: `${targetUser.username} globally banned` });
}

router.post('/global-ban', permissions.requireGlobalMod, async (req, res) => {
    try {
        const { user_id, reason, duration_hours, ip_address } = req.body;
        if (!user_id) return res.status(400).json({ error: 'user_id required' });
        return await performGlobalBan(req, res, { userId: user_id, reason, durationHours: duration_hours, ipAddress: ip_address });
    } catch (err) {
        console.error('[Mod] Global ban error:', err.message);
        res.status(500).json({ error: 'Failed to ban user' });
    } finally {
        // The banned account and its alts leave every warm channel page and the sitemap, even after a failure part way.
        usernames.invalidateChannels();
    }
});

// ── Per-User Ban/Unban (staff console) ───────────────────────
// Same ban, addressed by URL; both routes share performGlobalBan so they cannot drift apart again.
router.post('/users/:id/ban', permissions.requireGlobalMod, async (req, res) => {
    try {
        const { reason, duration_hours } = req.body;
        return await performGlobalBan(req, res, { userId: req.params.id, reason, durationHours: duration_hours });
    } catch (err) {
        console.error('[Mod] User ban error:', err.message);
        res.status(500).json({ error: 'Failed to ban user' });
    } finally {
        usernames.invalidateChannels();
    }
});

// Lifting a site-wide ban is the owner's alone (the owner, 2026-11-13: "admins can't unban … only owner rank, but they can view").
router.delete('/users/:id/ban', permissions.requireOwner, async (req, res) => {
    try {
        const userId = parseInt(req.params.id);
        const targetUser = await db.getUserById(userId);
        if (!targetUser) return res.status(404).json({ error: 'User not found' });

        await db.run('UPDATE users SET is_banned = 0, ban_reason = NULL WHERE id = ?', [userId]);
        usernames.invalidateChannels();
        await db.run('DELETE FROM bans WHERE user_id = ? AND stream_id IS NULL', [userId]);

        await delivery.disconnect({ userId });

        await delivery.logModeration({
            scope_type: 'site',
            actor_user_id: req.user.id,
            target_user_id: userId,
            action_type: 'global_unban',
            details: { username: targetUser.username },
        });

        res.json({ message: `${targetUser.username} unbanned` });
    } catch (err) {
        console.error('[Mod] User unban error:', err.message);
        res.status(500).json({ error: 'Failed to unban user' });
    }
});

// ── Stream Ban (any mod with stream moderation powers) ───────
// Local ban: creates bans entry scoped to a specific stream
router.post('/stream-ban', async (req, res) => {
    try {
        const { user_id, anon_id, stream_id, reason, duration_hours, ip_address } = req.body;
        const streamId = parseInt(stream_id);
        if (!streamId) return res.status(400).json({ error: 'stream_id required' });
        if (!user_id && !anon_id) return res.status(400).json({ error: 'user_id or anon_id required' });

        // Check moderation permission for this stream
        if (!(await permissions.canModerateStream(req.user, streamId))) {
            return res.status(403).json({ error: 'You cannot moderate this stream' });
        }

        const banReason = reason || 'Banned by moderator';
        const expires = duration_hours
            ? new Date(Date.now() + parseInt(duration_hours) * 3600000).toISOString()
            : null;

        if (user_id) {
            const targetUser = await db.getUserById(parseInt(user_id));
            if (!targetUser) return res.status(404).json({ error: 'User not found' });

            // Auto-detect IP from connected clients if not provided
            const resolvedIp = ip_address || delivery.getConnectedUserIp(targetUser.id);

            await db.run(
                `INSERT INTO bans (stream_id, user_id, ip_address, reason, banned_by, expires_at) VALUES (?, ?, ?, ?, ?, ?)`,
                [streamId, targetUser.id, resolvedIp, banReason, req.user.id, expires]
            );

            // Disconnect from this stream's chat
            await delivery.disconnect({ userId: targetUser.id, ip: resolvedIp, streamId });

            await delivery.logModeration({
                scope_type: 'stream',
                scope_id: streamId,
                actor_user_id: req.user.id,
                target_user_id: targetUser.id,
                action_type: 'stream_ban',
                details: { reason: banReason, duration_hours: duration_hours || null },
            });

            res.json({ message: `${targetUser.username} banned from stream` });
        } else {
            // Anon ban — look up IP from connected anon client. A guest label (Guest-XXXXX) names the author of the
            // clicked line in this room (guestOfLine): the ban row keeps that guest's anon id, as it always kept one.
            let anonId = String(anon_id);
            if (delivery.isGuestLabel(anonId)) {
                const line = await guestOfLine(res, anonId, req.body.message_id, streamId);
                if (!line) return;
                anonId = line.anon_id;
            }
            const anonClient = delivery.findClientByAnonId(anonId, streamId);
            const resolvedIp = ip_address || anonClient?.ip || null;
            // Chat holds a guest out by its address (it checks the account and the IP when a message comes in, never
            // the anon id): with no address the row would stop no one, and the moderator would be told it did. A guest
            // who left this chat (whose label may be someone else's now) is refused, and nothing is saved.
            if (!resolvedIp) {
                return res.status(409).json({ error: `${anon_id} is not in this chat now, so a ban would not hold: ban them while they are here` });
            }

            await db.run(
                `INSERT INTO bans (stream_id, ip_address, anon_id, reason, banned_by, expires_at) VALUES (?, ?, ?, ?, ?, ?)`,
                [streamId, resolvedIp, anonId, banReason, req.user.id, expires]
            );

            // Disconnect the anon user
            if (resolvedIp) await delivery.disconnect({ ip: resolvedIp, streamId });

            await delivery.logModeration({
                scope_type: 'stream',
                scope_id: streamId,
                actor_user_id: req.user.id,
                action_type: 'stream_ban_anon',
                details: { anon_id: anonId, reason: banReason, duration_hours: duration_hours || null },
            });

            // The name the moderator used: a label answer never shows the anon id behind it.
            res.json({ message: `${anon_id} banned from stream` });
        }
    } catch (err) {
        console.error('[Mod] Stream ban error:', err.message);
        res.status(500).json({ error: 'Failed to ban user' });
    }
});

// ── Unban ────────────────────────────────────────────────────
// performGlobalBan writes, beside each account row, one standalone address row on the same address, by the same
// moderator, reasoned `<reason> (IP of <handle>)`. Lifting an account's site ban lifts every one of its account rows
// and exactly those companions: another person banned by the same moderator with the same reason stays banned.
// The handle is the one the account had then: Network may have renamed it since (username_history), or changed only
// its case (syncUsername writes no history for that), so every handle it has had counts, compared without case.
async function liftSiteAccountBans(userId) {
    const rows = await db.all('SELECT id, ip_address, reason, banned_by FROM bans WHERE user_id = ? AND stream_id IS NULL FOR UPDATE', [userId]);
    const ips = [...new Set(rows.map((r) => r.ip_address).filter(Boolean))];
    let companions = [];
    if (ips.length) {
        const user = await db.get('SELECT username FROM users WHERE id = ?', [userId]);
        const names = new Set(user ? [String(user.username).toLowerCase()] : []);
        for (const h of await db.all('SELECT old_username, new_username FROM username_history WHERE user_id = ?', [userId])) {
            for (const n of [h.old_username, h.new_username]) if (n) names.add(String(n).toLowerCase());
        }
        const actor = (v) => (v == null ? '' : String(v));
        const isCompanion = (c, r) => {
            if (c.ip_address !== r.ip_address || actor(c.banned_by) !== actor(r.banned_by)) return false;
            const head = (r.reason || '') + ' (IP of ';
            const reason = String(c.reason || '');
            return reason.startsWith(head) && reason.endsWith(')') && names.has(reason.slice(head.length, -1).toLowerCase());
        };
        companions = (await db.all(`SELECT id, ip_address, reason, banned_by FROM bans
                                    WHERE user_id IS NULL AND stream_id IS NULL AND ip_address = ANY(?::text[]) FOR UPDATE`, [ips]))
            .filter((c) => rows.some((r) => isCompanion(c, r)));
    }
    await db.run('UPDATE users SET is_banned = 0, ban_reason = NULL WHERE id = ?', [userId]);
    await db.run('DELETE FROM bans WHERE user_id = ? AND stream_id IS NULL', [userId]);
    if (companions.length) await db.run('DELETE FROM bans WHERE id = ANY(?::bigint[])', [companions.map((c) => c.id)]);
}

router.delete('/ban/:id', async (req, res) => {
    try {
        const ban = await db.get('SELECT * FROM bans WHERE id = ?', [req.params.id]);
        if (!ban) return res.status(404).json({ error: 'Ban not found' });

        // Permission check: a site-wide ban is lifted by the owner only (2026-11-13); a stream's own ban stays with its
        // moderators.
        if (!ban.stream_id) {
            if (!permissions.isOwner(req.user)) {
                return res.status(403).json({ error: 'Only the owner can lift a site-wide ban' });
            }
        } else if (!(await permissions.canModerateStream(req.user, ban.stream_id))) {
            return res.status(403).json({ error: 'You cannot moderate this stream' });
        }

        // One transaction: a failure part way leaves every row in place, so the same id can be lifted again.
        await db.tx(async () => {
            if (!ban.stream_id && ban.user_id) await liftSiteAccountBans(ban.user_id);
            await db.run('DELETE FROM bans WHERE id = ?', [ban.id]);
        });
        if (!ban.stream_id) {
            db.invalidateIpBanCache();
            if (ban.user_id) usernames.invalidateChannels();
        }

        await delivery.logModeration({
            scope_type: ban.stream_id ? 'stream' : 'site',
            scope_id: ban.stream_id || undefined,
            actor_user_id: req.user.id,
            target_user_id: ban.user_id || undefined,
            action_type: 'unban',
            details: { ban_id: ban.id, original_reason: ban.reason },
        });

        res.json({ message: 'Ban removed' });
    } catch (err) {
        console.error('[Mod] Unban error:', err.message);
        res.status(500).json({ error: 'Failed to unban' });
    }
});

// ── Search chat messages (all users) ─────────────────────────
// Unscoped: searches every channel's chat, by user or by text. Every other route in this file
// checks a permission in its body; these two had none, so requireAuth alone let any signed-in
// account read anyone's chat history site-wide. Their only caller is the staff console.
router.get('/chat/search', permissions.requireGlobalMod, async (req, res) => {
    try {
        const limit = Math.min(parseInt(req.query.limit || '50'), 200);
        const offset = parseInt(req.query.offset || '0');
        const query = req.query.q || '';
        const rawUid = (req.query.user_id || '').trim();
        const streamId = req.query.stream_id ? parseInt(req.query.stream_id) : null;

        // Support "anon123", numeric user ID, or username string
        let userId = null;
        let anonId = null;
        let username = null;
        if (rawUid) {
            const anonMatch = rawUid.match(/^anon(\d+)$/i);
            if (anonMatch) {
                anonId = rawUid.toLowerCase();
            } else if (/^\d+$/.test(rawUid)) {
                userId = parseInt(rawUid);
            } else {
                username = rawUid;
            }
        }

        const result = await chatReads.searchMessages({ query, userId, anonId, username, streamId, limit, offset });
        res.json(result || { messages: [], total: 0 });
    } catch (err) {
        if (chatReadError(res, err)) return;
        res.status(500).json({ error: 'Search failed' });
    }
});

// ── View a user's chat history ───────────────────────────────
router.get('/chat/user/:userId', permissions.requireGlobalMod, async (req, res) => {
    try {
        const userId = parseInt(req.params.userId);
        const limit = Math.min(parseInt(req.query.limit || '50'), 200);
        const offset = parseInt(req.query.offset || '0');

        const result = await chatReads.userHistory(userId, { limit, offset });
        res.json(result || { messages: [], total: 0 });
    } catch (err) {
        if (chatReadError(res, err)) return;
        res.status(500).json({ error: 'Failed to get chat history' });
    }
});

// ══════════════════════════════════════════════════════════════
//  MESSAGE DELETION
// ══════════════════════════════════════════════════════════════

// ── Delete a single chat message ─────────────────────────────
router.post('/delete-message', async (req, res) => {
    const notFound = () => res.status(404).json({ error: 'Message not found' });
    try {
        const rawId = req.body?.message_id;
        const id = typeof rawId === 'number' || (typeof rawId === 'string' && /^[0-9]+$/.test(rawId)) ? Number(rawId) : NaN;
        if (!Number.isSafeInteger(id) || id < 1) return res.status(400).json({ error: 'A valid message_id is required' });

        const scope = await chatReads.moderationMessageScope(id);
        if (!scope) return notFound();

        // Authorize using Chat's stored stream/channel, never a request-supplied scope.
        const isGlobal = permissions.isGlobalModOrAbove(req.user);
        if (!isGlobal) {
            let allowed = false;
            if (scope.stream_id) allowed = await permissions.canModerateStream(req.user, scope.stream_id);
            else if (scope.channel_user_id) {
                const ownerChannel = await db.getChannelByUserId(scope.channel_user_id);
                allowed = !!(ownerChannel && await permissions.canModerateChannel(req.user, ownerChannel.id));
            }
            // Rows outside the caller's moderation scope are not visible through this route.
            if (!allowed) return notFound();
        }

        // Chat deletes the row and broadcasts the delete to every surface it reached.
        const deleted = await delivery.moderate('delete-message', { id, deleted_by: req.user.id }, { key: `delete:${id}` });
        if (!Array.isArray(deleted?.ids)) return res.status(503).json({ error: 'Chat did not confirm the deletion' });
        if (!deleted.ids.includes(id)) return notFound();

        // Chat can attribute the audit from its soft-deleted row; Live never asks for the author.
        await delivery.logModeration({
            scope_type: scope.stream_id ? 'stream' : 'site',
            scope_id: scope.stream_id || undefined,
            actor_user_id: req.user.id,
            action_type: 'message_delete',
            details: { message_id: id },
        });

        res.json({ message: 'Message deleted', ids: [id] });
    } catch (err) {
        if (chatReadError(res, err)) return;
        console.error('[Mod] Delete message error:', err.message);
        res.status(500).json({ error: 'Failed to delete message' });
    }
});

// ── Bulk-delete all messages from a user/anon/relay ──────────
router.post('/delete-user-messages', async (req, res) => {
    try {
        const { user_id, anon_id, relay_username, stream_id } = req.body;
        if (!user_id && !anon_id && !relay_username) {
            return res.status(400).json({ error: 'user_id, anon_id, or relay_username required' });
        }

        // Permission: streamers can only delete within their stream, global mods can delete globally
        const isGlobal = permissions.isGlobalModOrAbove(req.user);
        const scopedStreamId = isGlobal ? (stream_id || null) : stream_id;

        if (!isGlobal) {
            if (!stream_id) return res.status(400).json({ error: 'stream_id required for stream moderators' });
            if (!(await permissions.canModerateStream(req.user, stream_id))) {
                return res.status(403).json({ error: 'You cannot moderate this stream' });
            }
        }

        // A guest label: the author of the clicked line, which must be the room deleted in (a label on another room's
        // line, or on a Global line deleted in a stream, is refused, never widened to the whole site).
        let anonId = anon_id ? String(anon_id) : null;
        if (!user_id && anonId && delivery.isGuestLabel(anonId)) {
            const label = anonId;
            const line = await guestOfLine(res, label, req.body.message_id, stream_id ? parseInt(stream_id) : null);
            if (!line) return;
            // A line of an offline channel's chat (no stream, one channel): Chat deletes a guest's lines in one stream
            // or everywhere, never in one channel, so Delete all there would erase the guest's lines in every stream.
            // Refused; its lines can be deleted one by one. (A channel Chat did not say is read as one: refused too.)
            // So is a line said in no room (a forwarded Global line) clicked on an offline channel's page, which names
            // that channel (channel_user_id) and no stream: the delete would reach every stream, not that chat.
            const viewedChannel = !stream_id && req.body.channel_user_id != null && req.body.channel_user_id !== '';
            if (!line.stream_id && (line.channel_user_id !== null || viewedChannel)) {
                return res.status(409).json({ error: `Delete all for ${label} cannot be kept to this channel's chat: delete its lines one by one` });
            }
            anonId = line.anon_id;
        }

        // Chat deletes the rows and broadcasts the deletes (also the site-wide one) itself.
        const [action, subject] = user_id ? ['delete-user-messages', { user_id: parseInt(user_id) }]
            : anonId ? ['delete-anon-messages', { anon_id: anonId }] : ['delete-relay-messages', { username: String(relay_username) }];
        const scoped = { stream_id: scopedStreamId ? parseInt(scopedStreamId) : undefined, deleted_by: req.user.id };
        const r = await delivery.moderate(action, { ...subject, ...scoped });
        // Chat answers the ids it deleted; no answer (down, refused, timed out) is not "0 deleted": the lines are still up.
        if (!r || !Array.isArray(r.ids)) return res.status(503).json({ error: 'Chat did not confirm the deletion' });
        const ids = r.ids;

        const target = user_id ? `user ${user_id}` : anonId ? `anon ${anonId}` : `relay ${relay_username}`;
        // The audit keeps the anon id; the moderator's answer names whom they picked (a label stays a label).
        const shown = !user_id && anonId && anonId !== String(anon_id) ? `anon ${anon_id}` : target;
        await delivery.logModeration({
            scope_type: scopedStreamId ? 'stream' : 'site',
            scope_id: scopedStreamId || undefined,
            actor_user_id: req.user.id,
            target_user_id: user_id ? parseInt(user_id) : undefined,
            action_type: 'bulk_message_delete',
            details: { target, count: ids.length, stream_id: scopedStreamId || null },
        });

        res.json({ message: `Deleted ${ids.length} message(s) from ${shown}`, ids, count: ids.length });
    } catch (err) {
        console.error('[Mod] Bulk delete error:', err.message);
        res.status(500).json({ error: 'Failed to delete messages' });
    }
});

// ══════════════════════════════════════════════════════════════
//  RELAY USER MODERATION
// ══════════════════════════════════════════════════════════════

// ── Hide or ban a relayed external user ──────────────────────
router.post('/relay-user/hide', async (req, res) => {
    try {
        const { channel_id, platform, external_username, action, reason } = req.body;
        if (!platform || !external_username) {
            return res.status(400).json({ error: 'platform and external_username required' });
        }

        // Permission: channel owner/mod or global mod
        const isGlobal = permissions.isGlobalModOrAbove(req.user);
        // Without a channel_id the hide is site-wide, which is staff business. Channel owners and
        // their mods act on their own channel. (Leaving channel_id out used to skip the check.)
        if (!isGlobal) {
            if (!channel_id) return res.status(403).json({ error: 'Only staff can hide relay users site-wide' });
            const channel = await db.getChannelById(channel_id);
            if (!channel) return res.status(404).json({ error: 'Channel not found' });
            if (!(await permissions.canModerateChannel(req.user, channel.id))) {
                return res.status(403).json({ error: 'You cannot moderate this channel' });
            }
        }

        // Unban / unhide — remove the ban for this exact relay identity only.
        if (action === 'unban' || action === 'unhide') {
            await delivery.moderate('relay-unhide', { channel_id: channel_id || undefined, platform, external_username });
            invalidateRelayHidden(channel_id || null);
            await delivery.logModeration({
                scope_type: channel_id ? 'channel' : 'site',
                scope_id: channel_id || undefined,
                actor_user_id: req.user.id,
                action_type: 'relay_user_unhide',
                details: { platform, external_username },
            });
            return res.json({ message: `[${platform}] ${external_username} unbanned` });
        }

        await delivery.moderate('relay-hide', { channel_id: channel_id || undefined, platform, external_username, mode: action || 'hide', reason: reason || undefined, created_by: req.user.id });
        invalidateRelayHidden(channel_id || null);

        await delivery.logModeration({
            scope_type: channel_id ? 'channel' : 'site',
            scope_id: channel_id || undefined,
            actor_user_id: req.user.id,
            action_type: 'relay_user_hide',
            details: { platform, external_username, action: action || 'hide', reason },
        });

        res.json({ message: `[${platform}] ${external_username} ${action || 'hidden'}` });
    } catch (err) {
        console.error('[Mod] Relay user hide error:', err.message);
        res.status(500).json({ error: 'Failed to hide relay user' });
    }
});

// ── Unhide a relayed user ────────────────────────────────────
router.delete('/relay-user/:id', async (req, res) => {
    try {
        const row = await chatReads.relayUser(parseInt(req.params.id));
        if (!row) return res.status(404).json({ error: 'Not found' });
        // Site rows are staff's; a channel row belongs to that channel's moderators. This had no check.
        const allowed = permissions.isGlobalModOrAbove(req.user)
            || (row.channel_id != null && await permissions.canModerateChannel(req.user, row.channel_id));
        if (!allowed) return res.status(403).json({ error: 'You cannot moderate this channel' });
        await delivery.moderate('relay-unhide', { id: row.id });
        invalidateRelayHidden(row.channel_id);

        await delivery.logModeration({
            scope_type: 'site',
            actor_user_id: req.user.id,
            action_type: 'relay_user_unhide',
            details: { id: parseInt(req.params.id) },
        });

        res.json({ message: 'Relay user unhidden' });
    } catch (err) {
        if (chatReadError(res, err)) return;
        console.error('[Mod] Relay user unhide error:', err.message);
        res.status(500).json({ error: 'Failed to unhide relay user' });
    }
});

// ── List hidden relay users for a channel ────────────────────
router.get('/relay-users/hidden/:channelId', async (req, res) => {
    try {
        const channelId = parseInt(req.params.channelId);
        if (!(await permissions.canModerateChannel(req.user, channelId))) return res.status(403).json({ error: 'Access denied' });
        const hidden = await chatReads.relayUsers(channelId);
        res.json({ hidden });
    } catch (err) {
        if (chatReadError(res, err)) return;
        console.error('[Mod] List hidden relay users error:', err.message);
        res.status(500).json({ error: 'Failed to list hidden relay users' });
    }
});

// ══════════════════════════════════════════════════════════════
//  IP APPROVAL QUEUE (Anti-VPN Mode)
// ══════════════════════════════════════════════════════════════

// ── Get pending messages for a channel ───────────────────────
router.get('/ip-approval/:channelId/pending', async (req, res) => {
    try {
        const channelId = parseInt(req.params.channelId);
        // A channel id, checked as a channel. canModerateStream() was given this id as if it were a
        // stream id, so owning stream #N opened channel #N's queue — IP addresses and locations.
        if (!(await permissions.canModerateChannel(req.user, channelId))) {
            return res.status(403).json({ error: 'Access denied' });
        }
        const pending = await chatReads.pendingIp(channelId);

        // Add geo data
        const enriched = pending.map(msg => {
            let geo = null;
            if (msg.ip_address) {
                try { geo = ipUtils.lookupIp(msg.ip_address); } catch {}
            }
            return { ...msg, geo };
        });

        res.json({ pending: enriched });
    } catch (err) {
        if (chatReadError(res, err)) return;
        console.error('[Mod] IP approval pending error:', err.message);
        res.status(500).json({ error: 'Failed to get pending messages' });
    }
});

// ── Approve all messages from an IP ──────────────────────────
router.post('/ip-approval/:channelId/approve', async (req, res) => {
    try {
        const channelId = parseInt(req.params.channelId);
        const { ip } = req.body;
        if (!ip) return res.status(400).json({ error: 'ip required' });

        const channel = await db.getChannelById(channelId);
        if (!channel) return res.status(404).json({ error: 'Channel not found' });
        if (channel.user_id !== req.user.id && !permissions.isGlobalModOrAbove(req.user)) {
            return res.status(403).json({ error: 'Access denied' });
        }

        // The held rows this IP is about — Chat holds them; Live keeps no queue. Live only needs
        // the count for its answer and log: Chat releases them and broadcasts.
        const pendingMsgs = (await chatReads.pendingIp(channelId, { limit: 500 })).filter((m) => m.ip_address === ip);

        await delivery.moderate('approve-ip-messages', { channel_id: parseInt(channelId), ip, reviewed_by: req.user.id });

        await delivery.logModeration({
            scope_type: 'channel',
            scope_id: channelId,
            actor_user_id: req.user.id,
            action_type: 'ip_approval_approve',
            details: { ip, messages_approved: pendingMsgs.length },
        });

        res.json({ message: `IP ${ip} approved — ${pendingMsgs.length} held message(s) released`, count: pendingMsgs.length });
    } catch (err) {
        if (chatReadError(res, err)) return;
        console.error('[Mod] IP approve error:', err.message);
        res.status(500).json({ error: 'Failed to approve IP' });
    }
});

// ── Deny all messages from an IP ─────────────────────────────
router.post('/ip-approval/:channelId/deny', async (req, res) => {
    try {
        const channelId = parseInt(req.params.channelId);
        const { ip } = req.body;
        if (!ip) return res.status(400).json({ error: 'ip required' });

        const channel = await db.getChannelById(channelId);
        if (!channel) return res.status(404).json({ error: 'Channel not found' });
        if (channel.user_id !== req.user.id && !permissions.isGlobalModOrAbove(req.user)) {
            return res.status(403).json({ error: 'Access denied' });
        }

        await delivery.moderate('deny-ip-messages', { channel_id: parseInt(channelId), ip, reviewed_by: req.user.id });

        await delivery.logModeration({
            scope_type: 'channel',
            scope_id: channelId,
            actor_user_id: req.user.id,
            action_type: 'ip_approval_deny',
            details: { ip },
        });

        res.json({ message: `IP ${ip} denied` });
    } catch (err) {
        console.error('[Mod] IP deny error:', err.message);
        res.status(500).json({ error: 'Failed to deny IP' });
    }
});

// ── Review a single pending message ──────────────────────────
router.post('/ip-approval/:channelId/review', async (req, res) => {
    try {
        const channelId = parseInt(req.params.channelId);
        const { message_id, status } = req.body;
        if (!message_id || !['approved', 'denied'].includes(status)) {
            return res.status(400).json({ error: 'message_id and status (approved/denied) required' });
        }

        const channel = await db.getChannelById(channelId);
        if (!channel) return res.status(404).json({ error: 'Channel not found' });
        if (channel.user_id !== req.user.id && !permissions.isGlobalModOrAbove(req.user)) {
            return res.status(403).json({ error: 'Access denied' });
        }

        await delivery.moderate('review-pending-ip', { id: parseInt(message_id), status, reviewed_by: req.user.id, channel_id: parseInt(channelId) });

        res.json({ message: `Message ${status}` });
    } catch (err) {
        console.error('[Mod] IP review error:', err.message);
        res.status(500).json({ error: 'Failed to review message' });
    }
});

// ══════════════════════════════════════════════════════════════
//  IP TRACKING & ADMIN TOOLS
// ══════════════════════════════════════════════════════════════

// ── Get all IPs used by a user ───────────────────────────────
router.get('/ip/user/:userId', permissions.requireGlobalMod, async (req, res) => {
    try {
        const userId = parseInt(req.params.userId);
        const user = await db.getUserById(userId);
        if (!user) return res.status(404).json({ error: 'User not found' });

        const ips = await db.getIpsByUser(userId);
        const linked = await db.getLinkedAccounts(userId);

        // Also check if the user is currently connected and get their live IP
        const liveIp = delivery.getConnectedUserIp(userId);

        res.json({
            user: { id: user.id, username: user.username, display_name: user.display_name, role: user.role, is_banned: user.is_banned, ban_reason: user.ban_reason, created_at: user.created_at },
            ips,
            linked_accounts: linked,
            live_ip: liveIp || null,
        });
    } catch (err) {
        console.error('[Mod] IP user lookup error:', err.message);
        res.status(500).json({ error: 'Failed to lookup user IPs' });
    }
});

// ── Get IP info for an anon ──────────────────────────────────
router.get('/ip/anon/:anonId', permissions.requireGlobalMod, async (req, res) => {
    try {
        let anonId = req.params.anonId;
        // A guest label (Guest-XXXXX): the author of the clicked line (?message_id=), in its room when one is given
        // (?stream_id=), as Ban from stream and Delete all messages find it.
        if (delivery.isGuestLabel(anonId)) {
            const streamId = parseInt(req.query.stream_id);
            const line = await guestOfLine(res, anonId, req.query.message_id, streamId || undefined);
            if (!line) return;
            anonId = line.anon_id;
        }
        const latest = await db.getLatestIpForAnon(anonId);
        const linked = await db.getLinkedAccountsByAnon(anonId);

        // Try to find their live IP from connected clients
        const anonClient = delivery.findClientByAnonId(anonId);
        const liveIp = anonClient?.ip || null;
        const currentIp = liveIp || latest?.ip_address || null;

        // If we have an IP, do a GeoIP lookup
        let geo = null;
        if (currentIp) {
            geo = ipUtils.lookupIp(currentIp);
        }

        res.json({
            anon_id: anonId,
            current_ip: currentIp,
            geo,
            latest_record: latest,
            linked_accounts: linked,
        });
    } catch (err) {
        console.error('[Mod] IP anon lookup error:', err.message);
        res.status(500).json({ error: 'Failed to lookup anon IPs' });
    }
});

// ── Lookup all accounts on a specific IP ─────────────────────
router.get('/ip/lookup/:ip', permissions.requireGlobalMod, async (req, res) => {
    try {
        const ip = req.params.ip;
        const users = await db.getUsersByIp(ip);
        const geo = ipUtils.lookupIp(ip);
        const isBanned = await db.isIpBanned(ip, null);

        res.json({ ip, geo, is_banned: isBanned, accounts: users });
    } catch (err) {
        console.error('[Mod] IP lookup error:', err.message);
        res.status(500).json({ error: 'Failed to lookup IP' });
    }
});

// ── Get linked accounts (alt detection) ──────────────────────
router.get('/ip/alts/:userId', permissions.requireGlobalMod, async (req, res) => {
    try {
        const userId = parseInt(req.params.userId);
        const linked = await db.getLinkedAccounts(userId);
        res.json({ user_id: userId, linked_accounts: linked });
    } catch (err) {
        console.error('[Mod] Alt detection error:', err.message);
        res.status(500).json({ error: 'Failed to find linked accounts' });
    }
});

// ── Ban all accounts on an IP ────────────────────────────────
router.post('/ip/ban-all', permissions.requireGlobalMod, async (req, res) => {
    try {
        const { ip, reason, duration_hours } = req.body;
        if (!ip) return res.status(400).json({ error: 'ip required' });

        const banReason = reason || 'IP-wide ban by moderator';
        const expires = duration_hours
            ? new Date(Date.now() + parseInt(duration_hours) * 3600000).toISOString()
            : null;

        let bannedIds;
        try {
            bannedIds = await db.banAllAccountsOnIp(ip, {
                reason: banReason,
                bannedBy: req.user.id,
                expires,
            });
        } finally {
            // Every account the sweep banned leaves the warm channel pages and the sitemap.
            usernames.invalidateChannels();
        }

        // Disconnect all clients on this IP
        await delivery.disconnect({ ip });

        // Log the action
        await delivery.logModeration({
            scope_type: 'site',
            actor_user_id: req.user.id,
            action_type: 'ip_ban_all',
            details: { ip, reason: banReason, banned_user_ids: [...bannedIds], skipped_staff_ids: bannedIds.skippedStaff || [], duration_hours: duration_hours || null },
        });

        const skipped = (bannedIds.skippedStaff || []).length;
        res.json({
            message: `Banned IP ${ip} and ${bannedIds.length} associated account(s)` + (skipped ? ` — ${skipped} staff account(s) on this IP were not banned` : ''),
            banned_user_ids: [...bannedIds],
            skipped_staff_ids: bannedIds.skippedStaff || [],
        });
    } catch (err) {
        console.error('[Mod] IP ban-all error:', err.message);
        res.status(500).json({ error: 'Failed to ban IP' });
    }
});

// ── Search IP history log ────────────────────────────────────
router.get('/ip/log', permissions.requireGlobalMod, async (req, res) => {
    try {
        const filters = {};
        if (req.query.user_id) filters.userId = parseInt(req.query.user_id);
        if (req.query.anon_id) filters.anonId = req.query.anon_id;
        if (req.query.ip) filters.ip = req.query.ip;
        if (req.query.action) filters.action = req.query.action;
        filters.limit = Math.min(parseInt(req.query.limit || '100'), 500);
        filters.offset = parseInt(req.query.offset || '0');

        const log = await db.getIpLog(filters);
        res.json({ log });
    } catch (err) {
        console.error('[Mod] IP log error:', err.message);
        res.status(500).json({ error: 'Failed to get IP log' });
    }
});

// ── Per-user TTS voice (admin: edit / re-roll the auto-assigned voice) ────────
const ttsEngine = require('../chat/tts-engine');

// Quick presets an admin can one-click apply (the streamer wanted a tiny squeaky robot; 12-02, Maticus wanted a voice
// slowed down): plain voices with their own pitch and speed, and catalog voices with a tempo and a pitch on top.
const TTS_VOICE_PRESETS = [
    { id: 'squeaky', label: '🐭 Tiny / Squeaky', params: { voice: 'en+f3', pitch: 99, speed: 200 } },
    { id: 'chipmunk', label: '🐿️ Chipmunk', params: { voice: 'en+f5', pitch: 95, speed: 260 } },
    { id: 'deep', label: '🔊 Deep / Booming', params: { voice: 'en+m7', pitch: 5, speed: 130 } },
    { id: 'robotic', label: '🤖 Robotic', params: { voice: 'en', pitch: 40, speed: 150, gap: 8 } },
    { id: 'slow', label: '🐌 Slow and low', params: { voice: 'en', voice_id: 'gc_wave_daddy', rate: 0.7, semitones: -3 } },
    { id: 'announcer', label: '🎙️ Announcer', params: { voice: 'en', voice_id: 'voice_vegas', rate: 0.9, semitones: 0 } },
    { id: 'helium', label: '🎈 Helium', params: { voice: 'en', voice_id: 'gc_neural_diva', rate: 1.25, semitones: 7 } },
    { id: 'normal', label: '🙂 Neutral', params: { voice: 'en', pitch: 50, speed: 165 } },
];
// What an admin sends, as numbers Chat clamps (tts-engine clampVoiceParams): Chat owns the voices and their bounds.
function _ttsVoiceBody(b) {
    const num = (v) => (v === undefined || v === null || v === '' || !Number.isFinite(Number(v)) ? undefined : Number(v));
    const out = { voice: typeof b.voice === 'string' && b.voice ? b.voice.slice(0, 24) : 'en' };
    for (const k of ['pitch', 'speed', 'gap', 'rate', 'semitones']) { const v = num(b[k]); if (v !== undefined) out[k] = v; }
    if (typeof b.voice_id === 'string' && b.voice_id) out.voice_id = b.voice_id.slice(0, 60);
    return out;
}

function _ttsIdentityKey(kind, id) {
    const k = kind === 'anon' ? 'anon' : 'user';
    return `${k}:${String(id || '').trim().toLowerCase()}`;
}

// GET current voice (override or auto-assigned) + editing metadata.
router.get('/tts-voice/:kind/:id', permissions.requireGlobalMod, async (req, res) => {
    try {
        const identityKey = _ttsIdentityKey(req.params.kind, req.params.id);
        // Chat's own view of the voice (it speaks it): every catalog voice, the bounds, the voice now.
        const d = await require('../chat/chat-client').readTtsVoice({ identity_key: identityKey });
        if (d) {
            return res.json({ identityKey, isOverride: !!d.is_override, params: d.params, auto: d.auto, voices: d.voices,
                catalog: d.catalog || [], bounds: d.bounds, presets: TTS_VOICE_PRESETS });
        }
        const override = await chatReads.ttsOverride(identityKey);
        const auto = ttsEngine.autoUserVoiceParams(identityKey);
        res.json({
            identityKey,
            isOverride: !!override,
            params: override ? { ...ttsEngine.clampVoiceParams(override), voice_id: override.voice_id || null, rate: override.rate || 1, semitones: override.semitones || 0 } : auto,
            auto,
            voices: ttsEngine.PER_USER_BASE_VOICES,
            catalog: [],
            bounds: ttsEngine.VOICE_BOUNDS,
            presets: TTS_VOICE_PRESETS,
        });
    } catch (err) {
        if (chatReadError(res, err)) return;
        console.error('[Mod] tts-voice get error:', err.message);
        res.status(500).json({ error: 'Failed to load voice' });
    }
});

// PUT: set explicit params, or {reset:true} (back to auto), or {reroll:true} (new random voice).
router.put('/tts-voice/:kind/:id', permissions.requireGlobalMod, async (req, res) => {
    try {
        const identityKey = _ttsIdentityKey(req.params.kind, req.params.id);
        if (req.body?.reset) {
            await delivery.moderate('tts-voice-override', { identity_key: identityKey });
            return res.json({ isOverride: false, params: ttsEngine.autoUserVoiceParams(identityKey) });
        }
        let params;
        if (req.body?.reroll) {
            const voices = ttsEngine.PER_USER_BASE_VOICES;
            const [pLo, pHi] = ttsEngine.VOICE_BOUNDS.pitch;
            params = {
                voice: voices[Math.floor(Math.random() * voices.length)],
                pitch: pLo + Math.floor(Math.random() * (pHi - pLo + 1)),
                speed: 140 + Math.floor(Math.random() * 60), // 140..200 wpm
                gap: 0,
            };
        } else {
            params = _ttsVoiceBody(req.body || {});
        }
        // Chat clamps and keeps it (12-02: Live clamped with its own old copy, which knew no catalog voice or tempo).
        await delivery.moderate('tts-voice-override', { identity_key: identityKey, params: _ttsVoiceBody(params), set_by: req.user.id });
        const d = await require('../chat/chat-client').readTtsVoice({ identity_key: identityKey });
        res.json({ isOverride: true, params: d ? d.params : _ttsVoiceBody(params) });
    } catch (err) {
        console.error('[Mod] tts-voice set error:', err.message);
        res.status(500).json({ error: 'Failed to save voice' });
    }
});

// POST: synthesize a short preview clip with the given params so the admin can hear it.
router.post('/tts-voice/preview', permissions.requireGlobalMod, async (req, res) => {
    try {
        const text = String(req.body?.text || 'Hey there, this is how I sound on the site!').slice(0, 160);
        // Chat speaks it exactly as a message would sound (any catalog voice, its tempo and pitch); Live's own engine
        // only when Chat cannot answer.
        const result = await require('../chat/chat-client').previewTtsVoice({ text, params: _ttsVoiceBody(req.body || {}) })
            || await ttsEngine.synthesizeWithParams(text, { voice: req.body?.voice, pitch: req.body?.pitch, speed: req.body?.speed, gap: req.body?.gap });
        if (!result?.audio) return res.status(503).json({ error: 'TTS unavailable (espeak-ng not installed?)' });
        let url = null; try { const stashed = require('../rundown/voice').stash(result.audio, result.mimeType); if (stashed) url = `/api/tts/audio/${stashed.file}`; } catch { /* */ }
        res.json({ audio: result.audio, mimeType: result.mimeType || 'audio/wav', url });
    } catch (err) {
        console.error('[Mod] tts-voice preview error:', err.message);
        res.status(500).json({ error: 'Preview failed' });
    }
});

module.exports = router;
