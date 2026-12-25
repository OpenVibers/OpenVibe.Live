'use strict';
/**
 * Are the stream keys exposed in September still usable? (SECURITY_AUDIT.md §2 and §5.1, plan "Verify revocation of
 * exposed Live stream credentials".) Until the fix of 2026-09-17, GET /api/streams/channel/:username returned every
 * slot's stream_key. A slot's key is known to be new only when the database recorded a key write after the fix
 * (managed_streams.stream_key_set_at, stamped by the trigger of migration 0082). A slot with a key and no such record
 * may still hold the key that was public: it stays on the list until its streamer presses "New key".
 *
 * Read-only. It never reads, shows or changes a key, and it rotates nothing: rotation stays the owner's call, done by
 * each streamer on the Go Live page. A failed read is an error, never "all clear".
 */
const db = require('../db/database');

// The fix shipped on 2026-09-17 (commit 8fa04ccc, 09:45 -07:00). A key set before the next UTC day counts as exposed.
const EXPOSED_UNTIL = '2026-09-18 00:00:00';
const LIST_LIMIT = 200;

const isStamp = (v) => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}/.test(v);

async function report() {
    // A banned streamer's key is still listed: lifting the ban would make it usable again.
    const rows = await db.all(`
        SELECT ms.id, ms.slug, ms.created_at, ms.stream_key_set_at, ms.ingest_authority, u.username
        FROM managed_streams ms JOIN users u ON u.id = ms.user_id
        WHERE ms.stream_key IS NOT NULL
        ORDER BY ms.id`);

    const open = [];
    let replaced = 0;
    for (const r of rows) {
        if (isStamp(r.stream_key_set_at) && r.stream_key_set_at.replace('T', ' ') >= EXPOSED_UNTIL) replaced += 1;
        else open.push(r);
    }
    const madeAfter = open.filter((r) => isStamp(r.created_at) && r.created_at.replace('T', ' ') >= EXPOSED_UNTIL).length;
    return {
        exposure: {
            what: 'GET /api/streams/channel/:username returned every slot\'s stream key',
            fixed_on: '2026-09-17',
            source: 'SECURITY_AUDIT.md §2',
        },
        slots_with_key: rows.length,
        key_replaced_since_fix: replaced,
        may_still_be_exposed: open.length,
        // Part of may_still_be_exposed: slots made after the fix, whose first key was never in that answer if their
        // created_at is right. Still listed: only a recorded key write proves the key changed.
        no_record_but_made_after_fix: madeAfter,
        verified: open.length === 0,
        needs_new_key: open.slice(0, LIST_LIMIT).map((r) => ({
            id: r.id,
            username: r.username,
            slug: r.slug || null,
            created_at: r.created_at || null,
            ingest: r.ingest_authority === 'openre' ? 'openre' : 'live',
        })),
        needs_new_key_truncated: open.length > LIST_LIMIT,
        how_to_close: 'Each listed streamer presses "New key" on the Go Live page; after that the old key starts no stream. Nothing here changes a key.',
    };
}

module.exports = { report, EXPOSED_UNTIL, LIST_LIMIT };
