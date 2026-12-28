'use strict';
/**
 * Canonical subjects on the Live side (roadmap Wave 1, ADR-001).
 *
 * - noteSubject(): Network tokens carry `subject_id` (usr_<ULID>) next to the integer `sub`. The
 *   verified claim is remembered on linked_accounts(service='network').subject_id, so Live can hand
 *   out and accept canonical ids without asking Network per request.
 * - syncLegacyMap(): pushes every Live-user <-> Network-account link to Network's
 *   identity_legacy_map (POST /internal/identity/legacy-map), so any service can resolve
 *   "live user N" without calling Live. Network never repoints an existing mapping; conflicts are
 *   logged here for a human to look at.
 * - backfillSubjects(): asks Network (POST /internal/identity/resolve-batch, by Network user id)
 *   for the subject of every linked account Live has not seen a token subject for yet, so people
 *   who have not signed in since Wave 1 still have one (module migrations, events, the lineage
 *   resolver all key on it). Only an answer naming the same Network user id is stored.
 */
const db = require('../db/database');
const { OV_NETWORK_INTERNAL_URL } = require('../utils/notify');
const notConfigured = () => (require('../net/network-principal').configured() ? null : { skipped: 'no OV_OAUTH_CLIENT_SECRET' });

const SUBJECT_RE = /^usr_[0-9A-HJKMNP-TV-Z]{26}$/;
const BATCH = 500;
const _known = new Map();   // live user id -> subject id already stored

/** Fill an empty subject link; never repoint an existing account. */
async function noteSubject(liveUserId, networkUserId, subjectId) {
    if (!liveUserId || !SUBJECT_RE.test(String(subjectId || ''))) return;
    if (_known.get(liveUserId) === subjectId) return;
    try {
        const result = await db.getDb().prepare(`UPDATE linked_accounts SET subject_id = ?
            WHERE service = 'network' AND user_id = ? AND service_user_id = ? AND subject_id IS NULL
            AND NOT EXISTS (SELECT 1 FROM linked_accounts other WHERE other.service = 'network' AND other.subject_id = ?)`)
            .run(subjectId, liveUserId, String(networkUserId), subjectId);
        if (result.changes) _known.set(liveUserId, subjectId);
    } catch (err) { console.warn('[Identity] subject note failed:', err.message); }
}

/** Subject id for a Live user id, if Network has told us (via a token) yet. */
async function subjectOf(liveUserId) {
    const row = await db.getDb().prepare("SELECT min(subject_id) AS subject_id FROM linked_accounts WHERE service = 'network' AND user_id = ? HAVING count(*) = 1").get(liveUserId);
    return row ? row.subject_id || null : null;
}

/**
 * subjectOf for many Live user ids in one read: Map(user id → subject id), with the same rule (one network link, its
 * subject set). Ids with none are left out. For Chat's decor lookups, up to 500 people at once. A failed read throws.
 */
async function subjectsOf(liveUserIds) {
    const ids = [...new Set((liveUserIds || []).map(Number).filter(Number.isSafeInteger))];
    const out = new Map();
    if (!ids.length) return out;
    const rows = await db.all(`SELECT user_id, min(subject_id) AS subject_id FROM linked_accounts
        WHERE service = 'network' AND user_id IN (${ids.map(() => '?').join(',')}) GROUP BY user_id HAVING count(*) = 1`, ids);
    for (const r of rows || []) if (r.subject_id) out.set(Number(r.user_id), r.subject_id);
    return out;
}

/**
 * The Network subject of each of these Live usernames, in one read: Map(lowercase username → usr_…). For pages that name
 * people: a name with its subject (data-ov-subject) wears what they have equipped (openvibe-shared items.js). Subjects
 * are public identifiers on the network.
 */
async function subjectsByUsername(usernames) {
    const names = [...new Set((usernames || []).map((u) => String(u || '').trim().toLowerCase()).filter((u) => /^[a-z0-9_-]{1,64}$/.test(u)))].slice(0, 200);
    const out = new Map();
    if (!names.length) return out;
    const rows = await db.all(`SELECT u.username, la.subject_id FROM users u JOIN linked_accounts la ON la.user_id = u.id AND la.service = 'network'
        WHERE LOWER(u.username) IN (${names.map(() => '?').join(',')})`, names);
    for (const r of rows || []) if (SUBJECT_RE.test(String(r.subject_id || ''))) out.set(String(r.username).toLowerCase(), r.subject_id);
    return out;
}
/** Give each person object (with .username) its .subject when it has one; never throws. */
async function attachSubjects(people) {
    const list = (people || []).filter((p) => p && typeof p === 'object');
    let map = new Map();
    try { map = await subjectsByUsername(list.map((p) => p.username)); } catch { /* names stay plain */ }
    for (const p of list) { const s = map.get(String(p.username || '').toLowerCase()); if (s) p.subject = s; }
    return people;
}

/** POST to Network with a service token where it accepts one (else the internal key); a refused token falls back once. */
async function networkPost(path, body) {
    const principal = require('../net/network-principal');
    for (let attempt = 0; attempt < 2; attempt++) {
        const auth = await principal.headersFor(path);
        const res = await fetch(`${OV_NETWORK_INTERNAL_URL}${path}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', ...auth },
            body: JSON.stringify(body),
            signal: AbortSignal.timeout(15_000),
        });
        if (res.status === 401 && auth.Authorization && attempt === 0) { principal.tokenRejected('401'); continue; }
        return res;
    }
}

async function syncLegacyMap() {
    const off = notConfigured(); if (off) return off;
    const rows = await db.getDb().prepare("SELECT user_id, service_user_id FROM linked_accounts WHERE service = 'network' AND service_user_id ~ '^[0-9]' ORDER BY user_id").all();
    const total = { sent: rows.length, inserted: 0, unchanged: 0, conflicts: 0, rejected: 0 };
    for (let i = 0; i < rows.length; i += BATCH) {
        const entries = rows.slice(i, i + BATCH).map(r => ({
            network_user_id: Number(r.service_user_id), source_system: 'live', source_type: 'user', source_id: String(r.user_id), verified: true,
        }));
        const res = await networkPost('/internal/identity/legacy-map', { entries });
        if (res.status === 404) return { skipped: 'network has no /internal/identity yet' };
        if (!res.ok) throw new Error(`legacy-map ${res.status}`);
        const out = await res.json();
        total.inserted += out.inserted; total.unchanged += out.unchanged;
        total.conflicts += out.conflicts.length; total.rejected += out.rejected.length;
        for (const c of out.conflicts) console.warn(`[Identity] live user ${c.source.split(':').pop()} is mapped to ${c.mapped_to} on Network, not ${c.requested}; left as is`);
    }
    if (total.inserted || total.conflicts || total.rejected) console.log(`[Identity] legacy map sync: ${JSON.stringify(total)}`);
    return total;
}

async function backfillSubjects() {
    const off = notConfigured(); if (off) return off;
    const rows = await db.getDb().prepare("SELECT user_id, service_user_id FROM linked_accounts WHERE service = 'network' AND subject_id IS NULL AND service_user_id ~ '^[0-9]' ORDER BY user_id").all();
    const total = { asked: rows.length, stored: 0, unknown: 0 };
    const store = db.getDb().prepare("UPDATE linked_accounts SET subject_id = ? WHERE service = 'network' AND user_id = ? AND service_user_id = ? AND subject_id IS NULL");
    for (let i = 0; i < rows.length; i += BATCH) {
        const batch = rows.slice(i, i + BATCH);
        const res = await networkPost('/internal/identity/resolve-batch', { system: 'network', type: 'user', ids: batch.map(r => String(r.service_user_id)) });
        if (res.status === 404) return { ...total, skipped: 'network has no /internal/identity yet' };
        if (!res.ok) throw new Error(`resolve-batch ${res.status}`);
        const { results = {} } = await res.json();
        for (const r of batch) {
            const p = results[String(r.service_user_id)];
            const sid = p && p.subject && p.subject.type === 'user' ? p.subject.id : null;
            if (!sid || !SUBJECT_RE.test(sid) || String(p.network_user_id) !== String(r.service_user_id)) { total.unknown++; continue; }
            total.stored += (await store.run(sid, r.user_id, String(r.service_user_id))).changes;
            _known.set(r.user_id, sid);
        }
    }
    if (total.stored || total.unknown) console.log(`[Identity] subject backfill: ${JSON.stringify(total)}`);
    return total;
}

module.exports = { noteSubject, subjectOf, subjectsOf, subjectsByUsername, attachSubjects, syncLegacyMap, backfillSubjects, networkPost };
