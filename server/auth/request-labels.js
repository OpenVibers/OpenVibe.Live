'use strict';

const db = require('../db/database');

// Media can return bigint IDs as decimal strings. Never turn a malformed ID into
// somebody else's key (a matching ID may also be present in the same batch).
function labelUserId(value) {
    if (typeof value === 'string' && /^[1-9][0-9]{0,15}$/.test(value)) value = Number(value);
    return Number.isSafeInteger(value) && value > 0 ? value : null;
}

// For display only. Use the revisioned Network projection, or Live's linked profile
// before the first event. Never match by handle or expose the subject to callers.
async function verifiedNamesByUserId(values) {
    const ids = [...new Set(values.map(labelUserId).filter(Boolean))];
    if (!ids.length) return new Map();
    const people = await db.all(`SELECT u.id, COALESCE(p.username, u.username) AS username,
            COALESCE(NULLIF(p.display_name, ''), u.display_name) AS display_name
        FROM users u JOIN linked_accounts l ON l.user_id = u.id AND l.service = 'network'
        LEFT JOIN subject_projection p ON p.subject_id = l.subject_id
        WHERE u.id = ANY(?) AND u.deleted_at IS NULL
          AND l.subject_id ~ '^usr_[0-9A-HJKMNP-TV-Z]{26}$'
          AND (p.network_user_id IS NULL OR p.network_user_id::text = l.service_user_id)
          AND NOT EXISTS (SELECT 1 FROM linked_accounts other WHERE other.service = 'network'
              AND other.id <> l.id AND (other.user_id = l.user_id OR other.subject_id = l.subject_id))`, [ids]);
    return new Map(people.map(({ id, username, display_name }) => {
        // Only a re-casing of the same handle, never a custom or pre-rename label.
        const label = display_name?.toLowerCase() === username.toLowerCase() ? display_name : username;
        return [Number(id), { username, display_name: label }];
    }));
}

module.exports = { labelUserId, verifiedNamesByUserId };
