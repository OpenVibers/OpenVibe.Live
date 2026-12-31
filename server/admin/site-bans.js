'use strict';
/**
 * Lifting an account's site-wide ban, shared by every staff route that does it: DELETE /api/mod/ban/:id,
 * DELETE /api/mod/users/:id/ban (mod-routes.js) and DELETE /api/admin/users/:id/ban (routes.js). Run it inside db.tx:
 * the rows are read FOR UPDATE, and a failure part way must leave every row so the same lift can be retried.
 */
const db = require('../db/database');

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

module.exports = { liftSiteAccountBans };
