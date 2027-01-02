'use strict';
/**
 * Account export and deletion → Live (roadmap WS-B task 7, ADR-033; Contracts 0.71.0).
 *
 *   network.account.export_requested  Live pushes its part of the person's export to Network
 *                                     (POST /internal/account-exports/:id/parts, network.account.export.contribute):
 *                                     the Live profile and, per table, the rows about the person (secrets, stream keys
 *                                     and tokens never). A person with no Live account (never linked, or the link
 *                                     already gone) sends only the rows that name their subject (BY_SUBJECT), an
 *                                     empty part when there are none, so the export does not wait for Live.
 *   network.account.deleted           Live erases the person's rows in one transaction, then confirms with counts
 *                                     (POST /internal/account-deletions/:id/confirmations, network.account.deletion.confirm).
 *
 * The tables come from the schema itself: every foreign key to users says what the person owns (ON DELETE CASCADE:
 * the row goes, and with a stream or channel go the rows inside it) and what is shared (SET NULL: the row stays
 * without them, such as their chat lines, canvas tiles and themes). A user_id column without a foreign key is owned.
 * Rows that name the person by Network subject only (BY_SUBJECT: schedule reminders) are exported, within their listed
 * columns, and erased by every subject the person goes by here (subjectsOf).
 * Kept, as ADR-012 and ADR-033 say:
 *   - money and ledgers (payment orders, subscriptions, transactions, coin and channel-point logs), with the donation
 *     message cleared while Live is the ledger;
 *   - moderation records (bans, moderation actions), and staff bookkeeping;
 *   - the channel's push record for OpenVibe.Search (search_doc_pushes), so the channel's removal is still sent.
 * The user row stays as a tombstone (username released, email, password and profile cleared, deleted_at), so the
 * kept rows point at nobody.
 *
 * Never touched: the frozen tables (vods, clips, pastes, paste_likes, paste_comments, comments), which Media and
 * Community own and erase themselves, and every OpenVibe.Chat table (chat_messages, the moderation, DM, sound,
 * relay, TTS overrides and first-chat tables of roadmap T3): Chat's eraser (Chat server/chat/account-data.js)
 * deletes the person's rows there, never this one. Live keeps no copy of any of them since 2026-10-05.
 *
 * Applied once per export or deletion (account_data_events); a redelivery resends only what did not reach Network.
 */
const db = require('../db/database');

const SUBJECT_RE = /^usr_[0-9A-HJKMNP-TV-Z]{26}$/;
const EXPORT_RE = /^exp_[0-9A-HJKMNP-TV-Z]{26}$/;
const DELETION_RE = /^del_[0-9A-HJKMNP-TV-Z]{26}$/;
const FROZEN = new Set(['vods', 'clips', 'pastes', 'paste_likes', 'paste_comments', 'comments']);
// Money history is OpenVibe.Billing's (Live's own ledger went in migration 0016): what stays here is points and
// moderation records.
// transcript_flags (flagged speech, migration 0043) is a moderation record, kept like bans.
// search_doc_pushes (the channel's revision in OpenVibe.Search, no profile in it) stays so that
// server/events/search-documents.js still finds the channel and sends Search its removal, once.
const RETAIN = new Set(['coin_transactions', 'channel_points_log', 'bans', 'transcript_flags',
    'token_revocations', 'verification_keys', 'subject_merges', 'account_data_events', 'search_doc_pushes']);
// Rows the schema keeps without the person (SET NULL) that are theirs to erase all the same: sign-in IPs.
const OVERRIDE_DELETE = new Set(['ip_log.user_id']);
// Copies of the person's name kept beside a person column: cleared wherever the row stays.
const NAME_COLS = ['username', 'display_name', 'user_name', 'sender_name', 'sender_username', 'author_name', 'author_username', 'avatar_url', 'user_avatar'];
// Person columns the schema declares without a foreign key.
const EXTRA = [['channel_points', 'streamer_id']];
const SECRET_COL = /(^|_)(token|tokens|secret|hash|password|code|key|keys|p256dh|auth|cookie|cookies|credentials)($|_)/i;
const ROW_LIMIT = 2000;
const PART_BUDGET = 18 * 1024 * 1024;
// OpenVibe.Chat owns these and erases them itself (roadmap T3); Live must not touch them (dropped in N+2/N+3).
const CHAT_TABLES = new Set(['channel_moderators', 'channel_moderation_settings', 'user_tags', 'chat_ai_summaries', 'chat_timeline_events']);

// Rows that name the person by Network subject (usr_…) instead of a Live user id: no foreign key to users, so the scan
// below cannot see them. Export and erase find them by one owner rule: the subjects of the event (with its aliases)
// and every Network subject linked to the person's Live users (subjectsOf). `columns` is a hard ceiling on the export:
// a listed column the installed schema lacks is left out, and when none is left the file is left out and named in the
// part's truncated list, never widened to the whole row. A table not made yet is skipped.
const BY_SUBJECT = Object.freeze([
    // A follower's opt-in to an agent stream schedule's reminder (migration 0034).
    Object.freeze({ table: 'agent_schedule_reminders', subject: 'subject_id', columns: Object.freeze(['schedule_id', 'created_at']) }),
]);
// What test/account-data.test.js tells openvibe-sdk's uncovered(), beside the code it is about (plan W3-RIGHTS-01).
// Tables left out as a whole, table → why:
const EXEMPT = Object.freeze({
    hidden_relay_users: 'a moderation record of a relay account hidden from a channel, kept for accountability',
    config_snapshots: 'the configuration journal: created_by/activated_by are actor refs, not an account row',
    // The sharing system's rows name people by canonical subject (jsonb), erased by subject in the same deletion.
    shares: 'sharing: the person\'s own shares, erased by subject (eraseSharing)',
    share_members: 'sharing: membership by subject, erased by subject (eraseSharing)',
    share_access_requests: 'sharing: access requests by subject, erased by subject (eraseSharing)',
    share_transfers: 'sharing: offers by subject, erased by subject (eraseSharing)',
    agent_view_tickets: 'agent streams: view tickets carry the viewer\'s subject; the rows go with the stream (managed_streams cascade)',
    agent_sandbox_workers: 'agent streams: the sandbox worker registry names the person it works for by canonical subject; erased by subject in the same deletion (eraseSandboxWorkers)',
    agent_sandbox_worker_checkins: 'agent streams: the sandbox worker authorization records name the person the worker works for by canonical subject; erased by subject with the registry row in the same deletion (eraseSandboxWorkers)',
    subject_projection: 'a copy of the person\'s Network profile (Network exports the original); erased by subject in the same deletion',
});
// A kept table that is not a ledger, table → why (the rest of RETAIN are ledgers the law keeps).
const RETAIN_WHY = Object.freeze({
    search_doc_pushes: 'kept so the channel\'s removal is still sent to OpenVibe.Search (server/events/search-documents.js); no profile in it',
});
// One person-shaped column beside the user_id the erase goes by, not a second owner, 'table.column' → why (openvibe-sdk
// takes these in `exempt`). The rest of the table stays guarded.
const EXEMPT_COLUMNS = Object.freeze({
    'linked_accounts.subject_id': 'the Network subject of the row\'s own user_id: deletion finds the user by it (liveUserOf) and deletes the row by user_id',
});

const q = (name) => `"${String(name).replace(/"/g, '""')}"`;

// The schema (migrations/0002_live.sql) owns every table and column now, so liveliness questions are
// asked of information_schema instead of PRAGMA.
const columnRows = (d, table) => d.prepare(
    `SELECT column_name AS name, is_nullable FROM information_schema.columns
      WHERE table_schema = current_schema() AND table_name = ? ORDER BY ordinal_position`).all(table);
const columnNames = async (d, table) => (await columnRows(d, table)).map((c) => c.name);

/** Every foreign key in Live's schema → [{ table, from, ref, on_delete }], in one catalog read (information_schema's
 *  constraint views are slow on a cluster with many schemas: a statement timeout on the test containers). */
const schemaForeignKeys = (d) => d.prepare(
    `SELECT src.relname AS "table", a.attname AS "from", dst.relname AS ref,
            CASE c.confdeltype WHEN 'n' THEN 'SET NULL' WHEN 'c' THEN 'CASCADE' WHEN 'd' THEN 'SET DEFAULT'
                               WHEN 'r' THEN 'RESTRICT' ELSE 'NO ACTION' END AS on_delete
       FROM pg_constraint c
       JOIN pg_class src ON src.oid = c.conrelid
       JOIN pg_namespace n ON n.oid = src.relnamespace
       JOIN pg_class dst ON dst.oid = c.confrelid
       JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY (c.conkey)
      WHERE c.contype = 'f' AND n.nspname = current_schema()`).all();

/** table → [{ col, action: 'delete'|'null' }], every person column Live has, frozen tables left out. */
async function personColumns(d) {
    const out = new Map();
    const add = (t, col, action) => {
        if (!out.has(t)) out.set(t, []);
        if (!out.get(t).some((c) => c.col === col)) out.get(t).push({ col, action });
    };
    const tables = (await d.prepare("SELECT table_name AS name FROM information_schema.tables WHERE table_schema = current_schema() ORDER BY name").all()).map((r) => r.name);
    const cols = new Map();
    for (const r of await d.prepare('SELECT table_name AS t, column_name AS name FROM information_schema.columns WHERE table_schema = current_schema()').all()) {
        if (!cols.has(r.t)) cols.set(r.t, []);
        cols.get(r.t).push(r.name);
    }
    const fks = await schemaForeignKeys(d);
    for (const t of tables) {
        if (t === 'users' || FROZEN.has(t)) continue;
        for (const fk of fks) {
            if (fk.table === t && fk.ref === 'users') add(t, fk.from, fk.on_delete === 'SET NULL' && !OVERRIDE_DELETE.has(`${t}.${fk.from}`) ? 'null' : 'delete');
        }
        if ((cols.get(t) || []).includes('user_id')) add(t, 'user_id', 'delete');
    }
    for (const [t, col] of EXTRA) {
        if (tables.includes(t) && (cols.get(t) || []).includes(col)) add(t, col, 'delete');
    }
    return out;
}

/**
 * The coverage this module gives, for openvibe-sdk's uncovered() → { tables, taskKeyed, exempt }, passed as it is.
 * Live's own export and erase handle every table, so each `tables` entry is { table, handles: [...] }: the person
 * columns that code finds a person's rows by, read from the same scan (openvibe-sdk 0.252 refuses a bare name), so a
 * table with a second person column nobody handles is not covered by its name. Live declares no task children.
 * `exempt` holds the whole tables and the single columns ('table.column') left out, each with its reason.
 */
async function coverage(d) {
    const handles = new Map();   // table → the owner columns export and erase go by
    const add = (t, c) => { if (!handles.has(t)) handles.set(t, []); if (!handles.get(t).includes(c)) handles.get(t).push(c); };
    for (const [t, list] of await personColumns(d)) {
        if (CHAT_TABLES.has(t)) continue;   // Chat's: exempted below, never touched here
        for (const c of list) add(t, c.col);
    }
    for (const e of BY_SUBJECT) add(e.table, e.subject);
    const tables = [...handles].map(([table, cols]) => ({ table, handles: cols }));
    const exempt = { ...EXEMPT };
    for (const t of FROZEN) exempt[t] = 'a frozen table Media or Community owns and erases itself';
    for (const t of RETAIN) exempt[t] = RETAIN_WHY[t] || 'a ledger the law keeps: points, moderation or an audit trail';
    for (const t of CHAT_TABLES) exempt[t] = 'Chat owns and erases it';
    Object.assign(exempt, EXEMPT_COLUMNS);
    return { tables, taskKeyed: [], exempt };
}

/** Every Network subject the person goes by here: the given ones and those linked to their Live users. */
async function subjectsOf(d, userIds, subjects = []) {
    const out = new Set(subjects.filter((s) => SUBJECT_RE.test(String(s || ''))));
    for (const id of userIds) {
        for (const r of await d.prepare("SELECT subject_id FROM linked_accounts WHERE service = 'network' AND user_id = ?").all(id)) {
            if (SUBJECT_RE.test(String(r.subject_id || ''))) out.add(r.subject_id);
        }
    }
    return [...out];
}

/** The rows of BY_SUBJECT for these subjects → [{ name, content | null, cut }]; content null: the ceiling left nothing. */
async function subjectFiles(d, subjects) {
    const out = [];
    if (!subjects.length) return out;
    for (const e of BY_SUBJECT) {
        const have = await columnNames(d, e.table);
        if (!have.length) continue;   // not made yet
        const keep = e.columns.filter((c) => have.includes(c));
        if (!have.includes(e.subject) || !keep.length) { out.push({ name: `${e.table}.json`, content: null, cut: true }); continue; }
        const rows = await d.prepare(`SELECT ${keep.map(q).join(', ')} FROM ${q(e.table)} WHERE ${q(e.subject)} IN (${subjects.map(() => '?').join(', ')})
            ORDER BY ${keep.map(q).join(', ')} LIMIT ${ROW_LIMIT + 1}`).all(...subjects);
        if (rows.length) out.push({ name: `${e.table}.json`, content: rows.slice(0, ROW_LIMIT), cut: rows.length > ROW_LIMIT });
    }
    return out;
}

/** Erase the rows of BY_SUBJECT for these subjects → { table: count }. eraseUsers runs it inside its transaction. */
async function eraseBySubject(d, subjects) {
    const erased = {};
    if (!subjects.length) return erased;
    for (const e of BY_SUBJECT) {
        if (!(await columnNames(d, e.table)).includes(e.subject)) continue;
        const r = await d.prepare(`DELETE FROM ${q(e.table)} WHERE ${q(e.subject)} IN (${subjects.map(() => '?').join(', ')})`).run(...subjects);
        if (r.changes) erased[e.table] = r.changes;
    }
    return erased;
}

const liveUserOf = async (d, subject) => {
    const r = await d.prepare("SELECT user_id FROM linked_accounts WHERE service = 'network' AND subject_id = ? ORDER BY id LIMIT 1").get(subject);
    return r ? r.user_id : null;
};

// ── Export ─────────────────────────────────────────────────────

// Rows a moderator is on (bans.banned_by, approved_ips.approved_by) also hold the other person's address. Those columns
// go to the person the row is about (its user_id) and to nobody else: approved_ips has no user_id, so never.
// (ip_log reaches a person only by its user_id, so it already holds only their own addresses.)
const ADDRESS_COLS = new Map([['bans', ['ip_address', 'anon_id']], ['approved_ips', ['ip_address']]]);
function ownAddressOnly(table, row, userId) {
    const cols = ADDRESS_COLS.get(table);
    if (!cols || (row.user_id != null && String(row.user_id) === String(userId))) return row;
    const out = { ...row };
    for (const c of cols) delete out[c];
    return out;
}

/** Live's part for one person → network.account-export-part@1 (without the subject). `subjects`: their Network
 *  subjects, for the rows that name them by subject (BY_SUBJECT), beside those linked to their Live account. Without
 *  a Live account (never linked, or the link already gone) the part still carries those rows: they name the subject. */
async function exportPart(d, userId, { subjects = [] } = {}) {
    const own = await subjectFiles(d, await subjectsOf(d, userId ? [userId] : [], subjects));
    if (!userId && !own.length) return { files: [], note: 'No Live account.' };
    const files = [];
    const truncated = [];
    let bytes = 0;
    const other = {};
    if (userId) {
        const user = await d.prepare('SELECT * FROM users WHERE id = ?').get(userId) || {};
        const profile = {};
        for (const [k, v] of Object.entries(user)) if (!SECRET_COL.test(k)) profile[k] = v;
        files.push({ name: 'profile.json', content: profile });
        bytes += JSON.stringify(profile).length;
        for (const [t, cols] of await personColumns(d)) {
            if (CHAT_TABLES.has(t)) continue;   // Chat's rows: Chat contributes them to the chat part of the export
            const keep = (await columnNames(d, t)).filter((c) => !SECRET_COL.test(c));
            if (!keep.length) continue;
            const where = cols.map((c) => `${q(c.col)} = ?`).join(' OR ');
            const rows = await d.prepare(`SELECT ${keep.map(q).join(', ')} FROM ${q(t)} WHERE ${where} ORDER BY ctid DESC LIMIT ${ROW_LIMIT + 1}`).all(...cols.map(() => userId));
            if (!rows.length) continue;
            const content = rows.slice(0, ROW_LIMIT).map((r) => ownAddressOnly(t, r, userId));
            const size = JSON.stringify(content).length;
            if (bytes + size > PART_BUDGET) { truncated.push(`${t}.json`); continue; }
            bytes += size;
            if (rows.length > ROW_LIMIT) truncated.push(`${t}.json`);
            // At most 64 files per part: the first 60 tables get their own, the rest share other.json.
            if (files.length < 60) files.push({ name: `${t}.json`.replace(/[^a-z0-9_.-]/g, '_'), content });
            else other[t] = content;
        }
    }
    for (const f of own) {
        if (f.content === null) { truncated.push(f.name); continue; }   // the ceiling left no column: left out, never whole
        const size = JSON.stringify(f.content).length;
        if (bytes + size > PART_BUDGET) { truncated.push(f.name); continue; }
        bytes += size;
        if (f.cut) truncated.push(f.name);
        if (files.length < 60) files.push({ name: f.name, content: f.content });
        else other[f.name.replace(/\.json$/, '')] = f.content;
    }
    if (Object.keys(other).length) files.push({ name: 'other.json', content: other });
    if (!userId) return { files, truncated, note: 'No Live account: only the rows that name your OpenVibe account.' };
    return { files, truncated, note: 'Recordings and clips are in the media part, pastes and comments in the community part, chat history in the chat part.' };
}

// ── Deletion ───────────────────────────────────────────────────

/**
 * The person's rows in the sharing system (openvibe-sdk/share; Live owns the share_* tables). Those rows name people by
 * canonical subject in jsonb, which the user_id scan above cannot see, so they are erased here by subject: their
 * membership, access requests and offers, and the shares they own (with those shares' members, requests and offers).
 * share_log stays: it is an append-only audit trail of who changed what, like the moderation records Live keeps.
 */
async function eraseSharing(d, subjects) {
    if (!(await d.prepare("SELECT 1 FROM information_schema.tables WHERE table_schema = current_schema() AND table_name = 'shares'").get())) return 0;
    let n = 0;
    for (const subject of subjects) {
        if (!SUBJECT_RE.test(String(subject || ''))) continue;
        n += (await d.prepare("DELETE FROM share_members WHERE subject->>'id' = ?").run(subject)).changes;
        n += (await d.prepare("DELETE FROM share_access_requests WHERE subject->>'id' = ?").run(subject)).changes;
        n += (await d.prepare("DELETE FROM share_transfers WHERE from_subject->>'id' = ? OR to_subject->>'id' = ?").run(subject, subject)).changes;
        const owned = await d.prepare("SELECT service, kind, resource_id FROM shares WHERE owner_subject->>'id' = ?").all(subject);
        for (const ref of owned) {
            for (const table of ['share_members', 'share_access_requests', 'share_transfers']) {
                await d.prepare(`DELETE FROM ${table} WHERE service = ? AND kind = ? AND resource_id = ?`).run(ref.service, ref.kind, ref.resource_id);
            }
            n += (await d.prepare('DELETE FROM shares WHERE service = ? AND kind = ? AND resource_id = ?').run(ref.service, ref.kind, ref.resource_id)).changes;
        }
    }
    return n;
}

/**
 * The person's sandbox worker registry and its check-in history (agent_sandbox_workers /
 * agent_sandbox_worker_checkins) name people by canonical subject, which the user_id scan cannot
 * see, so they are erased here by subject in the same deletion, by every subject the person goes by here
 * (subjectsOf, the owner rule of BY_SUBJECT). The check-ins are the audit trail of who attested what
 * bytes — kept while the person is here, erased with them.
 *
 * Fenced with the check-in (server/agent-streams/sandbox.js): one transaction takes each subject's
 * sandbox lock, erases the rows and removes the subjects' projection rows, which a check-in needs to
 * write anything. A heartbeat in flight therefore either committed before this (and its rows go here)
 * or runs after it (and finds the subject gone): none can land between the deletes.
 */
async function eraseSandboxWorkers(d, subjects, { linked = [] } = {}) {
    const valid = [...new Set([...subjects, ...linked].map(String).filter((s) => SUBJECT_RE.test(s)))].sort();
    const has = async (table) => !!(await d.prepare("SELECT 1 FROM information_schema.tables WHERE table_schema = current_schema() AND table_name = ?").get(table));
    return await d.tx(async () => {
        const { lockSubject } = require('../agent-streams/sandbox');
        for (const subject of valid) await lockSubject(subject);
        let n = 0;
        if (await has('agent_sandbox_workers')) {
            const records = await has('agent_sandbox_worker_checkins');
            for (const subject of valid) {
                if (records) n += (await d.prepare('DELETE FROM agent_sandbox_worker_checkins WHERE subject = ?').run(subject)).changes;
                n += (await d.prepare('DELETE FROM agent_sandbox_workers WHERE subject = ?').run(subject)).changes;
            }
        }
        const projected = [...new Set([...subjects, ...valid])];
        if (projected.length && await has('subject_projection')) {
            await d.prepare(`DELETE FROM subject_projection WHERE subject_id IN (${projected.map(() => '?').join(',')})`).run(...projected);
        }
        return n;
    });
}

/**
 * The handles a person held, each with when (ms, NaN = open): their username now and every earlier one in
 * username_history. Read first in their erase, before its scan clears that history, and it holds their user row until
 * the erase commits, so a report being written now either waits for the erase or is written before it and found.
 */
async function heldHandles(d, uid) {
    const user = await d.prepare('SELECT username FROM users WHERE id = ? FOR UPDATE').get(uid);
    const history = await d.prepare('SELECT old_username, changed_at FROM username_history WHERE user_id = ? ORDER BY changed_at, id').all(uid);
    const ts = (s) => (s ? Date.parse(String(s).replace(' ', 'T') + (String(s).endsWith('Z') ? '' : 'Z')) : NaN);
    const out = [];
    let from = NaN;
    for (const h of history || []) {
        const to = ts(h.changed_at);
        if (h.old_username) out.push({ handle: String(h.old_username), from, to });
        from = to;
    }
    if (user && user.username) out.push({ handle: String(user.username), from, to: NaN });
    return out;
}

/**
 * Take one person out of the after-show reports that name them (server/recap/recap.js forgetPerson): the stored JSON
 * is the streamer's row, so the scan above leaves it. `handles`: heldHandles, read before the scan. → reports changed.
 */
async function forgetInRecaps(d, uid, handles) {
    if (!(await d.prepare("SELECT 1 FROM information_schema.tables WHERE table_schema = current_schema() AND table_name = 'stream_recaps'").get())) return 0;
    const like = (x) => `%${String(x).toLowerCase().replace(/[\\%_]/g, (c) => '\\' + c)}%`;
    const pats = [like(`"user_id":${Number(uid)}`), ...[...new Set(handles.map((h) => h.handle))].map((h) => like(`"username":${JSON.stringify(h)}`))];
    const rows = await d.prepare(`SELECT stream_id, json, created_at FROM stream_recaps WHERE ${pats.map(() => "lower(json) LIKE ? ESCAPE '\\'").join(' OR ')}`).all(...pats);
    const { forgetPerson } = require('../recap/recap');
    let n = 0;
    for (const row of rows) {
        // Written only over the report as read: one its streamer changed in between ("Remove what's already there" took
        // the AI's words out, recap.js dropAiWriteup) is read again, so that change is not undone. The last try holds the row.
        let cur = row;
        for (let tries = 0; cur; tries++) {
            let r;
            try { r = JSON.parse(cur.json); } catch { break; }
            if (!forgetPerson(r, { userId: uid, handles, madeAt: cur.created_at })) break;
            if ((await d.prepare('UPDATE stream_recaps SET json = ? WHERE stream_id = ? AND json = ?').run(JSON.stringify(r), cur.stream_id, cur.json)).changes) { n++; break; }
            cur = await d.prepare(`SELECT stream_id, json, created_at FROM stream_recaps WHERE stream_id = ?${tries >= 2 ? ' FOR UPDATE' : ''}`).get(cur.stream_id);
        }
    }
    return n;
}

/**
 * Erase Live's rows of these Live users, and the BY_SUBJECT rows of `subjects`, in one transaction → { erased, retained }.
 * One transaction because the subjects come from the linked accounts this erase removes: erased apart, a failure in
 * between would leave a redelivery that can no longer find them.
 */
async function eraseUsers(d, userIds, { now = new Date().toISOString(), subjects = [] } = {}) {
    const erased = {};
    const retained = {};
    const bump = (o, k, n) => { if (n) o[k] = (o[k] || 0) + n; };
    const cols = await personColumns(d);
    const usersCols = await columnNames(d, 'users');
    await d.tx(async (tx) => {
        for (const uid of userIds) {
            const handles = await heldHandles(d, uid);
            for (const [t, list] of cols) {
                const where = list.map((c) => `${q(c.col)} = ?`).join(' OR ');
                if (RETAIN.has(t)) { bump(retained, t, (await d.prepare(`SELECT COUNT(*) AS n FROM ${q(t)} WHERE ${where}`).get(...list.map(() => uid))).n); continue; }
                // OpenVibe.Chat's tables: its own eraser deletes them; Live reports the rows it left for it.
                if (CHAT_TABLES.has(t)) { bump(retained, 'left_for_chat', (await d.prepare(`SELECT COUNT(*) AS n FROM ${q(t)} WHERE ${where}`).get(...list.map(() => uid))).n); continue; }
                for (const c of list) {
                    if (c.action === 'null') {
                        const info = (await columnRows(d, t)).filter((x) => NAME_COLS.includes(x.name));
                        if (info.length) await d.prepare(`UPDATE ${q(t)} SET ${info.map((x) => `${q(x.name)} = ${x.is_nullable === 'NO' ? "'deleted'" : 'NULL'}`).join(', ')} WHERE ${q(c.col)} = ?`).run(uid);
                    }
                    const r = c.action === 'null'
                        ? await d.prepare(`UPDATE ${q(t)} SET ${q(c.col)} = NULL WHERE ${q(c.col)} = ?`).run(uid)
                        : await d.prepare(`DELETE FROM ${q(t)} WHERE ${q(c.col)} = ?`).run(uid);
                    bump(erased, t, r.changes);
                }
            }
            // Other streamers' after-show reports that name them (top chatter, top tipper): by id, or in a report from
            // before the ids were kept by a handle they held when it was made, before the tombstone frees it.
            bump(erased, 'stream_recap_mentions', await forgetInRecaps(d, uid, handles));
            // The tombstone: the kept rows point at nobody; the username is free again.
            const set = { username: `deleted-${uid}`, email: null, password_hash: null, display_name: null, avatar_url: null, bio: null, stream_key: null,
                profile_color: null, theme_id: null, avatar_paste_id: null, ban_reason: null, deleted_at: now };
            const keys = Object.keys(set).filter((k) => usersCols.includes(k));
            // updated_at: the search scan (server/events/search-documents.js) sees the change within minutes.
            const touch = usersCols.includes('updated_at') ? ', updated_at = ov_now()' : '';
            await d.prepare(`UPDATE users SET ${keys.map((k) => `${q(k)} = ?`).join(', ')}${touch} WHERE id = ?`).run(...keys.map((k) => set[k]), uid);
            bump(erased, 'accounts', 1);
        }
        // After the linked accounts went: a reminder set at the same moment either waited for them and is refused, or
        // was committed first and goes here (schedules.remind locks the subject's link).
        for (const [t, c] of Object.entries(await eraseBySubject(d, subjects))) bump(erased, t, c);
        // The tombstone withdraws the person's channel and any warm public page or sitemap naming them.
        if (userIds.length) tx.afterCommit(() => require('./usernames').invalidateChannels());
    });
    return { erased, retained };
}

// ── Events ─────────────────────────────────────────────────────

async function networkCall(path, body) {
    const principal = require('../net/network-principal');
    const base = (process.env.OV_NETWORK_INTERNAL_URL || 'http://127.0.0.1:4000').replace(/\/+$/, '');
    for (let attempt = 0; attempt < 2; attempt++) {
        const headers = await principal.serviceHeaders('openvibe.network');
        const res = await fetch(`${base}${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body), signal: AbortSignal.timeout(30_000) });
        if (res.status === 401 && attempt === 0) { principal.invalidate('openvibe.network'); continue; }
        return res;
    }
    return null;
}

/**
 * Apply one envelope → 'exported' | 'erased' | 'confirmed' | 'closed' | 'ignored:<why>'. Throws when Network could not
 * be reached (the delivery is answered 500 and redelivered). send(path, body) → Response (tests inject it).
 */
async function apply(ev, { send = networkCall } = {}) {
    const p = ev && ev.payload && typeof ev.payload === 'object' ? ev.payload : {};
    const d = db.getDb();
    if (ev.event_type === 'network.account.export_requested') {
        if (!EXPORT_RE.test(String(p.export_id || '')) || !SUBJECT_RE.test(String(p.subject || ''))) return 'ignored:payload';
        const seen = await d.prepare('SELECT sent_at FROM account_data_events WHERE id = ?').get(p.export_id);
        if (seen && seen.sent_at) return 'unchanged';
        const part = await exportPart(d, await liveUserOf(d, p.subject), { subjects: [p.subject] });
        const res = await send(`/internal/account-exports/${p.export_id}/parts`, { subject: p.subject, ...part });
        if (!res) throw new Error('Network unreachable');
        const outcome = res.ok ? 'exported' : (res.status === 409 || res.status === 404 ? 'closed' : null);
        if (!outcome) throw new Error(`export part refused: ${res.status}`);
        await d.prepare(`INSERT INTO account_data_events (id, kind, subject, outcome, sent_at) VALUES (?, ?, ?, ?, ov_now())
            ON CONFLICT (id) DO UPDATE SET kind = excluded.kind, subject = excluded.subject, outcome = excluded.outcome, sent_at = excluded.sent_at`)
            .run(p.export_id, 'export', p.subject, JSON.stringify({ result: outcome, files: part.files.length }));
        console.log(`[AccountData] export ${p.export_id}: ${outcome} (${part.files.length} file(s))`);
        return outcome;
    }
    if (ev.event_type === 'network.account.deleted') {
        if (!DELETION_RE.test(String(p.deletion_id || '')) || !SUBJECT_RE.test(String(p.subject || ''))) return 'ignored:payload';
        const subjects = [p.subject, ...(Array.isArray(p.aliases) ? p.aliases.filter((s) => SUBJECT_RE.test(String(s))) : [])];
        let rec = await d.prepare('SELECT * FROM account_data_events WHERE id = ?').get(p.deletion_id);
        let result = 'confirmed';
        if (!rec) {
            const ids = [...new Set((await Promise.all(subjects.map(async (s) => await liveUserOf(d, s)))).filter(Boolean))];
            for (const id of [...ids]) for (const m of (await hasColumn(d, 'users', 'merged_into') ? await d.prepare('SELECT id FROM users WHERE merged_into = ?').all(id) : [])) if (!ids.includes(m.id)) ids.push(m.id);
            // Read before the erase, which takes the linked accounts with it.
            const linked = await subjectsOf(d, ids, subjects);
            const counts = await eraseUsers(d, ids, { subjects: linked });
            // Their OBS through OpenRestream's door is closed there (server/streaming/rtmp-door.js; not waited for).
            for (const id of ids) require('../streaming/rtmp-door').soon((door) => door.endForUser(id, 'account deleted'));
            const sharing = await eraseSharing(d, subjects);
            if (sharing) counts.erased.shares = (counts.erased.shares || 0) + sharing;
            // Erases the sandbox rows (by every subject the person goes by) and the subject projection together,
            // under the check-in fence.
            const sandbox = await eraseSandboxWorkers(d, subjects, { linked });
            if (sandbox) counts.erased.agent_sandbox_workers = (counts.erased.agent_sandbox_workers || 0) + sandbox;
            await d.prepare('INSERT INTO account_data_events (id, kind, subject, outcome) VALUES (?, ?, ?, ?)').run(p.deletion_id, 'deletion', p.subject, JSON.stringify({ users: ids, ...counts }));
            rec = await d.prepare('SELECT * FROM account_data_events WHERE id = ?').get(p.deletion_id);
            result = 'erased';
            console.log(`[AccountData] deletion ${p.deletion_id}: ${JSON.stringify({ users: ids, ...counts })}`);
        }
        if (rec.sent_at) return 'unchanged';
        const o = JSON.parse(rec.outcome || '{}');
        const res = await send(`/internal/account-deletions/${p.deletion_id}/confirmations`, { subject: p.subject, completed_at: new Date(`${String(rec.applied_at).replace(' ', 'T')}Z`).toISOString(), erased: o.erased || {}, retained: o.retained || {} });
        if (!res) throw new Error('Network unreachable');
        if (!res.ok && res.status !== 404) throw new Error(`confirmation refused: ${res.status}`);
        await d.prepare('UPDATE account_data_events SET sent_at = ov_now() WHERE id = ?').run(p.deletion_id);
        return result;
    }
    return 'ignored:type';
}

async function hasColumn(d, table, col) { return (await columnNames(d, table)).includes(col); }

module.exports = { apply, exportPart, eraseUsers, eraseSharing, eraseBySubject, eraseSandboxWorkers, personColumns, coverage, FROZEN, RETAIN, BY_SUBJECT };
