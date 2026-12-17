'use strict';
/**
 * What Live knows about a person, kept from OpenVibe.Network's network.user.updated (Contracts 0.43.0,
 * roadmap WS-B task 2) instead of Live's own copies.
 *
 *   subject_projection   one row per Network subject: the person's current username, display name, picture,
 *                        colour, role and ban, with Network's profile revision. An event whose revision is
 *                        not newer than the row is ignored (events can arrive out of order or twice).
 *
 * Which Live account is the person's: linked_accounts (service 'network'), by subject_id, else by the Network
 * user id in service_user_id (localUser below). An account with no such row has no Network identity (a legacy
 * local account, kept for a future claim flow).
 *
 * The linked Live account follows the projection in the same step: picture, colour, display name and
 * username (server/auth/usernames.js keeps /@old answering), and the role by these rules:
 *   - an event whose `changed` includes role is Network changing it: staff roles (global_mod, admin) follow it
 *     both ways (a downgrade too, which the token sync in auth.js never does; this is the only path for one
 *     since the key-only /internal/user-role push was retired), but `streamer` is Live's own (someone with a
 *     channel, ensureStreamerRoleOnFeed), so a person who has streamed keeps it rather than dropping to user;
 *   - any other event only ever raises the role, like the token sync;
 *   - the local owner keeps admin (is_owner is Live's). A Network ban is recorded here and never touches Live's own users.is_banned: the
 * person cannot sign in anyway (Network refuses and revokes their tokens), and unbanning on Network must
 * not lift a ban Live's staff set. Chat drops what it cached about them.
 *
 * users.role is therefore this projection's output: Network's staff roles (the staff map) applied by the
 * rules above, plus Live's own `streamer` (and a grant from Live's admin panel, until Network next changes
 * that person's role). Live code reads users.role (through permissions.js) locally, which is reading the
 * projection; it stays a column. Identity itself stays on the OpenVibe account: Live neither stores nor
 * reads users.email or users.password_hash (test/identity-columns.test.js).
 */
const db = require('../db/database');

const ROLES = ['user', 'streamer', 'global_mod', 'admin'];
const RANK = { user: 0, streamer: 1, global_mod: 2, admin: 3 };
const STAFF_ROLES = new Set(['global_mod', 'admin']);

/** The Live role after a Network event (see the rules above). */
async function nextRole(user, p) {
    if (user.is_owner) return 'admin';
    const current = ROLES.includes(user.role) ? user.role : 'user';
    if (!(Array.isArray(p.changed) && p.changed.includes('role'))) return RANK[p.role] > RANK[current] ? p.role : current;
    if (STAFF_ROLES.has(p.role)) return p.role;
    const streamed = !!await db.getDb().prepare('SELECT 1 FROM streams WHERE user_id = ? LIMIT 1').get(user.id);
    return streamed || RANK[p.role] >= RANK.streamer ? 'streamer' : 'user';
}
const SUBJECT_RE = /^usr_[0-9A-HJKMNP-TV-Z]{26}$/;

/** The local account linked to this Network person, or null. */
async function localUser(subject, networkUserId) {
    const d = db.getDb();
    const rows = await d.prepare(`SELECT user_id, subject_id, service_user_id FROM linked_accounts
        WHERE service = 'network' AND (subject_id = ? OR service_user_id = ?) LIMIT 2`).all(subject, String(networkUserId));
    if (!rows.length) return null;
    const row = rows[0];
    if (rows.length !== 1 || (row.subject_id && row.subject_id !== subject)
        || (networkUserId != null && row.service_user_id !== String(networkUserId))) throw new Error('Ambiguous Network linkage');
    return db.getUserById(row.user_id);
}

/**
 * Apply one network.user.updated payload. → 'updated' | 'stale' | 'ignored:payload'
 * `notify(userId)` is told when the linked account changed (Chat's cache).
 */
async function apply(p, { notify = () => {} } = {}) {
    const subject = p && p.subject && p.subject.id;
    if (!SUBJECT_RE.test(String(subject || '')) || !Number.isInteger(p.revision) || p.revision < 1 || typeof p.username !== 'string' || !p.username
        || !ROLES.includes(p.role) || typeof p.banned !== 'boolean') return 'ignored:payload';
    const d = db.getDb();
    const handles = require('./usernames');
    if (!handles.NAME_RE.test(p.username)) return 'ignored:payload';
    const username = p.username.toLowerCase();
    return await d.tx(async (tx) => {
        const str = (v, max) => (typeof v === 'string' && v ? v.slice(0, max) : null);
        const accepted = await d.prepare(`INSERT INTO subject_projection (subject_id, network_user_id, revision, username, display_name, avatar_url, profile_color, role, banned, updated_at)
                   VALUES (@subject, @nid, @rev, @username, @display_name, @avatar_url, @profile_color, @role, @banned, ov_now())
                   ON CONFLICT(subject_id) DO UPDATE SET network_user_id = excluded.network_user_id, revision = excluded.revision, username = excluded.username,
                     display_name = excluded.display_name, avatar_url = excluded.avatar_url, profile_color = excluded.profile_color, role = excluded.role,
                     banned = excluded.banned, updated_at = excluded.updated_at
                   WHERE subject_projection.revision < excluded.revision RETURNING subject_id`)
            .get({ subject, nid: Number.isInteger(p.network_user_id) ? p.network_user_id : null, rev: p.revision, username,
                display_name: handles.display(username, p.display_name), avatar_url: str(p.avatar_url, 500), profile_color: str(p.profile_color, 32), role: p.role, banned: p.banned ? 1 : 0 });
        if (!accepted) return 'stale';
        const user = await localUser(subject, p.network_user_id);
        if (!user) return 'updated';
        const role = await nextRole(user, p);
        const next = { role, avatar_url: str(p.avatar_url, 500) || user.avatar_url, profile_color: str(p.profile_color, 32) || user.profile_color };
        const changed = Object.keys(next).filter((k) => next[k] !== user[k]);
        if (changed.length) await d.prepare(`UPDATE users SET ${changed.map((k) => `${k} = @${k}`).join(', ')} WHERE id = @id`).run({ ...Object.fromEntries(changed.map((k) => [k, next[k]])), id: user.id });
        const preferred = handles.display(username, p.display_name);
        const shown = preferred === username && p.display_name !== username
            ? handles.display(username, user.display_name) : preferred;
        const nameChanged = await handles.syncUsername(user.id, username, shown);
        if (!nameChanged && user.username.toLowerCase() !== username) {
            // Roll back the revision as well: a delayed release of the local name can be retried.
            throw new Error('Network username projection conflict');
        }
        if (changed.length || nameChanged) tx.afterCommit(() => notify(user.id));
        return 'updated';
    });
}

/** The projected person for a subject, or null. */
async function get(subject) {
    return await db.getDb().prepare('SELECT * FROM subject_projection WHERE subject_id = ?').get(subject) || null;
}

module.exports = { apply, get };
