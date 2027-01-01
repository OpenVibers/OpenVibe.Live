/**
 * OpenVibe.Live — Database Connection & Helpers
 * PostgreSQL through openvibe-sdk/db (ADR-035, plan T4). The schema is migrations/NNNN_*.sql, run with the owner role
 * (DATABASE_DIRECT_URL) when the process boots; this module then opens the serving pool (DATABASE_URL, through
 * PgBouncer). Every helper is async and must be awaited. Queries use ? parameters; compatibility functions
 * datetime(), julianday() and ov_now() are defined in migrations/0002_live.sql.
 */
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { createDb } = require('openvibe-sdk/db');
const categoryRule = require('../streaming/category');
// A listing's category: the streamer's pick first, the AI's read when nothing was picked (server/streaming/category.js).
const SHOWN_CATEGORY_SQL = categoryRule.categorySql('s', { stream: true });
const CATEGORY_INFERRED_SQL = categoryRule.inferredSql('s', { stream: true });

const MIGRATIONS = path.join(__dirname, '..', '..', 'migrations');

let db = null;

/**
 * Open the process-wide database once, at boot (server/index.js, scripts): migrations first, as the owner, then the
 * serving pool. Tests adopt the database test/helpers/pg-preload.mjs migrated. Development without DATABASE_URL gets
 * an embedded PGlite database under the data directory (one process only); production refuses to boot without it.
 */
async function initDb({ log = console, script = false } = {}) {
    if (db) return db;
    if (globalThis.__ovLiveTestDb) { db = globalThis.__ovLiveTestDb; return db; }
    const url = process.env.DATABASE_URL;
    // A one-off script (`node server/ai/ai-moments-job.js`, …) beside the running service: the serving pool only. No
    // migrations (the service ran them) and no boot recovery, which would re-queue the transcripts the service is
    // working on. Without this the scripts' queries all failed and they reported nothing done (11-03).
    if (script && url) {
        db = createDb({ url, service: 'live-script', max: 2, log });
        return db;
    }
    if (!url) {
        if (process.env.NODE_ENV === 'production') throw new Error('DATABASE_URL is not set: Live serves from PostgreSQL (OpenVibe.Host roles/data add-service.sh live)');
        const dir = require('../paths').data('pglite');
        log.warn(`[DB] DATABASE_URL unset: embedded PGlite database in ${dir} (development only, one process)`);
        fs.mkdirSync(dir, { recursive: true });
        const dev = createDb({ pglite: dir, service: 'live', log });
        await dev.migrate({ dir: MIGRATIONS, log });
        db = dev;
    } else {
        const directUrl = process.env.DATABASE_DIRECT_URL;
        if (!directUrl) throw new Error('DATABASE_DIRECT_URL is not set: migrations run with the owner role on a direct connection');
        const owner = createDb({ url: directUrl, service: 'live-migrate', max: 1, log });
        try { await owner.migrate({ dir: MIGRATIONS, log }); } finally { await owner.close(); }
        db = createDb({ url, service: 'live', max: Number(process.env.DATABASE_POOL_MAX) || 10, log });
    }
    await bootRecovery();
    // Speech rows are written with vod_id NULL while a stream is live, so there is a fresh backlog after most
    // restarts; adopt it a few seconds after boot. A restore drill starts no timers.
    if (!require('../drill').enabled) setTimeout(() => { adoptOrphanedTimelineRows().catch((e) => console.warn('[DB] timeline orphan adoption skipped:', e.message)); }, 4000).unref?.();
    console.log('[DB] PostgreSQL ready');
    return db;
}

/** The process-wide database initDb() opened. */
function getDb() {
    if (!db && globalThis.__ovLiveTestDb) db = globalThis.__ovLiveTestDb;
    if (!db) throw new Error('the database is not open: await initDb() at boot');
    return db;
}

/** Optional, once only. Do not guess an owner from a handle. */
async function bootstrapOwner(subject) {
    if (!/^usr_[0-9A-HJKMNP-TV-Z]{26}$/.test(String(subject || ''))) return false;
    const result = await run(`UPDATE users u SET is_owner = 1, role = 'admin'
        WHERE u.id = (SELECT min(user_id) FROM linked_accounts
                      WHERE service = 'network' AND subject_id = ? HAVING count(*) = 1)
        AND (SELECT count(*) FROM linked_accounts WHERE service = 'network' AND user_id = u.id) = 1
        AND NOT EXISTS (SELECT 1 FROM users WHERE is_owner = 1)`, [subject]);
    return Boolean(result.changes);
}

/**
 * Every boot: transcript jobs a restart interrupted go back to the queue (their progress is kept), exhausted ones get a
 * fresh ladder unless the source itself can never work; an optional owner bootstrap uses a previously linked Network subject.
 */
async function bootRecovery() {
    try {
        for (const t of ['vod_ai_state', 'clip_ai_state']) {
            const p = await run(`UPDATE ${t} SET transcript_status = 'retry', transcript_next_at = NULL WHERE transcript_status = 'processing'`);
            const resetVodGen = t === 'vod_ai_state' ? ', ai_generation_attempt = NULL, ai_generation_token = NULL, ai_generation_proof_json = NULL' : '';
            const f = await run(`UPDATE ${t} SET transcript_status = 'retry', transcript_attempts = 0, transcript_next_at = NULL${resetVodGen}
                WHERE transcript_status = 'failed'
                  AND COALESCE(transcript_error, '') NOT ILIKE 'media reported%'
                  AND COALESCE(transcript_error, '') NOT ILIKE 'no audio stream%'`);
            if (p.changes || f.changes) console.log(`[DB] ${t}: re-queued ${p.changes} interrupted + ${f.changes} previously-failed transcript job(s)`);
        }
    } catch (e) { console.warn('[DB] transcript recovery:', e.message); }
    try {
        await bootstrapOwner(process.env.OWNER_SUBJECT_ID);
    } catch (e) { console.warn('[DB] owner bootstrap:', e.message); }
}

/**
 * Speech rows recorded while a stream is live carry vod_id NULL until the recording exists. If any row for a stream
 * already points at a VOD, the stream's remaining rows belong to that same VOD by construction (one recording per
 * stream). The partial index idx_timeline_null_vod makes "is there anything to adopt?" cheap, so the common case
 * skips the update entirely.
 *
 * One pass per stream, not per row: the streams with NULL rows (that index), the VOD each already names, then one
 * join. The per-row form ran two subqueries over the row's whole stream for every NULL row, quadratic in a stream's
 * length, and with 32,105 NULL rows over 41 streams (most never recorded, so never adopted) it hit the 15 s
 * statement timeout on every run (44 times in the PostgreSQL log on 2026-10-23).
 */
async function adoptOrphanedTimelineRows() {
    const pending = await get('SELECT 1 AS x FROM stream_timeline_events WHERE vod_id IS NULL LIMIT 1');
    if (!pending) return 0;
    const res = await run(`UPDATE stream_timeline_events AS t SET vod_id = v.vod_id
        FROM (SELECT s.stream_id, MIN(s.vod_id) AS vod_id FROM stream_timeline_events s
              WHERE s.vod_id IS NOT NULL
                AND s.stream_id IN (SELECT DISTINCT n.stream_id FROM stream_timeline_events n WHERE n.vod_id IS NULL)
              GROUP BY s.stream_id) v
        WHERE t.stream_id = v.stream_id AND t.vod_id IS NULL`);
    if (res.changes) console.log(`[DB] stream_timeline_events: adopted ${res.changes} orphaned row(s) onto their VOD`);
    return res.changes;
}

// ── Generic helpers ──────────────────────────────────────────
//
// Every query in this file (and in every route module) funnels through run/get/all. A statement compiles its ? and
// @name parameters to PostgreSQL's $n once, so the compiled statements are kept in a Map keyed by SQL text (bounded:
// the variable-length IN-list shapes would otherwise fill it with single-use entries). They are bound to the
// process-wide handle and join an ambient db.tx() like every other db call.
const _stmtCache = new Map();
const _STMT_CACHE_MAX = 600;

function stmt(sql) {
    let st = _stmtCache.get(sql);
    if (st) return st;
    st = getDb().prepare(sql);
    if (_stmtCache.size >= _STMT_CACHE_MAX) {
        const oldest = _stmtCache.keys().next().value;
        if (oldest !== undefined) _stmtCache.delete(oldest);
    }
    _stmtCache.set(sql, st);
    return st;
}

/** Statements belong to a handle, so a reopened database must start with an empty cache. */
function clearStatementCache() { _stmtCache.clear(); }

/** → { changes, rows, lastInsertRowid } (lastInsertRowid is the first column of a RETURNING row). */
async function run(sql, params = []) {
    return stmt(sql).run(...(Array.isArray(params) ? params : [params]));
}

// SQLite compared a value of the wrong type and simply found nothing ('presets' or 'abc' for an integer id); PostgreSQL
// refuses the cast (22P02). A read keeps SQLite's answer, nothing found, so a malformed id in a URL is an empty list or a
// 404 instead of a 500. A write still throws.
const badInput = (e) => !!e && (e.code === '22P02' || (e.cause && e.cause.code === '22P02'));

async function get(sql, params = []) {
    try { return await stmt(sql).get(...(Array.isArray(params) ? params : [params])); } catch (e) { if (badInput(e)) return undefined; throw e; }
}

async function all(sql, params = []) {
    try { return await stmt(sql).all(...(Array.isArray(params) ? params : [params])); } catch (e) { if (badInput(e)) return []; throw e; }
}

/** Run fn in one transaction: every db call inside joins it (openvibe-sdk/db ambient transactions). */
async function tx(fn, opts) {
    return await getDb().tx(fn, opts);
}

// A user's broadcast lifecycle (start, end, RTMP reactivation) is serialized on one advisory transaction lock with
// broadcast device/event writes, so an ending part cannot pass a check and then overwrite or spend the successor's state.
const broadcastLifecycleKey = (userId) => `live.broadcast-lifecycle:user:${Number(userId)}`;
async function lockBroadcastLifecycle(userId) {
    const uid = Number(userId);
    if (!Number.isSafeInteger(uid) || uid <= 0) return;
    await get('SELECT pg_advisory_xact_lock(hashtext(?)) AS locked', [broadcastLifecycleKey(uid)]);
}
async function withBroadcastLifecycle(userId, fn) {
    return await getDb().tx(async () => {
        await lockBroadcastLifecycle(userId);
        return await fn();
    });
}

// ── User helpers ─────────────────────────────────────────────

async function getUserById(id) {
    return await get('SELECT * FROM users WHERE id = ?', [id]);
}

async function getChannelIdentity(userId) {
    return get(`SELECT u.id, u.username, u.display_name, u.avatar_url, u.profile_color, u.is_banned,
            (SELECT min(subject_id) FROM linked_accounts WHERE service = 'network' AND user_id = u.id
                HAVING count(*) = 1) AS subject_id
        FROM users u WHERE u.id = ?`, [userId]);
}

async function getUserByUsername(username) {
    return await get('SELECT * FROM users WHERE lower(username) = lower(?)', [username]);
}

/**
 * The name each of these people set for themselves, in one read: Map(lowercase username -> display name, else the
 * username as stored). 12-20 (the owner, home AI Moments showing "alex" on one card and "Alex" on the next: "doesn't always
 * use my set display name … throughout"): anything that has only a username asks here before it shows a person.
 */
async function getDisplayNames(usernames) {
    const names = [...new Set((usernames || []).map((u) => String(u || '').trim().toLowerCase()).filter(Boolean))].slice(0, 500);
    const out = new Map();
    if (!names.length) return out;
    const rows = await all(`SELECT username, display_name FROM users WHERE lower(username) IN (${names.map(() => '?').join(',')})`, names).catch(() => []);
    for (const r of rows) out.set(String(r.username).toLowerCase(), String(r.display_name || '').trim() || r.username);
    return out;
}

/** People by account id, in one read: Map(id -> { username, display_name }) (display_name falls back to the username). */
async function getPeopleByIds(ids) {
    const list = [...new Set((ids || []).map(Number).filter((n) => Number.isInteger(n) && n > 0))].slice(0, 500);
    const out = new Map();
    if (!list.length) return out;
    const rows = await all(`SELECT id, username, display_name FROM users WHERE id IN (${list.map(() => '?').join(',')})`, list);
    for (const r of rows) out.set(Number(r.id), { username: r.username, display_name: String(r.display_name || '').trim() || r.username });
    return out;
}

async function getUserByStreamKey(key) {
    return await get('SELECT * FROM users WHERE stream_key = ?', [key]);
}

async function createUser({ username, password_hash, display_name, stream_key }) {
    // Identity is the OpenVibe account's (WS-B task 2): Live stores no password and no email. A real password
    // hash here is a bug, refused before anything is written; neither column is written at all (migration 0003
    // made password_hash nullable, and a contract migration drops both).
    if (/^\$(2[abxy]?|argon2|scrypt|pbkdf2)/.test(String(password_hash || ''))) throw new Error('Live stores no passwords: accounts sign in through openvibe.network');
    return await run(
        `INSERT INTO users (username, display_name, stream_key)
         VALUES (?, ?, ?) RETURNING id`,
        [username, display_name || username, stream_key]
    );
}

async function getOrCreateAnonGameUser(anonId) {
    const normalizedAnonId = String(anonId || 'anon0').trim().toLowerCase();
    const safeAnonKey = normalizedAnonId.replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 48) || 'anon0';
    const username = `__game_${safeAnonKey}`;

    let user = await getUserByUsername(username);
    if (user) {
        if (user.display_name !== normalizedAnonId) {
            await run('UPDATE users SET display_name = ?, updated_at = ov_now() WHERE id = ?', [normalizedAnonId, user.id]);
            user = await getUserById(user.id);
        }
        return user;
    }

    const passwordHash = `!anon-game:${safeAnonKey}:${crypto.randomBytes(12).toString('hex')}`;
    await run(
        `INSERT INTO users (username, password_hash, display_name, role)
         VALUES (?, ?, ?, 'user') ON CONFLICT DO NOTHING`,
        [username, passwordHash, normalizedAnonId]
    );

    return await getUserByUsername(username);
}

// ── Stream helpers ───────────────────────────────────────────

async function getLiveStreams() {
    return await all(`
        SELECT s.*, (SELECT min(l.subject_id) FROM linked_accounts l
                   WHERE l.service = 'network' AND l.user_id = s.user_id HAVING count(*) = 1) AS creator_subject_id, ${SHOWN_CATEGORY_SQL} AS category, s.category AS chosen_category, ${CATEGORY_INFERRED_SQL} AS category_inferred, u.username, u.display_name, u.avatar_url, u.profile_color,
               ms.slug AS managed_stream_slug, ms.id AS managed_stream_id,
               ms.stream_key AS managed_stream_key, ms.bot_attach AS managed_stream_bot_attach,
               ms.browser_mode, ms.streaming_method, (s.kept_unlisted OR COALESCE(ms.unlisted, false)) AS unlisted,
               EXISTS (SELECT 1 FROM openre_sessions o WHERE o.stream_id = s.id AND o.state = 'live') AS openre_live
        FROM streams s
        JOIN users u ON s.user_id = u.id
        LEFT JOIN managed_streams ms ON s.managed_stream_id = ms.id
        WHERE s.is_live = 1 AND COALESCE(ms.kind, 'normal') <> 'agent'
        ORDER BY s.viewer_count DESC, s.started_at DESC
    `);
}

/**
 * Unlisted streams (migration 0078). getLiveStreams() is every live stream, for the machinery (recorder, restreams,
 * viewer sockets, chat relays); whatever shows streams to people, announces them or spends AI on them reads
 * getListedStreams(). listedSql is the same rule for a query of its own: `alias` is the streams table's alias there.
 */
async function getListedStreams() { return (await module.exports.getLiveStreams()).filter((s) => !s.unlisted); }
/**
 * A slot whose sessions are on no list: an unlisted one, or an agent stream (migration 0027) that is not public. An
 * agent slot without its agent_streams row reads as private: only a row that says 'public' lists it. `ms`: the
 * managed_streams alias. agentHiddenSql is the agent half alone (false without a slot): getStreamById's agent_hidden.
 */
const agentHiddenSql = (ms) => `COALESCE(${ms}.kind = 'agent' AND COALESCE((SELECT av.visibility FROM agent_streams av WHERE av.managed_stream_id = ${ms}.id), 'private') <> 'public', false)`;
const hiddenSlotSql = (ms) => `(${ms}.unlisted OR ${agentHiddenSql(ms)})`;
const listedSql = (alias) => `(NOT ${alias}.kept_unlisted AND NOT EXISTS (SELECT 1 FROM managed_streams unl WHERE unl.id = ${alias}.managed_stream_id AND ${hiddenSlotSql('unl')}))`;
/** Whether this slot's sessions are on no list (hiddenSlotSql): an unlisted slot, or a private or unlisted agent stream. */
async function isSlotHidden(managedStreamId) {
    const row = await get(`SELECT ${hiddenSlotSql('ms')} AS hidden FROM managed_streams ms WHERE ms.id = ?`, [managedStreamId]);
    return !!(row && row.hidden);
}
async function isStreamUnlisted(streamId) {
    return Boolean(await get(`SELECT 1 FROM streams s LEFT JOIN managed_streams ms ON ms.id = s.managed_stream_id WHERE s.id = ? AND (s.kept_unlisted OR COALESCE(${hiddenSlotSql('ms')}, false))`, [streamId]));
}
/**
 * Whether an address's slot (`ref`: a number or a name) opens this unlisted slot (`{ id, slug }`). A slot with a name
 * opens by that name only: its number counts up, so anyone could guess it (an unlisted slot is named in the write that
 * saves it, updateManagedStream). One with no name yet (made unlisted before that, and not saved since) has only its
 * number.
 * `byNumber`: the streamer's own read, which may use the number anyway.
 */
function unlistedSlotOpens(slot, ref, { byNumber = false } = {}) {
    const r = ref == null ? '' : String(ref).trim().toLowerCase();
    // No slot (a session kept unlisted when its slot was deleted, migration 0079): no address opens it, not even "null".
    if (!slot || slot.id == null || r === '') return false;
    const name = String(slot.slug || '').trim().toLowerCase();
    return (name !== '' && r === name) || ((name === '' || byNumber) && r === String(slot.id));
}
/** An unlisted slot with a name: its numbers (the slot's, its streams') open nothing of it. */
const unlistedNamed = (slot) => String((slot && slot.slug) || '').trim() !== '';
/**
 * A channel's live streams as its page shows them: an unlisted one only to somebody who came by its own address
 * (`slot`: its name, or its number while it has none; `stream`: the session a chat pop-out names, while its slot has
 * no name), or to the streamer's own tools (`all`). `owner`: the streamer's own read, where numbers open it too. A session
 * kept unlisted after its slot was deleted opens by its number to its streamer only, as a read by number does
 * (streaming/stream-gate.js).
 */
async function getChannelLiveStreams(userId, { slot = null, stream = null, all: everything = false, owner = false } = {}) {
    return (await module.exports.getLiveStreamsByUserId(userId) || []).filter((s) => {
        if (!s.unlisted || everything) return true;
        const ms = { id: s.managed_stream_id, slug: s.managed_stream_slug };
        return unlistedSlotOpens(ms, slot, { byNumber: owner })
            || (Number(stream) > 0 && Number(s.id) === Number(stream) && (owner || (!s.kept_unlisted && !unlistedNamed(ms))));
    });
}

/**
 * Rows for GET /api/streams/tags: every tag in use means a stream's own tags and the AI's (`tags` and
 * `ai_tags`, both JSON text) on streams live now plus streams that started in the last seven days. The
 * route parses them (a malformed row must never fail the whole list); `recent` marks the seven-day
 * window, live or ended.
 */
async function getStreamTagUsage() {
    return await all(`
        SELECT tags, ai_tags, is_live,
               CASE WHEN started_at >= datetime('now', '-7 days') THEN 1 ELSE 0 END AS recent
        FROM streams s
        WHERE (is_live = 1 OR started_at >= datetime('now', '-7 days')) AND ${listedSql('s')}
    `);
}

// The latest ended session per streamer. The VOD fields (vod_id, vod_thumbnail_url, …) come from
// OpenVibe.Media: media-proxy/lookups.js attachPublicVods.
async function getRecentStreams(limit = 20) {
    return await all(`
        SELECT s.*, (SELECT min(l.subject_id) FROM linked_accounts l
                   WHERE l.service = 'network' AND l.user_id = s.user_id HAVING count(*) = 1) AS creator_subject_id, ${SHOWN_CATEGORY_SQL} AS category, s.category AS chosen_category, ${CATEGORY_INFERRED_SQL} AS category_inferred, u.username, u.display_name, u.avatar_url, u.profile_color
        FROM streams s
        JOIN (
            SELECT user_id, MAX(ended_at) AS latest_ended_at
            FROM streams r
            WHERE is_live = 0 AND ended_at IS NOT NULL AND ${listedSql('r')}
            GROUP BY user_id
        ) latest ON latest.user_id = s.user_id AND latest.latest_ended_at = s.ended_at
        JOIN users u ON s.user_id = u.id
        WHERE s.is_live = 0 AND s.ended_at IS NOT NULL AND ${listedSql('s')}
        ORDER BY s.ended_at DESC
        LIMIT ?
    `, [limit]);
}

/**
 * What /api/thumbnails must know before it shows a stream's picture (server/media-proxy/thumbnails.js pictureAccess):
 * whose stream it is, whether it is unlisted (its slot's switch, or kept when the slot went, migration 0079), and the
 * kind and agent_streams.visibility of its slot. null: no such stream.
 */
async function getStreamPictureGate(streamId) {
    return await get(`SELECT s.id, s.user_id, s.thumbnail_url, s.is_live, s.replay_removed_at, (s.kept_unlisted OR COALESCE(ms.unlisted, false)) AS unlisted,
            COALESCE(ms.kind, 'normal') AS slot_kind, a.visibility AS agent_visibility
        FROM streams s
        LEFT JOIN managed_streams ms ON ms.id = s.managed_stream_id
        LEFT JOIN agent_streams a ON a.managed_stream_id = s.managed_stream_id
        WHERE s.id = ?`, [streamId]);
}

/**
 * Whether a getStreamPictureGate row is a stream anyone may find, so its pictures go to anybody: not unlisted, and not an
 * agent slot's whose agent_streams.visibility is not 'public' (no row reads as private). No row (gone, or a lookup that
 * failed) is not public. The one rule for /api/thumbnails, GET /api/streams/:id and the recording's live-picture fallback.
 */
function picturePublic(s) {
    if (!s) return false;
    const agent = s.slot_kind === 'agent' || s.agent_visibility != null;
    return !s.unlisted && !(agent && s.agent_visibility !== 'public');
}

async function getStreamById(id) {
    return await get(`
        SELECT s.*, (SELECT min(l.subject_id) FROM linked_accounts l
                   WHERE l.service = 'network' AND l.user_id = s.user_id HAVING count(*) = 1) AS creator_subject_id, ${SHOWN_CATEGORY_SQL} AS category, s.category AS chosen_category, ${CATEGORY_INFERRED_SQL} AS category_inferred, u.username, u.display_name, u.avatar_url, u.profile_color,
               ms.slug AS managed_stream_slug, ms.stream_key AS managed_stream_key,
               ms.title AS managed_stream_title, ms.protocol AS managed_stream_protocol, ms.kind AS managed_stream_kind,
               (s.kept_unlisted OR COALESCE(ms.unlisted, false)) AS unlisted, ${agentHiddenSql('ms')} AS agent_hidden
        FROM streams s
        JOIN users u ON s.user_id = u.id
        LEFT JOIN managed_streams ms ON s.managed_stream_id = ms.id
        WHERE s.id = ?
    `, [id]);
}

async function getStreamByUserId(userId) {
    // An agent stream is not the channel's live stream: it has its own page and its own slot kind.
    return await get(`
        SELECT s.* FROM streams s
        LEFT JOIN managed_streams ms ON s.managed_stream_id = ms.id
        WHERE s.user_id = ? AND s.is_live = 1 AND COALESCE(ms.kind, 'normal') <> 'agent'
        ORDER BY s.started_at DESC LIMIT 1
    `, [userId]);
}

/**
 * Strip ingest credentials from a stream row before it goes to a client.
 *
 * getLiveStreams() and getLiveStreamsByUserId() both select `ms.stream_key AS managed_stream_key`
 * because the publish and recording paths genuinely need it. That makes every response built from
 * those rows one forgotten `delete` away from handing out a credential that authenticates RTMP
 * publish, WHIP publish and the hardware control bridge — i.e. stream takeover. It has happened
 * twice: GET /api/streams and GET /api/media/channel/:username.
 *
 * Call this on anything derived from those rows that a client will see. It is cheap and it is a
 * lot easier to review than a `delete` three screens away from the query.
 */
function publicStream(row) {
    // One implementation for the whole server — it also drops the attached channel's home ZIP.
    return require('../web/serializers').publicStream(row);
}

async function getLiveStreamsByUserId(userId) {
    return await all(`
        SELECT s.*, (SELECT min(l.subject_id) FROM linked_accounts l
                   WHERE l.service = 'network' AND l.user_id = s.user_id HAVING count(*) = 1) AS creator_subject_id, ${SHOWN_CATEGORY_SQL} AS category, s.category AS chosen_category, ${CATEGORY_INFERRED_SQL} AS category_inferred, u.username, u.display_name, u.avatar_url, u.profile_color,
               ms.slug AS managed_stream_slug, ms.stream_key AS managed_stream_key,
               ms.title AS managed_stream_title, ms.bot_attach AS managed_stream_bot_attach,
               (s.kept_unlisted OR COALESCE(ms.unlisted, false)) AS unlisted
        FROM streams s
        JOIN users u ON s.user_id = u.id
        LEFT JOIN managed_streams ms ON s.managed_stream_id = ms.id
        WHERE s.user_id = ? AND s.is_live = 1 AND COALESCE(ms.kind, 'normal') <> 'agent'
        ORDER BY s.started_at DESC
    `, [userId]);
}

/**
 * Public playback discovery only: positively identify an ordinary, Live-owned session with actual media.
 * No positive cache, agent tickets here, or inheritance from the (different) VOD/clip visibility fields.
 * The offer's viewer address names a stream by its number only (streamId and role): never for one whose number does
 * not open it (streaming/stream-gate.js), a named unlisted slot's or a session kept unlisted after its slot went.
 */
async function getPublicLocalPlaybackStreamIds(streamIds) {
    if (!streamIds.length) return [];
    const marks = streamIds.map(() => '?').join(', ');
    const rows = await all(`
        SELECT s.id
        FROM streams s
        JOIN users u ON u.id = s.user_id
        JOIN channels c ON c.id = s.channel_id AND c.user_id = s.user_id
        LEFT JOIN managed_streams m ON m.id = s.managed_stream_id
        WHERE s.id IN (${marks}) AND s.is_live = 1 AND s.protocol = 'webrtc' AND s.media_seen_at IS NOT NULL
          AND u.is_banned = 0 AND s.is_nsfw = 0 AND c.force_nsfw = 0
          AND (s.managed_stream_id IS NULL OR (m.user_id = s.user_id AND m.kind = 'normal'
               AND m.ingest_authority = 'live' AND m.is_nsfw = 0))
          AND NOT COALESCE(s.kept_unlisted, false)
          AND NOT (COALESCE(m.unlisted, false) AND btrim(COALESCE(m.slug, '')) <> '')
          AND NOT EXISTS (SELECT 1 FROM agent_streams a WHERE a.managed_stream_id = s.managed_stream_id)
          AND NOT EXISTS (SELECT 1 FROM openre_sessions o WHERE o.stream_id = s.id)
    `, streamIds);
    return rows.map(r => r.id);
}

/**
 * Whether each go-live announcement's broadcast is still on (12-23, the chat's "went live" lines): the stream itself,
 * or a later part of the same broadcast (a reconnect resumes it in a new row). A row from before broadcast_id is its
 * own broadcast. → [{ id, live, ended_at }], streams that do not exist left out.
 */
async function getBroadcastLiveStates(streamIds) {
    if (!streamIds.length) return [];
    const marks = streamIds.map(() => '?').join(', ');
    const rows = await all(`
        SELECT s.id, s.ended_at,
               EXISTS (SELECT 1 FROM streams p WHERE p.user_id = s.user_id AND p.id >= s.id
                         AND p.is_live = 1 AND p.ended_at IS NULL
                         AND COALESCE(p.broadcast_id, p.id) = COALESCE(s.broadcast_id, s.id)) AS live
        FROM streams s WHERE s.id IN (${marks})`, streamIds);
    return rows.map((r) => ({ id: Number(r.id), live: r.live === true || Number(r.live) === 1, ended_at: r.ended_at || null }));
}

/** The most viewers a stream ever had on one restream platform (12-16, the owner: viewers by destination),
 *  kept from every numeric platform count a live read saw. A null count keeps no row: nothing was ever seen. */
async function recordDestinationPeak(streamId, platform, viewers) {
    const sid = Number(streamId);
    const n = Number(viewers);
    if (!Number.isFinite(sid) || !platform || !Number.isFinite(n) || n < 0) return;
    await run(`INSERT INTO stream_destination_peaks (stream_id, platform, peak_viewers, updated_at) VALUES (?, ?, ?, ov_now())
        ON CONFLICT (stream_id, platform)
        DO UPDATE SET peak_viewers = GREATEST(stream_destination_peaks.peak_viewers, EXCLUDED.peak_viewers), updated_at = ov_now()`,
        [sid, String(platform), Math.trunc(n)]);
}

/** { [streamId]: { [platform]: peak } } for the given streams ({} when none). */
async function getDestinationPeaks(streamIds) {
    const ids = (Array.isArray(streamIds) ? streamIds : [streamIds]).map(Number).filter((n) => Number.isFinite(n) && n > 0);
    const out = {};
    if (!ids.length) return out;
    const rows = await all(`SELECT stream_id, platform, peak_viewers FROM stream_destination_peaks WHERE stream_id IN (${ids.map(() => '?').join(',')})`, ids).catch(() => []);
    for (const r of rows || []) {
        out[r.stream_id] = out[r.stream_id] || {};
        out[r.stream_id][r.platform] = Number(r.peak_viewers) || 0;
    }
    return out;
}

async function getStreamsByUserId(userId, limit = 50) {
    return await all(`
        SELECT s.*, ${SHOWN_CATEGORY_SQL} AS category, s.category AS chosen_category, ${CATEGORY_INFERRED_SQL} AS category_inferred, u.username, u.display_name, u.avatar_url, u.profile_color,
               ms.slug AS managed_stream_slug, ms.stream_key AS managed_stream_key,
               ms.title AS managed_stream_title, ms.id AS managed_stream_ref_id, COALESCE(ms.unlisted, false) AS unlisted,
               ${agentHiddenSql('ms')} AS agent_hidden
        FROM streams s
        JOIN users u ON s.user_id = u.id
        LEFT JOIN managed_streams ms ON s.managed_stream_id = ms.id
        WHERE s.user_id = ?
        ORDER BY s.created_at DESC
        LIMIT ?
    `, [userId, limit]);
}

// A slot's past sessions. Each one's VOD (vod_id, vod_file_path) comes from OpenVibe.Media:
// media-proxy/lookups.js vodsForManagedStream.
async function getStreamHistoryByManagedStream(managedStreamId, userId, limit = 20) {
    return await all(`
        SELECT s.id, s.title, s.started_at, s.ended_at, s.is_live,
               s.peak_viewers, s.viewer_count, s.duration_seconds,
               s.protocol, s.category
        FROM streams s
        WHERE s.managed_stream_id = ? AND s.user_id = ?
        ORDER BY s.started_at DESC
        LIMIT ?
    `, [managedStreamId, userId, limit]);
}

// Stream lifecycle hook (server/events/stream-events.js registers it at boot). It runs inside the
// same transaction as the write, so the durable event exists if and only if the change committed
// (roadmap Wave 3, ADR-004). A failing hook is logged and never blocks going live or ending.
let streamLifecycleHook = null;
function onStreamLifecycle(fn) { streamLifecycleHook = typeof fn === 'function' ? fn : null; }
async function fireStreamLifecycle(kind, streamId) {
    if (!streamLifecycleHook) return;
    // Inside the caller's transaction, a nested tx is a savepoint: an outbox insert that fails rolls back alone and the
    // stream change still commits (PostgreSQL would otherwise abort the whole transaction).
    try { await getDb().tx(() => streamLifecycleHook(kind, streamId)); } catch (err) { console.warn(`[Events] stream ${kind} event for ${streamId} not queued:`, err.message); }
}

// Serialize scene persistence with native and mirrored publications on the
// same managed slot. Acquire this before writing the part or its binding.
async function lockManagedStreamPublication(slotId) {
    // created_at: the mirror copies only a picked category (streaming/category.js pickedCategory), and an old slot's
    // untouched 'irl' default is told apart by its age.
    return slotId == null ? undefined : await get(`SELECT id, user_id, ingest_authority, title, description, category,
        is_nsfw, content_labels, created_at FROM managed_streams WHERE id = ? FOR NO KEY UPDATE`, [slotId]);
}

async function createStream({ user_id, channel_id, managed_stream_id, title, description, category, protocol, is_nsfw, thumbnail_url, content_labels = null, place_name = null, place_url = null, awaitOpenrePublication = false }) {
    const result = await getDb().tx(async () => {
        // Slot before lifecycle, the order the OpenRestream mirror takes them (lockManagedStreamPublication, then
        // withBroadcastLifecycle): the reverse order here could deadlock a native start against a mirrored one.
        const slot = await lockManagedStreamPublication(managed_stream_id || null);
        await lockBroadcastLifecycle(user_id);
        // The live session starts with the slot's creator labels; the AI's suggestions stay on the session.
        const labels = content_labels || slot?.content_labels;
        const labelJson = typeof labels === 'string' ? labels : JSON.stringify(labels || { labels: [], suggested: [] });
        const result = await run(
            `INSERT INTO streams (user_id, channel_id, managed_stream_id, title, description, category, protocol, is_nsfw, thumbnail_url, content_labels, place_name, place_url, is_live, started_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ov_now()) RETURNING id`,
            [user_id, channel_id || null, managed_stream_id || null, title || 'Untitled Stream', description || '', category || null, protocol || 'webrtc', is_nsfw ? 1 : 0, thumbnail_url || null, labelJson, place_name, place_url]
        );
        if (awaitOpenrePublication) {
            await run('INSERT INTO stream_openre_reservations (stream_id) VALUES (?)', [result.lastInsertRowid]);
        } else {
            await fireStreamLifecycle('started', result.lastInsertRowid);
        }
        return result;
    });
    // IndexNow (12-17, M16): a fresh broadcast pings its channel page. Not awaited — a search-engine
    // ping must never slow or fail going live; the notifier swallows its own errors.
    if (!awaitOpenrePublication) pingStreamStarted(user_id);
    return result;
}

function pingStreamStarted(userId) {
    try { require('../indexnow-notify').pingStreamStarted(userId); } catch { /* pinging is optional */ }
}

/**
 * Release a reserved row once actual native media or its signed mirror binding is persisted.
 * Call inside the same transaction, after locking the slot and filling the stream row.
 * Keep the reservation's origin even after publication (also used for ancestry).
 */
async function confirmOpenrePublication(streamId, { native = false, afterPublication } = {}) {
    // Native media publishes at the instant it was stamped (media_seen_at, the statement before): ov_now() here could
    // read the next second, and the resume card's gap (from published_at) would then be a second off the stream's start.
    const stamp = native ? 'COALESCE(s.media_seen_at, ov_now())' : 'ov_now()';
    const won = await get(`UPDATE stream_openre_reservations AS r SET published_at = ${stamp}
        FROM streams s WHERE s.id = r.stream_id AND r.stream_id = ? AND r.published_at IS NULL
          AND s.is_live = 1 AND s.ended_at IS NULL
          AND (s.media_seen_at IS NOT NULL OR EXISTS (
              SELECT 1 FROM openre_sessions o WHERE o.stream_id = s.id AND o.state = 'live'))
        RETURNING s.user_id`, [streamId]);
    if (!won) return false;
    // A reused native reservation started when its producer really delivered media, not at Go Live.
    if (native) await run('UPDATE streams SET started_at = media_seen_at WHERE id = ?', [streamId]);
    await fireStreamLifecycle('started', streamId);
    getDb().afterCommit(() => {
        pingStreamStarted(won.user_id);
        if (afterPublication) afterPublication(streamId);
    });
    return true;
}

/**
 * First picture or sound from a stream's source (streams.media_seen_at, migration 0058): stamped once, the first time
 * anything arrives (server/streaming/first-media.js says who). → true when this call is the one that stamped it.
 * "already" proves a prior stamp, false is no matching row, and null means retryable database failure.
 */
async function noteStreamMedia(streamId, { afterPublication } = {}) {
    const id = Number(streamId);
    if (!Number.isInteger(id) || id <= 0) return false;
    try {
        return await getDb().tx(async () => {
            const owner = await get('SELECT user_id, managed_stream_id, media_seen_at FROM streams WHERE id = ?', [id]);
            if (!owner) return false;
            if (owner.media_seen_at != null) return 'already';
            // First native media publishes a waiting reservation and can supersede an older part. Serialize it with
            // scene persistence and mirrored publications on the slot, then (in that order, like the mirror) with
            // broadcast device/event transactions, endings and successor creation under the same lifecycle lock.
            await lockManagedStreamPublication(owner.managed_stream_id);
            await lockBroadcastLifecycle(owner.user_id);
            // A native rollback can use an unmarked row. If the previous source's End arrived
            // before this payload, its wake skipped this then-empty part. The first payload
            // supplies the other wake, but only for an unannounced successor of a real binding.
            const row = await get(`UPDATE streams AS s SET media_seen_at = ov_now()
                WHERE s.id = ? AND s.media_seen_at IS NULL
                RETURNING s.id, (s.is_live = 1 AND s.ended_at IS NULL AND s.broadcast_announced_at IS NULL
                    AND s.managed_stream_id IS NOT NULL
                    AND EXISTS (SELECT 1 FROM openre_sessions o JOIN streams p ON p.id = o.stream_id
                        WHERE o.managed_stream_id = s.managed_stream_id AND p.user_id = s.user_id AND p.id < s.id)
                    AND NOT EXISTS (SELECT 1 FROM openre_sessions own
                        WHERE own.managed_stream_id = s.managed_stream_id AND own.stream_id = s.id)) AS wake_native`, [id]);
            if (row) {
                const published = await confirmOpenrePublication(id, { native: true, afterPublication });
                if (!published && row.wake_native && afterPublication) getDb().afterCommit(() => afterPublication(id));
                return true;
            }
            // Another process may have stamped while the UPDATE was waiting, so check in a fresh statement.
            const existing = await get('SELECT media_seen_at FROM streams WHERE id = ?', [id]);
            return existing?.media_seen_at != null ? 'already' : false;
        });
    } catch (err) {
        console.warn('[DB] media_seen_at for stream', id, 'not written:', err.message);
        return null;
    }
}

/** The reasons a stream ends (streams.end_reason, migration 0014). */
const END_REASONS = new Set(['streamer', 'staff', 'broadcaster_left', 'ingest_ended', 'heartbeat_lost', 'dead_air']);

async function endStream(streamId, reason = null, { atLastHeartbeat = false } = {}) {
    return await getDb().tx(async () => {
        const owner = await get('SELECT user_id FROM streams WHERE id = ?', [streamId]);
        if (!owner) return null;
        await lockBroadcastLifecycle(owner.user_id);
        const stream = await get('SELECT started_at, ended_at, is_live, managed_stream_id FROM streams WHERE id = ? FOR UPDATE', [streamId]);
        if (!stream) return null;
        // The first reason given stays: a stream another path already ended keeps why it ended.
        const why = END_REASONS.has(reason) ? reason : null;
        // A stream ended for its lost heartbeat ended when the heartbeat stopped, not five minutes later when the sweep
        // noticed (the owner, 2026-11-18, replays: Thaywan's 1:25 broadcast read as a 7:03 stream "Not recorded" in full).
        // So does one its encoder left a grace ago (rtmp-server.js resume grace: atLastHeartbeat).
        const end = (why === 'heartbeat_lost' || atLastHeartbeat) && stream.is_live
            ? 'CASE WHEN last_heartbeat IS NOT NULL AND last_heartbeat > started_at THEN last_heartbeat ELSE ov_now() END'
            : 'ov_now()';
        // A stream that already ended keeps when it ended and how long it ran: a second end path (the stale sweep, a
        // slot dedup, the encoder's grace) only fills a missing reason. It used to move ended_at to now each time.
        const ended = !stream.is_live && stream.ended_at;
        // A deliberate end (the owner clicked End, or staff force-ended) persists separately from
        // end_reason: clicking End after a transport drop must not leave the transport's reason
        // intact for a later start to "resume" this broadcast (continuity round 3).
        const deliberate = (why === 'streamer' || why === 'staff') ? 1 : 0;
        const result = ended
            ? await run('UPDATE streams SET end_reason = COALESCE(end_reason, ?), deliberate_end = CASE WHEN ? = 1 THEN 1 ELSE deliberate_end END WHERE id = ?', [why, deliberate, streamId])
            : await run(
                `UPDATE streams SET is_live = 0, ended_at = ${end},
                 duration_seconds = CAST((julianday(${end}) - julianday(started_at)) * 86400 AS INTEGER),
                 end_reason = COALESCE(end_reason, ?),
                 deliberate_end = CASE WHEN ? = 1 THEN 1 ELSE deliberate_end END
                 WHERE id = ?`,
                [why, deliberate, streamId]
            );
        if (stream.is_live && !await get('SELECT 1 FROM stream_openre_reservations WHERE stream_id = ? AND published_at IS NULL', [streamId])) {
            await fireStreamLifecycle('ended', streamId);
            // Viewers carrying this stream as a picture-in-picture draw its box away now (M7-PIP) — but only
            // once the OUTERMOST transaction commits: endStream also runs nested inside a caller's transaction
            // (openre mirror parking), whose rollback must not leave a public "ended" for a stream still live.
            // afterCommit gives exactly that, and the unpublished-reservation gate above (the same one the
            // lifecycle uses) keeps never-published streams out of the public feed.
            const endedRow = { id: streamId, managed_stream_id: stream.managed_stream_id };
            getDb().afterCommit(() => { try { void require('../streaming/live-events').emitStreamEnded(endedRow); } catch { /* the poll still settles it */ } });
        }
        return result;
    });
}

/**
 * The durable broadcast a stream belongs to (continuity): a part created after
 * the channel's previous stream ended UNEXPECTEDLY (not a deliberate streamer/
 * staff end) within the 30-minute grace joins that stream's broadcast; a
 * channel with another stream still live starts its own (independent slots
 * never suppress each other). Resolved from persisted rows and written back,
 * so restarts and re-announces derive the same identity -- never process state.
 */
/**
 * Claim this stream's go-live announcement: sets broadcast_announced_at only if
 * unset and returns the row when this caller won the claim. An RTMP reconnect
 * re-announces the SAME stream row; without this, repeat-by-id alone would
 * toast and chat-line a second time (continuity round 3).
 */
// A delayed retry may touch only the original still-live row. Independent
// unbound streams must not be treated as a single managed slot. A Go Live
// reservation sets started_at and heartbeat without publishing anything. Only a
// mirrored slot requires publication evidence; native-only slots keep their rule.
// A slot can roll back to Live while an old reservation still exists. Keep
// that row's origin until deletion instead of inferring it from today's slot.
const reservedForOpenre = alias => `EXISTS (SELECT 1 FROM stream_openre_reservations r WHERE r.stream_id = ${alias}.id)`;
async function isOpenreReservation(streamId) {
    return Boolean(await get('SELECT 1 FROM stream_openre_reservations WHERE stream_id = ?', [streamId]));
}
// The rollback switch preserves the definition ID; persisted bindings also cover older slots.
// Before the marker was introduced, an empty reservation can look identical to a native part.
// Once a slot has OpenRestream history, only media or the bound source proves publication there.
const hasOpenreHistory = slot => `(EXISTS (SELECT 1 FROM managed_streams ms WHERE ms.id = ${slot}
        AND (ms.ingest_authority = 'openre' OR ms.openre_stream_id IS NOT NULL))
    OR EXISTS (SELECT 1 FROM openre_sessions prior WHERE prior.managed_stream_id = ${slot} AND prior.stream_id IS NOT NULL))`;
const CURRENT_SLOT_PART = `s.is_live = 1 AND s.ended_at IS NULL
    AND (s.managed_stream_id IS NULL OR NOT EXISTS (
        SELECT 1 FROM streams newer WHERE newer.user_id = s.user_id
          AND newer.managed_stream_id = s.managed_stream_id AND newer.id > s.id
          AND (newer.media_seen_at IS NOT NULL OR EXISTS (
              SELECT 1 FROM openre_sessions published WHERE published.stream_id = newer.id)
              OR (NOT ${reservedForOpenre('newer')}
                  AND NOT EXISTS (SELECT 1 FROM openre_sessions bound WHERE bound.stream_id = s.id)))))`;
const CURRENT_ANNOUNCE = `${CURRENT_SLOT_PART}
    AND NOT EXISTS (SELECT 1 FROM stream_openre_reservations waiting WHERE waiting.stream_id = s.id AND waiting.published_at IS NULL)`;
// Native rollback ingest may reuse a waiting OpenRestream reservation (publication never happens until the first
// payload), but a newer published part still fences it from the shared slot checks.
const CURRENT_INGEST = CURRENT_SLOT_PART;

// Ordinary current stream for a director run: never an unlisted one (no AI on it, migration 0078).
// Style additionally needs positive publication, the non-agent public surface and an explicitly consenting owner.
async function getCurrentViewerDirectorStream(streamId, userId) {
    const row = await get(`SELECT s.id, s.started_at, s.broadcast_id, kill.value AS kill_value, kill.type AS kill_type,
           (c.ai_derivation_enabled = 1 AND
            (s.managed_stream_id IS NULL OR (m.user_id = s.user_id AND m.kind = 'normal')) AND
            NOT EXISTS (SELECT 1 FROM agent_streams a WHERE a.managed_stream_id = s.managed_stream_id) AND
            (s.media_seen_at IS NOT NULL OR EXISTS (
                SELECT 1 FROM openre_sessions o WHERE o.stream_id = s.id AND o.state = 'live'))) AS style_allowed
        FROM streams s
        JOIN users u ON u.id = s.user_id AND u.is_banned = 0 AND u.deleted_at IS NULL
        LEFT JOIN channels c ON c.user_id = s.user_id
        LEFT JOIN managed_streams m ON m.id = s.managed_stream_id
        LEFT JOIN site_settings kill ON kill.key = 'ai_viewers_enabled'
        WHERE s.id = ? AND s.user_id = ? AND ${CURRENT_ANNOUNCE} AND ${listedSql('s')}
          AND NOT EXISTS (SELECT 1 FROM agent_streams a WHERE a.managed_stream_id = s.managed_stream_id
                          AND (a.visibility <> 'public' OR a.curtain_up <> 0))`, [streamId, userId]);
    if (!row) return null;
    // Read Kill in the same final snapshot as publication and consent, rather
    // than inserting a separate await after one of the other guards had passed.
    const { kill_value: value, kill_type: type, ...current } = row;
    return [false, 'false', 0, '0'].includes(decodeSetting({ value, type })) ? null : current;
}

// Style input needs positive media publication and a current, consenting normal channel.
// Reuse the announcement path's reservation and superseded-slot fence; a native
// row is not published until media arrived, even if it was already marked is_live.
async function getCurrentPublishedStyleBroadcast(userId) {
    if (!Number.isSafeInteger(userId) || userId <= 0) return null;
    return await get(`SELECT s.id, s.user_id, s.is_live, s.ended_at, 'public' AS visibility
        FROM streams s
        JOIN users u ON u.id = s.user_id AND u.is_banned = 0 AND u.deleted_at IS NULL
        LEFT JOIN managed_streams m ON m.id = s.managed_stream_id
        WHERE s.user_id = ? AND ${CURRENT_ANNOUNCE}
          AND EXISTS (SELECT 1 FROM channels c WHERE c.user_id = s.user_id AND c.ai_derivation_enabled = 1)
          AND (s.managed_stream_id IS NULL OR (m.user_id = s.user_id AND m.kind = 'normal'))
          AND NOT EXISTS (SELECT 1 FROM agent_streams a WHERE a.managed_stream_id = s.managed_stream_id)
          AND (s.media_seen_at IS NOT NULL OR EXISTS (
              SELECT 1 FROM openre_sessions o WHERE o.stream_id = s.id AND o.state = 'live'
                AND o.managed_stream_id IS NOT DISTINCT FROM s.managed_stream_id))
        ORDER BY s.started_at DESC NULLS LAST, s.id DESC LIMIT 1`, [userId]);
}

async function getCurrentBroadcastAnnounceStream(streamId) {
    return await get(`SELECT s.*, u.username, u.display_name, u.avatar_url, ms.slug AS managed_stream_slug
        FROM streams s JOIN users u ON u.id = s.user_id
        LEFT JOIN managed_streams ms ON ms.id = s.managed_stream_id
        WHERE s.id = ? AND ${CURRENT_ANNOUNCE}`, [streamId]);
}
// The memory/AI viewer publication must be an actual, consenting current stream, not a caller's old
// snapshot. Public agent publications additionally require a live public slot without its privacy curtain.
// An unlisted slot (migration 0078) is never an AI publication, however recently it was switched.
const CURRENT_AI_PUBLICATION = `${CURRENT_ANNOUNCE}
    AND u.is_banned = 0 AND u.deleted_at IS NULL AND c.ai_derivation_enabled = 1 AND ${listedSql('s')}
    AND (s.managed_stream_id IS NULL OR EXISTS (
        SELECT 1 FROM managed_streams m WHERE m.id = s.managed_stream_id AND m.user_id = s.user_id
          AND (m.kind = 'normal' OR EXISTS (SELECT 1 FROM agent_streams a WHERE a.managed_stream_id = m.id
              AND a.visibility = 'public' AND a.state = 'live' AND a.curtain_up = 0))))
    AND NOT EXISTS (SELECT 1 FROM agent_streams a WHERE a.managed_stream_id = s.managed_stream_id
        AND (a.visibility <> 'public' OR a.state <> 'live' OR a.curtain_up <> 0))
    AND (s.media_seen_at IS NOT NULL OR EXISTS (SELECT 1 FROM openre_sessions o
        WHERE o.stream_id = s.id AND o.state = 'live'
          AND o.managed_stream_id IS NOT DISTINCT FROM s.managed_stream_id))`;
const AI_PUBLICATION_JOIN = `FROM streams s JOIN users u ON u.id = s.user_id
    JOIN channels c ON c.user_id = s.user_id`;

async function getCurrentPublishedBroadcast(streamId) {
    return await get(`SELECT s.* ${AI_PUBLICATION_JOIN} WHERE s.id = ? AND ${CURRENT_AI_PUBLICATION}`, [streamId]);
}

async function lockCurrentPublishedBroadcast(streamId, { userId = null, broadcastId = null, startedAt = null } = {}) {
    const expected = broadcastId == null || broadcastId === '' ? streamId : broadcastId;
    if (userId == null || !startedAt || !/^\d+$/.test(String(expected))) return null;
    return await get(`SELECT s.* ${AI_PUBLICATION_JOIN}
        WHERE s.id = ? AND s.user_id = ? AND COALESCE(s.broadcast_id, s.id) = ?::bigint
          AND ov_ts(s.started_at) = ov_ts(?::text) AND ${CURRENT_AI_PUBLICATION}
        FOR SHARE OF s, u, c`, [streamId, userId, expected, startedAt]);
}

// Scene provenance and consent are authoritative at the current stream part, not a cached worker snapshot.
// `unlisted` is the slot's switch (migration 0078) or the session's kept copy (0079): no AI looks at an unlisted stream.
async function getCurrentSceneStream(streamId) {
    return await get(`SELECT s.id, s.user_id, s.is_live, s.ended_at, s.started_at, s.managed_stream_id,
            COALESCE(s.broadcast_id, s.id) AS broadcast_id,
            COALESCE(c.ai_derivation_enabled, 1) AS ai_derivation_enabled,
            COALESCE(c.ai_derivation_generation, 1) AS ai_derivation_generation,
            (s.kept_unlisted OR COALESCE(ms.unlisted, false)) AS unlisted
        FROM streams s LEFT JOIN channels c ON c.user_id = s.user_id
        LEFT JOIN managed_streams ms ON ms.id = s.managed_stream_id
        WHERE s.id = ? AND ${CURRENT_ANNOUNCE}`, [streamId]);
}
/**
 * In one transaction, lock the managed slot before the exact stream and consent, then re-read
 * the current-part predicate. A newer part can otherwise become public while only the old
 * stream row is locked. Unbound streams do not share a slot lock.
 */
async function lockCurrentSceneStream(streamId, { broadcastId = null, startedAt = null, consentGeneration = null, managedStreamId } = {}) {
    const eb = broadcastId == null || String(broadcastId).trim() === '' ? null : broadcastId;
    const es = startedAt == null || String(startedAt).trim() === '' ? null : String(startedAt).trim();
    const ec = consentGeneration == null || String(consentGeneration).trim() === '' ? null : consentGeneration;
    const part = await get('SELECT managed_stream_id FROM streams WHERE id = ?', [streamId]);
    if (!part || (managedStreamId !== undefined && String(part.managed_stream_id) !== String(managedStreamId))) return null;
    // The slot's lock also holds its unlisted switch (migration 0078) until the commit: an unlisted slot gets no scene.
    if (part.managed_stream_id != null && !await get('SELECT id FROM managed_streams WHERE id = ? AND NOT COALESCE(unlisted, false) FOR SHARE', [part.managed_stream_id])) return null;
    const s = await get(`SELECT s.id, s.user_id, s.is_live, s.ended_at, s.started_at, s.managed_stream_id,
            COALESCE(s.broadcast_id, s.id) AS broadcast_id
        FROM streams s
        WHERE s.id = ? AND s.managed_stream_id IS NOT DISTINCT FROM ?::bigint AND ${CURRENT_ANNOUNCE} AND NOT s.kept_unlisted
          AND (?::bigint IS NULL OR COALESCE(s.broadcast_id, s.id) = ?::bigint)
          AND (?::text IS NULL OR ov_ts(s.started_at) = ov_ts(?::text))
        FOR SHARE`, [streamId, part.managed_stream_id, eb, eb, es, es]);
    if (!s) return null;
    const c = await get(`SELECT COALESCE(ai_derivation_enabled, 1) AS ai_derivation_enabled,
            COALESCE(ai_derivation_generation, 1) AS ai_derivation_generation
        FROM channels WHERE user_id = ? FOR SHARE`, [s.user_id]);
    const generation = c ? Number(c.ai_derivation_generation) : 1;
    if (ec != null && generation !== Number(ec)) return null;
    return {
        ...s,
        ai_derivation_enabled: c ? Number(c.ai_derivation_enabled) : 1,
        ai_derivation_generation: generation,
    };
}
async function claimBroadcastAnnounce(streamId, { onlyCurrent = false } = {}) {
    return await get(`UPDATE streams AS s SET broadcast_announced_at = ov_now(),
        broadcast_resume_pending = CASE WHEN s.broadcast_id IS NOT NULL AND s.broadcast_id <> s.id THEN 1 ELSE s.broadcast_resume_pending END
        WHERE s.id = ? AND s.broadcast_announced_at IS NULL${onlyCurrent ? ' AND ' + CURRENT_ANNOUNCE : ''}
        RETURNING s.id`, [streamId]);
}

/** Mark a resumed part's quiet card acknowledged by Chat; clears the durable retry marker. */
async function markBroadcastResumeSent(streamId) {
    return await run(`UPDATE streams SET broadcast_resume_pending = 0, broadcast_resume_sent_at = ov_now(), broadcast_resume_next_at = NULL
        WHERE id = ? AND broadcast_resume_pending = 1`, [streamId]);
}

/** A pending resume card whose predecessor/gap can never be derived is dropped instead of retried forever. */
async function clearBroadcastResumePending(streamId) {
    return await run('UPDATE streams SET broadcast_resume_pending = 0, broadcast_resume_next_at = NULL WHERE id = ? AND broadcast_resume_pending = 1', [streamId]);
}

/** Persist the authoritative idempotency key and frame before the first send; concurrent callers keep the winner's. */
async function saveBroadcastResumeCard(streamId, key, payload) {
    return await run(`UPDATE streams SET broadcast_resume_key = ?, broadcast_resume_payload = ?
        WHERE id = ? AND broadcast_resume_pending = 1 AND broadcast_resume_sent_at IS NULL AND broadcast_resume_payload IS NULL`,
    [key, payload, streamId]);
}

/** A retryable delivery/lookup failure: count it and move next_at into the future so newer cards are served first. */
async function deferBroadcastResumeCard(streamId, attempts, nextAt) {
    return await run(`UPDATE streams SET broadcast_resume_attempts = ?, broadcast_resume_next_at = ?
        WHERE id = ? AND broadcast_resume_pending = 1 AND broadcast_resume_sent_at IS NULL`, [attempts, nextAt, streamId]);
}

/** A terminal Chat refusal: same key/payload can never succeed, so stop retrying and record why it stopped. */
async function refuseBroadcastResumeCard(streamId) {
    return await run(`UPDATE streams SET broadcast_resume_pending = 0, broadcast_resume_refused_at = ov_now(), broadcast_resume_next_at = NULL
        WHERE id = ? AND broadcast_resume_pending = 1 AND broadcast_resume_sent_at IS NULL`, [streamId]);
}

/** A bounded page of owed resumed-part cards, only those due now; least-attempted/newest are not starved. */
async function pendingBroadcastResumeIds(limit = 50, now = new Date().toISOString()) {
    const n = Math.max(1, Math.min(200, Number(limit) || 50));
    const rows = await all(`SELECT id FROM streams
        WHERE broadcast_resume_pending = 1 AND broadcast_resume_sent_at IS NULL
          AND (broadcast_resume_next_at IS NULL OR broadcast_resume_next_at <= ?)
        ORDER BY broadcast_resume_attempts ASC, id ASC LIMIT ?`, [String(now), n]);
    return (rows || []).map((r) => Number(r.id)).filter((id) => Number.isSafeInteger(id) && id > 0);
}

// Milestones describe actual capture, not the site's earlier Go Live notification. A
// native row needs a first payload; a mirror can instead have authenticated source proof.
const milestonePublished = (stream, reservation, mirror) => `(CASE
    WHEN ${reservation}.stream_id IS NOT NULL THEN ${reservation}.published_at IS NOT NULL
    WHEN ${mirror}.session_id IS NOT NULL THEN (${stream}.media_seen_at IS NOT NULL
        OR ${mirror}.state = 'live' OR ${mirror}.confirmed_at IS NOT NULL)
    ELSE ${stream}.media_seen_at IS NOT NULL END)`;
const milestoneMirror = (stream) => `LATERAL (
    SELECT session_id, state, started_at, confirmed_at FROM openre_sessions WHERE stream_id = ${stream}.id
    ORDER BY updated_at DESC, session_id DESC LIMIT 1
)`;
// Preserve issued ancestry unless its stored root is a known, unpublished start. The
// site's earlier notification can otherwise pin a cancelled Go Live as the root forever.
const milestoneRoot = (stream) => `CASE WHEN NOT EXISTS (
    SELECT 1 FROM streams root
    LEFT JOIN stream_openre_reservations rr ON rr.stream_id = root.id
    LEFT JOIN ${milestoneMirror('root')} rm ON true
    WHERE root.id = ${stream}.broadcast_id AND root.id <> ${stream}.id
      AND NOT ${milestonePublished('root', 'rr', 'rm')}
) THEN ${stream}.broadcast_id END`;
const BROADCAST_MAX_HOPS = 64;
// Each hop (regardless of ingest engine) uses the same first-after-stop rule and
// strictly descends the stream ID. A cap isn't evidence of a new broadcast.
// OpenRestream occurrence clocks, not receipt order or RTMP preallocation,
// decide which proved window to join. An unproved overlapping local stop may
// still be its predecessor: never issue an irreversible ID while it is unknown.
const broadcastPath = (followIssuedStart = false, milestones = false) => `WITH RECURSIVE path AS (
    SELECT s.id, s.user_id, s.managed_stream_id, s.created_at, s.started_at, s.ended_at,
           ${milestones ? milestoneRoot('s') : 's.broadcast_id'} AS broadcast_id, m.started_at AS openre_started_at,
           m.session_id IS NOT NULL AS openre_bound, r.published_at,
           ${hasOpenreHistory('s.managed_stream_id')} AS openre_history,
           NULL::text COLLATE "C" AS openre_session_id, NULL::text COLLATE "C" AS openre_state, NULL::bigint AS openre_revision, 0 AS depth
      FROM streams s
      LEFT JOIN LATERAL (
        SELECT session_id, started_at FROM openre_sessions WHERE stream_id = s.id ORDER BY updated_at DESC, session_id DESC LIMIT 1
      ) m ON true
      LEFT JOIN stream_openre_reservations r ON r.stream_id = s.id
     WHERE s.id = ?
    UNION ALL
    SELECT prior.*, c.depth + 1
      FROM path c
      CROSS JOIN LATERAL (
        SELECT p.id, p.user_id, p.managed_stream_id, p.created_at, p.started_at, edge.ended_at,
               ${milestones ? milestoneRoot('p') : 'p.broadcast_id'} AS broadcast_id, o.started_at AS openre_started_at, o.session_id IS NOT NULL AS openre_bound, r.published_at, c.openre_history, o.session_id AS openre_session_id,
               o.state AS openre_state, o.revision AS openre_revision
          FROM streams p
          LEFT JOIN LATERAL (
            SELECT session_id, state, revision, started_at, ended_at, confirmed_at FROM openre_sessions WHERE stream_id = p.id
            ORDER BY updated_at DESC, session_id DESC LIMIT 1
          ) o ON true
          LEFT JOIN stream_openre_reservations r ON r.stream_id = p.id
          CROSS JOIN LATERAL (
            SELECT CASE WHEN o.state IN ('ended', 'failed') THEN COALESCE(o.ended_at, p.ended_at) ELSE p.ended_at END AS ended_at,
                   CASE WHEN o.session_id IS NOT NULL OR c.openre_started_at IS NOT NULL
                        THEN COALESCE(c.openre_started_at, c.published_at, c.started_at, c.created_at)
                        ELSE COALESCE(c.published_at, c.created_at) END AS successor_start,
                   o.session_id IS NOT NULL AND o.state NOT IN ('ended', 'failed') AS awaiting,
                   COALESCE(o.started_at, r.published_at, p.started_at, p.created_at) AS predecessor_start
          ) edge
          CROSS JOIN LATERAL (
            -- A native successor persists its start at whole-second resolution.
            -- Match at that same precision only when an authoritative successor
            -- clock is unavailable; two mirrored clocks retain milliseconds.
            SELECT CASE WHEN o.session_id IS NOT NULL AND c.openre_started_at IS NULL
                        THEN date_trunc('second', ov_ts(edge.ended_at)) ELSE ov_ts(edge.ended_at) END AS ended_at,
                   CASE WHEN o.session_id IS NOT NULL AND c.openre_started_at IS NULL
                        THEN date_trunc('second', ov_ts(edge.predecessor_start)) ELSE ov_ts(edge.predecessor_start) END AS predecessor_start,
                   ov_ts(edge.successor_start) AS successor_start
          ) clock
          WHERE p.user_id = c.user_id AND p.id < c.id AND p.ended_at IS NOT NULL
            AND (clock.ended_at <= clock.successor_start
                 OR (edge.awaiting AND clock.predecessor_start <= clock.successor_start))
            AND clock.ended_at > clock.successor_start - INTERVAL '30 minutes'
            AND (p.end_reason NOT IN ('streamer', 'staff') OR (p.end_reason IS NULL AND o.session_id IS NOT NULL))
            AND COALESCE(p.deliberate_end, 0) <> 1
            AND p.managed_stream_id IS NOT DISTINCT FROM c.managed_stream_id
            -- Even after the slot rolls back, a reserved row without publication cannot be a root.
            AND ${milestones ? milestonePublished('p', 'r', 'o') : `((NOT c.openre_bound AND NOT c.openre_history AND r.stream_id IS NULL)
                 OR p.media_seen_at IS NOT NULL OR o.session_id IS NOT NULL)`}
            AND NOT EXISTS (
                SELECT 1 FROM streams b
                LEFT JOIN LATERAL (
                    SELECT session_id, state, started_at, confirmed_at FROM openre_sessions WHERE stream_id = b.id
                    ORDER BY updated_at DESC, session_id DESC LIMIT 1
                ) m ON true
                LEFT JOIN stream_openre_reservations mid_r ON mid_r.stream_id = b.id
                CROSS JOIN LATERAL (
                    SELECT CASE WHEN m.session_id IS NOT NULL OR o.session_id IS NOT NULL OR c.openre_started_at IS NOT NULL
                                THEN COALESCE(m.started_at, mid_r.published_at, b.started_at, b.created_at)
                                ELSE COALESCE(mid_r.published_at, b.created_at) END AS started_at
                ) mid
                WHERE b.user_id = p.user_id AND b.id > p.id AND b.id < c.id
                  AND b.managed_stream_id IS NOT DISTINCT FROM p.managed_stream_id
                  -- A historically reserved row is not a publication even across rollback.
                  -- Keep native-only fencing for rows not reserved for OpenRestream.
                  AND ${milestones ? milestonePublished('b', 'mid_r', 'm') : `((NOT c.openre_bound AND NOT c.openre_history AND o.session_id IS NULL AND mid_r.stream_id IS NULL)
                       OR b.media_seen_at IS NOT NULL OR m.session_id IS NOT NULL)`}
                  AND ov_ts(mid.started_at) >= (CASE WHEN edge.awaiting THEN clock.predecessor_start ELSE clock.ended_at END)
                  AND ov_ts(mid.started_at) <= clock.successor_start)
          -- Source ISO and native SQL text sort differently within a UTC day.
          -- Compare parsed instants, but return the original proof timestamp.
          ORDER BY ov_ts(edge.ended_at) DESC, p.id DESC LIMIT 1
      ) prior
      WHERE c.depth < ${BROADCAST_MAX_HOPS} AND (${followIssuedStart ? 'c.depth = 0 OR ' : ''}c.broadcast_id IS NULL)
        AND (c.openre_session_id IS NULL OR c.openre_state IN ('ended', 'failed'))
), oldest AS (SELECT * FROM path ORDER BY depth DESC LIMIT 1)`;

// Private, read-only input for viewer milestones. A Go Live reservation also looks live in the
// list and detail readers, so only this projection joins publication and source occurrence time.
// Derive identity from the same ancestry as announcements without claiming or writing that identity.
async function getViewerMilestoneStream(streamId) {
    return await get(`${broadcastPath(false, true)}
        SELECT s.id, s.title, s.user_id, s.managed_stream_id, s.is_live, s.started_at, s.created_at, s.ended_at,
               COALESCE(c.broadcast_id, CASE
                   WHEN (oldest.openre_session_id IS NULL OR oldest.openre_state IN ('ended', 'failed'))
                        AND (oldest.depth < ${BROADCAST_MAX_HOPS} OR oldest.broadcast_id IS NOT NULL)
                   THEN COALESCE(oldest.broadcast_id, oldest.id) END) AS broadcast_id,
               CASE WHEN m.session_id IS NOT NULL THEN COALESCE(m.started_at, r.published_at, s.started_at)
                    ELSE s.media_seen_at END AS capture_started_at,
               ${milestonePublished('s', 'r', 'm')} AS published,
               (s.is_live = 1 AND s.ended_at IS NULL AND ${milestonePublished('s', 'r', 'm')}
                AND (s.managed_stream_id IS NULL OR NOT EXISTS (
                    SELECT 1 FROM streams newer
                    LEFT JOIN stream_openre_reservations nr ON nr.stream_id = newer.id
                    LEFT JOIN ${milestoneMirror('newer')} nm ON true
                    WHERE newer.user_id = s.user_id AND newer.managed_stream_id = s.managed_stream_id
                      AND newer.id > s.id AND ${milestonePublished('newer', 'nr', 'nm')}
               ))) AS current_capture
          FROM path c JOIN streams s ON s.id = c.id CROSS JOIN oldest
          LEFT JOIN stream_openre_reservations r ON r.stream_id = s.id
          LEFT JOIN ${milestoneMirror('s')} m ON true
         WHERE c.depth = 0`, [streamId]);
}

async function streamBroadcastProof(streamId) {
    // For a blocked chain, verify its upstream-most unresolved session, not just the immediate prior part.
    return await get(`${broadcastPath()}
        SELECT id, openre_session_id, openre_state, openre_revision,
               openre_session_id IS NOT NULL AND openre_state NOT IN ('ended', 'failed') AS awaiting,
               depth = ${BROADCAST_MAX_HOPS} AND broadcast_id IS NULL AS capped
          FROM oldest`, [streamId]);
}

async function verifiedBroadcastTiming(streamId, broadcastId) {
    // Use the same proven immediate edge for the gap and id, but never rewrite
    // a stored card or substitute a different ancestry after the id was issued.
    return await get(`${broadcastPath(true)}
        SELECT p.id, p.ended_at, COALESCE(c.openre_started_at, c.published_at, c.started_at, c.created_at) AS resumed_at
          FROM path p CROSS JOIN path c CROSS JOIN oldest
         WHERE p.depth = 1 AND c.depth = 0
           AND COALESCE(oldest.broadcast_id, oldest.id) = ?
           AND (oldest.openre_session_id IS NULL OR oldest.openre_state IN ('ended', 'failed'))
           AND (oldest.depth < ${BROADCAST_MAX_HOPS} OR oldest.broadcast_id IS NOT NULL)`,
    [streamId, broadcastId]);
}

async function resolveStreamBroadcastId(stream, { onlyCurrent = false, persist = true } = {}) {
    const id = Number(stream.id), userId = Number(stream.user_id);
    if (!Number.isFinite(id) || !Number.isFinite(userId)) return null;
    // Already issued IDs are immutable. New IDs come from the oldest known root
    // in the same statement that writes them; a middle part may itself have
    // ended while waiting for proof and does not establish a fresh broadcast.
    if (stream.broadcast_id != null && Number.isFinite(Number(stream.broadcast_id))) return Number(stream.broadcast_id);
    if (!persist) {
        // Read-only resolution (attaching the remembered device to a stream view): never mint an identity for a
        // reserved or unpublished row; a persisted broadcast_id is issued only by the announce/claim path.
        const found = await get(`${broadcastPath()}
            SELECT COALESCE(oldest.broadcast_id, oldest.id) AS broadcast_id
              FROM oldest
             WHERE (oldest.openre_session_id IS NULL OR oldest.openre_state IN ('ended', 'failed'))
               AND (oldest.depth < ${BROADCAST_MAX_HOPS} OR oldest.broadcast_id IS NOT NULL)`, [id]);
        return found?.broadcast_id == null ? null : Number(found.broadcast_id);
    }
    const current = onlyCurrent ? ' AND ' + CURRENT_ANNOUNCE : '';
    const written = await get(`${broadcastPath()}
        UPDATE streams AS s SET broadcast_id = COALESCE(oldest.broadcast_id, oldest.id)
          FROM oldest WHERE s.id = ? AND s.broadcast_id IS NULL${current}
            AND (oldest.openre_session_id IS NULL OR oldest.openre_state IN ('ended', 'failed'))
            AND (oldest.depth < ${BROADCAST_MAX_HOPS} OR oldest.broadcast_id IS NOT NULL)
          RETURNING s.broadcast_id`, [id, id]);
    if (written?.broadcast_id != null) return Number(written.broadcast_id);
    const stored = await get(`SELECT s.broadcast_id FROM streams s WHERE s.id = ?${current}`, [id]);
    return stored?.broadcast_id == null ? null : Number(stored.broadcast_id);
}

// The merge dry run (scripts/broadcast-merge-dryrun.js, R1220-0803-3) reads, never writes. It checks
// each part against the same proof resolveStreamBroadcastId issues from: native and OpenRestream
// clocks, end markers, intervening parts and unresolved sessions, followed from this part even when
// its ID was already issued, so a stored join is verified rather than trusted. The root is what the
// walk proves: the first issued ancestor's ID, else the oldest proved part; a part with no proved
// predecessor is its own root whatever it stores.
const MERGE_DRYRUN_COLS = 's.id, s.user_id, s.managed_stream_id, s.broadcast_id, s.started_at, s.ended_at, s.created_at, s.end_reason, s.deliberate_end';
async function previewBroadcastProof(streamId) {
    const rows = await all(`${broadcastPath(true)}
        SELECT p.id, p.depth, p.openre_bound,
               CASE WHEN oldest.depth = 0 THEN oldest.id ELSE COALESCE(oldest.broadcast_id, oldest.id) END AS root_id,
               oldest.openre_session_id IS NOT NULL AND oldest.openre_state NOT IN ('ended', 'failed') AS awaiting,
               oldest.depth = ${BROADCAST_MAX_HOPS} AND oldest.broadcast_id IS NULL AS capped
          FROM path p CROSS JOIN oldest ORDER BY p.depth`, [streamId]);
    if (!rows.length) return null;
    const last = rows[rows.length - 1];
    return {
        id: Number(rows[0].id),
        predecessorId: rows.length > 1 ? Number(rows[1].id) : null,
        rootId: Number(last.root_id),
        path: rows.map((r) => Number(r.id)),
        awaiting: Boolean(last.awaiting),
        capped: Boolean(last.capped),
        // A mirrored edge can be proved even when this report does not carry both occurrence endpoints.
        timingBasis: rows[0].openre_bound === false ? 'stream-row' : 'unavailable',
    };
}
/**
 * Parts in the window, compared as UTC instants (timestamps are text in two shapes, and naive text
 * sorts before ISO within a day): anything created, started or ended since the cutoff, anything still
 * open however old, and anything whose OpenRestream session started, ended or is still unresolved since.
 */
async function broadcastMergeWindowRows(since) {
    return await all(`SELECT ${MERGE_DRYRUN_COLS} FROM streams s
        WHERE s.ended_at IS NULL OR ov_ts(s.created_at) >= ov_ts(?) OR ov_ts(s.started_at) >= ov_ts(?) OR ov_ts(s.ended_at) >= ov_ts(?)
           OR EXISTS (SELECT 1 FROM openre_sessions o WHERE o.stream_id = s.id
                AND (o.state NOT IN ('ended', 'failed') OR ov_ts(o.started_at) >= ov_ts(?) OR ov_ts(o.ended_at) >= ov_ts(?)))
        ORDER BY s.id`, [since, since, since, since, since]);
}
async function broadcastMergeRowsByIds(ids) {
    const want = [...new Set((ids || []).map(Number).filter((n) => Number.isSafeInteger(n) && n > 0))];
    let out = [];
    for (let i = 0; i < want.length; i += 500) {
        const chunk = want.slice(i, i + 500);
        out = out.concat(await all(`SELECT ${MERGE_DRYRUN_COLS} FROM streams s WHERE s.id IN (${chunk.map(() => '?').join(',')}) ORDER BY s.id`, chunk));
    }
    return out;
}
/** The parts the proof fences on: same person and slot, strictly between two linked or proved parts. */
async function broadcastMergeRowsBetween(userId, managedStreamId, afterId, beforeId) {
    return await all(`SELECT ${MERGE_DRYRUN_COLS} FROM streams s
        WHERE s.user_id = ? AND s.managed_stream_id IS NOT DISTINCT FROM ?::bigint AND s.id > ? AND s.id < ? ORDER BY s.id`,
    [userId, managedStreamId, afterId, beforeId]);
}

/**
 * Retire older duplicates only if the keeper is still this slot's active part.
 * A delayed publisher must never end the successor that overtook it.
 * Returns the list of ended stream ids.
 */
async function endOtherLiveStreamsForSlot(managedStreamId, keepStreamId) {
    if (!managedStreamId || !keepStreamId) return [];
    const keeper = await get('SELECT user_id FROM streams WHERE id = ? AND managed_stream_id = ?', [keepStreamId, managedStreamId]);
    if (!keeper) return [];
    return (await withActiveBroadcastPart(keepStreamId, keeper.user_id, async () => {
        const rows = await all(`SELECT older.id FROM streams older
            JOIN streams keep ON keep.id = ? AND keep.managed_stream_id = older.managed_stream_id
            WHERE older.user_id = ? AND older.managed_stream_id = ? AND older.is_live = 1 AND older.id < keep.id`,
        [keepStreamId, keeper.user_id, managedStreamId]);
        for (const r of rows) await endStream(r.id);
        return rows.map(r => r.id);
    }, { ingest: true })) || [];
}

// ── AI analysis helpers ──────────────────────────────────────
const STREAM_MEMORY_LIVE_MAX_AGE_MS = 5 * 60 * 1000;
const STREAM_MEMORY_LIVE_FUTURE_SKEW_MS = 60 * 1000;
function _memoryCapturedAt(value) {
    if (value === undefined || value === null) return null;
    if (value instanceof Date) return Number.isFinite(value.getTime()) ? value.toISOString() : null;
    if (typeof value === 'number' && Number.isFinite(value)) return new Date(value).toISOString();
    if (typeof value === 'string' && value.trim()) return value.trim();
    return null;
}
async function addStreamMemory({ stream_id, user_id = null, offset_seconds = 0, description, tags = null, thumbnail_url = null, transcript_json = null, source = null, live = undefined, captured_at, capturedAt, sceneTags = null, broadcastId = null, startedAt = null, consentGeneration = null, managedStreamId, commitGuard = null, requirePublication = false }) {
    // OR IGNORE against idx_stream_memories_moment_unique: re-analysing a stream must not
    // store a second description of a moment already captured.
    let memorySource = source;
    if (memorySource == null && (live === true || live === 1)) memorySource = 'live';
    if (memorySource != null) {
        memorySource = typeof memorySource === 'string' ? memorySource.trim().toLowerCase().slice(0, 40) : null;
        if (!memorySource) memorySource = null;
    }
    const hasCaptured = captured_at !== undefined || capturedAt !== undefined;
    const rawCaptured = captured_at !== undefined ? captured_at : capturedAt;
    const capturedValue = _memoryCapturedAt(rawCaptured);
    const tagsValue = tags ? (typeof tags === 'string' ? tags : JSON.stringify(tags)) : null;
    const transcriptValue = (transcript_json && typeof transcript_json !== 'string')
        ? JSON.stringify(transcript_json) : (transcript_json || null);
    const offsetValue = Math.max(0, Math.round(offset_seconds || 0));
    const expectBroadcast = broadcastId == null || String(broadcastId).trim() === '' ? null : broadcastId;
    const expectStart = startedAt == null || String(startedAt).trim() === '' ? null : String(startedAt).trim();
    const expectConsent = consentGeneration == null || String(consentGeneration).trim() === ''
        ? null : consentGeneration;
    const isLiveSource = memorySource === 'live';
    // A live capture, and a cached capture guarded by the active scene part, commits only while that
    // exact part (broadcast + start), observation clock, and consent generation still match. A
    // stopped, replaced or superseded capture inserts zero rows instead of writing an unverified
    // memory or feeding downstream work.
    const guarded = isLiveSource || (memorySource === 'cached'
        && (expectBroadcast != null || expectStart != null || expectConsent != null || managedStreamId !== undefined));
    if (guarded) {
        const verifiedTags = isLiveSource && Array.isArray(sceneTags)
            && sceneTags.every(tag => typeof tag === 'string' && tag.trim())
            ? JSON.stringify(sceneTags) : null;
        const insertSql = `INSERT INTO stream_memories (stream_id, user_id, offset_seconds, description, tags, thumbnail_url,
                    transcript_json, source, captured_at, scene_tags, scene_broadcast_id)
            SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?,
                    CASE WHEN ?::boolean AND COALESCE(c.ai_derivation_enabled, 1) = 1 THEN ?::text ELSE NULL END,
                    CASE WHEN ?::boolean THEN COALESCE(s.broadcast_id, s.id) ELSE NULL END
                FROM streams s
                LEFT JOIN channels c ON c.user_id = s.user_id
                WHERE s.id = ? AND ${CURRENT_ANNOUNCE}
                    AND (?::bigint IS NULL OR COALESCE(s.broadcast_id, s.id) = ?::bigint)
                    AND (?::text IS NULL OR ov_ts(s.started_at) = ov_ts(?::text))
                    AND (?::bigint IS NULL OR COALESCE(c.ai_derivation_generation, 1) = ?::bigint)
                    AND (?::boolean IS NOT TRUE OR ?::text IS NULL OR ov_ts(s.started_at) <= ov_ts(?::text))
                ON CONFLICT DO NOTHING RETURNING id`;
        const insertParams = [
            stream_id, user_id, offsetValue, description || '', tagsValue, thumbnail_url, transcriptValue,
            memorySource, capturedValue, isLiveSource, verifiedTags, isLiveSource, stream_id,
            expectBroadcast, expectBroadcast, expectStart, expectStart, expectConsent, expectConsent,
            isLiveSource, capturedValue, capturedValue,
        ];
        const none = { changes: 0, rows: [], lastInsertRowid: null };
        const stale = new Error('stale stream memory');
        // A requester's guard (commitGuard) that refuses or throws writes nothing; asked again after the INSERT, a
        // refusal then rolls the row back with the transaction.
        const guardOk = async () => {
            if (commitGuard == null) return true;
            if (typeof commitGuard !== 'function') return false;
            try { return (await commitGuard()) === true; } catch { return false; }
        };
        try {
            return await tx(async () => {
                // Slot -> part -> consent, before the INSERT takes a foreign-key lock on the
                // stream. Otherwise a mirror holding the slot and ending this part can deadlock.
                const locked = await lockCurrentSceneStream(stream_id, {
                    broadcastId: expectBroadcast, startedAt: expectStart, consentGeneration: expectConsent, managedStreamId,
                });
                if (!locked) return none;
                // An AI publication (requirePublication): the same part must still be a published, consenting,
                // listed broadcast of an unbanned owner, with no agent curtain up (lockCurrentPublishedBroadcast).
                if (requirePublication && !await lockCurrentPublishedBroadcast(stream_id, {
                    userId: user_id, broadcastId: locked.broadcast_id, startedAt: locked.started_at,
                })) return none;
                if (!await guardOk()) return none;
                const out = await run(insertSql, insertParams);
                if (out && out.changes && !await guardOk()) throw stale;
                return out;
            });
        } catch (err) {
            if (err === stale) return none;
            throw err;
        }
    }
    const params = [stream_id, user_id, offsetValue, description || '', tagsValue, thumbnail_url, transcriptValue, memorySource];
    if (hasCaptured) params.push(capturedValue);
    return await run(`INSERT INTO stream_memories (stream_id, user_id, offset_seconds, description, tags, thumbnail_url, transcript_json, source, captured_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ${hasCaptured ? '?' : 'ov_now()'}) ON CONFLICT DO NOTHING RETURNING id`, params);
}
async function canReadStreamMemoryFrame(streamId, url) {
    return !!await get(`SELECT 1 FROM stream_memories sm
        JOIN streams s ON s.id = sm.stream_id AND (sm.user_id IS NULL OR s.user_id = sm.user_id)
        JOIN users u ON u.id = s.user_id
        JOIN channels c ON c.user_id = s.user_id
        LEFT JOIN managed_streams m ON m.id = s.managed_stream_id
        WHERE sm.stream_id = ? AND sm.thumbnail_url = ?
          AND u.is_banned = 0 AND u.deleted_at IS NULL AND c.ai_derivation_enabled = 1
          AND (s.managed_stream_id IS NULL OR (m.user_id = s.user_id AND (m.kind = 'normal'
              OR EXISTS (SELECT 1 FROM agent_streams a WHERE a.managed_stream_id = m.id
                  AND a.visibility = 'public' AND a.state = 'live' AND a.curtain_up = 0))))
          AND NOT EXISTS (SELECT 1 FROM agent_streams a WHERE a.managed_stream_id = s.managed_stream_id
              AND (a.visibility <> 'public' OR a.state <> 'live' OR a.curtain_up <> 0))
        LIMIT 1`, [streamId, url]);
}
async function setStreamMemoryThumbnail(memoryId, thumbnailUrl, { streamId = null } = {}) {
    if (streamId != null) {
        return await run('UPDATE stream_memories SET thumbnail_url = ? WHERE id = ? AND stream_id = ?', [thumbnailUrl || null, memoryId, streamId]);
    }
    return await run('UPDATE stream_memories SET thumbnail_url = ? WHERE id = ?', [thumbnailUrl || null, memoryId]);
}
async function getStreamMemories(streamId) {
    return await all('SELECT * FROM stream_memories WHERE stream_id = ? ORDER BY offset_seconds ASC', [streamId]);
}
async function getLatestStreamMemory(streamId) {
    return await get('SELECT * FROM stream_memories WHERE stream_id = ? ORDER BY offset_seconds DESC LIMIT 1', [streamId]);
}
/**
 * Latest verified scene in the current live part. Match the observation's broadcast and capture
 * time rather than its commit/offset. The general latest-by-offset reader above is unchanged.
 */
async function getLatestLiveStreamMemory(streamId, { maxAgeMs = STREAM_MEMORY_LIVE_MAX_AGE_MS, nowMs = Date.now(), maxFutureMs = STREAM_MEMORY_LIVE_FUTURE_SKEW_MS } = {}) {
    let now = Number(nowMs);
    if (!Number.isFinite(now)) now = Date.now();
    let age = Number(maxAgeMs);
    if (!Number.isFinite(age) || age < 0) age = STREAM_MEMORY_LIVE_MAX_AGE_MS;
    let future = Number(maxFutureMs);
    if (!Number.isFinite(future) || future < 0) future = STREAM_MEMORY_LIVE_FUTURE_SKEW_MS;
    const from = new Date(now - age).toISOString();
    const to = new Date(now + future).toISOString();
    return await get(`SELECT m.* FROM stream_memories m JOIN streams s ON s.id = m.stream_id
        LEFT JOIN channels c ON c.user_id = s.user_id
        WHERE m.stream_id = ? AND m.source = 'live' AND m.scene_tags IS NOT NULL
          AND ${CURRENT_ANNOUNCE} AND COALESCE(c.ai_derivation_enabled, 1) = 1
          AND m.scene_broadcast_id = COALESCE(s.broadcast_id, s.id)
          AND ov_ts(m.captured_at) >= ov_ts(s.started_at)
          AND ov_ts(m.captured_at) >= ov_ts(?::text)
          AND ov_ts(m.captured_at) <= ov_ts(?::text)
        ORDER BY ov_ts(m.captured_at) DESC, m.id DESC LIMIT 1`, [streamId, from, to]);
}
// AI text shown publicly is one paragraph of prose: a model that answered with a
// list, headings or bold labels ("- Streamer handle: x (@x).") has its headings
// left out and its list markers, bold and labels dropped before the lines are joined.
const _PROSE_LABEL = /^(?:streamer(?: handle)?|handle|(?:profile )?overview|summary|profile|content(?: niche)?|niche|tone(?:\/vibe)?|vibe|(?:recurring )?themes|activities|moderation(?: notes)?|notes?|bio|category)\s*:\s*/i;
function _plainProse(text) {
    const raw = String(text || '');
    if (!/^\s*(?:#{1,6}\s|[-*•]\s|\d+[.)]\s|>)|\*\*|__/m.test(raw) && !_PROSE_LABEL.test(raw.trim())) return raw;
    return raw.split(/\r?\n/)
        .filter((l) => !/^\s*#{1,6}\s/.test(l))
        .map((l) => l.replace(/^\s*(?:[-*•]\s+|\d+[.)]\s+|>\s*)/, '').replace(/\*\*|__/g, '').trim().replace(_PROSE_LABEL, '').trim())
        .filter(Boolean)
        .map((l) => (/[.!?…"')\]]$/.test(l) ? l : `${l}.`))
        .join(' ');
}
// AI text may describe people (the owner, 2026-10-31, lifting the old no-looks rule): it is stored as the model wrote
// it. What a scene shows is still checked before anything is published (server/ai/explicit.js).
/**
 * A stream memory as the public sees it (home "Right now", a VOD's AI timeline, a streamer's AI profile): the
 * observation only. The " — heard: "…"" clause is raw speech-to-text kept for the AI's own context (often another
 * language, misheard, 500 characters); shown, it read as a wall of garbled text (2026-10-17, a Greek stream on the
 * home page).
 */
function _publicMemoryText(text) {
    const t = String(text || '').replace(/\s+—\s+heard:[\s\S]*$/, '').trim();
    return t;
}
// Derive a concise short overview from a long one — the lead sentence(s), capped
// ~150 chars at a sentence/word boundary. Deterministic + free (no AI call), so it
// can be cached at write time and shown on listing cards.
function _shortOverview(text) {
    const t = _plainProse(text).replace(/\s+/g, ' ').trim();
    // ' ' is the "tried, nothing to say" sentinel the AI jobs store to mark a row done.
    // It must round-trip as a non-empty value — the backfill queues treat NULL/'' as
    // still-pending, so collapsing the sentinel to null meant unprocessable VODs were
    // retried forever. The frontend trims before rendering, so ' ' never displays.
    if (!t) return String(text || '').length ? ' ' : null;
    if (t.length <= 150) return t;
    const m = t.match(/^.*?[.!?](\s|$)/);
    let s = m ? m[0].trim() : '';
    if (s && s.length <= 175) {
        if (s.length < 85) {
            const rest = t.slice(s.length).match(/^\s*.*?[.!?](\s|$)/);
            if (rest && (s.length + rest[0].length) <= 175) s = (s + ' ' + rest[0].trim()).trim();
        }
        return s;
    }
    const cut = t.slice(0, 150);
    const sp = cut.lastIndexOf(' ');
    return (sp > 40 ? cut.slice(0, sp) : cut).trim() + '…';
}
/** A streamer's card line in the one channel shape (server/ai/channel-line.js); the name comes off via their row. */
async function _shapedChannelLine(userId, overview, line = null) {
    let username = null, displayName = null;
    try {
        const u = await get('SELECT username, display_name FROM users WHERE id = ?', [userId]);
        if (u) { username = u.username; displayName = u.display_name; }
    } catch { /* without the name the line still shapes, minus the name strip */ }
    try {
        return require('../ai/channel-line').cardLine({ username, displayName, overview: _plainProse(overview || ''), line });
    } catch {
        return _shortOverview(overview);
    }
}
async function updateStreamAiOverview(streamId, text) {
    return await run('UPDATE streams SET ai_overview = ?, ai_overview_short = ? WHERE id = ?', [text || null, _shortOverview(text), streamId]);
}
/** AI-inferred category/tags for a stream; the channel inherits the latest inferred category. */
async function setStreamAiCategory(streamId, category, tags) {
    const cat = category ? String(category).toLowerCase().slice(0, 40) : null;
    const r = await run('UPDATE streams SET ai_category = ?, ai_tags = ? WHERE id = ?', [cat, Array.isArray(tags) && tags.length ? JSON.stringify(tags.slice(0, 8)) : null, streamId]);
    if (cat) { const s = await get('SELECT user_id FROM streams WHERE id = ?', [streamId]); if (s) await run('UPDATE channels SET ai_category = ? WHERE user_id = ?', [cat, s.user_id]); }
    return r;
}
/** What to call a stream's category: the streamer's pick, else the AI's read of the stream. */
function effectiveCategory(row) { return categoryRule.shownCategory(row).category; }
// AI overview/transcript state lives in vod_ai_state / clip_ai_state (Live-owned,
// keyed by the Media vod/clip id) — the moved vods/clips tables are never written.
async function _ensureVodAiState(vodId) {
    await run('INSERT INTO vod_ai_state (vod_id) VALUES (?) ON CONFLICT DO NOTHING', [vodId]);
}
async function _ensureClipAiState(clipId) {
    await run('INSERT INTO clip_ai_state (clip_id) VALUES (?) ON CONFLICT DO NOTHING', [clipId]);
}

// ── Clip chat-announce scheduling (clip_ai_state) ────────────
async function scheduleClipNotifyState(clipId, graceSeconds = 60) {
    await _ensureClipAiState(clipId);
    return await run(`UPDATE clip_ai_state SET clip_notify_at = datetime('now', ?) WHERE clip_id = ? AND COALESCE(clip_notified,0) = 0`,
        [`+${Math.max(0, Math.round(graceSeconds))} seconds`, clipId]);
}
async function bumpClipNotifyNowState(clipId) {
    await _ensureClipAiState(clipId);
    return await run('UPDATE clip_ai_state SET clip_notify_at = ov_now() WHERE clip_id = ? AND COALESCE(clip_notified,0) = 0', [clipId]);
}
async function markClipNotifiedState(clipId) {
    await _ensureClipAiState(clipId);
    return await run('UPDATE clip_ai_state SET clip_notified = 1, clip_notify_at = NULL WHERE clip_id = ?', [clipId]);
}
// The latest due first: a clip that keeps waiting (its stream's read fails, its cut is not in yet) is not moved on, so
// its time stays old, and twenty of those never keep a clip that just came due from being said.
async function getDueClipNotifies(limit = 20) {
    return await all(`SELECT clip_id FROM clip_ai_state
        WHERE COALESCE(clip_notified,0) = 0 AND clip_notify_at IS NOT NULL AND clip_notify_at <= ov_now()
        ORDER BY clip_notify_at DESC, clip_id DESC LIMIT ?`, [limit]);
}

async function getVodAiState(vodId) {
    return await get('SELECT * FROM vod_ai_state WHERE vod_id = ?', [vodId]);
}
async function getClipAiState(clipId) {
    return await get('SELECT * FROM clip_ai_state WHERE clip_id = ?', [clipId]);
}
/** A clip's window of its source as clip_ai_state.ai_window keeps it: '<start>-<end>' seconds to a tenth, or null. */
function clipAiWindow(clip) {
    const start = Number(clip && clip.start_time), end = Number(clip && clip.end_time);
    return clip && clip.start_time != null && clip.end_time != null && Number.isFinite(start) && Number.isFinite(end) && end > start
        ? `${start.toFixed(1)}-${end.toFixed(1)}` : null;
}
/**
 * Record the window a clip's AI state describes (migration 0012). A clip trimmed in place keeps its id with another
 * window: when `window` differs from the recorded one, its overview and transcript describe footage it no longer has,
 * so they are cleared and transcript_attempts moves on (media.analyze's idempotency key names it, so the next analysis
 * is a new run, not a replay of the old one). A held summary review (migration 0088) goes too: it judged the old cut, and
 * a refusal of the new one is a review of its own. A row with no window yet just records it. `seedOnly` records it only
 * where none is recorded (the clip editor, before a trim, so a clip older than the column is compared too).
 * → true when the window changed and the state was cleared.
 */
async function setClipAiWindow(clipId, window, { seedOnly = false } = {}) {
    if (!window) return false;
    await _ensureClipAiState(clipId);
    if (!seedOnly) {
        const r = await run(`UPDATE clip_ai_state SET ai_overview = NULL, ai_overview_short = NULL, ai_transcript_json = NULL,
            transcript_partial_json = NULL, transcript_progress_sec = 0, transcript_attempts = COALESCE(transcript_attempts, 0) + 1,
            transcript_error = NULL, transcript_next_at = NULL, ai_window = ?,
            ai_overview_review = NULL, ai_overview_review_rule = NULL, ai_overview_review_user = NULL
            WHERE clip_id = ? AND ai_window IS NOT NULL AND ai_window <> ?`, [window, clipId, window]);
        if (r && r.changes) return true;
    }
    await run('UPDATE clip_ai_state SET ai_window = ? WHERE clip_id = ? AND ai_window IS NULL', [window, clipId]);
    return false;
}
/** A VOD or clip OpenVibe.Media deleted: Live's own rows about it go (server/media-proxy/purge.js). */
async function forgetMediaItem(kind, id) {
    return await getDb().tx(async () => {
        const ai = kind === 'clip'
            ? await run('DELETE FROM clip_ai_state WHERE clip_id = ?', [id])
            : await run('DELETE FROM vod_ai_state WHERE vod_id = ?', [id]);
        const views = await run('DELETE FROM content_views WHERE content_type = ? AND content_id = ?', [kind === 'clip' ? 'clip' : 'vod', id]);
        return { ai: ai.changes, views: views.changes };
    });
}
async function setVodAiOverview(vodId, text) {
    await _ensureVodAiState(vodId);
    // Store the FULL overview alongside the derived short — the card expander swaps
    // the short teaser for this full text, so losing it makes expansion pointless.
    const full = (text || '').trim() || null;
    // A summary held for moderator review (migration 0088) gets no AI overview from any path until staff decide.
    return await run(`UPDATE vod_ai_state SET ai_overview = CASE WHEN ai_overview_review IS NULL THEN ? ELSE ai_overview END,
        ai_overview_short = CASE WHEN ai_overview_review IS NULL THEN ? ELSE ai_overview_short END WHERE vod_id = ?`, [full, _shortOverview(text), vodId]);
}
async function setClipAiOverview(clipId, { overview = null, transcript = null, segments = null }) {
    void transcript; // full transcript text lives in the segments JSON now
    await _ensureClipAiState(clipId);
    const full = (overview || '').trim() || null;
    // Only an actual transcript replacement clears generation provenance (in
    // the same statement): an overview-only update leaves the stored transcript
    // -- and its valid retry proof -- untouched.
    const clearProof = Array.isArray(segments) ? ', ai_transcript_generation = NULL, ai_proof_attempt = NULL, ai_proof_plan = NULL, ai_proof_stamp = NULL, ai_proof_object_id = NULL, ai_analyzed_sha256 = NULL' : '';
    // A summary held for moderator review (migration 0088) gets no AI overview from any path; its transcript still lands.
    return await run(`UPDATE clip_ai_state SET ai_overview = CASE WHEN ai_overview_review IS NULL THEN ? ELSE ai_overview END,
        ai_overview_short = CASE WHEN ai_overview_review IS NULL THEN ? ELSE ai_overview_short END,
        ai_transcript_json = COALESCE(?, ai_transcript_json)${clearProof} WHERE clip_id = ?`,
        [full, _shortOverview(overview), _segJson(segments), clipId]);
}
function _segJson(segments) {
    if (!Array.isArray(segments)) return null;   // null = never attempted
    try { return JSON.stringify(segments.slice(0, 2000)); } catch { return null; } // [] = attempted, none found
}
async function setVodTranscript(vodId, transcript, segments) {
    await _ensureVodAiState(vodId);
    // A local/unproved replacement invalidates both the old words' proof and
    // any outstanding generation that would overwrite these new words.
    return await run(`UPDATE vod_ai_state SET ai_transcript_json = ?, transcript_partial_json = NULL, transcript_progress_sec = 0,
        ai_proof_object_id = NULL, ai_proof_revision = NULL, ai_proof_sha256 = NULL,
        ai_generation_attempt = NULL, ai_generation_token = NULL, ai_generation_proof_json = NULL WHERE vod_id = ?`,
    [_segJson(segments) ?? (transcript ? JSON.stringify([]) : null), vodId]);
}
async function freezeVodGeneration(vodId, attempt, token, proof) {
    await _ensureVodAiState(vodId);
    const claimed = await get(`UPDATE vod_ai_state SET ai_generation_attempt = ?, ai_generation_token = ?, ai_generation_proof_json = ?
        WHERE vod_id = ? AND COALESCE(transcript_attempts, 0) = ?
          AND (ai_generation_attempt IS DISTINCT FROM ? OR ai_generation_token IS NULL)
        RETURNING ai_generation_token, ai_generation_proof_json`,
    [attempt, token, proof ? JSON.stringify(proof) : null, vodId, attempt, attempt]);
    return claimed || await get(`SELECT ai_generation_token, ai_generation_proof_json FROM vod_ai_state
        WHERE vod_id = ? AND COALESCE(transcript_attempts, 0) = ? AND ai_generation_attempt = ?`, [vodId, attempt, attempt]);
}
async function setVodTranscriptWithProof(vodId, transcript, segments, attempt, token, proof) {
    // New words drop the old pass's language: recordCaptionPublish names theirs right after (card 67), and until
    // then, or when the run names none, GET /api/vods/:id says no language rather than the replaced words' one.
    return await run(`UPDATE vod_ai_state SET ai_transcript_json = ?, transcript_partial_json = NULL, transcript_progress_sec = 0,
        caption_publish_lang = NULL, ai_proof_object_id = ?, ai_proof_revision = ?, ai_proof_sha256 = ?
        WHERE vod_id = ? AND COALESCE(transcript_attempts, 0) = ? AND ai_generation_attempt = ? AND ai_generation_token = ?`,
    [_segJson(segments) ?? (transcript ? JSON.stringify([]) : null), proof?.objectId || null, proof?.revision || null,
        proof?.hash || null, vodId, attempt, attempt, token]);
}
// Resumable VOD transcription: persist finished windows so a restart continues from here.
async function saveVodTranscriptProgress(vodId, progressSec, segments) {
    await _ensureVodAiState(vodId);
    return await run('UPDATE vod_ai_state SET transcript_partial_json = ?, transcript_progress_sec = ? WHERE vod_id = ?', [_segJson(segments), Math.max(0, Math.floor(progressSec || 0)), vodId]);
}
async function getVodTranscriptProgress(vodId) {
    const row = await get('SELECT transcript_partial_json, transcript_progress_sec FROM vod_ai_state WHERE vod_id = ?', [vodId]);
    if (!row) return { progressSec: 0, segments: [] };
    let segments = [];
    try { segments = row.transcript_partial_json ? JSON.parse(row.transcript_partial_json) : []; } catch { segments = []; }
    return { progressSec: row.transcript_progress_sec || 0, segments: Array.isArray(segments) ? segments : [] };
}
async function setClipTranscript(clipId, transcript, segments) {
    await _ensureClipAiState(clipId);
    // An unrelated transcript replacement clears generation provenance: a proof
    // captured for the replaced transcript must never describe this one.
    return await run('UPDATE clip_ai_state SET ai_transcript_json = ?, ai_transcript_generation = NULL, ai_proof_attempt = NULL, ai_proof_plan = NULL, ai_proof_stamp = NULL, ai_proof_object_id = NULL, ai_analyzed_sha256 = NULL WHERE clip_id = ?', [_segJson(segments) ?? (transcript ? JSON.stringify([]) : null), clipId]);
}
/** Transcript + generation provenance in ONE attempt-guarded write (#692): the
 *  transcript lands only while transcript_attempts still equals the producing
 *  attempt, with its proof (or NULLs) and generation tag in the same statement --
 *  rows affected tell the caller whether a newer attempt superseded it. */
async function setClipTranscriptWithProof(clipId, transcript, segments, attemptNo, proof, analyzedHash) {
    await _ensureClipAiState(clipId);
    return await run(`UPDATE clip_ai_state SET ai_transcript_json = ?, ai_proof_attempt = ?, ai_proof_plan = ?, ai_proof_stamp = ?, ai_proof_object_id = ?, ai_transcript_generation = ?, ai_analyzed_sha256 = ?
        WHERE clip_id = ? AND COALESCE(transcript_attempts, 0) = ?`,
        [_segJson(segments) ?? (transcript ? JSON.stringify([]) : null),
            attemptNo, proof ? proof.plan : null, proof ? proof.stamp : null, proof ? proof.objectId : null, attemptNo, analyzedHash || null, clipId, attemptNo]);
}
/**
 * Hold a refused summary for moderator review on the recording's AI state row (migration 0088). With `attempt` the
 * write is guarded like the transcript's: it lands only while that analysis generation (a VOD's also by its frozen
 * token) still owns the row, so a stale result holds nothing. The first hold of the current content keeps its review
 * id, line and channel; a replay of that content finds it and keeps it. → { review, rule, user_id, fresh } or null
 * (stale). Throws when the write fails: the caller publishes nothing and retries.
 */
async function holdOverviewReview(kind, id, { review, rule, userId = null, attempt = null, token = null }) {
    const clip = kind === 'clip';
    const table = clip ? 'clip_ai_state' : 'vod_ai_state';
    const col = clip ? 'clip_id' : 'vod_id';
    if (clip) await _ensureClipAiState(id); else await _ensureVodAiState(id);
    const params = [review, rule, userId, id];
    let guard = '';
    if (attempt != null) {
        guard = ' AND COALESCE(transcript_attempts, 0) = ?';
        params.push(attempt);
        if (!clip) { guard += ' AND ai_generation_attempt = ? AND ai_generation_token = ?'; params.push(attempt, token); }
    }
    // SET reads the row as it was: a review already held keeps its id, line and channel.
    const row = await get(`UPDATE ${table} SET ai_overview_review = COALESCE(ai_overview_review, ?),
            ai_overview_review_rule = CASE WHEN ai_overview_review IS NULL THEN ? ELSE ai_overview_review_rule END,
            ai_overview_review_user = CASE WHEN ai_overview_review IS NULL THEN ? ELSE ai_overview_review_user END
        WHERE ${col} = ?${guard}
        RETURNING ai_overview_review AS review, ai_overview_review_rule AS rule, ai_overview_review_user AS user_id`, params);
    return row ? { review: row.review, rule: row.rule, user_id: row.user_id == null ? null : Number(row.user_id), fresh: row.review === review } : null;
}
/** Held summary reviews whose queue row is missing (a failed write): → [{ kind, id, review, rule, user_id }]. */
async function getHeldReviewsWithoutFlag(limit = 20) {
    const out = [];
    for (const [kind, table, col] of [['vod', 'vod_ai_state', 'vod_id'], ['clip', 'clip_ai_state', 'clip_id']]) {
        const rows = await all(`SELECT ${col} AS id, ai_overview_review AS review, ai_overview_review_rule AS rule, ai_overview_review_user AS user_id
            FROM ${table} s WHERE ai_overview_review IS NOT NULL AND NOT EXISTS (SELECT 1 FROM transcript_flags f
                WHERE f.source = '${kind}:' || s.${col} || '#' || s.ai_overview_review AND f.start_sec = -1)
            ORDER BY ${col} LIMIT ?`, [limit]);
        for (const r of rows) out.push({ kind, id: String(r.id), review: r.review, rule: r.rule, user_id: r.user_id == null ? null : Number(r.user_id) });
    }
    return out;
}
/** The review each recording holds now ('vod'|'clip', ids) → Map '<kind>:<id>' → review id. */
async function getHeldReviews(kind, ids) {
    const nums = [...new Set((ids || []).map(Number).filter((n) => Number.isSafeInteger(n) && n > 0))].slice(0, 200);
    if (!nums.length) return new Map();
    const clip = kind === 'clip';
    const rows = await all(`SELECT ${clip ? 'clip_id' : 'vod_id'} AS id, ai_overview_review AS review FROM ${clip ? 'clip_ai_state' : 'vod_ai_state'}
        WHERE ${clip ? 'clip_id' : 'vod_id'} IN (${nums.map(() => '?').join(', ')}) AND ai_overview_review IS NOT NULL`, nums);
    return new Map(rows.map((r) => [`${kind}:${r.id}`, r.review]));
}
/** Persist the generation proof captured for one transcript attempt (#692): the
 *  plan/stamp/proven object frozen at first submission, or NULLs for a generation
 *  that must never stamp. Survives restarts so a rejoined queued run loads exactly
 *  the proof its first submission froze, never a replacement's. */
async function setClipGenerationProof(clipId, attemptNo, proof) {
    await _ensureClipAiState(clipId);
    return await run('UPDATE clip_ai_state SET ai_proof_attempt = ?, ai_proof_plan = ?, ai_proof_stamp = ?, ai_proof_object_id = ? WHERE clip_id = ?',
        [attemptNo, proof ? proof.plan : null, proof ? proof.stamp : null, proof ? proof.objectId : null, clipId]);
}
/** (Generation tagging lives in setClipTranscriptWithProof's single guarded write.) */
async function getStreamMemoriesInRange(streamId, startSec, endSec) {
    return await all('SELECT * FROM stream_memories WHERE stream_id = ? AND offset_seconds BETWEEN ? AND ? ORDER BY offset_seconds ASC', [streamId, startSec, endSec]);
}
// Backfill queues (items still lacking AI output).
// A row that waits because its stream's slot is unlisted (ai/backfill-job.js) is in none of them until its time comes.
const UNLISTED_WAIT = 'the stream is unlisted';
async function getVodsNeedingOverview(limit = 4) {
    // Also re-queue rows whose short was truncated ('…') but whose full text was never
    // stored (older builds threw it away) — once regenerated, ai_overview is set and the
    // row drops out of the queue.
    // A summary held for moderator review (migration 0088) is settled: asking again only meets the same refusal.
    return await all(`SELECT vod_id AS id, s.* FROM vod_ai_state s
        WHERE (ai_overview IS NULL OR ai_overview = '') AND ai_overview_review IS NULL
          AND (ai_overview_short IS NULL OR ai_overview_short = '' OR ai_overview_short ILIKE '%…')
          AND NOT (transcript_error IS NOT DISTINCT FROM '${UNLISTED_WAIT}' AND COALESCE(transcript_next_at, '') > ov_now())
        ORDER BY vod_id DESC LIMIT ?`, [limit]);
}
// Finished VODs whose AI timeline has fewer than 2 points — used to backfill the
// start/end coverage guarantee onto existing VODs (not just newly finalized ones).
function getVodsNeedingTimeline(limit = 1) {
    // Timeline coverage for NEW vods is guaranteed on the vod.ready webhook path
    // (generateVodOverview → ensureVodTimeline). There is no per-vod coverage marker
    // in vod_ai_state to drive a re-scan without re-probing every VOD each tick, so
    // the historical timeline backfill is retired with the media split.
    void limit;
    return [];
}
async function getClipsNeedingOverview(limit = 4) {
    return await all(`SELECT clip_id AS id, s.* FROM clip_ai_state s
        WHERE (ai_overview IS NULL OR ai_overview = '') AND ai_overview_review IS NULL
          AND (ai_overview_short IS NULL OR ai_overview_short = '' OR ai_overview_short ILIKE '%…')
          AND NOT (transcript_error IS NOT DISTINCT FROM '${UNLISTED_WAIT}' AND COALESCE(transcript_next_at, '') > ov_now())
        ORDER BY clip_id DESC LIMIT ?`, [limit]);
}
// Transcript backfill queues — driven by transcript_status (see the migration above).
// Pending = NULL/'pending'/'retry'. 'processing'/'done'/'empty'/'failed' are excluded.
// VODs still recording are skipped.
// Rows come from vod_ai_state/clip_ai_state (state rows are created by the Media
// vod.ready/clip.ready webhook and by the cutover migration). `id` = the Media id;
// callers resolve the vod/clip metadata from OpenVibe.Media.
async function getVodsNeedingTranscript(limit = 2) {
    return await all(`SELECT vod_id AS id, s.* FROM vod_ai_state s
        WHERE ai_transcript_json IS NULL
          AND (transcript_status IS NULL OR transcript_status IN ('pending','retry'))
          AND (transcript_next_at IS NULL OR transcript_next_at <= ov_now())
        ORDER BY (transcript_status='retry'), vod_id DESC LIMIT ?`, [limit]);
}
async function getClipsNeedingTranscript(limit = 2) {
    return await all(`SELECT clip_id AS id, s.* FROM clip_ai_state s
        WHERE ai_transcript_json IS NULL
          AND (transcript_status IS NULL OR transcript_status IN ('pending','retry'))
          AND (transcript_next_at IS NULL OR transcript_next_at <= ov_now())
        ORDER BY (transcript_status='retry'), clip_id DESC LIMIT ?`, [limit]);
}
// In AI mode one workflow fills both fields. The transcript retry schedule also
// throttles failed overview attempts, including rows with an older transcript.
// A summary held for moderator review (migration 0088) needs no overview: the row
// comes back only while its transcript is missing (speech-to-text is retried on
// its own schedule), never every tick for the same refusal.
async function getMediaNeedingAiAnalysis(kind, limit = 6) {
    const clip = kind === 'clip';
    const table = clip ? 'clip_ai_state' : 'vod_ai_state';
    const id = clip ? 'clip_id' : 'vod_id';
    return await all(`SELECT ${id} AS id, s.* FROM ${table} s
        WHERE (((ai_overview IS NULL OR ai_overview = '') AND ai_overview_review IS NULL) OR ai_transcript_json IS NULL)
          AND (transcript_next_at IS NULL OR transcript_next_at <= ov_now())
          AND (transcript_status IS NULL OR transcript_status <> 'processing')
        ORDER BY ${id} DESC LIMIT ?`, [limit]);
}
// status setter. On a 'retry', pass retryDelayMin to schedule the next eligible attempt
// (exponential backoff); any other status clears the schedule.
// Source-captions registration bookkeeping (M33 Review 7): attempts/next_at drive the
// backfill sweep's registration-only retries after a transient AI failure.
async function bumpVodCaptionPublish(id, delayMin, lang) {
    await _ensureVodAiState(id);
    const nextExpr = `datetime('now','+${Math.round(delayMin)} minutes')`;
    await run(`UPDATE vod_ai_state SET caption_publish_attempts = COALESCE(caption_publish_attempts,0)+1, caption_publish_next_at = ${nextExpr}, caption_publish_lang = COALESCE(?, caption_publish_lang) WHERE vod_id = ?`, [lang || null, id]);
    const r = await get('SELECT caption_publish_attempts AS a FROM vod_ai_state WHERE vod_id = ?', [id]);
    return r ? (r.a || 0) : 0;
}
async function bumpClipCaptionPublish(id, delayMin, lang) {
    await _ensureClipAiState(id);
    const nextExpr = `datetime('now','+${Math.round(delayMin)} minutes')`;
    await run(`UPDATE clip_ai_state SET caption_publish_attempts = COALESCE(caption_publish_attempts,0)+1, caption_publish_next_at = ${nextExpr}, caption_publish_lang = COALESCE(?, caption_publish_lang) WHERE clip_id = ?`, [lang || null, id]);
    const r = await get('SELECT caption_publish_attempts AS a FROM clip_ai_state WHERE clip_id = ?', [id]);
    return r ? (r.a || 0) : 0;
}
async function clearVodCaptionPublish(id, lang) {
    await _ensureVodAiState(id);
    return await run('UPDATE vod_ai_state SET caption_publish_attempts = 0, caption_publish_next_at = NULL, caption_publish_lang = COALESCE(?, caption_publish_lang) WHERE vod_id = ?', [lang || null, id]);
}
async function clearClipCaptionPublish(id, lang) {
    await _ensureClipAiState(id);
    return await run('UPDATE clip_ai_state SET caption_publish_attempts = 0, caption_publish_next_at = NULL, caption_publish_lang = COALESCE(?, caption_publish_lang) WHERE clip_id = ?', [lang || null, id]);
}
async function getMediaCaptionPublishDue(kind, limit = 2) {
    const clip = kind === 'clip';
    const table = clip ? 'clip_ai_state' : 'vod_ai_state';
    const id = clip ? 'clip_id' : 'vod_id';
    const proofCols = clip ? ', ai_proof_attempt, ai_proof_plan, ai_proof_stamp, ai_proof_object_id, ai_transcript_generation, ai_analyzed_sha256' : ', ai_proof_object_id, ai_proof_revision, ai_proof_sha256';
    return await all(`SELECT ${id} AS id, ai_transcript_json, caption_publish_attempts, caption_publish_lang, transcript_attempts${proofCols} FROM ${table}
        WHERE caption_publish_next_at IS NOT NULL AND caption_publish_next_at <= ov_now() ORDER BY caption_publish_next_at ASC LIMIT ?`, [limit]);
}
async function setVodTranscriptStatus(id, status, error = null, retryDelayMin = 0) {
    await _ensureVodAiState(id);
    const nextExpr = (status === 'retry' && retryDelayMin > 0) ? `datetime('now','+${Math.round(retryDelayMin)} minutes')` : 'NULL';
    return await run(`UPDATE vod_ai_state SET transcript_status = ?, transcript_error = ?, transcript_next_at = ${nextExpr} WHERE vod_id = ?`,
        [status, error ? String(error).slice(0, 300) : null, id]);
}
async function setClipTranscriptStatus(id, status, error = null, retryDelayMin = 0) {
    await _ensureClipAiState(id);
    const nextExpr = (status === 'retry' && retryDelayMin > 0) ? `datetime('now','+${Math.round(retryDelayMin)} minutes')` : 'NULL';
    return await run(`UPDATE clip_ai_state SET transcript_status = ?, transcript_error = ?, transcript_next_at = ${nextExpr} WHERE clip_id = ?`,
        [status, error ? String(error).slice(0, 300) : null, id]);
}
// Increment the attempt counter and return the new count (drives retry-vs-fail).
async function bumpVodTranscriptAttempt(id) {
    await _ensureVodAiState(id);
    await run(`UPDATE vod_ai_state SET transcript_attempts = COALESCE(transcript_attempts,0)+1,
        ai_generation_attempt = NULL, ai_generation_token = NULL, ai_generation_proof_json = NULL WHERE vod_id = ?`, [id]);
    const r = await get('SELECT transcript_attempts AS a FROM vod_ai_state WHERE vod_id = ?', [id]);
    return r ? r.a : 0;
}
async function bumpClipTranscriptAttempt(id) {
    await _ensureClipAiState(id);
    await run('UPDATE clip_ai_state SET transcript_attempts = COALESCE(transcript_attempts,0)+1 WHERE clip_id = ?', [id]);
    const r = await get('SELECT transcript_attempts AS a FROM clip_ai_state WHERE clip_id = ?', [id]);
    return r ? r.a : 0;
}
// deleteAiMomentTextPastes() removed — the media subsystem (vods/clips/pastes writes) moved to OpenVibe.Media.
// ── One-time cleanup: earlier builds stored raw (often malformed) model JSON like
// `{"description":"…","tags":[…]}` directly into text columns. Extract just the
// human description so cards/overviews stop showing JSON. Idempotent; cheap to re-run.
/**
 * An AI answer stored as its JSON (12-12, the owner's About tab: 'AI summary' read {"line":"Kitchen cooking…",
 * "overview":"Alex streams IRL from home … In the living room, fri.): the prose inside it. Whole JSON or cut off mid
 * string, the first of overview, description, text, summary is taken and decoded; a cut-off string ends at its last full
 * sentence. Anything not shaped like JSON comes back as it was. → { text, line } (line: its "line", when it had one).
 */
function _aiTextFromJson(raw) {
    const t = String(raw == null ? '' : raw).trim();
    if (!/^[{[]/.test(t) || !/"(?:overview|description|text|summary|line)"\s*:/.test(t)) return { text: raw, line: null };
    const keys = ['overview', 'description', 'text', 'summary'];
    try {
        const o = JSON.parse(t);
        const hit = o && typeof o === 'object' ? keys.map((k) => o[k]).find((v) => typeof v === 'string' && v.trim()) : null;
        if (hit) return { text: hit.trim(), line: typeof o.line === 'string' ? o.line.trim() : null };
    } catch { /* cut off: read the fields one by one below */ }
    const field = (k) => {
        const m = new RegExp(`"${k}"\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)("?)`).exec(t);
        if (!m) return null;
        let s = m[1].replace(/\\$/, '');
        try { s = JSON.parse(`"${s}"`); } catch { s = s.replace(/\\n/g, ' ').replace(/\\"/g, '"'); }
        s = s.trim();
        if (!m[2]) { const end = Math.max(s.lastIndexOf('. '), s.lastIndexOf('! '), s.lastIndexOf('? ')); s = end > 40 ? s.slice(0, end + 1) : s; }
        return s || null;
    };
    const text = keys.map(field).find(Boolean) || '';
    return { text, line: field('line') };
}
function _extractDescFromMaybeJson(text) {
    if (!text || typeof text !== 'string') return text;
    const t = text.trim();
    if (!/^[{[]/.test(t) || !/"description"\s*:/.test(t)) return text; // not a JSON blob
    const dm = t.match(/"description"\s*:\s*"((?:[^"\\]|\\.)*)"/i);
    if (dm) { try { return JSON.parse(`"${dm[1]}"`); } catch { return dm[1]; } }
    return text;
}
async function cleanupMalformedAiText() {
    // Only Live-owned tables — the moved vods/clips/pastes tables are frozen for
    // the OpenVibe.Media migration and must never be written.
    const jobs = [
        ['stream_memories', 'description', 'id'],
        ['streams', 'ai_overview', 'id'],
        ['streams', 'ai_overview_short', 'id'],
        ['vod_ai_state', 'ai_overview_short', 'vod_id'],
        ['clip_ai_state', 'ai_overview_short', 'clip_id'],
    ];
    let fixed = 0;
    for (const [table, col, key] of jobs) {
        try {
            const rows = await all(`SELECT ${key} AS k, ${col} AS v FROM ${table} WHERE ${col} ILIKE '{%"description"%'`);
            for (const r of rows) {
                const clean = _extractDescFromMaybeJson(r.v);
                if (clean && clean !== r.v) { await run(`UPDATE ${table} SET ${col} = ? WHERE ${key} = ?`, [clean, r.k]); fixed++; }
            }
        } catch { /* table/column may not exist on older DBs */ }
    }
    // streamer_overviews uses different column names; any overview stored as JSON (whole or cut off, 12-12) is its prose.
    try {
        const rows = await all(`SELECT user_id AS k, overview AS v FROM streamer_overviews WHERE overview LIKE '{%' OR overview LIKE '[%'`);
        for (const r of rows) {
            const u = _aiTextFromJson(r.v);
            if (u.text && u.text !== r.v) {
                await run('UPDATE streamer_overviews SET overview = ?, overview_short = ? WHERE user_id = ?', [_plainProse(u.text), await _shapedChannelLine(r.k, u.text, u.line), r.k]);
                fixed++;
            }
        }
    } catch { /* */ }
    // Streamer overviews written as a list ("- Streamer handle: …") before the
    // prompt asked for prose: the stored text and its card line become prose.
    try {
        const rows = await all(`SELECT user_id AS k, overview AS v FROM streamer_overviews
                                 WHERE overview ~ '(^|\n)\\s*([-*•#]|\\d+[.)])\\s' OR overview LIKE '%**%' OR overview_short ~ '^\\s*[-*•#]'`);
        for (const r of rows) {
            const clean = _plainProse(r.v);
            await run('UPDATE streamer_overviews SET overview = ?, overview_short = ? WHERE user_id = ?', [clean, await _shapedChannelLine(r.k, clean), r.k]);
            fixed++;
        }
    } catch { /* */ }
    if (fixed) console.log(`[AI] Cleaned ${fixed} malformed JSON AI text value(s)`);
    return fixed;
}
// service_tier: the tier OpenVibe.AI says the run really ran on (never the class it was asked for); anything else is NULL.
const _aiTier = (t) => (typeof t === 'string' && /^[a-z][a-z-]{0,19}$/.test(t.trim().toLowerCase()) ? t.trim().toLowerCase() : null);
async function recordAiUsage({ kind, model, input_tokens = 0, output_tokens = 0, cached_tokens = 0, cost_usd = 0, owner_user_id = null, source = null, role = null, provider = null, latency_ms = null, service_tier = null }) {
    return await run('INSERT INTO ai_usage (kind, model, input_tokens, output_tokens, cached_tokens, cost_usd, owner_user_id, source, role, provider, latency_ms, service_tier) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id',
        [kind || null, model || null, input_tokens || 0, output_tokens || 0, cached_tokens || 0, cost_usd || 0, owner_user_id || null, source || null, role || null, provider || null, latency_ms == null ? null : Math.round(latency_ms), _aiTier(service_tier)]);
}
/**
 * Hold one run's ceiling in ai_usage before the run is sent (migration 0086): cost_usd = the ceiling, so every daily-cap
 * read counts it, across a restart too, until settleAiUsageHold puts the known cost in its place. → the row id.
 */
async function holdAiUsage({ kind, owner_user_id = null, source = null, role = null, provider = null, run_key, cost_ceiling_usd }) {
    const r = await run('INSERT INTO ai_usage (kind, model, cost_usd, owner_user_id, source, role, provider, run_key, cost_ceiling_usd) VALUES (?, NULL, ?, ?, ?, ?, ?, ?, ?) RETURNING id',
        [kind || null, cost_ceiling_usd, owner_user_id || null, source || null, role || null, provider || null, run_key, cost_ceiling_usd]);
    return r.lastInsertRowid;
}
/** A held run's known cost replaces its ceiling (once). → true when the row was settled now. */
async function settleAiUsageHold(id, { cost_usd = 0, model = null, input_tokens = 0, output_tokens = 0 } = {}) {
    const r = await run('UPDATE ai_usage SET cost_usd = ?, model = ?, input_tokens = ?, output_tokens = ?, settled_at = ov_now() WHERE id = ? AND settled_at IS NULL',
        [Number(cost_usd) || 0, model || null, input_tokens || 0, output_tokens || 0, id]);
    return Boolean(r.changes);
}
async function getAiCostToday() {
    const r = await get("SELECT COALESCE(SUM(cost_usd)::float8,0) AS c FROM ai_usage WHERE created_at >= substr(ov_now(), 1, 10)");
    return r ? r.c : 0;
}
// Today's spend attributed to one streamer (optionally within a single feature bucket).
async function getAiCostTodayForUser(userId, source = null) {
    if (!userId) return 0;
    let sql = "SELECT COALESCE(SUM(cost_usd)::float8,0) AS c FROM ai_usage WHERE owner_user_id = ? AND created_at >= substr(ov_now(), 1, 10)";
    const params = [userId];
    if (source) { sql += ' AND source = ?'; params.push(source); }
    const r = await get(sql, params);
    return r ? r.c : 0;
}
async function getAiUsageSummary(days = 30) {
    const byDay = await all(`SELECT substr(datetime(created_at), 1, 10) AS day, COUNT(*) AS calls, SUM(input_tokens)::float8 AS input_tokens,
                       SUM(output_tokens)::float8 AS output_tokens, SUM(cost_usd)::float8 AS cost_usd
                       FROM ai_usage WHERE created_at >= substr(datetime('now', ?), 1, 10) GROUP BY day ORDER BY day DESC`, [`-${days} days`]);
    const byKind = await all(`SELECT kind, COUNT(*) AS calls, SUM(cost_usd)::float8 AS cost_usd
                        FROM ai_usage WHERE created_at >= substr(datetime('now', ?), 1, 10) GROUP BY kind ORDER BY cost_usd DESC`, [`-${days} days`]);
    const totals = await get(`SELECT COUNT(*) AS calls, COALESCE(SUM(input_tokens)::float8,0) AS input_tokens,
                        COALESCE(SUM(output_tokens)::float8,0) AS output_tokens, COALESCE(SUM(cached_tokens)::float8,0) AS cached_tokens,
                        COALESCE(SUM(cost_usd)::float8,0) AS cost_usd
                        FROM ai_usage WHERE created_at >= substr(datetime('now', ?), 1, 10)`, [`-${days} days`]);
    const byRole = await all(`SELECT COALESCE(role,'legacy') AS role, COUNT(*) AS calls, SUM(input_tokens)::float8 AS input_tokens, SUM(cached_tokens)::float8 AS cached_tokens,
                        SUM(output_tokens)::float8 AS output_tokens, SUM(cost_usd)::float8 AS cost_usd, AVG(latency_ms)::float8 AS avg_latency_ms
                        FROM ai_usage WHERE created_at >= substr(datetime('now', ?), 1, 10) GROUP BY role ORDER BY cost_usd DESC`, [`-${days} days`]);
    const bySource = await all(`SELECT COALESCE(source,'platform') AS source, COALESCE(provider,'shared') AS provider, COUNT(*) AS calls, SUM(cost_usd)::float8 AS cost_usd, SUM(input_tokens)::float8 AS input_tokens, SUM(cached_tokens)::float8 AS cached_tokens
                          FROM ai_usage WHERE created_at >= substr(datetime('now', ?), 1, 10) GROUP BY source, provider ORDER BY cost_usd DESC`, [`-${days} days`]);
    const byOwner = await all(`SELECT a.owner_user_id AS user_id, u.username, COUNT(*) AS calls, SUM(a.cost_usd)::float8 AS cost_usd,
                         SUM(a.input_tokens)::float8 AS input_tokens, SUM(a.cached_tokens)::float8 AS cached_tokens, SUM(a.output_tokens)::float8 AS output_tokens,
                         SUM(CASE WHEN a.created_at >= substr(ov_now(), 1, 10) THEN a.cost_usd ELSE 0 END)::float8 AS cost_today,
                         SUM(CASE WHEN a.provider = 'byo' THEN a.cost_usd ELSE 0 END)::float8 AS cost_byo
                         FROM ai_usage a LEFT JOIN users u ON u.id = a.owner_user_id
                         WHERE a.created_at >= substr(datetime('now', ?), 1, 10) AND a.owner_user_id IS NOT NULL
                         GROUP BY a.owner_user_id, u.username ORDER BY cost_usd DESC LIMIT 100`, [`-${days} days`]);
    const byModel = await all(`SELECT model, COUNT(*) AS calls, SUM(cost_usd)::float8 AS cost_usd, SUM(input_tokens)::float8 AS input_tokens, SUM(cached_tokens)::float8 AS cached_tokens, SUM(output_tokens)::float8 AS output_tokens
                         FROM ai_usage WHERE created_at >= substr(datetime('now', ?), 1, 10) GROUP BY model ORDER BY cost_usd DESC`, [`-${days} days`]);
    const cachedShare = totals.input_tokens ? totals.cached_tokens / totals.input_tokens : 0;
    return { byDay, byKind, byRole, bySource, byOwner, byModel, totals, cachedShare, today: await getAiCostToday() };
}

// Memories across ALL of a streamer's streams (for the per-streamer AI overview + explorer).
/** Newest first. `without`: stream ids to leave out (media-proxy/hidden-streams.js), so private streams never use up the limit. */
const _notIn = (without) => { const ids = [...without].map(Number).filter(Number.isSafeInteger); return ids.length ? ` AND stream_id NOT IN (${ids.join(',')})` : ''; };
async function getStreamMemoriesByUser(userId, limit = 60, { without = [] } = {}) {
    return await all(`SELECT * FROM stream_memories WHERE user_id = ?${_notIn(without)} ORDER BY created_at DESC LIMIT ?`, [userId, limit]);
}
// Total AI "events" (captured memory moments) for a user — powers the AI Timeline tab badge.
async function countStreamMemoriesByUser(userId, { without = [] } = {}) {
    try { return (await get(`SELECT COUNT(*) AS count FROM stream_memories WHERE user_id = ?${_notIn(without)}`, [userId]))?.count || 0; }
    catch { return 0; }
}

// Flattened audio-transcript segments for a whole stream (from its memories), ordered by time.
// Used by the AI Timeline transcript viewer; each segment deep-links to the VOD at its start.
// ── Timeline accessors ────────────────────────────────────────────────────────
/**
 * Bulk-insert timeline rows.
 * @param {Array<{stream_id,user_id?,vod_id?,kind,start_sec,end_sec?,text?,label?,confidence?}>} rows
 */
async function addTimelineEvents(rows, { onCommitted = null } = {}) {
    if (!Array.isArray(rows) || !rows.length) return 0;
    const notify = typeof onCommitted === 'function';
    const stmt = db.prepare(`INSERT INTO stream_timeline_events
        (stream_id, user_id, vod_id, kind, start_sec, end_sec, text, label, confidence, lang, text_en)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)${notify ? ' RETURNING id' : ''}`);
    const tx = async (list) => await db.tx(async () => {
        const soundReceipts = [];
        for (const r of list) {
            if (!r || !r.stream_id || !r.kind || r.start_sec == null) continue;
            const stored = await stmt.run(r.stream_id, r.user_id || null, r.vod_id || null, r.kind,
                Number(r.start_sec) || 0, r.end_sec == null ? null : Number(r.end_sec),
                r.text || null, r.label || null, r.confidence == null ? null : Number(r.confidence),
                r.lang || null, r.text_en || null);
            if (notify && stored.changes && r.kind === 'sound') {
                // Only classifier metadata crosses the optional seam, never speech, text, user IDs or media URLs.
                soundReceipts.push({ id: stored.lastInsertRowid, kind: r.kind, label: r.label, confidence: r.confidence });
            }
        }
        if (soundReceipts.length) db.afterCommit(() => {
            Promise.resolve().then(() => onCommitted(soundReceipts)).catch(() => {});
        });
    });
    try { await tx(rows); return rows.length; } catch { return 0; }
}

/** Newest speech rows for a live stream after a given row id (live captions feed). */
async function getTimelineSpeechSince(streamId, afterId = 0, limit = 40) {
    return (await all(`SELECT id, start_sec, end_sec, text, lang, text_en, created_at
                FROM stream_timeline_events
                WHERE stream_id = ? AND kind = 'speech' AND id > ?
                ORDER BY id DESC LIMIT ?`, [streamId, afterId || 0, Math.min(200, Math.max(1, limit))])).reverse();
}

/** The newest speech rows at or before a cursor id (oldest first): the live captions feed re-reads them for late translations. */
async function getTimelineSpeechUpTo(streamId, upToId, limit = 10) {
    return (await all(`SELECT id, start_sec, end_sec, text, lang, text_en, created_at
                FROM stream_timeline_events
                WHERE stream_id = ? AND kind = 'speech' AND id <= ?
                ORDER BY id DESC LIMIT ?`, [streamId, upToId || 0, Math.min(50, Math.max(1, limit))])).reverse();
}

/**
 * Eligible live-viewer timeline rows after a stable row-id cursor, oldest id first.
 * Only speech and sound rows are returned; text_en/lang ride along so translated speech reaches English
 * scoring. SQL failures THROW so a caller never mistakes an outage for an empty slice (which would skip
 * rows or replay old speech on recovery).
 */
async function getTimelineSince(streamId, afterId = 0, limit = 80) {
    const after = Number(afterId);
    const cursor = Number.isFinite(after) ? Math.max(0, Math.floor(after)) : 0;
    const rawLimit = Number(limit);
    const cap = Number.isFinite(rawLimit) ? Math.max(1, Math.min(200, Math.floor(rawLimit))) : 80;
    return await all(`SELECT id, kind, start_sec, end_sec, text, text_en, lang, label, confidence
                FROM stream_timeline_events
                WHERE stream_id = ? AND id > ? AND kind IN ('speech', 'sound')
                ORDER BY id ASC LIMIT ?`, [streamId, cursor, cap]);
}

/** Highest eligible timeline row id for a stream (0 when none); SQL failures THROW. */
async function getTimelineMaxId(streamId) {
    const row = await get(`SELECT COALESCE(MAX(id), 0) AS max_id
                FROM stream_timeline_events
                WHERE stream_id = ? AND kind IN ('speech', 'sound')`, [streamId]);
    return Number(row && row.max_id) || 0;
}

/** Read a stream's timeline, optionally filtered by kind and time window. */
async function getTimeline(streamId, { kind = null, from = null, to = null, limit = 5000, strict = false } = {}) {
    let sql = 'SELECT kind, start_sec, end_sec, text, label, confidence FROM stream_timeline_events WHERE stream_id = ?';
    const params = [streamId];
    if (kind) { sql += ' AND kind = ?'; params.push(kind); }
    if (from != null) { sql += ' AND start_sec >= ?'; params.push(Number(from)); }
    if (to != null) { sql += ' AND start_sec <= ?'; params.push(Number(to)); }
    sql += ' ORDER BY start_sec ASC LIMIT ?';
    params.push(Math.max(1, Math.min(20000, limit)));
    // strict (04:36): a failed SQL read THROWS instead of answering [] -- a caller
    // whose retry bookkeeping reads [] as verified-empty (descriptions publish)
    // must keep its retry owed on failure, never clear it as a completed empty.
    try { return await all(sql, params); } catch (e) { if (strict) throw e; return []; }
}

/** Speech overlapping [from, to), starting in the recorded span. VOD scope is only for clips
 * whose stream is unavailable. Give incomplete cues the same five seconds as clip titles. */
async function getTimelineSpeechInWindow({ streamId, vodId, from, to, firstCue }) {
    if ((!streamId && !vodId) || ![from, to, firstCue].every(Number.isFinite) || to <= from || from < firstCue) return [];
    return all(
        `SELECT start_sec, end_sec, text FROM stream_timeline_events
         WHERE ${streamId ? 'stream_id' : 'vod_id'} = ? AND kind = 'speech'
           AND start_sec >= ? AND start_sec < ?
           AND COALESCE(end_sec, start_sec + 5) > GREATEST(start_sec, ?)
         ORDER BY start_sec ASC, id ASC
         LIMIT 20000`,
        [streamId || vodId, firstCue, to, from],
    );
}

/** Flat transcript text for a stream, speech rows only, in time order. */
async function getTimelineText(streamId) {
    try {
        return (await getTimeline(streamId, { kind: 'speech' }))
            .map(r => String(r.text || '').trim()).filter(Boolean).join(' ');
    } catch { return ''; }
}

/** How many seconds of a stream the timeline actually covers (union of speech spans). */
async function getTimelineCoverage(streamId) {
    const rows = await getTimeline(streamId, { kind: 'speech' });
    let covered = 0, lastEnd = -1;
    for (const r of rows) {
        const st = Number(r.start_sec) || 0;
        const en = r.end_sec == null ? st : Number(r.end_sec);
        if (en <= lastEnd) continue;
        covered += en - Math.max(st, lastEnd);
        lastEnd = en;
    }
    return Math.round(covered);
}

/** Timeline rows for a finished VOD (set by linkTimelineToVod when the recording lands). */
async function getTimelineByVod(vodId, { strict = false } = {}) {
    try {
        return await all(`SELECT kind, start_sec, end_sec, text, label, confidence, lang
                    FROM stream_timeline_events WHERE vod_id = ? ORDER BY start_sec ASC LIMIT 20000`, [vodId]);
    } catch (e) { if (strict) throw e; return []; }   // strict: a failed read is not an empty timeline
}

/**
 * The vod_id already stamped on this stream's timeline, if any.
 *
 * Transcription of spooled audio keeps running for a while after the vod.ready webhook
 * fires, and linkTimelineToVod() is a one-shot UPDATE — so those late rows used to stay
 * vod_id NULL forever and never appear in the VOD's transcript. (Stream 2128: 11 speech
 * rows orphaned against 2 linked; vod 2163 served 426 characters when the full
 * transcript was 3548.) Late writers call this to stamp themselves correctly.
 */
async function getTimelineVodId(streamId) {
    try {
        const r = await get('SELECT vod_id FROM stream_timeline_events WHERE stream_id = ? AND vod_id IS NOT NULL LIMIT 1', [streamId]);
        return r ? r.vod_id : null;
    } catch { return null; }
}

/** Attach a vod_id to a finished stream's rows so VOD views can reuse the timeline. */
async function linkTimelineToVod(streamId, vodId) {
    try { return await run('UPDATE stream_timeline_events SET vod_id = ? WHERE stream_id = ? AND vod_id IS NULL', [vodId, streamId]); }
    catch { return null; }
}

async function getStreamTranscriptSegments(streamId) {
    // Prefer the timeline when it has rows — it keeps `end` and covers the whole stream.
    // Fall back to the legacy per-memory blobs so old streams keep rendering; no migration.
    try {
        const tl = await getTimeline(streamId, { kind: 'speech' });
        if (tl.length) {
            return tl.map(r => ({
                start: Math.floor(Number(r.start_sec) || 0),
                end: r.end_sec == null ? null : Math.round(Number(r.end_sec) * 100) / 100,
                text: String(r.text || '').trim(),
            })).filter(s => s.text);
        }
    } catch { /* fall through to legacy */ }
    const out = [];
    try {
        const rows = await all('SELECT offset_seconds, transcript_json FROM stream_memories WHERE stream_id = ? AND transcript_json IS NOT NULL ORDER BY offset_seconds ASC', [streamId]);
        for (const r of rows) {
            try {
                const segs = JSON.parse(r.transcript_json);
                for (const sg of (Array.isArray(segs) ? segs : [])) {
                    const text = String((sg && (sg.text || sg.t)) || '').trim();
                    if (!text) continue;
                    let start = sg && (sg.start != null ? sg.start : (sg.offset != null ? sg.offset : sg.s));
                    if (start == null || isNaN(Number(start))) start = r.offset_seconds || 0;
                    out.push({ start: Math.floor(Number(start) || 0), text });
                }
            } catch { /* */ }
        }
    } catch { /* */ }
    out.sort((a, b) => a.start - b.start);
    return out;
}

// getRecentAutoClips() removed — the media subsystem (vods/clips/pastes writes) moved to OpenVibe.Media.

// countAutoClipsSince() removed — the media subsystem (vods/clips/pastes writes) moved to OpenVibe.Media.

async function upsertStreamerOverview(userId, { overview, line = null, model = null, sources = null }) {
    const unwrapped = _aiTextFromJson(overview || '');
    overview = unwrapped.text;
    if (!line && unwrapped.line) line = unwrapped.line;
    // The card line: the AI's own line when it passes (server/ai/channel-line.js humanLine, ask 363), else the overview
    // in the one channel shape; rows the job has not rewritten yet are shaped on read (GET /api/streams/recently-online).
    const short = await _shapedChannelLine(userId, overview, line);
    return await run(`INSERT INTO streamer_overviews (user_id, overview, overview_short, model, sources, generated_at)
                VALUES (?, ?, ?, ?, ?, ov_now())
                ON CONFLICT(user_id) DO UPDATE SET
                    overview = excluded.overview, overview_short = excluded.overview_short, model = excluded.model,
                    sources = excluded.sources, generated_at = ov_now()`,
        [userId, _plainProse(overview || ''), short, model, sources]);
}
/**
 * OpenVibe.AI's hard floor refused the streamer's overview (2026-11-15: one input was resent every 20 minutes for
 * hours, refused each time). The refusal and its time are kept; the overview text a person already had stays. A row
 * with a refusal and no overview waits a day (getStreamersNeedingOverview), a decent one the usual 12 hours.
 */
async function markStreamerOverviewRefused(userId, rule) {
    const sources = JSON.stringify({ refused: String(rule || 'floor').replace(/[^a-z_]/g, '').slice(0, 32) || 'floor' });
    return await run(`INSERT INTO streamer_overviews (user_id, overview, overview_short, model, sources, generated_at)
                VALUES (?, '', NULL, 'openvibe-ai', ?, ov_now())
                ON CONFLICT(user_id) DO UPDATE SET sources = excluded.sources, generated_at = ov_now()`, [userId, sources]);
}
/**
 * Nothing the streamer has is everyone's (every stream hidden, no public recording or note): the overview is emptied and
 * its time set, so the job waits the sparse hour like any thin one instead of taking this streamer first on every tick
 * (2026-12-23: four such accounts filled each batch). `without` is kept as the job wrote it (hidden-streams.js).
 */
async function clearStreamerOverview(userId, without = []) {
    const sources = JSON.stringify({ memories: 0, vods: 0, pastes: 0, nothing_public: true, without: [...without].map(Number).filter(Number.isSafeInteger) });
    return await run(`INSERT INTO streamer_overviews (user_id, overview, overview_short, model, sources, generated_at)
                VALUES (?, '', NULL, 'openvibe-ai', ?, ov_now())
                ON CONFLICT(user_id) DO UPDATE SET overview = '', overview_short = NULL, sources = excluded.sources, generated_at = ov_now()`, [userId, sources]);
}
async function getStreamerOverview(userId) {
    return await get('SELECT * FROM streamer_overviews WHERE user_id = ?', [userId]);
}
/**
 * The stored card lines the streamer-overview job wrote before the one shape (name first, a colon, past the
 * 90 characters) are reshaped from the stored full overview without an AI call. The job calls this every tick;
 * the read path also shapes, so no page shows an old shape while this catches up. Returns how many changed.
 */
async function shapeStoredStreamerOverviewShorts(limit = 20) {
    // Every stored row is compared with the deterministic shape, not only the obviously old ones: a
    // line written by an earlier version of the shaper can start with "Streams" and still be the wrong
    // cut ("Streams with a casual."). A batch of 500 is a few pure-JS shapes, no AI call.
    const rows = await all(`SELECT o.user_id, o.overview, o.overview_short, u.username, u.display_name
        FROM streamer_overviews o LEFT JOIN users u ON u.id = o.user_id
        WHERE o.overview IS NOT NULL AND TRIM(o.overview) <> ''
        ORDER BY o.generated_at ASC NULLS FIRST LIMIT ?`, [limit]);
    const { humanLine } = require('../ai/channel-line');
    let changed = 0;
    for (const r of rows) {
        // The AI's own card line stays (it is never in the reshaped "Streams …" shape).
        if (humanLine(r.overview_short, { username: r.username, displayName: r.display_name })) continue;
        const short = await _shapedChannelLine(r.user_id, r.overview);
        if (short && short !== r.overview_short) {
            await run('UPDATE streamer_overviews SET overview_short = ? WHERE user_id = ?', [short, r.user_id]);
            changed++;
        }
    }
    return changed;
}

// Assemble the full AI timeline for a streamer from already-generated AI data (no LLM cost):
// the whole-streamer overview + every session that has an AI overview or captured memories,
// newest first, each with its VOD (for timestamped links) and its ordered memory moments.
// vodIdByStream: Map(stream id → public VOD id) from OpenVibe.Media (lookups.publicVodIdsByStream).
async function assembleStreamerAiTimeline(userId, vodIdByStream = null) {
    let overview = null;
    try { overview = await get('SELECT overview, overview_short, generated_at FROM streamer_overviews WHERE user_id = ?', [userId]) || null; } catch { /* */ }

    let sessions = [];
    try {
        const streams = await all(`
            SELECT s.id, s.title, s.ai_title, s.started_at, s.ended_at, s.created_at, s.duration_seconds,
                   s.ai_overview, s.ai_overview_short, s.thumbnail_url, s.peak_viewers, s.category,
                   (SELECT COUNT(*) FROM stream_memories m WHERE m.stream_id = s.id) AS memory_count
            FROM streams s
            WHERE s.user_id = ?
              AND (s.ai_overview IS NOT NULL OR EXISTS (SELECT 1 FROM stream_memories m WHERE m.stream_id = s.id))
            ORDER BY COALESCE(s.started_at, s.created_at) DESC
            LIMIT 300
        `, [userId]);
        sessions = (await Promise.all(streams.map(async s => {
            let memories = [];
            try {
                memories = await all(`SELECT offset_seconds, description, tags, thumbnail_url, captured_at, transcript_json
                                FROM stream_memories WHERE stream_id = ? ORDER BY offset_seconds ASC LIMIT 400`, [s.id]);
            } catch { /* */ }
            // Compute the session's total spoken-word count from the transcripts, then DROP the
            // (heavy) transcript_json from the payload — the full transcript loads on demand.
            let wordCount = 0, hasTranscript = false;
            for (const m of memories) {
                if (m.transcript_json) {
                    hasTranscript = true;
                    try {
                        const segs = JSON.parse(m.transcript_json);
                        for (const sg of (Array.isArray(segs) ? segs : [])) {
                            const txt = (sg && (sg.text || sg.t)) || '';
                            wordCount += String(txt).trim().split(/\s+/).filter(Boolean).length;
                        }
                    } catch { /* */ }
                }
                delete m.transcript_json;
            }
            const vodId = vodIdByStream && vodIdByStream.get(Number(s.id));
            return { ...s, vod_id: vodId || null, memories, word_count: wordCount, has_transcript: hasTranscript };
        })));
    } catch { /* */ }

    return {
        overview,
        sessions,
        sessionCount: sessions.length,
        momentCount: sessions.reduce((n, s) => n + (s.memories?.length || 0), 0),
        generatedAt: new Date().toISOString(),
    };
}

async function setStreamAiTitle(streamId, title) {
    try {
        return await run('UPDATE streams SET ai_title = ? WHERE id = ?', [String(title || '').slice(0, 80), streamId]);
    } catch { return null; }
}
// Sessions that have an AI overview but no short AI title yet (for background titling).
async function getUntitledAiSessions(userId, limit = 20) {
    try {
        return await all(`SELECT id, ai_overview_short, ai_overview, title FROM streams
                    WHERE user_id = ? AND (ai_title IS NULL OR ai_title = '')
                      AND (ai_overview_short IS NOT NULL OR ai_overview IS NOT NULL)
                    ORDER BY COALESCE(started_at, created_at) DESC LIMIT ?`, [userId, limit]) || [];
    } catch { return []; }
}
async function clearAiTimelineCache(userId) {
    try { return await run('DELETE FROM ai_timeline_cache WHERE user_id = ?', [userId]); } catch { return null; }
}

// Lazy, TTL-cached timeline: re-assemble only when the tab is viewed AND the cache is stale.
// The route (ai/chat-ai-routes.js) reads the cache first, asks Media for the VOD ids only on a
// miss, then builds; `store: false` skips caching a timeline built while Media was unreachable.
async function readStreamerAiTimelineCache(userId, ttlMs = 15 * 60 * 1000) {
    try {
        const row = await get('SELECT payload, generated_at FROM ai_timeline_cache WHERE user_id = ?', [userId]);
        if (row && row.payload) {
            const age = Date.now() - Date.parse((row.generated_at || '').replace(' ', 'T') + 'Z');
            if (!(age > ttlMs) && !Number.isNaN(age)) {
                try { return { ...JSON.parse(row.payload), cached: true }; } catch { /* rebuild */ }
            }
        }
    } catch { /* rebuild */ }
    return null;
}
async function buildStreamerAiTimeline(userId, vodIdByStream = null, { store = true } = {}) {
    const fresh = await assembleStreamerAiTimeline(userId, vodIdByStream);
    if (store) {
        try {
            await run(`INSERT INTO ai_timeline_cache (user_id, payload, generated_at) VALUES (?, ?, ov_now())
                 ON CONFLICT(user_id) DO UPDATE SET payload = excluded.payload, generated_at = ov_now()`,
                [userId, JSON.stringify(fresh)]);
        } catch { /* cache is best-effort */ }
    }
    return { ...fresh, cached: false };
}
async function getAllStreamerOverviews(limit = 100) {
    return await all(`SELECT o.*, u.username, u.display_name
                FROM streamer_overviews o JOIN users u ON u.id = o.user_id
                ORDER BY o.generated_at DESC LIMIT ?`, [limit]);
}
// Streamers whose aggregate AI overview is DUE for (re)generation. A "decent"
// overview (>= decentLen chars) refreshes at most every 12h; a sparse/missing one
// retries hourly until it fills out. Only streamers with stream memories are considered,
// so we never spend calls on users with nothing to summarize. (VODs used to count too,
// through Live's frozen vods table, whose rows moved to OpenVibe.Media at the split.)
async function getStreamersNeedingOverview({ decentLen = 220, limit = 4 } = {}) {
    return await all(`
        SELECT u.id AS user_id
        FROM users u
        LEFT JOIN streamer_overviews o ON o.user_id = u.id
        WHERE EXISTS (SELECT 1 FROM stream_memories m WHERE m.user_id = u.id)
          AND (
                o.user_id IS NULL
             OR (LENGTH(TRIM(COALESCE(o.overview,''))) >= ? AND o.generated_at <= datetime('now','-12 hours'))
             OR (LENGTH(TRIM(COALESCE(o.overview,''))) <  ? AND o.generated_at <= datetime('now',
                    CASE WHEN COALESCE(o.sources,'') LIKE '%"refused"%' THEN '-24 hours' ELSE '-1 hours' END))
              )
        ORDER BY (o.generated_at IS NULL) DESC, o.generated_at ASC
        LIMIT ?
    `, [decentLen, decentLen, limit]);
}

async function updateViewerCount(streamId, count) {
    await run(`UPDATE streams SET viewer_count = ?, peak_viewers = GREATEST(peak_viewers, ?) WHERE id = ?`,
        [count, count, streamId]);
}

/** Live AI viewer count for a stream (Task CO): kept apart from viewer_count/peak_viewers (which stay human). */
async function updateAiViewerCount(streamId, count) {
    const n = Math.max(0, Math.floor(Number(count) || 0));
    await run(`UPDATE streams SET ai_viewer_count = ?, ai_peak_viewers = GREATEST(COALESCE(ai_peak_viewers, 0), ?) WHERE id = ?`,
        [n, n, streamId]);
    try {
        await run(`UPDATE stream_analytics SET ai_peak_viewers = GREATEST(COALESCE(ai_peak_viewers, 0), ?) WHERE stream_id = ?`, [n, streamId]);
    } catch { /* the analytics row may not exist yet */ }
}

// ── Managed Stream helpers ───────────────────────────────────

async function createManagedStream({ user_id, channel_id, slug, title, description, category, protocol, streaming_method, stream_key, is_nsfw, content_labels = null }) {
    return await run(
        `INSERT INTO managed_streams (user_id, channel_id, slug, title, description, category, protocol, streaming_method, stream_key, is_nsfw, content_labels)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
        [user_id, channel_id || null, slug || null, title || 'Untitled Stream', description || '', category || null, protocol || 'webrtc', streaming_method || null, stream_key, is_nsfw ? 1 : 0, typeof content_labels === 'string' ? content_labels : JSON.stringify(content_labels || { labels: [], suggested: [] })]
    );
}

async function getManagedStreamById(id) {
    return await get(`
        SELECT ms.*, u.username, u.display_name, u.avatar_url, u.profile_color
        FROM managed_streams ms
        JOIN users u ON ms.user_id = u.id
        WHERE ms.id = ?
    `, [id]);
}

async function getManagedStreamsByUserId(userId) {
    return await all(`
        SELECT ms.*,
               (SELECT COUNT(*) FROM streams s WHERE s.managed_stream_id = ms.id) AS session_count,
               (SELECT MAX(s.ended_at) FROM streams s WHERE s.managed_stream_id = ms.id AND s.ended_at IS NOT NULL) AS last_live_at,
               (SELECT s.is_live FROM streams s WHERE s.managed_stream_id = ms.id AND s.is_live = 1 LIMIT 1) AS is_currently_live,
               (SELECT s.id FROM streams s WHERE s.managed_stream_id = ms.id AND s.is_live = 1 LIMIT 1) AS live_session_id
        FROM managed_streams ms
        WHERE ms.user_id = ? AND ms.kind = 'normal'
        ORDER BY ms.sort_order ASC, ms.created_at ASC
    `, [userId]);
}

async function getManagedStreamBySlug(userId, slug) {
    return await get(`
        SELECT ms.*, u.username, u.display_name, u.avatar_url, u.profile_color
        FROM managed_streams ms
        JOIN users u ON ms.user_id = u.id
        WHERE ms.user_id = ? AND lower(ms.slug) = lower(?)
    `, [userId, slug]);
}

async function getManagedStreamByStreamKey(streamKey) {
    return await get(`
        SELECT ms.*, u.username, u.display_name, u.avatar_url, u.profile_color, u.stream_key AS user_stream_key
        FROM managed_streams ms
        JOIN users u ON ms.user_id = u.id
        WHERE ms.stream_key = ?
    `, [streamKey]);
}

async function getManagedStreamByIdOrSlug(userId, idOrSlug) {
    // Try numeric ID first
    const numId = parseInt(idOrSlug, 10);
    if (!isNaN(numId) && String(numId) === String(idOrSlug)) {
        return await get(`
            SELECT ms.*, u.username, u.display_name, u.avatar_url, u.profile_color
            FROM managed_streams ms
            JOIN users u ON ms.user_id = u.id
            WHERE ms.id = ? AND ms.user_id = ?
        `, [numId, userId]);
    }
    // Try slug
    return await getManagedStreamBySlug(userId, idOrSlug);
}

/** Every slot of a person follows the account's recording visibility (clears each slot's own). Returns how many slots. */
async function followAccountVisibility(userId, { vod = true, clip = true } = {}) {
    const sets = [vod && 'default_vod_visibility = NULL', clip && 'default_clip_visibility = NULL'].filter(Boolean);
    if (!sets.length) return 0;
    const r = await run(`UPDATE managed_streams SET ${sets.join(', ')}, updated_at = ov_now() WHERE user_id = ?`, [userId]);
    return Number((r && (r.changes ?? r.rowCount)) || 0);
}

async function updateManagedStream(managedStreamId, userId, fields) {
    const allowed = new Set([
        'slug', 'title', 'description', 'category', 'tags', 'protocol',
        'is_nsfw', 'sort_order',
        'streaming_method', 'browser_mode',
        'default_vod_visibility', 'default_clip_visibility', 'slot_vod_recording_enabled', 'slot_clip_recording_enabled',
        'slot_clip_notify_enabled', 'slot_powerchat_relay', 'slot_powerchat_count_rs_views',
        'weather_zip', 'weather_detail', 'weather_show_location', 'mic_only_image',
        'pip_source_msid', 'pip_defaults', 'content_labels', 'bot_attach', 'unlisted',
    ]);
    const updates = [];
    const params = [];
    for (const [key, val] of Object.entries(fields)) {
        if (val !== undefined && allowed.has(key) && key !== 'slug') {
            updates.push(`${key} = ?`);
            params.push(['tags', 'pip_defaults', 'content_labels'].includes(key)
                ? (typeof val === 'string' ? val : JSON.stringify(val))
                : val);
        }
    }
    // The name of a slot that is unlisted after this write (migration 0078) is decided in this same statement, on the
    // row as it is now, not as the caller read it: its name is its only link (its number counts up, anyone can guess
    // it), so an empty slug keeps the name it has, and a slot with none gets one nobody can guess. A second save that
    // read the slot before the first named it cannot clear that name, and a name that cannot be written fails the
    // whole save instead of leaving an unlisted slot that opens by its number.
    const unlistedAfter = fields.unlisted !== undefined ? '?::boolean' : 'COALESCE(unlisted, false)';
    const unlistedParam = fields.unlisted !== undefined ? [!!fields.unlisted] : [];
    if (fields.slug !== undefined || updates.length > 0) {
        const given = fields.slug !== undefined && fields.slug !== null && String(fields.slug).trim() !== '';
        const slugAfter = fields.slug === undefined ? ['slug', []]
            : given ? ['?', [fields.slug]]
                : [`CASE WHEN ${unlistedAfter} THEN NULLIF(slug, '') END`, unlistedParam];
        updates.push(`slug = CASE WHEN ${unlistedAfter} THEN COALESCE(NULLIF(${slugAfter[0]}, ''), ?) ELSE ${slugAfter[0]} END`);
        params.push(...unlistedParam, ...slugAfter[1], unlistedSlotName(), ...slugAfter[1]);
    }
    if (updates.length === 0) return;
    updates.push('updated_at = ov_now()');
    params.push(managedStreamId, userId);
    return await run(`UPDATE managed_streams SET ${updates.join(', ')} WHERE id = ? AND user_id = ?`, params);
}

// 32 letters and digits, no 0/o/1/l: 15 of them are 75 random bits. The name starts with a letter, as a slot's must.
const UNLISTED_NAME_LETTERS = 'abcdefghijkmnpqrstuvwxyz23456789';
/** A name for an unlisted slot that nobody can guess (updateManagedStream). */
function unlistedSlotName() {
    return 'u' + [...require('crypto').randomBytes(15)].map((b) => UNLISTED_NAME_LETTERS[b & 31]).join('');
}

// ── Content labels (migration 0023, L1 labels and choices) ───
// A creator's labels live on the slot and are copied to each live session. The AI's suggestions are stored on the
// session and never applied; a suggestion the creator confirms leaves the suggested list. None of this hides
// anything from anyone: a label is read by the page and the viewer's network.label-prefs@1 decides (except the home
// page, which skips 18+).
/** A slot's labels changed: the live session shows them at once, keeping the AI suggestions it already has. */
async function setLiveStreamsContentLabels(managedStreamId, labels) {
    return await run(`UPDATE streams SET content_labels = jsonb_set(content_labels, '{labels}', ?::jsonb) WHERE managed_stream_id = ? AND is_live = 1`, [JSON.stringify(labels || []), managedStreamId]);
}

/** Apply the labels the AI noticed to a live session (2026-11-13: the AI infers labels; a streamer sets only 18+ by
 *  hand, and may remove a wrong one). Read-modify-write in a transaction so two frames never lose one. */
async function inferStreamContentLabels(streamId, labels) {
    const shape = require('../labels');
    return await getDb().tx(async () => {
        const row = await get('SELECT content_labels FROM streams WHERE id = ? FOR UPDATE', [streamId]);
        if (!row) return null;
        const current = shape.labelsOf(row);
        const next = shape.shape([...current.labels, ...(labels || [])], current.suggested.filter((l) => !(labels || []).includes(l)));
        if (next.labels.length === current.labels.length && next.suggested.length === current.suggested.length) return current;
        await run('UPDATE streams SET content_labels = ? WHERE id = ?', [JSON.stringify(next), streamId]);
        return next;
    });
}

/**
 * Resolve the picture-in-picture camera overlay for a slot.
 *
 * Returns the CURRENTLY LIVE session of the slot this one points at, or null. The
 * camera is an ordinary slot publishing an ordinary stream, so it already has its own
 * VOD, clips, transcript and restreams; all the viewer needs is which live stream to
 * play in the overlay and where to put it by default.
 *
 * Self-reference is rejected: a slot pointing at itself would ask the player to render
 * a stream inside itself. A hidden source shows only as pipSourceShownSql lets it (the rule of getPipsForManagedStream):
 * never another account's, and the streamer's own over a listed slot only for an `own` read.
 */
async function getPipOverlayForManagedStream(managedStreamId, { own = false } = {}) {
    try {
        const ms = await get('SELECT id, pip_source_msid, pip_defaults FROM managed_streams WHERE id = ?', [managedStreamId]);
        if (!ms || !ms.pip_source_msid || ms.pip_source_msid === ms.id) return null;
        const src = await get(`SELECT m.id AS msid, m.title, m.slug, m.user_id,
                                s.id AS stream_id, s.is_live
                         FROM managed_streams m
                         JOIN managed_streams h ON h.id = ?
                         LEFT JOIN streams s ON s.managed_stream_id = m.id AND s.is_live = 1
                         WHERE m.id = ? AND ${pipSourceShownSql('m', 'h')}`, [ms.id, ms.pip_source_msid, !!own]);
        if (!src) return null;
        let defaults = {};
        try { defaults = ms.pip_defaults ? JSON.parse(ms.pip_defaults) : {}; } catch { defaults = {}; }
        return {
            source_msid: src.msid,
            title: src.title || 'Camera',
            slug: src.slug || null,
            stream_id: src.stream_id || null,
            live: !!src.stream_id,
            defaults,
        };
    } catch { return null; }
}

// ── Picture-in-picture (stream_pips, migration 0021) ─────────
// A slot shows up to MAX_PIPS other slots over its stream: the streamer's own or anyone's, each starting where the
// streamer put it (fractions of the player) and moved by every viewer for themselves (public/js/stream-pip.js).
const MAX_PIPS = 3;
// Whether PIP source slot `m` may show over host slot `h`: a listed source, or a hidden one of the host's own account
// for an `own` read (the one `?` it adds: the streamer or staff) or over a host that is hidden too. Another account's
// hidden slot never shows; the streamer's own over a listed slot would tell its name, the only key to its page.
const pipSourceShownSql = (m, h) => `(NOT COALESCE(${hiddenSlotSql(m)}, false) OR (${m}.user_id = ${h}.user_id AND (?::boolean OR COALESCE(${hiddenSlotSql(h)}, false))))`;
const pipNum = (v, lo, hi, dflt) => { const n = Number(v); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : dflt; };

/**
 * The PIPs of a slot, in its order, each with what a player needs: the source slot, its owner, and its live stream
 * (null while it is offline). A source marked NSFW never shows over a slot that is not, and another account's unlisted
 * slot never shows (picked before it was unlisted), nor another account's private or unlisted agent stream (hiddenSlotSql):
 * its name and its stream are told to nobody. The streamer's own hidden slot shows to `own` readers (the streamer and
 * staff: the PIP editor, their player) and over a slot that is hidden too; over a listed slot, to anyone else, it does
 * not: the player needs its name to play it, and that name is the only key to its page.
 */
async function getPipsForManagedStream(managedStreamId, { own = false } = {}) {
    try {
        const host = await get('SELECT id, user_id, is_nsfw FROM managed_streams WHERE id = ?', [managedStreamId]);
        if (!host) return [];
        const rows = await all(`SELECT p.id, p.source_msid, p.position, p.x, p.y, p.w, p.muted,
                   m.title, m.slug, m.is_nsfw, m.protocol AS slot_protocol, u.username, u.display_name,
                   (SELECT s.id FROM streams s WHERE s.managed_stream_id = m.id AND s.is_live = 1 ORDER BY s.started_at DESC LIMIT 1) AS stream_id,
                   (SELECT s.protocol FROM streams s WHERE s.managed_stream_id = m.id AND s.is_live = 1 ORDER BY s.started_at DESC LIMIT 1) AS protocol
            FROM stream_pips p JOIN managed_streams m ON m.id = p.source_msid JOIN users u ON u.id = m.user_id
                 JOIN managed_streams h ON h.id = p.managed_stream_id
            WHERE p.managed_stream_id = ? AND (u.is_banned IS NULL OR u.is_banned = 0) AND ${pipSourceShownSql('m', 'h')}
            ORDER BY p.position ASC, p.id ASC LIMIT ${MAX_PIPS}`, [managedStreamId, !!own]);
        return rows.filter((r) => !Number(r.is_nsfw) || Number(host.is_nsfw)).map((r) => ({
            id: Number(r.id),
            source_msid: Number(r.source_msid),
            title: r.title || `${r.display_name || r.username}'s stream`,
            username: r.username,
            slug: r.slug || null,
            stream_id: r.stream_id ? Number(r.stream_id) : null,
            live: !!r.stream_id,
            protocol: r.protocol || r.slot_protocol || 'webrtc',
            defaults: { x: Number(r.x), y: Number(r.y), w: Number(r.w) },
            muted: Number(r.muted) !== 0,
        }));
    } catch { return []; }
}

/**
 * Replace a slot's PIPs with `pips` ([{ source_msid, x, y, w, muted }], at most MAX_PIPS, in order). The first is
 * mirrored into managed_streams.pip_source_msid / pip_defaults for the N-1 release. Returns the saved list.
 */
async function setPipsForManagedStream(managedStreamId, pips) {
    const list = (pips || []).slice(0, MAX_PIPS).map((p, i) => ({
        source_msid: Number(p.source_msid), position: i,
        x: pipNum(p.x, 0, 1, 0.72), y: pipNum(p.y, 0, 1, 0.70), w: pipNum(p.w, 0.08, 0.6, 0.25), muted: p.muted === false ? 0 : 1,
    }));
    await tx(async () => {
        await run('DELETE FROM stream_pips WHERE managed_stream_id = ?', [managedStreamId]);
        for (const p of list) {
            await run(`INSERT INTO stream_pips (managed_stream_id, source_msid, position, x, y, w, muted) VALUES (?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT (managed_stream_id, source_msid) DO NOTHING`, [managedStreamId, p.source_msid, p.position, p.x, p.y, p.w, p.muted]);
        }
        const first = list[0];
        await run('UPDATE managed_streams SET pip_source_msid = ?, pip_defaults = ?, updated_at = ov_now() WHERE id = ?',
            [first ? first.source_msid : null, first ? JSON.stringify({ x: first.x, y: first.y, w: first.w }) : '{}', managedStreamId]);
    });
    return list;
}

/**
 * Whether a live stream is a camera PIP of another live stream on the same account. Starting that camera slot is a
 * stream of its own, not a second channel go-live; a cross-user PiP (a co-host's slot) still announces its own channel.
 * Fail open on a lookup error: a transient DB problem must never block an announcement.
 */
async function isLivePipOfSameOwner(stream, userId) {
    try {
        let msid = null;
        let uid = Number(userId) || null;
        if (stream && typeof stream === 'object') {
            msid = Number(stream.managed_stream_id) || null;
            if (!uid) uid = Number(stream.user_id) || null;
            if (!msid && stream.id != null) {
                const row = await get('SELECT managed_stream_id, user_id FROM streams WHERE id = ?', [stream.id]);
                if (!row) return false;
                msid = Number(row.managed_stream_id) || null;
                if (!uid) uid = Number(row.user_id) || null;
            }
        } else if (stream != null) {
            const row = await get('SELECT managed_stream_id, user_id FROM streams WHERE id = ?', [stream]);
            if (!row) return false;
            msid = Number(row.managed_stream_id) || null;
            if (!uid) uid = Number(row.user_id) || null;
        }
        if (!Number.isInteger(msid) || msid <= 0 || !Number.isInteger(uid) || uid <= 0) return false;
        const host = await get(`SELECT 1 AS found FROM stream_pips p
            JOIN streams host ON host.managed_stream_id = p.managed_stream_id AND host.is_live = 1
            WHERE p.source_msid = ? AND host.user_id = ? LIMIT 1`, [msid, uid]);
        return !!(host && host.found);
    } catch { return false; }
}

/**
 * A person's slots, as PIP sources: id, title, slug, and whether each is live now. `own`: the person asks for their
 * own; anybody else gets no unlisted slot (migration 0078): its name is the only key to it, so it is told to nobody. Nor
 * a private or unlisted agent stream (hiddenSlotSql): its title and whether it is live are its own page's.
 */
async function getPipSourceSlots(userId, { own = false } = {}) {
    try {
        const rows = await all(`SELECT m.id, m.title, m.slug, m.is_nsfw,
                   EXISTS (SELECT 1 FROM streams s WHERE s.managed_stream_id = m.id AND s.is_live = 1) AS live
            FROM managed_streams m WHERE m.user_id = ? AND (?::boolean OR NOT COALESCE(${hiddenSlotSql('m')}, false))
            ORDER BY m.sort_order ASC, m.id ASC LIMIT 50`, [userId, !!own]);
        return rows.map((r) => ({ id: Number(r.id), title: r.title || null, slug: r.slug || null, nsfw: !!Number(r.is_nsfw), live: !!r.live }));
    } catch { return []; }
}

/** Slots that could serve as a PiP source for this user (everything except `excludeId`). */
async function getPipCandidateSlots(userId, excludeId = null) {
    try {
        return await all(`SELECT id, title, slug FROM managed_streams
                    WHERE user_id = ? AND (?::bigint IS NULL OR id != ?)
                    ORDER BY sort_order ASC, id ASC`, [userId, excludeId, excludeId]);
    } catch { return []; }
}

async function deleteManagedStream(managedStreamId, userId) {
    return await tx(async () => {
        // The slot is locked first, as the title writers lock it (manual-title-write, auto title v2's finish): a title
        // written meanwhile is either in the history removed below or finds no slot. An agent stream's visibility is on
        // its agent_streams row, which the slot's lock does not hold: it is share-locked too (the order the delete's
        // cascade takes), so a change to private saved at the same moment is waited for and read below, not missed.
        const owned = await get('SELECT id FROM managed_streams WHERE id = ? AND user_id = ? FOR UPDATE', [managedStreamId, userId]);
        if (owned) await get('SELECT managed_stream_id FROM agent_streams WHERE managed_stream_id = ? FOR SHARE', [managedStreamId]);
        const slot = owned ? await get(`SELECT ${hiddenSlotSql('ms')} AS hidden FROM managed_streams ms WHERE ms.id = ?`, [managedStreamId]) : null;
        // Unlink sessions first (don't delete them — they're historical). An unlisted slot's sessions stay unlisted
        // (migration 0079), and so do a private or unlisted agent stream's: without the slot they would read as listed and
        // come back onto the lists.
        await run(`UPDATE streams SET kept_unlisted = streams.kept_unlisted OR COALESCE((SELECT ${hiddenSlotSql('ms')} FROM managed_streams ms WHERE ms.id = ?), false),
            managed_stream_id = NULL WHERE managed_stream_id = ?`, [managedStreamId, managedStreamId]);
        // A hidden slot's titles go with it: its history rows keep the slot's id and nothing else says they were hidden,
        // and some have no stream (a slot title changed off air), so the channel's public titles would list them.
        if (slot && slot.hidden) await run('DELETE FROM stream_title_history WHERE managed_stream_id = ? AND user_id = ?', [managedStreamId, userId]);
        return await run('DELETE FROM managed_streams WHERE id = ? AND user_id = ?', [managedStreamId, userId]);
    });
}

async function getManagedStreamBroadcastSettings(managedStreamId, userId) {
    const row = await get('SELECT broadcast_settings FROM managed_streams WHERE id = ? AND user_id = ?', [managedStreamId, userId]);
    if (!row || !row.broadcast_settings) return {};
    try { return JSON.parse(row.broadcast_settings); } catch { return {}; }
}

async function updateManagedStreamBroadcastSettings(managedStreamId, userId, settings) {
    const json = typeof settings === 'string' ? settings : JSON.stringify(settings || {});
    return await run(
        'UPDATE managed_streams SET broadcast_settings = ?, updated_at = ov_now() WHERE id = ? AND user_id = ?',
        [json, managedStreamId, userId]
    );
}

/** The last device class recorded for a logical broadcast (Task AA); every legacy row-keyed part of the chain is read beside it. */
async function getBroadcastDevice(broadcastKey, legacyKey = null) {
    const keys = new Set([broadcastKey, legacyKey].filter(Boolean).map(String));
    const root = /^s:(\d+)$/.exec(String(broadcastKey || ''));
    if (root) {
        const id = Number(root[1]);
        if (Number.isSafeInteger(id) && id > 0) {
            const rows = await all('SELECT id FROM streams WHERE id = ? OR broadcast_id = ?', [id, id]);
            for (const row of rows || []) keys.add(`s:${Number(row.id)}`);
        }
    }
    if (!keys.size) return null;
    const list = [...keys];
    const rows = await all(`SELECT device FROM broadcast_device_state
        WHERE broadcast_key IN (${list.map(() => '?').join(', ')})
        ORDER BY updated_at DESC, CASE WHEN broadcast_key = ? THEN 0 ELSE 1 END`, [...list, String(broadcastKey || legacyKey || '')]);
    const valid = (rows || []).find((row) => row && ['desktop', 'phone', 'tablet'].includes(row.device));
    return valid ? valid.device : null;
}
async function setBroadcastDevice(broadcastKey, device) {
    if (!broadcastKey || !['desktop', 'phone', 'tablet'].includes(device)) return false;
    await run(`INSERT INTO broadcast_device_state (broadcast_key, device, updated_at) VALUES (?, ?, ov_now())
        ON CONFLICT (broadcast_key) DO UPDATE SET device = excluded.device, updated_at = ov_now()`, [String(broadcastKey), device]);
    return true;
}
/**
 * Run fn under the user's broadcast lifecycle lock only while this stream is still the active part. State writes and
 * in-memory quota claims happen inside fn, so ending or superseding the part cannot interleave with them.
 */
async function withActiveBroadcastPart(streamId, userId, fn, { ingest = false } = {}) {
    const id = Number(streamId), uid = Number(userId);
    if (!Number.isSafeInteger(id) || id <= 0 || !Number.isSafeInteger(uid) || uid <= 0 || typeof fn !== 'function') return null;
    return await getDb().tx(async () => {
        await lockBroadcastLifecycle(uid);
        const active = await get(`SELECT s.id FROM streams s WHERE s.id = ? AND s.user_id = ? AND ${ingest ? CURRENT_INGEST : CURRENT_ANNOUNCE}`, [id, uid]);
        if (!active) return null;
        return await fn();
    });
}
/** Reuse the RTMP row selected earlier only if this exact owner, slot and active part still match. */
async function reuseRtmpStreamIfActive(streamId, userId, managedStreamId, { resetStart = false } = {}) {
    return (await withActiveBroadcastPart(streamId, userId, async () => {
        const changed = await run(`UPDATE streams AS s SET started_at = CASE WHEN ? THEN ov_now() ELSE s.started_at END
            WHERE s.id = ? AND s.user_id = ? AND s.protocol = 'rtmp'
              AND s.managed_stream_id IS NOT DISTINCT FROM CAST(? AS bigint) AND ${CURRENT_INGEST}`,
        [resetStart, streamId, userId, managedStreamId ?? null]);
        return changed.changes === 1;
    }, { ingest: true })) === true;
}
/** Convenience active-part device write used by callers/tests; same serialization as withActiveBroadcastPart. */
async function setBroadcastDeviceIfActive(streamId, userId, broadcastKey, device) {
    if (!broadcastKey || !['desktop', 'phone', 'tablet'].includes(device)) return false;
    return (await withActiveBroadcastPart(streamId, userId, async () => {
        await setBroadcastDevice(broadcastKey, device);
        return true;
    })) === true;
}
async function isActiveBroadcastPart(streamId, userId) {
    return (await withActiveBroadcastPart(streamId, userId, async () => true)) === true;
}

async function countManagedStreamsByUser(userId) {
    // Agent streams (kind 'agent') are cards of their own and never take one of the person's normal slots.
    return (await get("SELECT COUNT(*) AS count FROM managed_streams WHERE user_id = ? AND kind = 'normal'", [userId]))?.count || 0;
}

async function getManagedStreamLimit(user) {
    // No limit at all: -1 (12-02, the owner: "make it so maticus can have way more than 3 stream slots he can have
    // infinite"). The admin route sets it ("unlimited").
    if (user.max_managed_streams != null && Number(user.max_managed_streams) < 0) return Infinity;
    // Admin override takes priority
    if (user.max_managed_streams != null && user.max_managed_streams > 0) {
        return user.max_managed_streams;
    }
    // Level-based expansion: base 3, +1 per 10 levels, max 10
    const level = await getUserTotalGameLevel(user.id);
    const bonus = Math.floor(level / 10);
    return Math.min(3 + bonus, 10);
}

async function ensureStreamerRoleOnFeed(userId) {
    const user = await getUserById(userId);
    if (user && user.role === 'user') {
        await run('UPDATE users SET role = ? WHERE id = ?', ['streamer', userId]);
        console.log(`[DB] Promoted user ${userId} to streamer on first real feed`);
        return true;
    }
    return false;
}

function isValidManagedStreamSlug(slug) {
    if (!slug || typeof slug !== 'string') return false;
    const cleaned = slug.trim();
    if (cleaned.length < 2 || cleaned.length > 32) return false;
    // Must not be purely numeric
    if (/^\d+$/.test(cleaned)) return false;
    // Alphanumeric, hyphens, underscores only
    if (!/^[a-zA-Z0-9_-]+$/.test(cleaned)) return false;
    // Must start with a letter
    if (!/^[a-zA-Z]/.test(cleaned)) return false;
    return true;
}

async function isManagedStreamSlugTaken(userId, slug, excludeId = null) {
    const params = [userId, slug];
    let sql = 'SELECT id FROM managed_streams WHERE user_id = ? AND lower(slug) = lower(?)';
    if (excludeId) {
        sql += ' AND id != ?';
        params.push(excludeId);
    }
    return !!await get(sql, params);
}

async function getRecentlyOnlineStreamers(limit = 20, offset = 0) {
    // Use a correlated subquery to aggregate managed streams per user — avoids session-row
    // duplication that occurred when LEFT JOIN managed_streams was used in the outer query.
    // Someone live right now is in it too (the route marks their card live), first stream or not: a first-timer
    // used to be missing until their stream ended, while everyone else live was listed (owner, 2026-10-18).
    return await all(`
        SELECT u.id AS user_id, u.username, u.display_name, u.avatar_url, u.profile_color,
               MAX(CASE WHEN s.is_live = 1 THEN ov_now() ELSE s.ended_at END) AS last_online_at,
               o.overview AS ai_overview, o.overview_short AS ai_overview_short,
               (
                   SELECT json_agg(json_build_object(
                       'managed_stream_id', ms2.id,
                       'slug', ms2.slug,
                       'title', ms2.title,
                       'protocol', ms2.protocol,
                       'last_live_at', (SELECT MAX(s2.ended_at) FROM streams s2 WHERE s2.managed_stream_id = ms2.id AND s2.ended_at IS NOT NULL),
                       -- filled by the route from OpenVibe.Media (GET /vods/latest-thumbs)
                       'vod_thumbnail', NULL
                   ))::text
                   FROM managed_streams ms2
                   WHERE ms2.user_id = u.id AND NOT ${hiddenSlotSql('ms2')}
                     AND EXISTS (SELECT 1 FROM streams sx WHERE sx.managed_stream_id = ms2.id AND (sx.ended_at IS NOT NULL OR sx.is_live = 1))
               ) AS managed_streams_json,
               -- The latest stream that never had a slot (the route lists it as the channel itself).
               (
                   SELECT json_build_object('stream_id', s3.id, 'title', s3.title, 'last_live_at', s3.ended_at)::text
                   FROM streams s3
                   WHERE s3.user_id = u.id AND s3.managed_stream_id IS NULL AND NOT s3.kept_unlisted AND (s3.ended_at IS NOT NULL OR s3.is_live = 1)
                   ORDER BY s3.id DESC LIMIT 1
               ) AS loose_stream_json
        FROM streams s
        JOIN users u ON s.user_id = u.id
        LEFT JOIN streamer_overviews o ON o.user_id = u.id
        WHERE ((s.is_live = 0 AND s.ended_at IS NOT NULL) OR s.is_live = 1) AND COALESCE(u.is_test, 0) = 0 AND ${listedSql('s')}
        GROUP BY u.id, o.overview, o.overview_short
        ORDER BY last_online_at DESC
        LIMIT ? OFFSET ?
    `, [limit, offset]);
}

async function countRecentlyOnlineStreamers() {
    return (await get(`
        SELECT COUNT(DISTINCT s.user_id) AS count
        FROM streams s JOIN users u ON u.id = s.user_id
        WHERE ((s.is_live = 0 AND s.ended_at IS NOT NULL) OR s.is_live = 1) AND COALESCE(u.is_test, 0) = 0 AND ${listedSql('s')}
    `))?.count || 0;
}

// Public-facing site totals for the home hero stats bar.
let _homeStatsCache = null;
let _homeStatsCacheAt = 0;
const _HOME_STATS_TTL = 30 * 1000; // 30s memo for the windowed COUNTs

// ── Viewer trend sampling (home hero sparkline) ──────────────
// One row every ~5 minutes: total native viewers + live stream count.
async function recordViewerSample(viewers = null, aiViewers = null) {
    // Fallback without the live breakdown: streams.viewer_count is people (native) and ai_viewer_count is AI, so the
    // stored combined total must include the AI part or the human watch-hours queries (viewers - ai_viewers) subtract
    // it twice.
    const r = await get(`SELECT COALESCE(SUM(viewer_count + COALESCE(ai_viewer_count,0))::float8,0) AS v, COALESCE(SUM(COALESCE(ai_viewer_count,0))::float8,0) AS a, COUNT(*) AS n FROM streams WHERE is_live = 1`) || { v: 0, a: 0, n: 0 };
    // The caller's count of everyone watching, every place counted (viewer-totals.js), when it has one; the AI
    // part is recorded beside it so people and AI stay separable in the five-minute history.
    if (Number.isFinite(viewers)) r.v = Math.max(0, viewers);
    const ai = Number.isFinite(aiViewers) ? Math.max(0, aiViewers) : (Number(r.a) || 0);
    await run('INSERT INTO viewer_samples (viewers, live_streams, ai_viewers) VALUES (?, ?, ?)', [r.v || 0, r.n || 0, ai]);
    // A year of five-minute samples is ~105k small rows; it is what the "over time" charts for the
    // two live readings are drawn from.
    await run(`DELETE FROM viewer_samples WHERE sampled_at < datetime('now', '-400 days')`);
    return r;
}
/**
 * What "normal" looks like for the two instantaneous numbers.
 *
 * Live streams and current viewers have no seven-day total — they are readings, not counters, so
 * "+2 in 7d" is meaningless for them. What is meaningful is whether right now is busier or
 * quieter than usual, and the five-minute sampler has been recording exactly that for a week.
 * Averages are taken over samples where anything was happening, so a quiet night does not drag
 * the baseline to zero and make every daytime reading look like a record.
 */
async function getConcurrencyBaseline() {
    const row = await get(`
        SELECT
            AVG(CASE WHEN sampled_at >= datetime('now','-1 day') AND viewers > 0 THEN viewers END)::float8      AS "vAvg24",
            MAX(CASE WHEN sampled_at >= datetime('now','-1 day') THEN viewers END)                      AS "vPeak24",
            AVG(CASE WHEN viewers > 0 THEN viewers END)::float8                                                 AS "vAvg7",
            AVG(CASE WHEN sampled_at >= datetime('now','-1 day') AND live_streams > 0 THEN live_streams END)::float8 AS "lAvg24",
            MAX(CASE WHEN sampled_at >= datetime('now','-1 day') THEN live_streams END)                 AS "lPeak24",
            AVG(CASE WHEN live_streams > 0 THEN live_streams END)::float8                                       AS "lAvg7",
            COUNT(*)                                                                                    AS samples
        FROM viewer_samples WHERE sampled_at >= datetime('now','-7 days')`) || {};
    const num = (v) => (Number.isFinite(Number(v)) ? Math.round(Number(v) * 10) / 10 : null);
    return {
        viewersAvg24h: num(row.vAvg24), viewersPeak24h: num(row.vPeak24), viewersAvg7d: num(row.vAvg7),
        liveAvg24h: num(row.lAvg24), livePeak24h: num(row.lPeak24), liveAvg7d: num(row.lAvg7),
        samples: Number(row.samples) || 0,
    };
}

async function getViewerTrend(hours = 24, maxPoints = 48) {
    const rows = await all(`SELECT extract(epoch FROM ov_ts(sampled_at))::bigint::text AS t, viewers, COALESCE(ai_viewers, 0) AS ai_viewers, live_streams FROM viewer_samples
        WHERE sampled_at >= datetime('now', ?) ORDER BY sampled_at ASC`, [`-${Math.max(1, hours)} hours`]) || [];
    if (rows.length <= maxPoints) return rows;
    const step = rows.length / maxPoints;
    const out = [];
    for (let i = 0; i < maxPoints; i++) out.push(rows[Math.floor(i * step)]);
    return out;
}

// ── Home pulse: current highlights and one-release fields for older clients ──────
async function getHomePulse() {
    const safe = async (fn, fallback = null) => { try { return await fn() || fallback; } catch { return fallback; } };
    const liveChannels = await safe(() => all(`SELECT s.id AS stream_id, s.viewer_count, u.username, u.display_name, u.avatar_url, u.profile_color
        FROM streams s JOIN users u ON u.id=s.user_id
        WHERE s.is_live=1 AND COALESCE(s.is_nsfw,0)=0 AND COALESCE(u.is_banned,0)=0 AND ${listedSql('s')}
        ORDER BY s.viewer_count DESC LIMIT 8`), []);
    const topStreamer = await safe(() => get(`SELECT u.username,u.display_name,u.avatar_url,u.profile_color,
        ROUND(SUM(CASE WHEN s.duration_seconds>0 THEN s.duration_seconds
            WHEN s.ended_at IS NOT NULL THEN (julianday(s.ended_at)-julianday(s.started_at))*86400
            ELSE (julianday('now')-julianday(s.started_at))*86400 END)/3600.0,1) AS hours,
        MAX(s.peak_viewers) AS peak_viewers
        FROM streams s JOIN users u ON u.id=s.user_id
        WHERE s.started_at >= datetime('now','-7 days') AND COALESCE(s.is_nsfw,0)=0 AND COALESCE(u.is_banned,0)=0 AND ${listedSql('s')}
        GROUP BY u.id ORDER BY hours DESC LIMIT 1`));
    const topFan = await safe(() => get(`SELECT u.username,u.display_name,u.avatar_url,u.profile_color,
        SUM(p.delta) AS points FROM channel_points_log p JOIN users u ON u.id=p.user_id
        WHERE p.delta>0 AND p.created_at >= datetime('now','-7 days') AND COALESCE(u.is_banned,0)=0
        GROUP BY u.id ORDER BY points DESC LIMIT 1`));
    // The previous home client still reads these fields during mixed-version deploys.
    // The new rail ignores them; keep their original data and types for one release.
    const [goals, latestTip, newestFollow, topSupporters, topEarners] = await Promise.all([
        safe(() => all(`SELECT g.id, g.title, g.current_amount, g.target_amount, g.image_url,
                u.username, u.display_name
            FROM donation_goals g JOIN users u ON u.id = g.user_id
            WHERE g.is_active = 1 AND g.target_amount > 0
            ORDER BY (CAST(g.current_amount AS REAL) / g.target_amount) DESC, g.current_amount DESC LIMIT 3`), []),
        safe(() => get(`SELECT t.amount, t.created_at,
                fu.username AS from_username, COALESCE(fu.display_name, t.username) AS from_display,
                tu.username AS to_username, tu.display_name AS to_display
            FROM channel_tips t
            LEFT JOIN users fu ON fu.id = t.from_user_id
            JOIN users tu ON tu.id = t.to_user_id
            WHERE t.amount IS NOT NULL ORDER BY t.id DESC LIMIT 1`)),
        safe(() => get(`SELECT f.created_at,
                fu.username AS follower_username, fu.display_name AS follower_display,
                su.username AS streamer_username, su.display_name AS streamer_display
            FROM follows f
            JOIN users fu ON fu.id = f.follower_id
            JOIN users su ON su.id = f.streamer_id
            ORDER BY f.id DESC LIMIT 1`)),
        safe(() => all(`SELECT MAX(u.username) AS username, MAX(COALESCE(u.display_name, u.username, t.username)) AS display_name,
                MAX(u.avatar_url) AS avatar_url, SUM(t.amount)::float8 AS total
            FROM channel_tips t LEFT JOIN users u ON u.id = t.from_user_id
            WHERE t.amount IS NOT NULL AND t.created_at >= datetime('now', '-7 days')
            GROUP BY ${TIP_SUPPORTER_T} ORDER BY total DESC LIMIT 3`), []),
        safe(() => all(`SELECT u.username, u.display_name, u.avatar_url, SUM(c.amount)::float8 AS total
            FROM coin_transactions c JOIN users u ON u.id = c.user_id
            WHERE c.amount > 0 AND c.created_at >= datetime('now', '-7 days')
            GROUP BY u.id ORDER BY total DESC LIMIT 3`), []),
    ]);
    // 12-15 (the owner: Happening Now "more … recently live … channels, active people … community stats"): the last
    // day's streams, the stream that ended last, the day's follows and the week's first-time streamers. Test and banned
    // accounts and 18+ streams are left out, as above.
    const secs = `CASE WHEN s.duration_seconds>0 THEN s.duration_seconds
            WHEN s.ended_at IS NOT NULL THEN (julianday(s.ended_at)-julianday(s.started_at))*86400
            ELSE (julianday('now')-julianday(s.started_at))*86400 END`;
    const shown = `COALESCE(s.is_nsfw,0)=0 AND COALESCE(u.is_banned,0)=0 AND COALESCE(u.is_test,0)=0 AND ${listedSql('s')}`;
    const [streamsDay, justWrapped, followsDay, newChannels] = await Promise.all([
        safe(() => get(`SELECT COUNT(*) AS streams, COUNT(DISTINCT s.user_id) AS channels, ROUND(SUM(${secs})/3600.0,1) AS hours
            FROM streams s JOIN users u ON u.id=s.user_id
            WHERE s.started_at >= datetime('now','-1 day') AND ${shown}`)),
        safe(() => get(`SELECT u.username,u.display_name,u.avatar_url,u.profile_color, s.title, s.ended_at, s.peak_viewers,
                ROUND(${secs}) AS seconds
            FROM streams s JOIN users u ON u.id=s.user_id
            WHERE COALESCE(s.is_live,0)=0 AND s.ended_at IS NOT NULL AND s.ended_at >= datetime('now','-1 day') AND ${shown}
            ORDER BY s.ended_at DESC LIMIT 1`)),
        safe(() => get(`SELECT COUNT(*) AS follows, COUNT(DISTINCT f.streamer_id) AS channels
            FROM follows f WHERE f.created_at >= datetime('now','-1 day')`)),
        safe(() => all(`SELECT u.username, MAX(u.display_name) AS display_name, MAX(u.avatar_url) AS avatar_url, MIN(s.started_at) AS first_at
            FROM streams s JOIN users u ON u.id=s.user_id
            WHERE ${shown}
            GROUP BY u.id, u.username HAVING MIN(s.started_at) >= datetime('now','-7 days')
            ORDER BY first_at DESC LIMIT 20`), []),
    ]);
    // 12-16 (the owner, on Happening Now: "maybe add new user stats … and more cool metrics to this"): the week's new
    // people (and the week before), the hours of live watched (five-minute viewer samples) and the hour most people
    // watch, the week's longest stream, the channel live on the most days and the one that gained the most followers.
    const person = 'COALESCE(u.is_banned,0)=0 AND COALESCE(u.is_test,0)=0';
    const [newPeople, newestPerson, watched, busiestHour, longestStream, mostDays, rising, newChannelStar, peakCounts, peakBest] = await Promise.all([
        safe(() => get(`SELECT SUM(CASE WHEN u.created_at >= datetime('now','-7 days') THEN 1 ELSE 0 END) AS week,
                SUM(CASE WHEN u.created_at < datetime('now','-7 days') THEN 1 ELSE 0 END) AS before
            FROM users u WHERE u.created_at >= datetime('now','-14 days') AND ${person}`)),
        safe(() => get(`SELECT u.username, u.display_name, u.avatar_url, u.profile_color FROM users u
            WHERE u.created_at >= datetime('now','-7 days') AND ${person} ORDER BY u.created_at DESC LIMIT 1`)),
        // Watch hours and the busiest hour count people, not AI: viewer_samples.viewers is the total (people + AI)
        // and ai_viewers its AI part, so the human part is viewers - ai_viewers (Task CO review).
        // Each five-minute slot counts once, its samples averaged, for the hours as for the coverage (W3-USAGE-02 review):
        // a restart samples again inside a slot already sampled, and that repeat is the same five minutes, not five more,
        // so two weeks alike never read "up 3%" because one had more restarts.
        safe(() => get(`SELECT ROUND(SUM(v) FILTER (WHERE this) * 5 / 60.0, 1) AS hours,
                ROUND(SUM(v) FILTER (WHERE NOT this) * 5 / 60.0, 1) AS before,
                COUNT(*) FILTER (WHERE this) AS samples, COUNT(*) FILTER (WHERE NOT this) AS samples_before
            FROM (SELECT floor(extract(epoch FROM ov_ts(sampled_at)) / 300) AS slot, sampled_at >= datetime('now','-7 days') AS this,
                    AVG(GREATEST(viewers - COALESCE(ai_viewers, 0), 0)) AS v
                FROM viewer_samples WHERE sampled_at >= datetime('now','-14 days') GROUP BY 1, 2) slots`)),
        safe(() => get(`SELECT extract(hour FROM ov_ts(sampled_at))::int AS hour, ROUND(AVG(GREATEST(viewers - COALESCE(ai_viewers, 0), 0))::numeric, 1)::float8 AS viewers
            FROM viewer_samples WHERE sampled_at >= datetime('now','-7 days') AND viewers - COALESCE(ai_viewers, 0) > 0
            GROUP BY 1 ORDER BY 2 DESC, 1 ASC LIMIT 1`)),
        safe(() => get(`SELECT u.username, u.display_name, u.avatar_url, u.profile_color, s.title, ROUND(${secs}) AS seconds
            FROM streams s JOIN users u ON u.id=s.user_id
            WHERE s.started_at >= datetime('now','-7 days') AND ${shown}
            ORDER BY seconds DESC, s.started_at DESC LIMIT 1`)),
        // The last seven calendar days including today (UTC): 00:00 of today-6 is the start of the 7th date, so a
        // stream today and on the six dates before counts seven, never an eighth from the rolling 168-hour edge.
        safe(() => get(`SELECT u.username, MAX(u.display_name) AS display_name, MAX(u.avatar_url) AS avatar_url,
                COUNT(DISTINCT substr(s.started_at, 1, 10)) AS days
            FROM streams s JOIN users u ON u.id=s.user_id
            WHERE s.started_at >= substr(datetime('now', ?), 1, 10) AND ${shown}
            GROUP BY u.id, u.username HAVING COUNT(DISTINCT substr(s.started_at, 1, 10)) >= 2
            ORDER BY days DESC, MAX(s.started_at) DESC LIMIT 1`, ['-6 days'])),
        safe(() => get(`SELECT u.username, MAX(u.display_name) AS display_name, MAX(u.avatar_url) AS avatar_url, COUNT(*) AS follows
            FROM follows f JOIN users u ON u.id=f.streamer_id
            WHERE f.created_at >= datetime('now','-7 days') AND ${person}
            GROUP BY u.id, u.username ORDER BY follows DESC, MAX(f.created_at) DESC LIMIT 1`)),
        // The most-followed channel that went live for the first time this week (plan views Happening Now): followers
        // are all-time; a channel with an older stream is not new, and test/banned accounts and 18+ streams stay out.
        safe(() => get(`SELECT u.username, MAX(u.display_name) AS display_name, MAX(u.avatar_url) AS avatar_url,
                MAX(u.profile_color) AS profile_color, COUNT(DISTINCT f.follower_id) AS follows, MIN(s.started_at) AS first_at
            FROM streams s JOIN users u ON u.id = s.user_id
            LEFT JOIN follows f ON f.streamer_id = u.id
            WHERE ${shown}
            GROUP BY u.id, u.username
            HAVING MIN(s.started_at) >= datetime('now','-7 days') AND COUNT(DISTINCT f.follower_id) > 0
            ORDER BY follows DESC, MIN(s.started_at) DESC LIMIT 1`)),
        // 12-16 (the owner: "more cool metrics to this"): streams that beat their channel's previous best (a channel's
        // first stream has nothing to beat), this week and the week before, test and banned accounts left out.
        safe(() => get(`SELECT SUM(CASE WHEN q.started_at >= datetime('now','-7 days') THEN 1 ELSE 0 END) AS week,
                SUM(CASE WHEN q.started_at < datetime('now','-7 days') THEN 1 ELSE 0 END) AS before
            FROM (SELECT s.started_at, s.peak_viewers AS peak,
                    (SELECT MAX(p.peak_viewers) FROM streams p WHERE p.user_id = s.user_id
                        AND (p.started_at < s.started_at OR (p.started_at = s.started_at AND p.id < s.id)) AND COALESCE(p.is_nsfw,0)=0) AS prev_best
                FROM streams s JOIN users u ON u.id = s.user_id
                WHERE s.started_at >= datetime('now','-14 days') AND ${shown}) q
            WHERE q.prev_best IS NOT NULL AND q.peak > q.prev_best AND q.peak > 0`)),
        safe(() => get(`SELECT u.username, u.display_name, u.avatar_url, u.profile_color, s.title, s.peak_viewers AS peak,
                (SELECT MAX(p.peak_viewers) FROM streams p WHERE p.user_id = s.user_id
                    AND (p.started_at < s.started_at OR (p.started_at = s.started_at AND p.id < s.id)) AND COALESCE(p.is_nsfw,0)=0) AS prev_best
            FROM streams s JOIN users u ON u.id = s.user_id
            WHERE s.started_at >= datetime('now','-7 days') AND ${shown} AND s.peak_viewers > 0
                AND s.peak_viewers > (SELECT MAX(p.peak_viewers) FROM streams p WHERE p.user_id = s.user_id
                    AND (p.started_at < s.started_at OR (p.started_at = s.started_at AND p.id < s.id)) AND COALESCE(p.is_nsfw,0)=0)
            ORDER BY s.peak_viewers DESC, s.started_at DESC LIMIT 1`)),
    ]);
    return { liveChannels, topStreamer, topFan, goals, latestTip, newestFollow, topSupporters, topEarners, streamsDay, justWrapped, followsDay, newChannels,
        newPeople: newPeople && Number(newPeople.week) > 0 ? { count: Number(newPeople.week), before: Number(newPeople.before) || 0, newest: newestPerson || null } : null,
        // The two weeks are compared only when the sampler covered each of them (W3-USAGE-02 review): an outage in either
        // week is fewer samples, not fewer viewers, so a day missing would read as "down 14%" and two weeks of one
        // sampled hour each would still compare. Otherwise before is null, never a guess; a fully sampled week with
        // nobody watching is a measured zero and stays 0. This week's hours are the count only when it was covered
        // (complete); a week the sampler missed part of is a floor, its missing slots unknown, not nobody watching.
        watchedWeek: watched && Number(watched.hours) > 0 ? { hours: Number(watched.hours),
            before: sampledWeek(watched.samples) && sampledWeek(watched.samples_before) ? Number(watched.before) || 0 : null,
            complete: sampledWeek(watched.samples) } : null,
        busiestHour: busiestHour && Number(busiestHour.viewers) > 0 ? { hour_utc: Number(busiestHour.hour), viewers: Number(busiestHour.viewers) } : null,
        longestStream: longestStream && Number(longestStream.seconds) > 0 ? longestStream : null,
        mostDaysLive: mostDays || null,
        risingChannel: rising && Number(rising.follows) > 0 ? rising : null,
        mostFollowedNewChannel: newChannelStar && Number(newChannelStar.follows) > 0 ? { ...newChannelStar, follows: Number(newChannelStar.follows) } : null,
        newPeaks: peakCounts && Number(peakCounts.week) > 0 ? { count: Number(peakCounts.week), before: Number(peakCounts.before) || 0, best: peakBest || null } : null };
}

// The viewer sampler writes one row every five minutes, 2016 a week; a week with fewer than 98 % of them (about 40
// minutes missing) is not covered well enough to compare with another (getHomePulse's watchedWeek). Coverage is the
// distinct five-minute slots with a row, not the rows: a restart samples again at once, so 1,728 slots and 288
// repeats are 2,016 rows but a week missing a day.
const WEEK_SAMPLES = 7 * 24 * 12;
const sampledWeek = (n) => Number(n) >= 0.98 * WEEK_SAMPLES;

// Nearest active goal per streamer (for Recently Online cards) — one query.
async function getActiveGoalsForUsers(userIds) {
    if (!userIds || !userIds.length) return {};
    const ph = userIds.map(() => '?').join(',');
    const rows = await all(`SELECT user_id, title, current_amount, target_amount FROM donation_goals
        WHERE is_active = 1 AND target_amount > 0 AND user_id IN (${ph})
        ORDER BY (CAST(current_amount AS REAL) / target_amount) DESC`, userIds) || [];
    const out = {};
    for (const r of rows) if (!out[r.user_id]) out[r.user_id] = r;
    return out;
}

/** ISO cutoff for Vibes stats (setting `stats_vibes_reset_at`), or the epoch when unset. */
async function vibesStatsSince() {
    try {
        const v = String(await getSetting('stats_vibes_reset_at') || '').trim();
        if (v && !isNaN(Date.parse(v))) return new Date(v).toISOString().replace('T', ' ').slice(0, 19);
    } catch { /* */ }
    return '1970-01-01 00:00:00';
}

// ── Home stat series (click a hero stat → "over time" chart) ────────────────
// One registry entry per metric: the table, its timestamp column, what to aggregate and
// an optional WHERE. `days` buckets are computed in SQL (the day of datetime(ts)); missing days are
// filled with 0 so charts never skip a day.
// One supporter in channel_tips, with or without a Live account (PowerChat and OpenVibe.Tips supporters have a name only).
const TIP_SUPPORTER = "COALESCE(from_user_id::text, 'n:' || lower(COALESCE(username, '')))";
const TIP_SUPPORTER_T = "COALESCE(t.from_user_id::text, 'n:' || lower(COALESCE(t.username, '')))";
// Each person's first stream: when they became a streamer.
const FIRST_STREAMS = 'SELECT user_id, MIN(created_at) AS created_at FROM streams WHERE user_id IS NOT NULL GROUP BY user_id';
const HOME_SERIES = {
    users:       { table: 'users',             ts: 'created_at',  agg: 'COUNT(*)',              where: 'COALESCE(is_banned, 0) = 0' },
    anons:       { table: 'anon_ip_mappings',  ts: 'created_at',  agg: 'COUNT(*)' },
    visitors:    { table: 'anon_ip_mappings',  ts: 'created_at',  agg: 'COUNT(*)' },
    follows:     { table: 'follows',           ts: 'created_at',  agg: 'COUNT(*)' },
    // No chat series here: OpenVibe.Chat owns chat_messages. `messages` and `active` are answered by
    // getHomeStatSeries from Chat's `site-daily` stats read; there is no Live-table fallback any more
    // (since 2026-10-05 Live keeps no copy of Chat's tables), so outside chat mode they answer null.
    sessions:    { table: 'streams',           ts: 'created_at',  agg: 'COUNT(*)' },
    // New streamers: each person counted once, on the day of their first stream, so the running total is the chip's
    // all-time headcount. (Summing each day's distinct streamers counted a regular once per day they streamed.)
    streamers:   { table: `(${FIRST_STREAMS}) first_streams`, ts: 'created_at', agg: 'COUNT(*)' },
    // vods, clips, hours and pastes are OpenVibe.Media's series (home/routes.js MEDIA_SERIES).
    hoursWatched:{ table: 'watch_time',        ts: 'created_at',  agg: 'COALESCE(SUM(minutes_watched)::float8, 0) / 60.0' },
    aiMoments:   { table: 'stream_memories',   ts: 'created_at',  agg: 'COUNT(*)' },
    // Tips from channel_tips (every rail: on-site Vibes, PowerChat, OpenVibe.Tips), not the money ledger.
    vibes:       { table: 'channel_tips',      ts: 'created_at',  agg: 'COALESCE(SUM(amount)::float8, 0)', vibesReset: true },
    // A headcount per day (`distinct`): the days do not add up, so the chart offers no running total.
    supporters:  { table: 'channel_tips',      ts: 'created_at',  agg: `COUNT(DISTINCT ${TIP_SUPPORTER})`, vibesReset: true, distinct: true },
    // vibesBought and subs are OpenVibe.Billing's series (home/routes.js, monetization/billing-stats.js).
    points:      { table: 'coin_transactions', ts: 'created_at',  agg: 'COALESCE(SUM(amount)::float8, 0)', where: 'amount > 0' },
    pointsSpent: { table: 'coin_transactions', ts: 'created_at',  agg: 'COALESCE(-SUM(amount)::float8, 0)', where: 'amount < 0' },
    redemptions: { table: 'coin_redemptions',  ts: 'created_at',  agg: 'COUNT(*)',              where: "status NOT IN ('rejected', 'refunded')" },
    // No `emotes` series: OpenVibe.Chat owns that table (roadmap T3) and Live's copy is dropped
    // since N+2 (unlike the table itself, which N-1 still prepares against — see schema.sql).
};
const HOME_SERIES_KEYS = [...Object.keys(HOME_SERIES), 'messages', 'active', 'liveNow', 'viewersNow'];

/**
 * The daily series for one metric from Live's own tables. The two chat metrics (`messages`,
 * `active`) have no entry here: OpenVibe.Chat owns chat_messages, so getHomeStatSeries answers
 * them from Chat, and with Chat unreachable they answer null rather than a Live-table number.
 */
async function homeSeriesLocal(metric, days = 30) {
    const def = HOME_SERIES[metric];
    if (!def) return null;
    days = Math.max(1, Math.min(365, parseInt(days, 10) || 30));
    const where = [`${def.ts} >= datetime('now', ?)`];
    if (def.where) where.push(def.where);
    if (def.vibesReset) where.push(`${def.ts} >= '${await vibesStatsSince()}'`);
    let rows = [];
    try {
        rows = await all(`SELECT substr(datetime(${def.ts}), 1, 10) AS day, ${def.agg} AS value FROM ${def.table} WHERE ${where.join(' AND ')} GROUP BY day ORDER BY day ASC`, [`-${days - 1} days`]);
    } catch { rows = []; }
    const byDay = new Map(rows.map(r => [r.day, Number(r.value) || 0]));
    const points = [];
    for (let i = days - 1; i >= 0; i--) {
        const day = new Date(Date.now() - i * 86400000).toISOString().slice(0, 10);
        points.push({ day, value: Number((byDay.get(day) || 0).toFixed(2)) });
    }
    const total = Number(points.reduce((a, p) => a + p.value, 0).toFixed(2));
    // `before`: everything up to the window, so a running total starts at the real all-time figure.
    // `prev_total`: the same-length window just before this one, for "vs previous period".
    const scalar = async (extra, params) => {
        const w = [...(def.where ? [def.where] : []), ...(def.vibesReset ? [`${def.ts} >= '${await vibesStatsSince()}'`] : []), extra];
        try { return Number((await get(`SELECT ${def.agg} AS value FROM ${def.table} WHERE ${w.join(' AND ')}`, params))?.value) || 0; } catch { return 0; }
    };
    // Rows with no timestamp (most anon_ip_mappings rows predate the column) are part of everything before the window,
    // so the running total ends at the chip's all-time number.
    const before = await scalar(`(${def.ts} < datetime('now', ?) OR ${def.ts} IS NULL)`, [`-${days - 1} days`]);
    const prevTotal = await scalar(`${def.ts} >= datetime('now', ?) AND ${def.ts} < datetime('now', ?)`, [`-${2 * days - 1} days`, `-${days - 1} days`]);
    return { metric, kind: 'count', days, points, total, peak: Math.max(0, ...points.map(p => p.value)),
        before: Number(before.toFixed(2)), prev_total: Number(prevTotal.toFixed(2)), ...(def.distinct ? { distinct: true } : {}) };
}

/**
 * The daily series behind a hero stat. The two chat metrics (`messages`,
 * `active`) answer from Chat's site-wide per-day read (chat-reads.homeSeriesPeek — a cached
 * stale-while-revalidate peek that falls back to Live's own tables when Chat is unreachable);
 * every other metric is Live's own.
 */
async function getHomeStatSeries(metric, days = 30) {
    if (metric === 'messages' || metric === 'active') {
        // Awaited, not peeked: a peek is null on every cold key (each range, each new UTC day), and the chart answered
        // "Unknown metric" for it. `active` is a headcount per day, so its days do not add up (`distinct`).
        try {
            const s = await require('../chat/chat-reads').homeSeries(metric, days);
            if (s) return metric === 'active' ? { ...s, distinct: true } : s;
        } catch { /* fall through to Live's own tables */ }
    }
    return await homeSeriesLocal(metric, days);
}

/**
 * The two live readings (streams live, people watching) over time, from the five-minute sampler.
 * Unlike counters they do not add up across a day, so each bucket carries the average reading
 * and the peak. Up to a week is shown per hour, longer ranges per day. Buckets with no samples
 * (before the sampler existed, or while the server was down) are null, not zero.
 * Viewers totals include AI viewers, so each viewersNow bucket also carries the AI part (ai_avg,
 * ai_peak) and the response its range ai_avg/ai_peak: Stats for Nerds can show the split openly.
 */
const READING_SERIES = { liveNow: 'live_streams', viewersNow: 'viewers' };
async function getReadingSeries(metric, days = 7) {
    const col = READING_SERIES[metric];
    if (!col) return null;
    const viewers = metric === 'viewersNow';
    days = Math.max(1, Math.min(365, parseInt(days, 10) || 7));
    const hourly = days <= 7;
    const fmt = hourly ? 'YYYY-MM-DD"T"HH24:00:00"Z"' : 'YYYY-MM-DD';
    let rows = [];
    try {
        rows = await all(`SELECT to_char(ov_ts(sampled_at), '${fmt}') AS b, AVG(${col})::float8 AS avg, MAX(${col}) AS peak,
                ${viewers
                    ? `AVG(COALESCE(ai_viewers,0))::float8 AS ai_avg, MAX(COALESCE(ai_viewers,0)) AS ai_peak,
                       (ARRAY_AGG(COALESCE(ai_viewers,0) ORDER BY ${col} DESC, sampled_at ASC))[1] AS ai_at_peak`
                    : 'NULL::float8 AS ai_avg, NULL::float8 AS ai_peak, NULL::float8 AS ai_at_peak'}, COUNT(*) AS n
            FROM viewer_samples WHERE sampled_at >= datetime('now', ?) GROUP BY b`, [hourly ? `-${days * 24 - 1} hours` : `-${days - 1} days`]);
    } catch { rows = []; }
    const byB = new Map(rows.map(r => [r.b, r]));
    const points = [];
    const now = Date.now();
    const n = hourly ? days * 24 : days;
    for (let i = n - 1; i >= 0; i--) {
        const d = new Date(now - i * (hourly ? 3600000 : 86400000));
        const key = hourly ? d.toISOString().slice(0, 13) + ':00:00Z' : d.toISOString().slice(0, 10);
        const r = byB.get(key);
        const p = { t: key, value: r ? Math.round(Number(r.avg) * 10) / 10 : null, peak: r ? Number(r.peak) : null };
        if (viewers) {
            p.ai_avg = r && r.ai_avg != null ? Math.round(Number(r.ai_avg) * 10) / 10 : null;
            p.ai_peak = r && r.ai_peak != null ? Number(r.ai_peak) : null;           // AI's own separate peak in the bucket
            // The AI part of the exact sample that produced the bucket's total peak (observations in one bucket differ).
            p.ai_at_peak = r && r.ai_at_peak != null ? Number(r.ai_at_peak) : null;
        }
        points.push(p);
    }
    const have = points.filter(p => p.value != null);
    const aiHave = viewers ? have.filter(p => p.ai_avg != null) : [];
    const out = {
        metric, kind: 'reading', bucket: hourly ? 'hour' : 'day', days, points,
        peak: have.length ? Math.max(...have.map(p => p.peak)) : 0,
        avg: have.length ? Math.round(have.reduce((a, p) => a + p.value, 0) / have.length * 10) / 10 : 0,
        coverage: Math.round((have.length / points.length) * 100),
    };
    if (viewers) {
        out.ai_peak = aiHave.length ? Math.max(...aiHave.map(p => p.ai_peak)) : 0;
        out.ai_avg = aiHave.length ? Math.round(aiHave.reduce((a, p) => a + p.ai_avg, 0) / aiHave.length * 10) / 10 : 0;
    }
    return out;
}

// Once there is a snapshot, nobody waits for the next one: an expired snapshot is answered at once and recomputed
// behind the answer, one recompute for everyone (the dozens of windowed COUNTs made whoever came after each expiry
// wait ~1 s: the home hero's p95 on 2026-10-17). Only the very first call waits.
let _homeStatsRefresh = null;
async function getHomeStats() {
    if (_homeStatsCache && (Date.now() - _homeStatsCacheAt) < _HOME_STATS_TTL) return _homeStatsCache;
    if (!_homeStatsRefresh) {
        _homeStatsRefresh = _computeHomeStats()
            .then((stats) => { _homeStatsCache = stats; _homeStatsCacheAt = Date.now(); return stats; })
            .finally(() => { _homeStatsRefresh = null; });
    }
    if (_homeStatsCache) { _homeStatsRefresh.catch((e) => console.warn('[Home] stats refresh failed:', e.message)); return _homeStatsCache; }
    return await _homeStatsRefresh;
}

async function _computeHomeStats() {
    // Each stat is isolated so a missing table / column can never blank the whole hero.
    const c = async (sql, p = []) => { try { return (await get(sql, p))?.count || 0; } catch { return 0; } };
    const nowMs = Date.now();   // the home-stats snapshot's windows are relative to this instant
    // Vibes tipped before this instant were test money (site setting `stats_vibes_reset_at`,
    // ISO timestamp). Everything Vibes-related on the hero starts counting from it.
    const vibesSince = await vibesStatsSince();
    // Rolling day/week/month counts for a table by its timestamp column.
    // Rolling day/week/month counts, plus `pw`: the same seven-day window shifted back a week.
    // Without a previous period, "+2 in 7d" is a number with nothing to compare it to — you can't
    // tell whether things are speeding up or slowing down, which is the only interesting part.
    const winCount = async (table, col, extra = '') => {
        const q = async (w) => await c(`SELECT COUNT(*) AS count FROM ${table} WHERE ${col} >= datetime('now', ?)${extra ? ' AND ' + extra : ''}`, [w]);
        const prev = await c(`SELECT COUNT(*) AS count FROM ${table} WHERE ${col} >= datetime('now', '-14 days') AND ${col} < datetime('now', '-7 days')${extra ? ' AND ' + extra : ''}`);
        return { d: await q('-1 day'), w: await q('-7 days'), m: await q('-30 days'), pw: prev };
    };
    // Rolling day/week/month SUMS (for value metrics like Vibes tipped).
    const winSum = async (table, col, tsCol, extra = '') => {
        const q = async (w) => await c(`SELECT COALESCE(SUM(${col})::float8, 0) AS count FROM ${table} WHERE ${tsCol} >= datetime('now', ?)${extra ? ' AND ' + extra : ''}`, [w]);
        const prev = await c(`SELECT COALESCE(SUM(${col})::float8, 0) AS count FROM ${table} WHERE ${tsCol} >= datetime('now', '-14 days') AND ${tsCol} < datetime('now', '-7 days')${extra ? ' AND ' + extra : ''}`);
        return { d: await q('-1 day'), w: await q('-7 days'), m: await q('-30 days'), pw: prev };
    };
    // New streamers in a window: people whose first stream falls in it, so "+N" on the chip adds to its headcount
    // (and matches the chart). Distinct people who streamed in the window is `streamedWeek`.
    const streamersWin = async () => await winCount(`(${FIRST_STREAMS}) first_streams`, 'created_at');
    // Hours watched in a window (watch-time heartbeats are minutes).
    const hoursWin = async () => {
        const m = await winSum('watch_time', 'minutes_watched', 'created_at');
        return { d: Math.round(m.d / 60), w: Math.round(m.w / 60), m: Math.round(m.m / 60), pw: Math.round(m.pw / 60) };
    };
    return {
        // ── Right-now + community-economy metrics ────────────────
        // Native viewers across everything currently live.
        viewersNow: await c(`SELECT COALESCE(SUM(viewer_count)::float8, 0) AS count FROM streams s WHERE is_live = 1 AND ${listedSql('s')}`),
        // Community time actually spent watching (watch-time heartbeats → hours).
        hoursWatched: Math.round(await c(`SELECT COALESCE(SUM(minutes_watched)::float8, 0) AS count FROM watch_time`) / 60),
        // Vibes tipped to channels (channel_tips: on-site, PowerChat and OpenVibe.Tips; bit-style, 100 = $1).
        vibesTipped: await c(`SELECT COALESCE(SUM(amount)::float8, 0) AS count FROM channel_tips WHERE created_at >= ?`, [vibesSince]),
        // Channel subscriptions and Vibes bought are OpenVibe.Billing's (home/routes.js fills them; null until it answers).
        activeSubs: null,
        // Channel points earned by viewers across every channel (watch/chat/follow bonuses).
        pointsEarned: await c(`SELECT COALESCE(SUM(amount)::float8, 0) AS count FROM coin_transactions WHERE amount > 0`),
        // …and spent back on channel rewards.
        pointsSpent: await c(`SELECT COALESCE(-SUM(amount)::float8, 0) AS count FROM coin_transactions WHERE amount < 0`),
        // Reward redemptions that stuck (not rejected / refunded).
        redemptions: await c(`SELECT COUNT(*) AS count FROM coin_redemptions WHERE status NOT IN ('rejected', 'refunded')`),
        // Distinct people who have tipped someone.
        supporters: await c(`SELECT COUNT(DISTINCT ${TIP_SUPPORTER}) AS count FROM channel_tips WHERE created_at >= ?`, [vibesSince]),
        vibesBought: null,
        // The day the Vibes numbers count from (the 10-17 relaunch reset, site setting stats_vibes_reset_at), so the
        // home can say "none yet since 17 Oct" instead of four bare zeros. Null when there was no reset.
        economySince: vibesSince.startsWith('1970') ? null : vibesSince.slice(0, 10),
        // Donation goals: currently running + ever reached.
        goalsActive: await c(`SELECT COUNT(*) AS count FROM donation_goals WHERE is_active = 1`),
        goalsReached: await c(`SELECT COUNT(*) AS count FROM donation_goals WHERE reached_at IS NOT NULL OR current_amount >= target_amount`),
        // VODs, clips, pastes and archived hours are counted by OpenVibe.Media and OpenVibe.Community
        // (media-proxy/lookups.js withArchiveStats fills these); null until one of them answers.
        vods: null,
        clips: null,
        liveSessions: await c(`SELECT COUNT(*) AS count FROM streams`),
        streamers: await c(`SELECT COUNT(DISTINCT s.user_id) AS count FROM streams s JOIN users u ON u.id = s.user_id WHERE COALESCE(u.is_test, 0) = 0`),
        // Distinct people who went live in the last seven days, and the seven before.
        streamedWeek: await c(`SELECT COUNT(DISTINCT s.user_id) AS count FROM streams s JOIN users u ON u.id = s.user_id WHERE COALESCE(u.is_test, 0) = 0 AND s.created_at >= datetime('now', '-7 days')`),
        prevStreamedWeek: await c(`SELECT COUNT(DISTINCT s.user_id) AS count FROM streams s JOIN users u ON u.id = s.user_id WHERE COALESCE(u.is_test, 0) = 0 AND s.created_at >= datetime('now', '-14 days') AND s.created_at < datetime('now', '-7 days')`),
        // OpenVibe.Chat owns chat_messages (roadmap T3): the total comes from Chat's read API.
        // A Chat outage answers the cache, else null — never a 500 for the home page.
        chatMessages: await (async () => { try { const s = await require('../chat/chat-reads').siteStatsPeek(); return s && s.messages != null ? s.messages : null; } catch { return null; } })(),
        users: await c(`SELECT COUNT(*) AS count FROM users WHERE COALESCE(is_banned, 0) = 0 AND COALESCE(is_test, 0) = 0`),
        anons: await c(`SELECT COUNT(*) AS count FROM anon_ip_mappings`),
        follows: await c(`SELECT COUNT(*) AS count FROM follows`),
        // No platform-wide emote total: OpenVibe.Chat owns `emotes` (roadmap T3) and exposes counts
        // per channel only (server/chat/moderation-client.js getEmoteCount), so there is nothing but
        // the old table to answer a site-wide number. null (as the other external figures above); the
        // key stays for the mixed-version window (test/n-1.test.js: the old client reads stats.emotes).
        emotes: null,
        pastes: null,
        aiMemories: await c(`SELECT COUNT(*) AS count FROM stream_memories`),
        pasteImages: null,
        pasteText: null,
        // Total hours of video the platform has archived (OpenVibe.Media's figure).
        streamHours: null,
        // Active chatters this week across EVERYONE — registered users, anons, and relay chatters.
        // OpenVibe.Chat counts them (stats kind 'site' over the window); Live's own tables when Live
        // runs chat. The peek answers the last good count or null (never a mirror scan or a 500);
        // the hero treats null as unknown.
        weeklyActive: await (async () => { try { const s = await require('../chat/chat-reads').windowStatsPeek({ since: nowMs - 7 * 86400000 }); return s && s.chatters != null ? s.chatters : null; } catch { return null; } })(),
        // New unique visitors this week (first-seen anon fingerprints) — a proxy for people who
        // showed up, not just those who chatted.
        weeklyVisitors: await c(`SELECT COUNT(*) AS count FROM anon_ip_mappings WHERE created_at >= datetime('now', '-7 days')`),
        // The same two windows again, shifted back a week, so the hero can say whether this week
        // beat last week rather than just how big it was.
        prevWeeklyVisitors: await c(`SELECT COUNT(*) AS count FROM anon_ip_mappings WHERE created_at >= datetime('now', '-14 days') AND created_at < datetime('now', '-7 days')`),
        prevWeeklyActive: await (async () => { try { const s = await require('../chat/chat-reads').windowStatsPeek({ since: nowMs - 14 * 86400000, until: nowMs - 7 * 86400000 }); return s && s.chatters != null ? s.chatters : null; } catch { return null; } })(),
        liveNow: await c(`SELECT COUNT(*) AS count FROM streams s WHERE is_live = 1 AND ${listedSql('s')}`),
        // Rolling last-day / week / month deltas ({ d, w, m }) for the hero stat tooltips + subs.
        recent: {
            users: await winCount('users', 'created_at', 'COALESCE(is_banned, 0) = 0'),
            anons: await winCount('anon_ip_mappings', 'created_at'),
            sessions: await winCount('streams', 'created_at'),
            vods: null,     // OpenVibe.Media (withArchiveStats)
            clips: null,
            aiMoments: await winCount('stream_memories', 'created_at'),
            // OpenVibe.Chat's message counts over each window (Live's own tables when Live runs chat).
            messages: await (async () => {
                const w = async (o) => { try { const s = await require('../chat/chat-reads').windowStatsPeek(o); return s && s.messages != null ? s.messages : null; } catch { return null; } };
                return {
                    d: await w({ since: nowMs - 86400000 }),
                    w: await w({ since: nowMs - 7 * 86400000 }),
                    m: await w({ since: nowMs - 30 * 86400000 }),
                    pw: await w({ since: nowMs - 14 * 86400000, until: nowMs - 7 * 86400000 }),
                };
            })(),
            hours: null,    // OpenVibe.Media
            streamers: await streamersWin(),
            hoursWatched: await hoursWin(),
            // Live's `emotes` copy was unread since N+2 and is now dropped, so the
            // deltas are zero. The key stays for the N-1 client, which reads stats.recent.emotes.
            emotes: { d: 0, w: 0, m: 0, pw: 0 },
            goals: await winCount('donation_goals', 'created_at'),
            // Distinct people who tipped in each window — a headcount, like streamers.
            supporters: await (async () => {
                const q = async (a, b) => await c(`SELECT COUNT(DISTINCT ${TIP_SUPPORTER}) AS count FROM channel_tips WHERE created_at >= datetime('now', ?)${b ? " AND created_at < datetime('now', ?)" : ''}`, b ? [a, b] : [a]);
                return { d: await q('-1 day'), w: await q('-7 days'), m: await q('-30 days'), pw: await q('-14 days', '-7 days') };
            })(),
            vibes: await winSum('channel_tips', 'amount', 'created_at', `created_at >= '${vibesSince}'`),
            points: await winSum('coin_transactions', 'amount', 'created_at', 'amount > 0'),
            pointsSpent: await winSum('coin_transactions', '-amount', 'created_at', 'amount < 0'),
            redemptions: await winCount('coin_redemptions', 'created_at', "status NOT IN ('rejected', 'refunded')"),
            vibesBought: null,
            subs: null,
            follows: await winCount('follows', 'created_at'),
        },
    };
}

// ── Channel helpers ──────────────────────────────────────────

async function getChannelByUserId(userId) {
    return await get('SELECT * FROM channels WHERE user_id = ?', [userId]);
}
/**
 * Whether OpenVibe's AI may derive Moments (auto-clips, AI moment pastes, AI-written recaps) from
 * this account's streams: the channel's ai_derivation_enabled, on by default and for an account
 * with no channel row. Read by every job that makes them (roadmap 33.7).
 */
async function isAiDerivationEnabled(userId) {
    if (userId == null || userId === '') return true;
    try {
        const row = await get('SELECT ai_derivation_enabled FROM channels WHERE user_id = ?', [userId]);
        return !row || row.ai_derivation_enabled == null || Number(row.ai_derivation_enabled) !== 0;
    } catch { return true; }
}
/**
 * Strict consent check: only a positive user id whose channel row explicitly has ai_derivation_enabled = 1/true
 * is allowed. Missing row, missing/null/wrong-shape column, a disabled value or any lookup error answers false.
 */
async function isAiDerivationEnabledStrict(userId, lookup) {
    const raw = typeof userId === 'number' ? userId : (typeof userId === 'string' && /^\d+$/.test(userId.trim()) ? Number(userId.trim()) : NaN);
    if (!Number.isSafeInteger(raw) || raw <= 0) return false;
    try {
        const query = typeof lookup === 'function' ? lookup : get;
        const row = await query('SELECT ai_derivation_enabled FROM channels WHERE user_id = ?', [raw]);
        if (!row || typeof row !== 'object' || !Object.prototype.hasOwnProperty.call(row, 'ai_derivation_enabled')) return false;
        const value = row.ai_derivation_enabled;
        return value === true || value === 1 || value === '1';
    } catch { return false; }
}
// Batched lookup → { userId: channelRow }. Avoids the N+1 in the live-streams list
// (one query for all channels instead of one per stream).
async function getChannelsByUserIds(userIds) {
    const ids = [...new Set((userIds || []).filter(v => v != null))];
    if (!ids.length) return {};
    const rows = await all(`SELECT * FROM channels WHERE user_id IN (${ids.map(() => '?').join(',')})`, ids);
    const map = {};
    for (const r of rows) map[r.user_id] = r;
    return map;
}

// A streamer's Channel Points config (custom name/icon + earn/game intervals), with defaults.
async function getChannelPointsConfig(streamerId) {
    const ch = await getChannelByUserId(streamerId) || {};
    const n = (v, d) => (Number.isFinite(Number(v)) ? Number(v) : d);
    return {
        name: (ch.cp_name || 'Channel Points').toString().slice(0, 32),
        icon: (ch.cp_icon || 'fa-coins').toString(),
        watch_interval_min: Math.max(1, n(ch.cp_watch_interval_min, 5)),
        watch_amount: Math.max(0, n(ch.cp_watch_amount, 10)),
        game_interval_min: Math.max(0, n(ch.cp_game_interval_min, 0)),
    };
}
async function setChannelPointsConfig(streamerId, fields) {
    const ch = await ensureChannel(streamerId);
    if (!ch) return;
    const map = { name: 'cp_name', icon: 'cp_icon', watch_interval_min: 'cp_watch_interval_min', watch_amount: 'cp_watch_amount', game_interval_min: 'cp_game_interval_min' };
    const cols = [], vals = [];
    for (const k in map) if (fields[k] !== undefined) { cols.push(`${map[k]} = ?`); vals.push(fields[k]); }
    if (!cols.length) return;
    vals.push(ch.id);
    await run(`UPDATE channels SET ${cols.join(', ')} WHERE id = ?`, vals);
}

async function getPublicChannelByUserId(userId) {
    return get(`SELECT c.*, u.username, u.display_name, u.avatar_url, u.profile_color, u.bio, u.stream_key, u.role, u.is_owner
        FROM channels c JOIN users u ON c.user_id = u.id WHERE c.user_id = ?`, [userId]);
}

async function getChannelByUsername(username) {
    return await get(`
        SELECT c.*, u.username, u.display_name, u.avatar_url, u.profile_color, u.bio, u.stream_key, u.role, u.is_owner
        FROM channels c
        JOIN users u ON c.user_id = u.id
        WHERE lower(u.username) = lower(?)
    `, [username]);
}

async function createChannel({ user_id, title, description, category, protocol }) {
    return await run(
        `INSERT INTO channels (user_id, title, description, category, protocol)
         VALUES (?, ?, ?, ?, ?) ON CONFLICT DO NOTHING RETURNING id`,
        [user_id, title || 'Untitled Channel', description || '', category || null, protocol || 'webrtc']
    );
}

async function updateChannel(userId, fields) {
    const updates = [];
    const params = [];
    for (const [key, val] of Object.entries(fields)) {
        if (val !== undefined && ['title', 'description', 'category', 'tags', 'protocol', 'is_nsfw', 'force_nsfw', 'auto_record', 'vod_recording_enabled', 'force_vod_recording_disabled', 'offline_banner_url', 'panels', 'emote_sources', 'weather_zip', 'weather_detail', 'weather_show_location', 'offline_screen_type', 'offline_screen_url', 'offline_html', 'offline_css', 'hide_ai_overview', 'ai_overview_pref', 'chat_language', 'ai_derivation_enabled', 'default_vod_visibility', 'default_clip_visibility', 'social_links', 'bot_robot_id', 'bot_controls_mode'].includes(key)) {
            updates.push(`${key} = ?`);
            params.push(['tags', 'panels', 'emote_sources'].includes(key) ? (typeof val === 'string' ? val : JSON.stringify(val)) : val);
        }
    }
    if (updates.length === 0) return;
    updates.push('updated_at = ov_now()');
    params.push(userId);
    return await run(`UPDATE channels SET ${updates.join(', ')} WHERE user_id = ?`, params);
}

// Set a user's bio (profile blurb). Used by the About-tab editor, including mods
// editing a streamer's About when the streamer has allowed it.
async function setUserBio(userId, bio) {
    return await run('UPDATE users SET bio = ? WHERE id = ?', [String(bio == null ? '' : bio).slice(0, 500), userId]);
}

async function ensureChannel(userId) {
    let ch = await getChannelByUserId(userId);
    if (!ch) {
        const user = await getUserById(userId);
        await createChannel({ user_id: userId, title: `${user?.display_name || user?.username}'s Channel` });
        ch = await getChannelByUserId(userId);
    }
    return ch;
}

async function getChannelVodRecordingPolicyByUserId(userId, managedStreamId = null) {
    const channel = await getChannelByUserId(userId);
    let recordingEnabled = !channel
        ? true
        : !!channel.vod_recording_enabled && !channel.force_vod_recording_disabled;
    // Per-stream override: a slot can disable VOD recording for just that stream.
    if (recordingEnabled && managedStreamId) {
        try {
            const ms = await get('SELECT slot_vod_recording_enabled FROM managed_streams WHERE id = ?', [managedStreamId]);
            if (ms && ms.slot_vod_recording_enabled === 0) recordingEnabled = false;
        } catch { /* keep channel-level */ }
    }
    return {
        channel,
        recordingEnabled,
        forcedDisabled: !!channel?.force_vod_recording_disabled,
    };
}
// Resolve what (if anything) the server should record for a live stream, from the per-slot
// VOD + clip toggles:
//   'vod'   → VOD recording is on: record + publish a full VOD (clips cut from it too).
//   'clips' → VOD off but clipping on: record an EPHEMERAL rolling file just to serve clips;
//             never published, deleted when the stream ends.
//   'none'  → both off: don't record at all. (Live thumbnails, AI vision and audio memories
//             still run — they tap the live feed directly, not the VOD recording.)
async function resolveStreamRecordingMode(stream) {
    if (!stream) return 'none';
    let vodEnabled = false;
    try { vodEnabled = (await getChannelVodRecordingPolicyByUserId(stream.user_id, stream.managed_stream_id)).recordingEnabled; } catch { /* */ }
    if (vodEnabled) return 'vod';
    let clipsEnabled = true;
    try { clipsEnabled = await isStreamClipRecordingEnabled(stream); } catch { /* */ }
    return clipsEnabled ? 'clips' : 'none';
}
// Effective VOD/clip visibility for a stream: per-slot setting first, else channel, else public.
// An agent stream's recording and clips are never more visible than the stream (plan 319): a private or unlisted
// agent stream records private (Media's ids are numbers, so "unlisted" there would be a guessable link to a private
// screen), and only a public one takes the slot or channel default. A lookup that fails is private, never public;
// strict: it throws instead (ai/frame-visibility.js sends no picture on it).
const SLOT_VISIBILITY_SQL = (column) => `SELECT ms.${column} AS slot_visibility, ms.kind, a.visibility AS agent_visibility
    FROM managed_streams ms LEFT JOIN agent_streams a ON a.managed_stream_id = ms.id WHERE ms.id = ?`;
async function resolveSlotVisibility(stream, column, { strict = false } = {}) {
    try {
        if (stream && stream.managed_stream_id) {
            const ms = await get(SLOT_VISIBILITY_SQL(column), [stream.managed_stream_id]);
            if (ms && ms.kind === 'agent' && ms.agent_visibility !== 'public') return 'private';
            if (ms && ms.slot_visibility) return ms.slot_visibility;
        }
        const ch = stream && await getChannelByUserId(stream.user_id);
        if (ch && ch[column]) return ch[column];
    } catch (e) { if (strict) throw e; return 'private'; }
    return 'public';
}
async function resolveStreamVodVisibility(stream, opts) { return await resolveSlotVisibility(stream, 'default_vod_visibility', opts); }
async function resolveStreamClipVisibility(stream) { return await resolveSlotVisibility(stream, 'default_clip_visibility'); }
// Whether clip creation is enabled for a stream's slot (per-stream toggle).
async function isStreamClipRecordingEnabled(stream) {
    try {
        if (stream && stream.managed_stream_id) {
            const ms = await get('SELECT slot_clip_recording_enabled FROM managed_streams WHERE id = ?', [stream.managed_stream_id]);
            if (ms && ms.slot_clip_recording_enabled === 0) return false;
        }
    } catch { /* default enabled */ }
    return true;
}

// ── RobotStreamer integration helpers ───────────────────────

async function getRobotStreamerIntegrationByUserId(userId) {
    // A legacy account-level row (no slot binding). It applies to no stream any more:
    // scripts/rs-integrations-to-slots.js moves these onto slots. Read only to report them.
    return await get('SELECT * FROM robotstreamer_integrations WHERE user_id = ? AND managed_stream_id IS NULL', [userId]);
}

async function getRobotStreamerIntegrationBySlot(userId, managedStreamId) {
    if (!managedStreamId) return null;
    return await get('SELECT * FROM robotstreamer_integrations WHERE user_id = ? AND managed_stream_id = ?', [userId, managedStreamId]);
}

/**
 * The RobotStreamer sign-ins this person saved on their own slots (newest first), with each slot's
 * title. Account-level rows (no slot) and rows of a slot that is not theirs are left out. Rows carry
 * the token: callers never send them on as they are.
 */
async function listRobotStreamerSignInsByUserId(userId) {
    return await all(`SELECT r.*, m.title AS slot_title FROM robotstreamer_integrations r
        JOIN managed_streams m ON m.id = r.managed_stream_id AND m.user_id = r.user_id
        WHERE r.user_id = ? AND r.token IS NOT NULL AND r.token <> ''
        ORDER BY r.updated_at DESC NULLS LAST, r.id DESC LIMIT 200`, [userId]);
}

// Users already warned about an unmigrated account-level row (once per process each).
const _rsAccountRowWarned = new Set();

/**
 * The RobotStreamer config a stream on this slot uses: the slot's own row, and nothing else.
 * No slot (a legacy session) or a slot without a row means no RobotStreamer. An account-level
 * row that has not been moved onto a slot yet is logged and skipped, never used: that fallback
 * sent every slot without its own row to the same robot.
 */
async function getRobotStreamerIntegrationForStream(userId, managedStreamId) {
    const row = managedStreamId ? await getRobotStreamerIntegrationBySlot(userId, managedStreamId) : null;
    if (row) return row;
    try {
        if (!_rsAccountRowWarned.has(userId)) {
            const legacy = await getRobotStreamerIntegrationByUserId(userId);
            if (legacy) {
                _rsAccountRowWarned.add(userId);
                console.warn(`[RS] User ${userId} has an account-level RobotStreamer row (${legacy.id}) that applies to no stream; skipped. Bind it to a slot with scripts/rs-integrations-to-slots.js.`);
            }
        }
    } catch { /* reporting only */ }
    return null;
}

// After a passthrough ended (server/integrations/rs-signoff.js): when it ended (ms), until RobotStreamer shows the
// robot offline, so a restart of Live looks again. Cleared only for that very end: a newer one stays.
async function markRobotStreamerEnded(integrationId, atMs) {
    await run('UPDATE robotstreamer_integrations SET passthrough_ended_at = ? WHERE id = ?', [atMs, integrationId]);
}
async function clearRobotStreamerEnded(integrationId, atMs) {
    await run('UPDATE robotstreamer_integrations SET passthrough_ended_at = NULL WHERE id = ? AND passthrough_ended_at = ?', [integrationId, atMs]);
}
async function listRobotStreamerEndedSince(sinceMs) {
    return await all(`SELECT id, user_id, robot_id, token, passthrough_ended_at FROM robotstreamer_integrations
        WHERE passthrough_ended_at > ? AND token IS NOT NULL AND robot_id IS NOT NULL ORDER BY passthrough_ended_at`, [sinceMs]);
}
/** Does a live stream's slot send to this robot (its RobotStreamer row on)? */
async function robotStreamerRobotWanted(robotId) {
    return !!(await get(`SELECT 1 AS wanted FROM robotstreamer_integrations r JOIN streams s
        ON s.user_id = r.user_id AND s.managed_stream_id = r.managed_stream_id AND s.is_live = 1
        WHERE r.robot_id = ? AND r.enabled = 1 LIMIT 1`, [String(robotId)]));
}

async function deleteRobotStreamerIntegrationForSlot(userId, managedStreamId) {
    if (!managedStreamId) return;
    await run('DELETE FROM robotstreamer_integrations WHERE user_id = ? AND managed_stream_id = ?', [userId, managedStreamId]);
}

// Discovery is allowed to refresh addresses for the row it read, but never to insert a
// deleted slot or replace a newer binding or operator preference.
async function refreshRobotStreamerIntegrationIfCurrent(saved, fields) {
    return await get(
        `UPDATE robotstreamer_integrations SET owner_id = ?, owner_name = ?, stream_name = ?,
            chat_url = ?, control_url = ?, rtc_sfu_url = ?, last_validated_at = ?, updated_at = ov_now()
         WHERE id = ? AND user_id = ? AND managed_stream_id = ? AND token = ? AND robot_id = ?
           AND enabled IS NOT DISTINCT FROM ? AND mirror_chat IS NOT DISTINCT FROM ?
           AND updated_at IS NOT DISTINCT FROM ?
         RETURNING *`,
        [fields.owner_id, fields.owner_name, fields.stream_name, fields.chat_url, fields.control_url,
            fields.rtc_sfu_url, fields.last_validated_at, saved.id, saved.user_id, saved.managed_stream_id,
            saved.token, saved.robot_id, saved.enabled, saved.mirror_chat, saved.updated_at],
    );
}

async function upsertRobotStreamerIntegration(userId, fields, managedStreamId = null) {
    const allowed = new Set([
        'enabled',
        'mirror_chat',
        'token',
        'robot_id',
        'owner_id',
        'chat_url',
        'control_url',
        'rtc_sfu_url',
        'stream_name',
        'owner_name',
        'last_validated_at',
        'button_presses',
    ]);
    // RobotStreamer is configured per stream slot; account-level rows are no longer written.
    const slotId = managedStreamId || null;
    if (!slotId) throw new Error('RobotStreamer settings belong to a stream slot (managed_stream_id is required)');
    const existing = await getRobotStreamerIntegrationBySlot(userId, slotId);
    const filtered = Object.entries(fields || {}).filter(([key, val]) => allowed.has(key) && val !== undefined);

    if (!filtered.length) return existing;

    if (existing) {
        const updates = [];
        const params = [];
        for (const [key, val] of filtered) {
            updates.push(`${key} = ?`);
            params.push(val);
        }
        updates.push('updated_at = ov_now()');
        params.push(userId, slotId);
        await run(`UPDATE robotstreamer_integrations SET ${updates.join(', ')} WHERE user_id = ? AND managed_stream_id IS NOT DISTINCT FROM ?`, params);
    } else {
        const keys = ['user_id', 'managed_stream_id', ...filtered.map(([key]) => key), 'updated_at'];
        const placeholders = keys.map(() => '?').join(', ');
        const params = [userId, slotId, ...filtered.map(([, val]) => val), new Date().toISOString()];
        await run(
            `INSERT INTO robotstreamer_integrations (${keys.join(', ')}) VALUES (${placeholders})`,
            params,
        );
    }

    return await getRobotStreamerIntegrationBySlot(userId, slotId);
}

// ── Restream Destination helpers ─────────────────────────────

async function getRestreamDestinationsByUserId(userId) {
    return await all('SELECT * FROM restream_destinations WHERE user_id = ? ORDER BY created_at', [userId]);
}

// Circuit breaker: escalating cooldown after repeated go-live failures for a destination.
// 1st → 15m, 2nd → 1h, 3rd → 6h, 4th+ → 24h. Returns the new cooldown_until (ms epoch).
async function markRestreamDestinationFailure(id, error) {
    try {
        const row = await get('SELECT consecutive_failures FROM restream_destinations WHERE id = ?', [id]);
        const n = ((row && row.consecutive_failures) || 0) + 1;
        const mins = n <= 1 ? 15 : n === 2 ? 60 : n === 3 ? 360 : 1440;
        await run(`UPDATE restream_destinations SET consecutive_failures = ?, last_error = ?, last_failed_at = ov_now(),
             cooldown_until = datetime('now', ?) WHERE id = ?`,
            [n, String(error || 'restream failed to go live').slice(0, 300), `+${mins} minutes`, id]);
        return { failures: n, cooldownMinutes: mins };
    } catch { return null; }
}
async function clearRestreamDestinationCooldown(id) {
    try { await run('UPDATE restream_destinations SET consecutive_failures = 0, cooldown_until = NULL, last_error = NULL WHERE id = ?', [id]); } catch { /* */ }
}
// Remaining cooldown in ms (0 if not cooling down).
function restreamDestinationCooldownMs(dest) {
    try {
        if (!dest || !dest.cooldown_until) return 0;
        const until = new Date(String(dest.cooldown_until).replace(' ', 'T') + 'Z').getTime();
        return until > Date.now() ? (until - Date.now()) : 0;
    } catch { return 0; }
}

async function getRestreamDestinationById(id) {
    return await get('SELECT * FROM restream_destinations WHERE id = ?', [id]);
}

async function createRestreamDestination(userId, fields) {
    const result = await run(
        `INSERT INTO restream_destinations (user_id, managed_stream_id, platform, name, server_url, stream_key, enabled, auto_start, quality_preset,
         custom_video_bitrate, custom_audio_bitrate, custom_fps, custom_encoder_preset, srt_latency_ms, srt_passphrase, channel_url, chat_relay, powerchat_relay, powerchat_count_views, connection_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
        [userId, fields.managed_stream_id || null, fields.platform, fields.name || null, fields.server_url || null,
         fields.stream_key || null, fields.enabled ?? 1, fields.auto_start ?? 0,
         fields.quality_preset || 'auto',
         fields.custom_video_bitrate ?? null, fields.custom_audio_bitrate ?? null,
         fields.custom_fps ?? null, fields.custom_encoder_preset || null,
         fields.srt_latency_ms ?? null, fields.srt_passphrase || null,
         fields.channel_url || null, fields.chat_relay ? 1 : 0, fields.powerchat_relay === 0 ? 0 : 1, fields.powerchat_count_views === 0 ? 0 : 1,
         fields.connection_id ?? null]
    );
    return await get('SELECT * FROM restream_destinations WHERE id = ?', [result.lastInsertRowid]);
}

async function updateRestreamDestination(id, fields, expectedRevision = null) {
    const allowed = new Set(['name', 'server_url', 'stream_key', 'enabled', 'auto_start', 'quality_preset',
        'custom_video_bitrate', 'custom_audio_bitrate', 'custom_fps', 'custom_encoder_preset', 'srt_latency_ms', 'srt_passphrase',
        'channel_url', 'chat_relay', 'powerchat_relay', 'powerchat_count_views', 'managed_stream_id', 'connection_id', 'keep_title']);
    const filtered = Object.entries(fields || {}).filter(([key]) => allowed.has(key));
    if (!filtered.length) return await getRestreamDestinationById(id);

    const updates = filtered.map(([key]) => `${key} = ?`);
    updates.push('updated_at = ov_now()', 'revision = revision + 1');
    const params = [...filtered.map(([, val]) => val), id];
    let where = 'id = ?';
    if (expectedRevision != null) {
        where += ' AND revision = ?';
        params.push(Number(expectedRevision));
    }

    const res = await run(`UPDATE restream_destinations SET ${updates.join(', ')} WHERE ${where}`, params);
    if (expectedRevision != null && !res.changes) return null;
    return await getRestreamDestinationById(id);
}

/** What the site said the last time a title was sent to it (null: it took it). Not an edit: the revision stays. */
async function setRestreamDestinationPageError(id, text) {
    await run('UPDATE restream_destinations SET page_error = ? WHERE id = ?', [text == null ? null : String(text).slice(0, 300), id]);
}

async function deleteRestreamDestination(id) {
    return await run('DELETE FROM restream_destinations WHERE id = ?', [id]);
}

async function getRestreamDestinationsByManagedStream(managedStreamId) {
    return await all('SELECT * FROM restream_destinations WHERE managed_stream_id = ? ORDER BY created_at', [managedStreamId]);
}

/**
 * The destinations a stream on this slot may use, and nothing else: a slot gets only the
 * destinations bound to it; no slot (a legacy session) gets only the owner's unbound rows.
 * There is no fallback to every destination the account owns: that fallback started one
 * slot's auto-start destinations when the streamer went live on another slot.
 */
async function getRestreamDestinationsForSlot(userId, managedStreamId) {
    if (managedStreamId) {
        return await all('SELECT * FROM restream_destinations WHERE user_id = ? AND managed_stream_id = ? ORDER BY created_at', [userId, managedStreamId]);
    }
    return await all('SELECT * FROM restream_destinations WHERE user_id = ? AND managed_stream_id IS NULL ORDER BY created_at', [userId]);
}

// ── Platform OAuth connection helpers ────────────────────────

// ── Per-streamer channel points ("OpenCoins") ──
async function getChannelPoints(userId, streamerId) {
    if (!userId || !streamerId) return 0;
    const r = await get('SELECT balance FROM channel_points WHERE user_id = ? AND streamer_id = ?', [userId, streamerId]);
    return r ? r.balance : 0;
}
/**
 * Apply one channel-points event, keyed (ADR-012 rule 5): { applied, replayed, balance }.
 * A key seen before is a replay: nothing moves, and the same key for a different user, channel or
 * amount is refused. A debit (delta < 0) only happens when the balance covers it; a refused debit
 * leaves no log row, so the same key can be tried again later.
 */
async function applyChannelPoints({ userId, streamerId, delta, key, reason = null }) {
    if (!key || typeof key !== 'string') throw new TypeError('channel points: an idempotency key is required for every debit and credit');
    if (!userId || !streamerId || !Number.isInteger(delta) || delta === 0) {
        return { applied: false, replayed: false, balance: await getChannelPoints(userId, streamerId) };
    }
    const events = require('../events/stream-events');
    events.init();
    let announced = false;
    const result = await getDb().tx(async () => {
        const seen = await get('SELECT user_id, streamer_id, delta FROM channel_points_log WHERE idempotency_key = ?', [key]);
        if (seen) {
            if (seen.user_id !== userId || seen.streamer_id !== streamerId || seen.delta !== delta) {
                throw new Error(`channel points: idempotency key ${key} was already used for a different event`);
            }
            return { applied: false, replayed: true, balance: await getChannelPoints(userId, streamerId) };
        }
        if (delta < 0) {
            const res = await run(`UPDATE channel_points SET balance = balance + ?, updated_at = ov_now()
                             WHERE user_id = ? AND streamer_id = ? AND balance >= ?`, [delta, userId, streamerId, -delta]);
            if (!res.changes) return { applied: false, replayed: false, balance: await getChannelPoints(userId, streamerId) };
        } else {
            await run(`INSERT INTO channel_points (user_id, streamer_id, balance, updated_at)
                 VALUES (?, ?, ?, ov_now())
                 ON CONFLICT(user_id, streamer_id) DO UPDATE SET
                    balance = channel_points.balance + excluded.balance, updated_at = ov_now()`, [userId, streamerId, delta]);
        }
        await run('INSERT INTO channel_points_log (idempotency_key, user_id, streamer_id, delta, reason) VALUES (?, ?, ?, ?, ?)',
            [key, userId, streamerId, delta, reason ? String(reason).slice(0, 200) : null]);
        const balance = await getChannelPoints(userId, streamerId);
        const linked = await get("SELECT subject_id FROM linked_accounts WHERE service = 'network' AND user_id = ? AND subject_id IS NOT NULL ORDER BY id DESC LIMIT 1", [userId]);
        if (linked && /^usr_[0-9A-HJKMNP-TV-Z]{26}$/.test(linked.subject_id)) {
            announced = !!(await events.enqueue({
                event_type: 'live.balance.changed', actor: { type: 'service', id: 'live' },
                subject: { type: 'user', id: linked.subject_id }, visibility: 'subject', priority: 'important',
                payload: { currency: 'channel-points', streamer_id: streamerId, delta, balance, reason: reason || null },
            }));
        }
        return { applied: true, replayed: false, balance };
    });
    if (announced) events.kick();
    return result;
}
/** Credit channel points for one event (key required). Returns the new balance. */
async function addChannelPoints(userId, streamerId, amount, key, reason) {
    return (await applyChannelPoints({ userId, streamerId, delta: amount, key, reason })).balance;
}
/** Atomic spend for one event (key required): true if taken now or already taken under this key. */
async function deductChannelPoints(userId, streamerId, amount, key, reason) {
    if (!userId || !streamerId) return false;
    const r = await applyChannelPoints({ userId, streamerId, delta: -amount, key, reason });
    return r.applied || r.replayed;
}

// ── Kick chatroom-id cache (survives the Cloudflare-blocked v2 API) ──
async function getKickChannelCache(slug) {
    if (!slug) return null;
    return await get('SELECT * FROM kick_channel_cache WHERE slug = ?', [String(slug).toLowerCase()]);
}
async function setKickChannelCache(slug, chatroomId, kickChannelId) {
    if (!slug || !chatroomId) return;
    await run(`INSERT INTO kick_channel_cache (slug, chatroom_id, kick_channel_id, updated_at)
         VALUES (?, ?, ?, ov_now())
         ON CONFLICT(slug) DO UPDATE SET
            chatroom_id = excluded.chatroom_id,
            kick_channel_id = COALESCE(excluded.kick_channel_id, kick_channel_cache.kick_channel_id),
            updated_at = ov_now()`,
        [String(slug).toLowerCase(), chatroomId, kickChannelId || null]);
}

async function getPlatformConnection(userId, platform) {
    return await get('SELECT * FROM platform_connections WHERE user_id = ? AND platform = ?', [userId, platform]);
}

async function getPlatformConnectionById(id) {
    return await get('SELECT * FROM platform_connections WHERE id = ?', [id]);
}

async function getPlatformConnectionsByUserId(userId) {
    return await all('SELECT * FROM platform_connections WHERE user_id = ? ORDER BY platform', [userId]);
}

/** Insert-or-update a user's connection for a platform (UNIQUE user_id+platform). */
async function upsertPlatformConnection(userId, platform, fields) {
    const existing = await getPlatformConnection(userId, platform);
    const liveStatus = Object.prototype.hasOwnProperty.call(fields, 'live_status') ? (fields.live_status || null) : null;
    if (existing) {
        // A relink to another channel must never keep the previous channel's refresh token, and every relink is a new
        // generation so an in-flight token refresh for the old link cannot overwrite the new credentials. The channel
        // comparison is done atomically in the UPDATE against the row being written (never a pre-write read).
        const nextChannel = fields.platform_user_id || '';
        await run(`UPDATE platform_connections SET
                platform_user_id = ?, platform_username = ?, channel_url = ?,
                access_token = ?,
                refresh_token = CASE WHEN COALESCE(platform_user_id, '') <> '' AND COALESCE(platform_user_id, '') = ? THEN COALESCE(?, refresh_token) ELSE ? END,
                token_expires_at = ?, scope = ?, live_status = ?, generation = generation + 1, updated_at = ov_now()
             WHERE id = ?`,
            [fields.platform_user_id || null, fields.platform_username || null, fields.channel_url || null,
             fields.access_token || null, nextChannel, fields.refresh_token || null, fields.refresh_token || null,
             fields.token_expires_at || null, fields.scope || null, liveStatus, existing.id]);
        return await getPlatformConnectionById(existing.id);
    }
    const res = await run(`INSERT INTO platform_connections
            (user_id, platform, platform_user_id, platform_username, channel_url, access_token, refresh_token, token_expires_at, scope, live_status)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
        [userId, platform, fields.platform_user_id || null, fields.platform_username || null, fields.channel_url || null,
         fields.access_token || null, fields.refresh_token || null, fields.token_expires_at || null, fields.scope || null, liveStatus]);
    return await getPlatformConnectionById(res.lastInsertRowid);
}

/** Mark a linked account's live-streaming status (e.g. YouTube not enabled yet, or cleared). */
async function updatePlatformConnectionLiveStatus(id, liveStatus) {
    await run('UPDATE platform_connections SET live_status = ?, updated_at = ov_now() WHERE id = ?', [liveStatus || null, id]);
    return await getPlatformConnectionById(id);
}
/** The same write only while the connection still belongs to the captured channel (never an old channel's retry). */
async function updatePlatformConnectionLiveStatusIfChannel(id, liveStatus, channelId, expectedGeneration = null) {
    const params = [liveStatus || null, id, channelId || ''];
    let where = "id = ? AND COALESCE(platform_user_id, '') = ?";
    if (expectedGeneration != null) { where += ' AND generation = ?'; params.push(Number(expectedGeneration)); }
    const res = await run(`UPDATE platform_connections SET live_status = ?, updated_at = ov_now() WHERE ${where}`, params);
    if (!res.changes) return null;
    return await getPlatformConnectionById(id);
}

/** Persist refreshed tokens for a connection, only while it is still the captured generation (never after a relink). */
async function updatePlatformConnectionTokens(id, { access_token, refresh_token, token_expires_at, scope }, expectedGeneration = null) {
    const params = [access_token || null, refresh_token || null, token_expires_at || null, scope || null, id];
    let where = 'id = ?';
    if (expectedGeneration != null) { where += ' AND generation = ?'; params.push(Number(expectedGeneration)); }
    const res = await run(`UPDATE platform_connections SET
            access_token = ?, refresh_token = COALESCE(?, refresh_token),
            token_expires_at = ?, scope = COALESCE(?, scope), updated_at = ov_now()
         WHERE ${where}`, params);
    if (expectedGeneration != null && !res.changes) return null;
    return await getPlatformConnectionById(id);
}

async function deletePlatformConnection(userId, platform) {
    return await run('DELETE FROM platform_connections WHERE user_id = ? AND platform = ?', [userId, platform]);
}

// ── PowerChat connections (per-streamer OAuth grant) ─────────
async function getPowerchatConnection(userId) {
    return await get('SELECT * FROM powerchat_connections WHERE user_id = ?', [userId]) || null;
}
async function getPowerchatConnectionByUsername(username) {
    if (!username) return null;
    return await get('SELECT * FROM powerchat_connections WHERE LOWER(powerchat_username) = LOWER(?)', [String(username)]) || null;
}
async function getPowerchatConnectionByPcUserId(pcUserId) {
    if (!pcUserId) return null;
    return await get('SELECT * FROM powerchat_connections WHERE powerchat_user_id = ?', [String(pcUserId)]) || null;
}
async function upsertPowerchatConnection(userId, fields = {}) {
    const cols = ['powerchat_username', 'powerchat_user_id', 'access_token', 'refresh_token', 'token_expires_at', 'scope', 'tip_page_url', 'last_error'];
    const set = {};
    for (const c of cols) if (fields[c] !== undefined) set[c] = fields[c];
    const existing = await getPowerchatConnection(userId);
    if (existing) {
        const keys = Object.keys(set);
        if (!keys.length) return existing;
        await run(`UPDATE powerchat_connections SET ${keys.map(k => `${k} = ?`).join(', ')}, updated_at = ov_now() WHERE user_id = ?`,
            [...keys.map(k => set[k]), userId]);
    } else {
        const keys = Object.keys(set);
        await run(`INSERT INTO powerchat_connections (user_id${keys.length ? ', ' + keys.join(', ') : ''}) VALUES (?${keys.map(() => ', ?').join('')})`,
            [userId, ...keys.map(k => set[k])]);
    }
    return await getPowerchatConnection(userId);
}
// Atomically persist a rotated token pair. Reuse of an old refresh token revokes the
// whole family, so we always overwrite with the newest pair in one statement.
async function updatePowerchatTokens(userId, { access_token, refresh_token, token_expires_at, scope }) {
    return await run(
        `UPDATE powerchat_connections
         SET access_token = ?, refresh_token = COALESCE(?, refresh_token),
             token_expires_at = ?, scope = COALESCE(?, scope), last_error = NULL,
             updated_at = ov_now()
         WHERE user_id = ?`,
        [access_token, refresh_token || null, token_expires_at || null, scope || null, userId]
    );
}
async function setPowerchatConnectionError(userId, err) {
    return await run('UPDATE powerchat_connections SET last_error = ?, updated_at = ov_now() WHERE user_id = ?',
        [err ? String(err).slice(0, 300) : null, userId]);
}
async function deletePowerchatConnection(userId) {
    return await run('DELETE FROM powerchat_connections WHERE user_id = ?', [userId]);
}
// Webhook dedupe: returns true the FIRST time a delivery id is seen, false on repeats.
async function powerchatDeliveryIsNew(deliveryId, eventType) {
    if (!deliveryId) return true; // no id → can't dedupe; process (rare)
    const r = await run('INSERT INTO powerchat_webhook_deliveries (delivery_id, event_type) VALUES (?, ?) ON CONFLICT DO NOTHING', [String(deliveryId), eventType || null]);
    return r.changes > 0;
}
async function cleanupPowerchatDeliveries(days = 3) {
    try { return await run(`DELETE FROM powerchat_webhook_deliveries WHERE received_at < datetime('now', ?)`, [`-${Math.max(1, days)} days`]); }
    catch { return null; }
}

async function getUserProfile(userId) {
    const user = await get(`SELECT id, username, display_name, avatar_url, profile_color, role,
                      created_at, last_seen
                      FROM users WHERE id = ?`, [userId]);
    if (!user) return null;
    // The user's chat total is OpenVibe.Chat's; a synchronous peek answers the last good count, else
    // null while Chat refreshes in the background. The profile card omits the count when it is null.
    user.messageCount = await (async () => { try { return await require('../chat/chat-reads').userMessageCountPeek(userId); } catch { return null; } })();
    user.followerCount = (await get('SELECT COUNT(*) as c FROM follows WHERE streamer_id = ?', [userId]))?.c || 0;
    user.followingCount = (await get('SELECT COUNT(*) as c FROM follows WHERE follower_id = ?', [userId]))?.c || 0;
    return user;
}

async function updateUserAvatar(userId, avatarUrl, pasteId = null) {
    return await run('UPDATE users SET avatar_url = ?, avatar_paste_id = ?, updated_at = ov_now() WHERE id = ?', [avatarUrl, pasteId, userId]);
}

// resetAvatarsForPaste() removed — the media subsystem (vods/clips/pastes writes) moved to OpenVibe.Media.

// ── Follow helpers ───────────────────────────────────────────
// Reads of the projection of Network's follow graph; only server/social/network-follows.js writes it.

async function getFollowerCount(streamerId) {
    const row = await get('SELECT COUNT(*) as count FROM follows WHERE streamer_id = ?', [streamerId]);
    return row ? row.count : 0;
}

async function isFollowing(followerId, streamerId) {
    const row = await get('SELECT id FROM follows WHERE follower_id = ? AND streamer_id = ?',
        [followerId, streamerId]);
    return !!row;
}

async function getFollowerIds(streamerId) {
    return (await all('SELECT follower_id FROM follows WHERE streamer_id = ?', [streamerId]))
        .map(r => r.follower_id);
}

// ── Subscriptions (OpenVibe.Billing) ─────────────────────────
async function isActiveSubscriber(subscriberId, streamerId) {
    if (!subscriberId || !streamerId) return false;
    // Subscriber perks follow OpenVibe.Billing's entitlements (a short-lived cache, billing-actions.js).
    return require('../monetization/billing-actions').isSubscriberCached(subscriberId, streamerId);
}

// ── VODs and clips ───────────────────────────────────────────
// They live in OpenVibe.Media. Live asks for them through server/media-client.js and
// server/media-proxy/lookups.js; Live's own AI state for them is vod_ai_state / clip_ai_state.
// The legacy local vods/clips tables are frozen and unread: test/frozen-tables.test.js fails on
// a new write or read (register C-73; the drop procedure is in docs/vods-and-clips.md).

// ── Ban helpers ──────────────────────────────────────────────

async function isUserBanned(userId, streamId) {
    const ban = await get(`
        SELECT * FROM bans
        WHERE user_id = ?
        AND (stream_id = ? OR stream_id IS NULL)
        AND (expires_at IS NULL OR datetime(expires_at) > ov_now())
        LIMIT 1
    `, [userId, streamId]);
    return !!ban;
}

/**
 * IP bans: a `bans.ip_address` value is either one address (exact match) or a CIDR block
 * (`2601:601:9181:bb00::/64`, `203.0.113.0/24`) — a whole home network / carrier prefix.
 * CIDR rows are compiled into net.BlockList and cached briefly; exact rows stay a lookup.
 */
const _net = require('net');
let _cidrBans = { at: 0, list: [] };
function _normalizeBanIp(ip) {
    let s = String(ip || '').trim();
    if (s.startsWith('::ffff:') && _net.isIP(s.slice(7)) === 4) s = s.slice(7);
    return s;
}
async function _cidrBanList() {
    if (_cidrBans.list && Date.now() - _cidrBans.at < 15000) return _cidrBans.list;
    const rows = await all(`SELECT * FROM bans WHERE ip_address ILIKE '%/%' AND (expires_at IS NULL OR datetime(expires_at) > ov_now())`);
    const list = [];
    for (const r of rows) {
        const [addr, bitsStr] = String(r.ip_address).split('/');
        const fam = _net.isIP(addr), bits = parseInt(bitsStr, 10);
        if (!fam || !Number.isFinite(bits)) continue;
        const bl = new _net.BlockList();
        try { bl.addSubnet(addr, bits, fam === 6 ? 'ipv6' : 'ipv4'); } catch { continue; }
        list.push({ bl, fam, row: r });
    }
    _cidrBans = { at: Date.now(), list };
    return list;
}
function invalidateIpBanCache() { _cidrBans = { at: 0, list: [] }; }

/** The active site-wide (or this stream's) ban row for an IP, or null. */
async function getIpBan(ip, streamId) {
    const norm = _normalizeBanIp(ip);
    if (!norm) return null;
    const ban = await get(`
        SELECT * FROM bans
        WHERE ip_address IN (?, ?)
        AND (stream_id = ? OR stream_id IS NULL)
        AND (expires_at IS NULL OR datetime(expires_at) > ov_now())
        LIMIT 1
    `, [String(ip), norm, streamId]);
    if (ban) return ban;
    const fam = _net.isIP(norm);
    if (!fam) return null;
    for (const e of await _cidrBanList()) {
        if (e.fam !== fam) continue;
        if (e.row.stream_id !== null && e.row.stream_id !== undefined && e.row.stream_id !== streamId) continue;
        if (e.bl.check(norm, fam === 6 ? 'ipv6' : 'ipv4')) return e.row;
    }
    return null;
}

async function isIpBanned(ip, streamId) {
    return !!await getIpBan(ip, streamId);
}

/**
 * Lift everything that bans a user: the account flag and every bans row in their name
 * (account rows and any IP / network rows attached to them). Returns the removed rows.
 */
async function forgiveBan(userId) {
    // Site-level bans only. Bans a streamer placed on their own stream are theirs to lift, not the
    // site ban page's.
    const rows = await all('SELECT id, ip_address, stream_id, reason FROM bans WHERE user_id = ? AND stream_id IS NULL', [userId]);
    await run('UPDATE users SET is_banned = 0, ban_reason = NULL WHERE id = ?', [userId]);
    await run('DELETE FROM bans WHERE user_id = ? AND stream_id IS NULL', [userId]);
    invalidateIpBanCache();
    require('../auth/usernames').invalidateChannels();
    return rows;
}

// ── Cleanup ──────────────────────────────────────────────────

async function close() {
    if (db) {
        // Cached statements belong to this handle — they must not outlive it.
        clearStatementCache();
        const d = db;
        db = null;
        if (d !== globalThis.__ovLiveTestDb) await d.close();
    }
}

// ── Site Settings helpers ────────────────────────────────────

/** The config journal, when the boot has loaded it: a secret-class value's only copy (D11). */
function configJournal() {
    try {
        const sc = require('../admin/site-config');
        return typeof sc.hasStore === 'function' && sc.hasStore() ? sc : null;
    } catch { return null; }
}

/** The store's value for a secret-class key; the row's value is only a fallback before the store exists. */
async function storeSecret(key) {
    const sc = configJournal();
    if (!sc || sc.classify(key) !== 'secret') return undefined;
    return await sc.secretValue(key);
}

async function getSetting(key) {
    const secret = await storeSecret(key);
    if (secret !== undefined) return secret;
    return decodeSetting(await get('SELECT * FROM site_settings WHERE key = ?', [key]));
}

function decodeSetting(row) {
    if (!row) return null;
    switch (row.type) {
        case 'number': return Number(row.value);
        case 'boolean': return row.value === 'true';
        case 'json': try { return JSON.parse(row.value); } catch { return row.value; }
        default: return row.value;
    }
}

async function getSettingRow(key) {
    const row = await get('SELECT * FROM site_settings WHERE key = ?', [key]);
    if (row) {
        const secret = await storeSecret(key);
        if (secret !== undefined) row.value = typeof secret === 'string' ? secret : JSON.stringify(secret);
    }
    return row;
}

/** The rows as the admin settings page expects them: secret-class values from the store, never the legacy copy. */
async function getAllSettings() {
    const rows = await all('SELECT * FROM site_settings ORDER BY key');
    const sc = configJournal();
    if (sc) {
        for (const r of rows) {
            if (sc.classify(r.key) !== 'secret') continue;
            const secret = await sc.secretValue(r.key);
            if (secret !== undefined) r.value = typeof secret === 'string' ? secret : JSON.stringify(secret);
        }
    }
    return rows;
}

async function setSetting(key, value) {
    const strVal = typeof value === 'object' ? JSON.stringify(value) : String(value);
    const existing = await get('SELECT key FROM site_settings WHERE key = ?', [key]);
    if (existing) {
        return await run('UPDATE site_settings SET value = ?, updated_at = ov_now() WHERE key = ?', [strVal, key]);
    }
    return await run('INSERT INTO site_settings (key, value) VALUES (?, ?)', [key, strVal]);
}

async function deleteSetting(key) {
    return await run('DELETE FROM site_settings WHERE key = ?', [key]);
}

// ── Internal job/cache state (app_state) ─────────────────────
// Same KV shape as site_settings but for machine state (JSON blobs the AI jobs
// persist across restarts). Never listed in the admin panel — admin-editable
// config belongs in site_settings, job state belongs here.
async function getState(key) {
    const row = await get('SELECT value FROM app_state WHERE key = ?', [key]);
    return row ? row.value : null;
}
async function setState(key, value) {
    const strVal = typeof value === 'object' ? JSON.stringify(value) : String(value);
    return await run(`INSERT INTO app_state (key, value) VALUES (?, ?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = ov_now()`, [key, strVal]);
}
// Add entries to a JSON list kept in app_state, keeping the last `keep`, in one statement: two writers at once both
// land (a read and a later setState would lose one), and no other key is touched. `items` is one entry or a list of
// them, added in order. An entry with an `id` the stored list already holds is not added again, so two writers that
// both add the same owed entry add it once.
async function appendStateList(key, items, keep) {
    const n = Math.max(1, Math.floor(Number(keep)) || 1);
    const add = Array.isArray(items) ? items : [items];
    const first = JSON.stringify(add.slice(-n));
    return await run(`INSERT INTO app_state (key, value) VALUES (?, ?)
        ON CONFLICT(key) DO UPDATE SET updated_at = ov_now(), value = (
            SELECT COALESCE(jsonb_agg(t.e ORDER BY t.i), '[]'::jsonb)::text
            FROM (SELECT CASE WHEN jsonb_typeof(app_state.value::jsonb) = 'array' THEN app_state.value::jsonb ELSE '[]'::jsonb END AS l) o
            CROSS JOIN LATERAL (
                SELECT x.e, x.i FROM jsonb_array_elements(o.l || (
                    SELECT COALESCE(jsonb_agg(a.e ORDER BY a.i), '[]'::jsonb)
                    FROM jsonb_array_elements(?::jsonb) WITH ORDINALITY AS a(e, i)
                    WHERE a.e -> 'id' IS NULL
                       OR NOT EXISTS (SELECT 1 FROM jsonb_array_elements(o.l) AS s(e) WHERE s.e -> 'id' = a.e -> 'id'))
                ) WITH ORDINALITY AS x(e, i)
                ORDER BY x.i DESC LIMIT ?) t)`, [key, first, JSON.stringify(add), n]);
}
// Read, change and write one app_state JSON object under its row lock: `mutate(current)` gets the stored object ({}
// when there is none or it is not JSON) and returns the one to store. Two writers at once take turns, so the later
// one builds on what the earlier one stored instead of writing over it with a value it prepared before.
async function mergeState(key, mutate) {
    return await tx(async () => {
        await run(`INSERT INTO app_state (key, value) VALUES (?, '{}') ON CONFLICT (key) DO NOTHING`, [key]);
        const row = await get('SELECT value FROM app_state WHERE key = ? FOR UPDATE', [key]);
        let current = {};
        try { const p = JSON.parse((row && row.value) || '{}'); current = p && typeof p === 'object' && !Array.isArray(p) ? p : {}; } catch { current = {}; }
        const next = await mutate(current);
        const text = JSON.stringify(next && typeof next === 'object' ? next : {});
        await run('UPDATE app_state SET value = ?, updated_at = ov_now() WHERE key = ?', [text, key]);
        return text;
    });
}
async function deleteState(key) {
    return await run('DELETE FROM app_state WHERE key = ?', [key]);
}

// ── Verification Key helpers ─────────────────────────────────

async function createVerificationKey({ key, target_username, note, created_by }) {
    return await run(
        `INSERT INTO verification_keys (key, target_username, note, created_by) VALUES (?, ?, ?, ?) RETURNING id`,
        [key, target_username, note || '', created_by]
    );
}

async function getVerificationKeyByKey(key) {
    return await get('SELECT * FROM verification_keys WHERE key = ?', [key]);
}

async function getVerificationKeyByUsername(username) {
    return await get("SELECT * FROM verification_keys WHERE lower(target_username) = lower(?) AND status = 'active'", [username]);
}

async function getAllVerificationKeys() {
    return await all(`
        SELECT vk.*, u1.username as created_by_name, u2.username as used_by_name
        FROM verification_keys vk
        LEFT JOIN users u1 ON vk.created_by = u1.id
        LEFT JOIN users u2 ON vk.used_by = u2.id
        ORDER BY vk.created_at DESC
    `);
}

async function redeemVerificationKey(key, userId) {
    return await run(
        "UPDATE verification_keys SET status = 'used', used_by = ?, used_at = ov_now() WHERE key = ? AND status = 'active'",
        [userId, key]
    );
}

async function revokeVerificationKey(id) {
    return await run("UPDATE verification_keys SET status = 'revoked' WHERE id = ? AND status = 'active'", [id]);
}

async function isUsernameReserved(username) {
    const vk = await get("SELECT id FROM verification_keys WHERE lower(target_username) = lower(?) AND status = 'active'", [username]);
    return !!vk;
}

// ── AI chatbot config (per streamer) ─────────────────────────
const AI_CHATBOT_DEFAULTS = {
    enabled: 0,
    base_url: 'https://api.openai.com/v1',
    api_token: '',
    model: 'gpt-4o-mini',
    transcribe_enabled: 0,
    transcribe_model: 'whisper-1',
    num_bots: 3,
    post_interval_seconds: 45,
    persona: '',
    vision_enabled: 0,
};

async function getAiChatbotConfig(userId) {
    const row = await get('SELECT * FROM ai_chatbot_configs WHERE user_id = ?', [userId]);
    return row || { user_id: userId, ...AI_CHATBOT_DEFAULTS, last_validated_at: null };
}

async function upsertAiChatbotConfig(userId, fields) {
    const allowed = {
        enabled: (v) => (v ? 1 : 0),
        base_url: (v) => String(v || '').trim().slice(0, 500) || 'https://api.openai.com/v1',
        api_token: (v) => String(v || '').trim().slice(0, 400),
        model: (v) => String(v || '').trim().slice(0, 120) || 'gpt-4o-mini',
        transcribe_enabled: (v) => (v ? 1 : 0),
        transcribe_model: (v) => String(v || '').trim().slice(0, 120) || 'whisper-1',
        num_bots: (v) => Math.min(12, Math.max(1, parseInt(v, 10) || 3)),
        post_interval_seconds: (v) => Math.min(600, Math.max(10, parseInt(v, 10) || 45)),
        persona: (v) => String(v || '').slice(0, 4000),
        vision_enabled: (v) => (v ? 1 : 0),
        last_validated_at: (v) => v,
    };
    const existing = await get('SELECT 1 FROM ai_chatbot_configs WHERE user_id = ?', [userId]);
    if (existing) {
        const sets = [];
        const params = [];
        for (const [col, coerce] of Object.entries(allowed)) {
            if (fields[col] !== undefined) { sets.push(`${col} = ?`); params.push(coerce(fields[col])); }
        }
        if (sets.length) {
            sets.push('updated_at = ov_now()');
            params.push(userId);
            await run(`UPDATE ai_chatbot_configs SET ${sets.join(', ')} WHERE user_id = ?`, params);
        }
    } else {
        const merged = { ...AI_CHATBOT_DEFAULTS };
        for (const [col, coerce] of Object.entries(allowed)) {
            if (fields[col] !== undefined) merged[col] = coerce(fields[col]);
        }
        await run(
            `INSERT INTO ai_chatbot_configs
                (user_id, enabled, base_url, api_token, model, transcribe_enabled, transcribe_model, num_bots, post_interval_seconds, persona, vision_enabled)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [userId, merged.enabled ? 1 : 0, merged.base_url, merged.api_token, merged.model,
             merged.transcribe_enabled ? 1 : 0, merged.transcribe_model, merged.num_bots,
             merged.post_interval_seconds, merged.persona, merged.vision_enabled ? 1 : 0]
        );
    }
    return await getAiChatbotConfig(userId);
}

// ── AI Chat Viewers 2.0: config + roster ─────────────────────
const CHANNEL_AI_CONFIG_DEFAULTS = {
    enabled: 0, num_ambient_bots: 3, pacing_seconds: 45, persona: '',
    // vision_enabled: null = never chose (the seeing default applies); 0 is the legacy Off, 1 the legacy opt-in.
    transcribe_enabled: 0, vision_enabled: null, use_shared_key: 1,
    daily_budget_cents: 20, byo_key: '', byo_base_url: '', byo_model: 'gpt-4o-mini',
    settings_json: '{}',
};

async function getChannelAiConfig(userId) {
    const row = await get('SELECT * FROM channel_ai_config WHERE user_id = ?', [userId]);
    return row || { user_id: userId, ...CHANNEL_AI_CONFIG_DEFAULTS };
}

/** Lock this channel's config row and merge its settings_json under FOR UPDATE so overlapping saves keep every key. */
async function mergeChannelAiConfigSettings(userId, mutate) {
    return await tx(async () => {
        await run(`INSERT INTO channel_ai_config (user_id, settings_json) VALUES (?, '{}') ON CONFLICT (user_id) DO NOTHING`, [userId]);
        const row = await get('SELECT settings_json FROM channel_ai_config WHERE user_id = ? FOR UPDATE', [userId]);
        let current = {};
        try { current = JSON.parse((row && row.settings_json) || '{}') || {}; } catch { current = {}; }
        const next = await mutate(current);
        if (next === undefined) return null;
        const text = typeof next === 'string' ? next : JSON.stringify(next || {});
        const bounded = text.length > 40000 ? '{}' : text;
        await run('UPDATE channel_ai_config SET settings_json = ?, updated_at = ov_now() WHERE user_id = ?', [bounded, userId]);
        return bounded;
    });
}

async function upsertChannelAiConfig(userId, fields) {
    const allowed = {
        enabled: (v) => (v ? 1 : 0),
        num_ambient_bots: (v) => Math.min(12, Math.max(0, parseInt(v, 10) || 0)),
        pacing_seconds: (v) => Math.min(600, Math.max(10, parseInt(v, 10) || 45)),
        persona: (v) => String(v || '').slice(0, 4000),
        transcribe_enabled: (v) => (v ? 1 : 0),
        vision_enabled: (v) => (v ? 1 : 0),
        use_shared_key: (v) => (v ? 1 : 0),
        // $0 to $100 a day. $0 (or anything that is not a number) is no budget: the viewers stay quiet on the site's AI
        // (budget.js 'no_budget'), never "no limit", and never raised to a 1¢ budget that runs. A save that does not
        // touch the budget leaves it as it is (the dashboard sends it only when changed; 12-27 review).
        daily_budget_cents: (v) => Math.min(10000, Math.max(0, parseInt(v, 10) || 0)),
        byo_key: (v) => String(v || '').trim().slice(0, 400),
        byo_base_url: (v) => String(v || '').trim().slice(0, 500),
        byo_model: (v) => String(v || '').trim().slice(0, 120) || 'gpt-4o-mini',
        byo_in_ai: (v) => (v ? 1 : 0),
        // Validated/clamped by ai/viewers/settings.js before it gets here; just bound the size.
        settings_json: (v) => { const t = typeof v === 'string' ? v : JSON.stringify(v || {}); return t.length > 40000 ? '{}' : t; },
    };
    const clean = {};
    for (const [col, coerce] of Object.entries(allowed)) {
        if (fields[col] !== undefined) clean[col] = coerce(fields[col]);
    }
    // One transaction, one atomic insert: concurrent first saves both wait on the row and then update their
    // own columns instead of one racing SELECT-then-INSERT into a unique violation (and a 500).
    return await tx(async () => {
        const cols = Object.keys(clean);
        await run(`INSERT INTO channel_ai_config (user_id${cols.map((c) => `, ${c}`).join('')})
            VALUES (?${cols.map(() => ', ?').join('')}) ON CONFLICT (user_id) DO NOTHING`, [userId, ...cols.map((c) => clean[c])]);
        if (cols.length) {
            await run(`UPDATE channel_ai_config SET ${cols.map((c) => `${c} = ?`).join(', ')}, updated_at = ov_now() WHERE user_id = ?`,
                [...cols.map((c) => clean[c]), userId]);
        }
        return await get('SELECT * FROM channel_ai_config WHERE user_id = ?', [userId]);
    });
}

// Persistent per-channel bot roster ("brains").
async function createChannelAiBot({ channel_user_id, username, display_name, avatar_color, source = 'ambient',
                             cloned_from_kind = null, cloned_from_ref = null, persona_json = {}, brain_json = {} }) {
    const info = await run(
        `INSERT INTO channel_ai_bots
            (channel_user_id, username, display_name, avatar_color, source, cloned_from_kind, cloned_from_ref, persona_json, brain_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
        [channel_user_id, username, display_name || username, avatar_color || '#8a8aff', source,
         cloned_from_kind, cloned_from_ref,
         typeof persona_json === 'string' ? persona_json : JSON.stringify(persona_json || {}),
         typeof brain_json === 'string' ? brain_json : JSON.stringify(brain_json || {})]
    );
    return await getChannelAiBot(info.lastInsertRowid);
}

async function getChannelAiBot(id) {
    return await get('SELECT * FROM channel_ai_bots WHERE id = ?', [id]);
}

// ── AI viewers v3: threads + activity log ───────────────────
async function createAiViewerThread({ channel_user_id, stream_id = null, kind, participants, topic = null, awaiting = null }) {
    const r = await run('INSERT INTO ai_viewer_threads (channel_user_id, stream_id, kind, participants_json, topic, awaiting) VALUES (?, ?, ?, ?, ?, ?) RETURNING id',
        [channel_user_id, stream_id, kind, JSON.stringify(participants || []), topic, awaiting]);
    return await get('SELECT * FROM ai_viewer_threads WHERE id = ?', [r.lastInsertRowid]);
}
/**
 * Open threads for a channel. With a current-broadcast scope (stream/broadcast ids and start),
 * the stream/start filters run in SQL BEFORE LIMIT so another session's older or newer rows can
 * never crowd current context out of the page. Without a scope the channel-wide listing is kept.
 */
async function getOpenAiViewerThreads(channelUserId, limit = 6, scope = null) {
    let sql = "SELECT * FROM ai_viewer_threads WHERE channel_user_id = ? AND state = 'open'";
    const params = [channelUserId];
    if (scope && typeof scope === 'object') {
        const hasStreamScope = Object.prototype.hasOwnProperty.call(scope, 'streamId')
            || Object.prototype.hasOwnProperty.call(scope, 'broadcastId')
            || Object.prototype.hasOwnProperty.call(scope, 'stream_id')
            || Object.prototype.hasOwnProperty.call(scope, 'broadcast_id')
            || Object.prototype.hasOwnProperty.call(scope, 'id');
        if (hasStreamScope) {
            const ids = [];
            const add = (v) => {
                if (v == null || v === '') return;
                const s = String(v);
                if (!/^\d+$/.test(s) || !(Number(s) > 0)) return;
                if (!ids.includes(s)) ids.push(s);
            };
            add(scope.streamId != null ? scope.streamId : scope.stream_id != null ? scope.stream_id : scope.id);
            add(scope.broadcastId != null ? scope.broadcastId : scope.broadcast_id);
            if (!ids.length) {
                sql += ' AND 1 = 0';
            } else {
                sql += ` AND stream_id IN (${ids.map(() => '?').join(', ')})`;
                params.push(...ids.map((id) => Number(id)));
            }
        }
        const started = scope.startedAt != null ? scope.startedAt : scope.started_at;
        if (started != null && started !== '') {
            // Mirror context.threadRowInStream: at least one parseable timestamp, and neither present
            // created_at nor present updated_at may be before the current session start.
            sql += ' AND ((ov_ts(created_at) IS NULL OR ov_ts(created_at) >= ov_ts(?))'
                + ' AND (ov_ts(updated_at) IS NULL OR ov_ts(updated_at) >= ov_ts(?))'
                + ' AND (ov_ts(created_at) IS NOT NULL OR ov_ts(updated_at) IS NOT NULL))';
            params.push(started, started);
        }
    }
    sql += ' ORDER BY updated_at DESC LIMIT ?';
    params.push(limit);
    return await all(sql, params);
}
async function getAiViewerThread(id) {
    return await get('SELECT * FROM ai_viewer_threads WHERE id = ?', [id]);
}
async function getRecentClosedAiViewerThreads(channelUserId, limit = 3) {
    return await all("SELECT * FROM ai_viewer_threads WHERE channel_user_id = ? AND state = 'closed' AND topic IS NOT NULL ORDER BY updated_at DESC LIMIT ?", [channelUserId, limit]);
}
async function touchAiViewerThread(id, { line, by, awaiting = null, topic = undefined }) {
    const sets = ['turns = turns + 1', 'last_line = ?', 'last_line_by = ?', 'last_line_at = ov_now()', 'awaiting = ?', 'updated_at = ov_now()'];
    const params = [String(line || '').slice(0, 300), by || null, awaiting];
    if (topic !== undefined) { sets.push('topic = ?'); params.push(topic); }
    params.push(id);
    return await run(`UPDATE ai_viewer_threads SET ${sets.join(', ')} WHERE id = ?`, params);
}
/** SQL scope for thread closure: current channel, current stream/broadcast ids and session start. */
function _threadClosureScope(scope) {
    if (!scope || typeof scope !== 'object') return { sql: ' AND 1 = 0', params: [] };
    const ids = [];
    const add = (v) => { if (v != null && v !== '' && /^\d+$/.test(String(v)) && Number(v) > 0 && !ids.includes(String(v))) ids.push(String(v)); };
    add(scope.streamId != null ? scope.streamId : (scope.stream && scope.stream.id));
    add(scope.broadcastId != null ? scope.broadcastId : (scope.stream && scope.stream.broadcast_id));
    add(scope.stream && scope.stream.broadcast_id);
    if (!ids.length) return { sql: ' AND 1 = 0', params: [] };
    let sql = ` AND stream_id IN (${ids.map(() => '?').join(', ')})`;
    const params = ids.map(Number);
    const started = scope.startedAt != null ? scope.startedAt : (scope.stream && scope.stream.started_at);
    if (started != null && started !== '') {
        sql += ' AND ((ov_ts(created_at) IS NULL OR ov_ts(created_at) >= ov_ts(?))'
            + ' AND (ov_ts(updated_at) IS NULL OR ov_ts(updated_at) >= ov_ts(?))'
            + ' AND (ov_ts(created_at) IS NOT NULL OR ov_ts(updated_at) IS NOT NULL))';
        params.push(started, started);
    } else {
        sql += ' AND 1 = 0';
    }
    return { sql, params };
}
// Hold the real publication through the conditional update. A stale scope by itself is not a
// publication, even if its row still matches a thread from the former broadcast.
async function _withCurrentThreadPublication(channelUserId, scope, fn, none) {
    if (channelUserId == null || !scope || typeof scope !== 'object') return none;
    const { stream } = scope;
    const streamId = scope.streamId ?? stream?.id;
    const broadcastId = scope.broadcastId ?? stream?.broadcast_id;
    const startedAt = scope.startedAt ?? stream?.started_at;
    if (!/^\d+$/.test(String(streamId)) || !startedAt) return none;
    return await tx(async () => {
        const proof = await lockCurrentPublishedBroadcast(streamId, { userId: channelUserId, broadcastId, startedAt });
        if (!proof) return none;
        // The locked row is authoritative; do not pick additional IDs from a stale supplied row.
        return await fn(_threadClosureScope({
            streamId: proof.id, broadcastId: proof.broadcast_id, startedAt: proof.started_at,
        }));
    });
}
async function closeAiViewerThread(id, channelUserId = null, scope = null) {
    const threadId = Number(id);
    const none = { changes: 0 };
    if (!Number.isSafeInteger(threadId) || threadId <= 0) return none;
    return await _withCurrentThreadPublication(channelUserId, scope, async (scoped) =>
        await run(`UPDATE ai_viewer_threads SET state = 'closed', awaiting = NULL, updated_at = ov_now()
            WHERE id = ? AND channel_user_id = ? AND state = 'open'${scoped.sql}`,
        [threadId, channelUserId, ...scoped.params]), none);
}
async function closeStaleAiViewerThreads(channelUserId, idleSec, maxTurns, scope = null) {
    return await _withCurrentThreadPublication(channelUserId, scope, async (scoped) =>
        (await run(`UPDATE ai_viewer_threads SET state = 'closed', awaiting = NULL, updated_at = ov_now()
            WHERE channel_user_id = ? AND state = 'open'${scoped.sql} AND (updated_at < datetime('now', ?) OR turns >= ?)`,
        [channelUserId, ...scoped.params, `-${Math.max(30, idleSec)} seconds`, maxTurns])).changes, 0);
}
async function closeAllAiViewerThreads(channelUserId) { return (await run("UPDATE ai_viewer_threads SET state = 'closed', awaiting = NULL, updated_at = ov_now() WHERE channel_user_id = ? AND state = 'open'", [channelUserId])).changes; }
async function addAiViewerLog(row) {
    return await run(`INSERT INTO ai_viewer_log (channel_user_id, stream_id, event, bot_username, target, thread_id, chat_message_id, text, reason, tokens_in, tokens_cached, tokens_out, cost_usd, model)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
        [row.channel_user_id, row.stream_id || null, row.event, row.bot_username || null, row.target || null, row.thread_id || null, row.chat_message_id || null,
         row.text == null ? null : String(row.text).slice(0, 600), row.reason == null ? null : String(row.reason).slice(0, 300),
         row.tokens_in || null, row.tokens_cached || null, row.tokens_out || null, row.cost_usd || null, row.model || null]);
}
async function getAiViewerLog(channelUserId, { afterId = 0, limit = 50, streamId = null } = {}) {
    let sql = 'SELECT * FROM ai_viewer_log WHERE channel_user_id = ?';
    const params = [channelUserId];
    if (afterId) { sql += ' AND id > ?'; params.push(afterId); }
    if (streamId) { sql += ' AND stream_id = ?'; params.push(streamId); }
    sql += ' ORDER BY id DESC LIMIT ?'; params.push(Math.max(1, Math.min(200, limit)));
    return (await all(sql, params)).reverse();
}
async function pruneAiViewerLog(days = 7) { return (await run("DELETE FROM ai_viewer_log WHERE created_at < datetime('now', ?)", [`-${days} days`])).changes; }
async function getAiViewerLogStats(channelUserId, sinceMin = 60) {
    return await get(`SELECT SUM(CASE WHEN event = 'line' THEN 1 ELSE 0 END)::float8 AS lines, SUM(CASE WHEN event = 'tick' THEN 1 ELSE 0 END)::float8 AS ticks,
        SUM(CASE WHEN event = 'skip' THEN 1 ELSE 0 END)::float8 AS skips, COALESCE(SUM(cost_usd)::float8,0) AS cost_usd, COALESCE(SUM(tokens_in)::float8,0) AS tokens_in, COALESCE(SUM(tokens_cached)::float8,0) AS tokens_cached
        FROM ai_viewer_log WHERE channel_user_id = ? AND created_at > datetime('now', ?)`, [channelUserId, `-${sinceMin} minutes`]);
}
async function getChannelAiBots(channelUserId, { activeOnly = false } = {}) {
    let sql = 'SELECT * FROM channel_ai_bots WHERE channel_user_id = ?';
    if (activeOnly) sql += ' AND is_active = 1';
    sql += ' ORDER BY last_active_at DESC, created_at ASC';
    return await all(sql, [channelUserId]);
}

async function getChannelAiBotByUsername(channelUserId, username) {
    return await get('SELECT * FROM channel_ai_bots WHERE channel_user_id = ? AND username = ?', [channelUserId, username]);
}

async function updateChannelAiBot(id, fields) {
    const allowed = {
        display_name: (v) => String(v || '').slice(0, 60),
        avatar_color: (v) => String(v || '').slice(0, 20),
        persona_json: (v) => (typeof v === 'string' ? v : JSON.stringify(v || {})),
        brain_json: (v) => (typeof v === 'string' ? v : JSON.stringify(v || {})),
        is_active: (v) => (v ? 1 : 0),
        source: (v) => String(v || '').slice(0, 20),
    };
    const sets = [];
    const params = [];
    for (const [col, coerce] of Object.entries(allowed)) {
        if (fields[col] !== undefined) { sets.push(`${col} = ?`); params.push(coerce(fields[col])); }
    }
    if (sets.length) {
        sets.push('updated_at = ov_now()');
        params.push(id);
        await run(`UPDATE channel_ai_bots SET ${sets.join(', ')} WHERE id = ?`, params);
    }
    return await getChannelAiBot(id);
}

async function touchChannelAiBot(id) {
    return await run('UPDATE channel_ai_bots SET msg_count = msg_count + 1, last_active_at = ov_now() WHERE id = ?', [id]);
}

async function deleteChannelAiBot(id) {
    return await run('DELETE FROM channel_ai_bots WHERE id = ?', [id]);
}

// ── OpenCoins helpers ───────────────────────────────────────

async function createCoinTransaction({ user_id, stream_id, amount, type, reward_id, message }) {
    return await run(
        `INSERT INTO coin_transactions (user_id, stream_id, amount, type, reward_id, message)
         VALUES (?, ?, ?, ?, ?, ?) RETURNING id`,
        [user_id, stream_id || null, amount, type, reward_id || null, message || null]
    );
}

async function getCoinTransactions(userId, limit = 50) {
    return await all(`SELECT * FROM coin_transactions WHERE user_id = ? ORDER BY created_at DESC LIMIT ?`,
        [userId, limit]);
}

// ── Coin Rewards helpers ─────────────────────────────────────

async function createCoinReward({ streamer_id, title, description, cost, icon, color, cooldown_seconds, max_per_stream, requires_input, is_global, sort_order }) {
    return await run(
        `INSERT INTO coin_rewards (streamer_id, title, description, cost, icon, color, cooldown_seconds, max_per_stream, requires_input, is_global, sort_order)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
        [streamer_id, title, description || '', cost || 100, icon || 'fa-star', color || '#8b5cf6',
         cooldown_seconds || 0, max_per_stream || 0, requires_input ? 1 : 0, is_global ? 1 : 0, sort_order || 0]
    );
}

async function getCoinRewardsByStreamer(streamerId) {
    return await all('SELECT * FROM coin_rewards WHERE streamer_id = ? AND is_enabled = 1 ORDER BY sort_order, cost',
        [streamerId]);
}

async function getCoinRewardById(id) {
    return await get('SELECT * FROM coin_rewards WHERE id = ?', [id]);
}

async function updateCoinReward(id, fields) {
    const sets = [];
    const vals = [];
    for (const [k, v] of Object.entries(fields)) {
        sets.push(`${k} = ?`);
        vals.push(v);
    }
    vals.push(id);
    return await run(`UPDATE coin_rewards SET ${sets.join(', ')} WHERE id = ?`, vals);
}

async function deleteCoinReward(id) {
    return await run('DELETE FROM coin_rewards WHERE id = ?', [id]);
}

// ── Coin Redemptions helpers ─────────────────────────────────

async function createCoinRedemption({ reward_id, user_id, stream_id, user_input }) {
    return await run(
        `INSERT INTO coin_redemptions (reward_id, user_id, stream_id, user_input)
         VALUES (?, ?, ?, ?) RETURNING id`,
        [reward_id, user_id, stream_id || null, user_input || null]
    );
}

async function getPendingRedemptions(streamerId) {
    return await all(`
        SELECT r.*, cr.title as reward_title, cr.cost, cr.icon, cr.color,
               u.username, u.display_name, u.avatar_url
        FROM coin_redemptions r
        JOIN coin_rewards cr ON r.reward_id = cr.id
        JOIN users u ON r.user_id = u.id
        WHERE cr.streamer_id = ? AND r.status = 'pending'
        ORDER BY r.created_at ASC
    `, [streamerId]);
}

async function resolveRedemption(id, status) {
    return await run(`UPDATE coin_redemptions SET status = ?, resolved_at = ov_now() WHERE id = ?`,
        [status, id]);
}

// ── Watch Time helpers ───────────────────────────────────────

// The minute watch heartbeat (POST /api/coins/heartbeat, sent every 60 s by a watching page) counts one minute of a
// live stream, and at most one a minute: a call within 55 s of the last counted one (a second tab, a retry, a script)
// counts nothing. One statement, so two calls at once count once (the second waits on the row and re-checks the time).
// A stream that is not live counts nothing. → the counted row { id, minutes_watched }, or null when nothing was counted.
const WATCH_MINUTE_GAP_SEC = 55;
async function upsertWatchTime(userId, streamId) {
    return await get(`INSERT INTO watch_time (user_id, stream_id, minutes_watched, last_heartbeat)
        SELECT CAST(? AS bigint), s.id, 1, ov_now() FROM streams s WHERE s.id = CAST(? AS bigint) AND s.is_live = 1 AND s.ended_at IS NULL
        ON CONFLICT (user_id, stream_id) DO UPDATE SET minutes_watched = COALESCE(watch_time.minutes_watched, 0) + 1, last_heartbeat = ov_now()
        WHERE watch_time.last_heartbeat IS NULL
           OR watch_time.last_heartbeat <= to_char((statement_timestamp() AT TIME ZONE 'UTC') - make_interval(secs => ${WATCH_MINUTE_GAP_SEC}), 'YYYY-MM-DD HH24:MI:SS')
        RETURNING id, minutes_watched`, [userId, streamId]) || null;
}

async function getWatchTime(userId, streamId) {
    return await get('SELECT * FROM watch_time WHERE user_id = ? AND stream_id = ?',
        [userId, streamId]);
}

async function getTotalWatchTime(userId) {
    const row = await get('SELECT SUM(minutes_watched)::float8 as total FROM watch_time WHERE user_id = ?', [userId]);
    return row ? (row.total || 0) : 0;
}

// ── Media Request helpers ───────────────────────────────────

async function getMediaRequestSettingsByUserId(userId) {
    return await get('SELECT * FROM media_request_settings WHERE user_id = ?', [userId]);
}

async function upsertMediaRequestSettings(userId, fields = {}) {
    const existing = await getMediaRequestSettingsByUserId(userId);
    if (!existing) {
        await run(`INSERT INTO media_request_settings (
            user_id, enabled, request_cost, max_per_user, max_duration_seconds,
            allow_youtube, allow_vimeo, allow_direct_media, auto_advance,
            cost_mode, cost_per_minute, allow_live, download_mode, currency
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, [
            userId,
            fields.enabled ?? 1,
            fields.request_cost ?? 25,
            fields.max_per_user ?? 3,
            fields.max_duration_seconds ?? 600,
            fields.allow_youtube ?? 1,
            fields.allow_vimeo ?? 1,
            fields.allow_direct_media ?? 1,
            fields.auto_advance ?? 1,
            fields.cost_mode ?? 'flat',
            fields.cost_per_minute ?? 5,
            fields.allow_live ?? 0,
            fields.download_mode ?? 'stream',
            fields.currency ?? 'opencoins',
        ]);
    } else if (Object.keys(fields).length) {
        const sets = [];
        const vals = [];
        for (const [k, v] of Object.entries(fields)) {
            sets.push(`${k} = ?`);
            vals.push(v);
        }
        sets.push('updated_at = ov_now()');
        vals.push(userId);
        await run(`UPDATE media_request_settings SET ${sets.join(', ')} WHERE user_id = ?`, vals);
    }
    return await getMediaRequestSettingsByUserId(userId);
}

// → { changes, lastInsertRowid }. changes is 0 when the channel already has this video open (queued, playing or being
// paid for): migration 0097's unique index, so two requests sent at once cannot both be written.
async function createMediaRequest({ streamer_id, stream_id, user_id, username, input, canonical_url, embed_url, provider, title, thumbnail_url, duration_seconds, cost, queue_position, currency, status, charge_state }) {
    return await run(
        `INSERT INTO media_requests (
            streamer_id, stream_id, user_id, username, input, canonical_url, embed_url,
            provider, title, thumbnail_url, duration_seconds, cost, queue_position, currency, status, charge_state
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING RETURNING id`,
        [
            streamer_id,
            stream_id || null,
            user_id,
            username,
            input,
            canonical_url,
            embed_url || null,
            provider,
            title,
            thumbnail_url || null,
            duration_seconds ?? null,
            cost,
            queue_position ?? 0,
            currency || 'opencoins',
            status || 'pending',
            charge_state || null,
        ]
    );
}

/** Drop a paid request whose charge was refused (nothing was taken); only while it is still 'charging'. */
async function removeUnchargedMediaRequest(id) {
    return await run("DELETE FROM media_requests WHERE id = ? AND charge_state = 'charging'", [id]);
}

async function getMediaRequestById(id) {
    return await get('SELECT * FROM media_requests WHERE id = ?', [id]);
}

async function getMediaRequestByStreamerAndId(streamerId, id) {
    return await get('SELECT * FROM media_requests WHERE streamer_id = ? AND id = ?', [streamerId, id]);
}

async function getActiveMediaRequestByStreamer(streamerId) {
    return await get(`SELECT * FROM media_requests WHERE streamer_id = ? AND status = 'playing' ORDER BY started_at DESC, id DESC LIMIT 1`, [streamerId]);
}

async function getNextPendingMediaRequest(streamerId) {
    return await get(`SELECT * FROM media_requests WHERE streamer_id = ? AND status = 'pending' ORDER BY queue_position ASC, requested_at ASC, id ASC LIMIT 1`, [streamerId]);
}

async function getPendingMediaRequestsByStreamer(streamerId, limit = 50) {
    return await all(`SELECT * FROM media_requests WHERE streamer_id = ? AND status = 'pending' ORDER BY queue_position ASC, requested_at ASC, id ASC LIMIT ?`, [streamerId, limit]);
}

async function getRecentMediaRequestsByStreamer(streamerId, limit = 15) {
    return await all(`SELECT * FROM media_requests WHERE streamer_id = ? AND status IN ('played', 'skipped', 'removed', 'failed') AND charge_state IS DISTINCT FROM 'charging' ORDER BY COALESCE(ended_at, requested_at) DESC, id DESC LIMIT ?`, [streamerId, limit]);
}

async function countPendingMediaRequestsForUser(streamerId, userId) {
    const row = await get(`SELECT COUNT(*) AS c FROM media_requests WHERE streamer_id = ? AND user_id = ? AND status IN ('pending', 'playing')`, [streamerId, userId]);
    return row?.c || 0;
}

async function getMediaRequestMaxQueuePosition(streamerId) {
    const row = await get(`SELECT MAX(queue_position) AS max_pos FROM media_requests WHERE streamer_id = ? AND status = 'pending'`, [streamerId]);
    return row?.max_pos || 0;
}

async function findActiveMediaRequestByCanonicalUrl(streamerId, canonicalUrl) {
    return await get(`SELECT * FROM media_requests WHERE streamer_id = ? AND canonical_url = ? AND status IN ('pending', 'playing') ORDER BY id DESC LIMIT 1`, [streamerId, canonicalUrl]);
}

async function updateMediaRequest(id, fields = {}) {
    const sets = [];
    const vals = [];
    for (const [k, v] of Object.entries(fields)) {
        sets.push(`${k} = ?`);
        vals.push(v);
    }
    if (!sets.length) return null;
    vals.push(id);
    return await run(`UPDATE media_requests SET ${sets.join(', ')} WHERE id = ?`, vals);
}

// Ending a request is one statement that carries its own status condition: a call that read the request a moment
// ago cannot relabel it after another call ended it (played → skipped would make it refundable). → the ended row, or
// null when it was no longer pending or playing.
async function endOpenMediaRequest(streamerId, id, endedAt) {
    const r = await run(`UPDATE media_requests SET status = CASE WHEN status = 'playing' THEN 'skipped' ELSE 'removed' END,
        ended_at = ?, playback_position = 0 WHERE streamer_id = ? AND id = ? AND status IN ('pending', 'playing') RETURNING *`, [endedAt, streamerId, id]);
    return (r && r.rows && r.rows[0]) || null;
}

// A failure report ends only a request that is still queued or playing, in the same statement: a late report for one
// that already played, was skipped or was removed keeps its label, and is not refunded. → the failed row, or null.
async function failOpenMediaRequest(id, lastError, endedAt) {
    const r = await run(`UPDATE media_requests SET status = 'failed', ended_at = ?, last_error = ?
        WHERE id = ? AND status IN ('pending', 'playing') RETURNING *`, [endedAt, lastError, id]);
    return (r && r.rows && r.rows[0]) || null;
}

async function finishPlayingMediaRequest(id, status, endedAt) {
    const r = await run(`UPDATE media_requests SET status = ?, ended_at = ?, playback_position = 0 WHERE id = ? AND status = 'playing' RETURNING *`,
        [status, endedAt, id]);
    return (r && r.rows && r.rows[0]) || null;
}

async function renormalizePendingMediaRequestPositions(streamerId) {
    const rows = await all(`SELECT id FROM media_requests WHERE streamer_id = ? AND status = 'pending' ORDER BY queue_position ASC, requested_at ASC, id ASC`, [streamerId]);
    await getDb().tx(async () => {
        for (const [idx, row] of rows.entries()) await run('UPDATE media_requests SET queue_position = ? WHERE id = ?', [idx + 1, row.id]);
    });
}

// Starting a channel's next media request runs under one advisory transaction lock per streamer, so two starts that
// arrive together (two /media/start presses, a skip beside the player's auto-advance) see each other: the first marks a
// request playing, the second finds it and gets that same request back instead of starting the next one too.
// → { request, started }: started is true only for the call that moved a pending request to playing.
async function claimNextMediaRequest(streamerId) {
    return await getDb().tx(async () => {
        await get('SELECT pg_advisory_xact_lock(hashtext(?)) AS locked', [`live.media-queue:streamer:${Number(streamerId)}`]);
        for (let attempt = 0; attempt < 3; attempt++) {
            const active = await getActiveMediaRequestByStreamer(streamerId);
            if (active) return { request: active, started: false };
            const next = await getNextPendingMediaRequest(streamerId);
            if (!next) return { request: null, started: false };
            // Only a row that is still pending: one removed a moment ago is passed over for the one after it.
            const res = await run(`UPDATE media_requests SET status = 'playing', started_at = ? WHERE id = ? AND status = 'pending'`,
                [new Date().toISOString(), next.id]);
            if (!res.changes) continue;
            await renormalizePendingMediaRequestPositions(streamerId);
            return { request: await getMediaRequestById(next.id), started: true };
        }
        return { request: (await getActiveMediaRequestByStreamer(streamerId)) || null, started: false };
    });
}

// ── Comments ─────────────────────────────────────────────────
// VOD/clip comments are OpenVibe.Community threads (server/comments-client.js). The `comments`
// table is read-only: the one-time import (OpenVibe.Community scripts/import-live-comments.js)
// reads it; test/frozen-tables.test.js fails if server code writes it again.

// ── Channel lookup by ID ─────────────────────────────────────

async function getChannelById(id) {
    return await get('SELECT * FROM channels WHERE id = ?', [id]);
}

// ── Pastes ───────────────────────────────────────────────────
// They live in OpenVibe.Community (server/pastes-client.js, media-proxy/lookups.js). The legacy
// local pastes/paste_likes/paste_comments tables are frozen and unread, like vods/clips above.

/**
 * Get a user's total game level (sum of all skill levels).
 * Game has been migrated to openvibe.games — always returns 0 now.
 * Kept for paste upload limit compatibility.
 */
async function getUserTotalGameLevel(userId) {
    if (!userId) return 0;
    try {
        const p = await get('SELECT mining_xp, fishing_xp, woodcut_xp, farming_xp, combat_xp, crafting_xp, smithing_xp, agility_xp FROM game_players WHERE user_id = ?', [userId]);
        if (!p) return 0;
        const xpToLevel = (xp) => Math.floor(Math.sqrt((xp || 0) / 25)) + 1;
        return xpToLevel(p.mining_xp) + xpToLevel(p.fishing_xp) + xpToLevel(p.woodcut_xp) +
               xpToLevel(p.farming_xp) + xpToLevel(p.combat_xp) + xpToLevel(p.crafting_xp) +
               xpToLevel(p.smithing_xp) + xpToLevel(p.agility_xp);
    } catch {
        return 0; // game_players table may not exist after migration
    }
}

/**
 * The legacy HoboQuest skills a user earned while the game ran inside Live, for the chat profile
 * card: { total_level, <skill>_level, <skill>_xp, total_coins_earned } or null. Read-only: it never
 * creates a game_players row (the old game engine's getPlayer() inserted one for every profile
 * viewed). OpenVibe.Games owns the game now and imports these rows from here.
 */
async function getLegacyGameProfile(userId) {
    if (!userId) return null;
    let p;
    try {
        p = await get('SELECT * FROM game_players WHERE user_id = ?', [userId]);
    } catch {
        return null; // no game_players table (a fresh install)
    }
    if (!p) return null;
    const xpToLevel = (xp) => Math.floor(Math.sqrt((xp || 0) / 25)) + 1;
    const skills = ['mining', 'fishing', 'woodcut', 'farming', 'combat', 'crafting', 'smithing', 'agility'];
    const out = { total_level: 0, total_coins_earned: p.total_coins_earned || 0 };
    for (const s of skills) {
        const xp = p[`${s}_xp`] || 0;
        out[`${s}_xp`] = xp;
        out[`${s}_level`] = xpToLevel(xp);
        out.total_level += out[`${s}_level`];
    }
    return out;
}

// ── Anon IP Mapping ─────────────────────────────────

/**
 * Get or assign a persistent anon number for a normalized IP.
 * Returns the existing number if the IP was seen before, or assigns
 * the next sequential number. Survives server restarts.
 */
/** When this address was first given an anon number (null for rows from before that was recorded). */
async function getAnonFirstSeen(ip) {
    try { return (await get('SELECT created_at FROM anon_ip_mappings WHERE ip = ?', [ip]))?.created_at || null; } catch { return null; }
}

async function getOrCreateAnonNum(ip) {
    const existing = await get('SELECT anon_num FROM anon_ip_mappings WHERE ip = ?', [ip]);
    if (existing) return existing.anon_num;
    const max = await get('SELECT MAX(anon_num) as m FROM anon_ip_mappings');
    const nextNum = (max?.m || 0) + 1;
    try {
        await run('INSERT INTO anon_ip_mappings (ip, anon_num, created_at) VALUES (?, ?, ov_now())', [ip, nextNum]);
    } catch (e) {
        // Race condition: another connection inserted first — re-read
        const retry = await get('SELECT anon_num FROM anon_ip_mappings WHERE ip = ?', [ip]);
        if (retry) return retry.anon_num;
        throw e;
    }
    return nextNum;
}

/**
 * Load all existing anon mappings (for in-memory cache warmup).
 * @returns {{ maxNum: number, mappings: Map<string, number> }}
 */
async function loadAnonMappings() {
    const rows = await all('SELECT ip, anon_num FROM anon_ip_mappings ORDER BY anon_num');
    const mappings = new Map();
    let maxNum = 0;
    for (const row of rows) {
        mappings.set(row.ip, row.anon_num);
        if (row.anon_num > maxNum) maxNum = row.anon_num;
    }
    return { maxNum, mappings };
}

// ── Approved IPs (Anti-VPN Mode) ─────────────────────────────

/**
 * Check if an IP is approved for a channel.
 */
async function isIpApproved(channelId, ip) {
    return !!await get('SELECT 1 FROM approved_ips WHERE channel_id = ? AND ip_address = ?', [channelId, ip]);
}

/**
 * Auto-approve an IP for a channel (from existing chatter).
 */
async function approveIp(channelId, ip, approvedBy = null, source = 'auto') {
    return await run(
        'INSERT INTO approved_ips (channel_id, ip_address, approved_by, source) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING RETURNING id',
        [channelId, ip, approvedBy, source]
    );
}

/**
 * Remove an IP approval.
 */
async function revokeIpApproval(channelId, ip) {
    return await run('DELETE FROM approved_ips WHERE channel_id = ? AND ip_address = ?', [channelId, ip]);
}

/**
 * Get all approved IPs for a channel.
 */
async function getApprovedIps(channelId, { limit = 100, offset = 0 } = {}) {
    return await all(
        `SELECT ai.*, u.username as approved_by_username
         FROM approved_ips ai LEFT JOIN users u ON ai.approved_by = u.id
         WHERE ai.channel_id = ? ORDER BY ai.created_at DESC LIMIT ? OFFSET ?`,
        [channelId, limit, offset]
    );
}

// ── IP Tracking ──────────────────────────────────────────────

/**
 * Log an IP association. Deduplicates within 10 minutes for the same user+ip+action.
 */
async function logIp({ userId, anonId, ip, action = 'chat', geo, userAgent }) {
    if (!ip || ip === 'unknown') return;
    // Deduplicate: skip if same user+ip+action within the last 10 minutes
    const dedupKey = userId
        ? `user_id = ? AND ip_address = ? AND action = ?`
        : `anon_id = ? AND ip_address = ? AND action = ?`;
    const dedupParams = userId ? [userId, ip, action] : [anonId, ip, action];
    const recent = await get(
        `SELECT id FROM ip_log WHERE ${dedupKey} AND created_at > datetime('now', '-10 minutes') LIMIT 1`,
        dedupParams
    );
    if (recent) return;

    await run(
        `INSERT INTO ip_log (user_id, anon_id, ip_address, action, geo_country, geo_region, geo_city, geo_isp, geo_org, geo_ll, user_agent)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
            userId || null,
            anonId || null,
            ip,
            action,
            geo?.country || null,
            geo?.region || null,
            geo?.city || null,
            geo?.isp || null,
            geo?.org || null,
            geo?.ll || null,
            userAgent || null,
        ]
    );
}

/**
 * Get all IPs used by a user, with geo data and last-seen times.
 */
async function getIpsByUser(userId) {
    return await all(`
        SELECT ip_address, (array_agg(geo_country ORDER BY created_at DESC))[1] AS geo_country, (array_agg(geo_region ORDER BY created_at DESC))[1] AS geo_region,
               (array_agg(geo_city ORDER BY created_at DESC))[1] AS geo_city, (array_agg(geo_isp ORDER BY created_at DESC))[1] AS geo_isp, (array_agg(geo_org ORDER BY created_at DESC))[1] AS geo_org,
               (array_agg(geo_ll ORDER BY created_at DESC))[1] AS geo_ll,
               COUNT(*) as hit_count,
               MIN(created_at) as first_seen,
               MAX(created_at) as last_seen,
               string_agg(DISTINCT action, ',') as actions
        FROM ip_log
        WHERE user_id = ?
        GROUP BY ip_address
        ORDER BY last_seen DESC
    `, [userId]);
}

/**
 * Get all users (and anons) that have used a specific IP.
 */
async function getUsersByIp(ip) {
    return await all(`
        SELECT MAX(il.user_id) AS user_id, (array_agg(il.anon_id ORDER BY il.created_at DESC))[1] AS anon_id,
               MAX(u.username) AS username, MAX(u.display_name) AS display_name, MAX(u.avatar_url) AS avatar_url, MAX(u.role) AS role,
               MAX(u.is_banned) AS is_banned, MAX(u.ban_reason) AS ban_reason, MAX(u.created_at) as user_created_at,
               COUNT(*) as hit_count,
               MIN(il.created_at) as first_seen,
               MAX(il.created_at) as last_seen,
               string_agg(DISTINCT il.action, ',') as actions
        FROM ip_log il
        LEFT JOIN users u ON il.user_id = u.id
        WHERE il.ip_address = ?
        -- One row per person: a signed-in user's visits, else an anonymous visitor's (the user fields are one user's).
        GROUP BY COALESCE(il.user_id::text, 'anon:' || il.anon_id)
        ORDER BY last_seen DESC
    `, [ip]);
}

/**
 * Get linked accounts for a user — finds all IPs the user has used, then finds all other
 * accounts sharing any of those IPs. Returns accounts sorted by number of shared IPs.
 */
async function getLinkedAccounts(userId) {
    return await all(`
        SELECT u.id, u.username, u.display_name, u.avatar_url, u.role, u.is_banned, u.ban_reason,
               u.created_at,
               COUNT(DISTINCT shared.ip_address) as shared_ip_count,
               string_agg(DISTINCT shared.ip_address, ',') as shared_ips,
               MAX(shared.created_at) as last_shared_activity
        FROM ip_log mine
        JOIN ip_log shared ON mine.ip_address = shared.ip_address AND shared.user_id != ?
        JOIN users u ON shared.user_id = u.id
        WHERE mine.user_id = ?
        GROUP BY u.id
        ORDER BY shared_ip_count DESC, last_shared_activity DESC
    `, [userId, userId]);
}

/**
 * Get linked accounts for an anon — same as above but using anon_id.
 */
async function getLinkedAccountsByAnon(anonId) {
    return await all(`
        SELECT MAX(u.id) AS id, MAX(u.username) AS username, MAX(u.display_name) AS display_name, MAX(u.avatar_url) AS avatar_url,
               MAX(u.role) AS role, MAX(u.is_banned) AS is_banned, MAX(u.ban_reason) AS ban_reason,
               MAX(u.created_at) AS created_at,
               COUNT(DISTINCT shared.ip_address) as shared_ip_count,
               string_agg(DISTINCT shared.ip_address, ',') as shared_ips,
               MAX(shared.created_at) as last_shared_activity
        FROM ip_log mine
        JOIN ip_log shared ON mine.ip_address = shared.ip_address AND (shared.user_id IS NOT NULL OR shared.anon_id != ?)
        LEFT JOIN users u ON shared.user_id = u.id
        WHERE mine.anon_id = ?
        GROUP BY COALESCE(shared.user_id::text, 'anon:' || shared.anon_id)
        ORDER BY shared_ip_count DESC, last_shared_activity DESC
    `, [anonId, anonId]);
}

/**
 * Get the most recent IP for a user.
 */
async function getLatestIpForUser(userId) {
    return await get(`SELECT ip_address, geo_country, geo_region, geo_city, geo_isp, geo_org, geo_ll, created_at
                FROM ip_log WHERE user_id = ? ORDER BY created_at DESC LIMIT 1`, [userId]);
}

/**
 * Get the most recent IP for an anon.
 */
async function getLatestIpForAnon(anonId) {
    return await get(`SELECT ip_address, geo_country, geo_region, geo_city, geo_isp, geo_org, geo_ll, created_at
                FROM ip_log WHERE anon_id = ? ORDER BY created_at DESC LIMIT 1`, [anonId]);
}

/**
 * Get full IP history log (admin search).
 */
async function getIpLog({ userId, anonId, ip, action, limit = 100, offset = 0 } = {}) {
    const conditions = [];
    const params = [];
    if (userId) { conditions.push('il.user_id = ?'); params.push(userId); }
    if (anonId) { conditions.push('il.anon_id = ?'); params.push(anonId); }
    if (ip) { conditions.push('il.ip_address = ?'); params.push(ip); }
    if (action) { conditions.push('il.action = ?'); params.push(action); }
    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
    params.push(limit, offset);
    return await all(`
        SELECT il.*, u.username, u.display_name
        FROM ip_log il
        LEFT JOIN users u ON il.user_id = u.id
        ${where}
        ORDER BY il.created_at DESC
        LIMIT ? OFFSET ?
    `, params);
}

/**
 * Ban all accounts sharing an IP. Returns the list of user IDs banned.
 */
async function banAllAccountsOnIp(ip, { reason, bannedBy, expires }) {
    // Staff and the moderator issuing the ban are never swept up. Staff browse from the same shared
    // home and mobile networks as people who get banned, and the IP-ban exemption for admins only
    // covers sessions that are not themselves banned — so banning an admin account by IP would
    // lock them out of the site entirely. On production every admin shares some IP with another
    // account. Returns the banned user ids; `skippedStaff` on the array lists who was left alone.
    const users = await all(`
        SELECT DISTINCT il.user_id, u.role
        FROM ip_log il
        JOIN users u ON u.id = il.user_id
        WHERE il.ip_address = ? AND il.user_id IS NOT NULL
    `, [ip]);

    const bannedIds = [];
    const skippedStaff = [];
    for (const row of users) {
        if (!row.user_id) continue;
        if (row.user_id === bannedBy || row.role === 'admin' || row.role === 'global_mod') { skippedStaff.push(row.user_id); continue; }
        // Set is_banned flag
        await run('UPDATE users SET is_banned = 1, ban_reason = ? WHERE id = ? AND is_banned = 0', [reason, row.user_id]);
        // Create global user ban
        await run(`INSERT INTO bans (user_id, ip_address, reason, banned_by, expires_at) VALUES (?, ?, ?, ?, ?)`,
            [row.user_id, ip, reason, bannedBy, expires || null]);
        bannedIds.push(row.user_id);
    }
    // Also create standalone IP ban
    await run(`INSERT INTO bans (ip_address, reason, banned_by, expires_at) VALUES (?, ?, ?, ?)`,
        [ip, reason, bannedBy, expires || null]);

    bannedIds.skippedStaff = skippedStaff;
    return bannedIds;
}

// ── Stream Analytics helpers ─────────────────────────────────

async function insertViewerSnapshot(streamId, viewerCount, chatMessages5m, aiViewerCount = 0) {
    return await run(
        `INSERT INTO viewer_snapshots (stream_id, viewer_count, chat_messages_5m, ai_viewer_count)
         VALUES (?, ?, ?, ?) RETURNING id`,
        [streamId, viewerCount, chatMessages5m || 0, Math.max(0, Math.floor(Number(aiViewerCount) || 0))]
    );
}

async function getViewerSnapshots(streamId) {
    return await all(
        `SELECT viewer_count, ai_viewer_count, chat_messages_5m, recorded_at
         FROM viewer_snapshots WHERE stream_id = ? ORDER BY recorded_at ASC`,
        [streamId]
    );
}

async function computeAndCacheStreamAnalytics(streamId) {
    const stream = await get('SELECT * FROM streams WHERE id = ?', [streamId]);
    if (!stream) return null;

    // Average viewers from snapshots
    const avgRow = await get(
        'SELECT AVG(viewer_count)::float8 as avg_vc FROM viewer_snapshots WHERE stream_id = ?', [streamId]
    );
    const avgViewers = avgRow?.avg_vc || 0;
    const aiAvgRow = await get(
        'SELECT AVG(COALESCE(ai_viewer_count, 0))::float8 as avg_ai FROM viewer_snapshots WHERE stream_id = ?', [streamId]
    );
    const aiAvgViewers = aiAvgRow?.avg_ai || 0;
    const aiPeakRow = await get(
        'SELECT COALESCE(MAX(ai_viewer_count), 0) AS peak_ai FROM viewer_snapshots WHERE stream_id = ?', [streamId]
    );
    const aiPeakViewers = Math.max(Number(stream.ai_peak_viewers) || 0, Number(aiPeakRow?.peak_ai) || 0);

    // Unique chatters + total messages come from OpenVibe.Chat (Live's own tables when Live runs
    // chat). Chat's stream stats count every message type — Live used to keep only message_type='chat'
    // and is_global=0 — and its numbers are the authority now. This runs synchronously at stream end,
    // when `st:<id>` is still cold, so a peek would answer the mirror (or 0 on a throw): it keeps the
    // totals already stored and asks Chat right after (setStreamAnalyticsChatTotals writes them back),
    // the same pattern as the clip count below.
    const prior = await get('SELECT unique_chatters, total_messages FROM stream_analytics WHERE stream_id = ?', [streamId]) || {};
    const uniqueChatters = Number(prior.unique_chatters) || 0;
    const totalMessages = Number(prior.total_messages) || 0;

    // Total watch minutes
    const watchRow = await get(
        'SELECT SUM(minutes_watched)::float8 as total FROM watch_time WHERE stream_id = ?', [streamId]
    );
    const totalWatchMinutes = watchRow?.total || 0;

    // Clips created during this stream: they live in OpenVibe.Media. This runs synchronously when a
    // stream ends, so it keeps the last count it has and asks Media right after (lookups.js
    // refreshStreamClipCount writes the answer back with setStreamAnalyticsClipCount).
    const clipsCreated = (await get('SELECT clips_created FROM stream_analytics WHERE stream_id = ?', [streamId]))?.clips_created || 0;

    // Coins earned during this stream
    const coinsRow = await get(
        'SELECT SUM(coins_earned)::float8 as total FROM watch_time WHERE stream_id = ?', [streamId]
    );
    const coinsEarned = coinsRow?.total || 0;

    // New followers — approximate: follows where created_at is during stream
    let newFollowers = 0;
    if (stream.started_at && stream.ended_at) {
        const fRow = await get(
            `SELECT COUNT(*) as cnt FROM follows
             WHERE streamer_id = ? AND created_at >= ? AND created_at <= ?`,
            [stream.user_id, stream.started_at, stream.ended_at]
        );
        newFollowers = fRow?.cnt || 0;
    }

    // Upsert into stream_analytics
    await run(
        `INSERT INTO stream_analytics
            (stream_id, avg_viewers, peak_viewers, ai_avg_viewers, ai_peak_viewers, unique_chatters, total_messages,
             total_watch_minutes, new_followers, clips_created, coins_earned, computed_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ov_now())
         ON CONFLICT(stream_id) DO UPDATE SET
            avg_viewers = excluded.avg_viewers,
            peak_viewers = excluded.peak_viewers,
            ai_avg_viewers = excluded.ai_avg_viewers,
            ai_peak_viewers = excluded.ai_peak_viewers,
            unique_chatters = excluded.unique_chatters,
            total_messages = excluded.total_messages,
            total_watch_minutes = excluded.total_watch_minutes,
            new_followers = excluded.new_followers,
            clips_created = excluded.clips_created,
            coins_earned = excluded.coins_earned,
            computed_at = ov_now()`,
        [streamId, avgViewers, stream.peak_viewers || 0, aiAvgViewers, aiPeakViewers, uniqueChatters, totalMessages,
         totalWatchMinutes, newFollowers, clipsCreated, coinsEarned]
    );

    // The write-backs (Chat's totals, Media's clip count) UPDATE the row just written, so they are registered after it:
    // after the caller's transaction commits (at once outside one), never joining a finished transaction.
    getDb().afterCommit(() => {
        try {
            require('../chat/chat-reads').streamStats(streamId)
                .then(async (t) => { if (t) await setStreamAnalyticsChatTotals(streamId, t.chatters, t.messages); })
                .catch(() => {});
        } catch { /* */ }
        try { require('../media-proxy/lookups').refreshStreamClipCount(streamId).catch(() => {}); } catch { /* */ }
    });

    return {
        stream_id: streamId,
        avg_viewers: avgViewers,
        peak_viewers: stream.peak_viewers || 0,
        ai_avg_viewers: aiAvgViewers,
        ai_peak_viewers: aiPeakViewers,
        unique_chatters: uniqueChatters,
        total_messages: totalMessages,
        total_watch_minutes: totalWatchMinutes,
        new_followers: newFollowers,
        clips_created: clipsCreated,
        coins_earned: coinsEarned,
    };
}

async function getStreamAnalytics(streamId) {
    return await get('SELECT * FROM stream_analytics WHERE stream_id = ?', [streamId]);
}

// The clip count OpenVibe.Media reported for a stream (media-proxy/lookups.js refreshStreamClipCount).
async function setStreamAnalyticsClipCount(streamId, count) {
    return await run('UPDATE stream_analytics SET clips_created = ? WHERE stream_id = ?', [Math.max(0, Math.floor(Number(count) || 0)), streamId]);
}

// The chat totals OpenVibe.Chat reported for a stream (the setImmediate refresh in
// computeAndCacheStreamAnalytics).
/**
 * While a stream is live (12-13): Chat's running totals into its stream_analytics row, made if it is not there yet, never
 * lowered. The row is otherwise written only when the stream ends, and live.stream.ended (built then, before Chat's final
 * totals are back) carried 0 messages and 0 chatters on every stream to Network and OpenVibe.Report; with this it carries
 * the totals of the last refresh (a minute old at most).
 */
async function refreshLiveChatTotals(streamId, chatters, messages) {
    const c = Math.max(0, Math.floor(Number(chatters) || 0));
    const m = Math.max(0, Math.floor(Number(messages) || 0));
    if (!c && !m) return null;
    return await run(`INSERT INTO stream_analytics (stream_id, unique_chatters, total_messages) VALUES (?, ?, ?)
        ON CONFLICT (stream_id) DO UPDATE SET unique_chatters = GREATEST(stream_analytics.unique_chatters, excluded.unique_chatters),
            total_messages = GREATEST(stream_analytics.total_messages, excluded.total_messages)`, [streamId, c, m]);
}

async function setStreamAnalyticsChatTotals(streamId, chatters, messages) {
    return await run('UPDATE stream_analytics SET unique_chatters = ?, total_messages = ? WHERE stream_id = ?',
        [Math.max(0, Math.floor(Number(chatters) || 0)), Math.max(0, Math.floor(Number(messages) || 0)), streamId]);
}

/** `listedOnly`: the public read, without the streams of unlisted slots (or kept unlisted): every count, total and row. */
async function getChannelAnalyticsSummary(userId, days, { listedOnly = false } = {}) {
    const cutoff = new Date(Date.now() - days * 86400000).toISOString();
    const listed = listedOnly ? ` AND ${listedSql('s')}` : '';

    // Stream history with analytics
    const streams = await all(`
        SELECT s.id, s.title, s.category, s.started_at, s.ended_at, s.duration_seconds,
               s.peak_viewers, s.viewer_count,
               sa.avg_viewers, sa.unique_chatters, sa.total_messages,
               sa.total_watch_minutes, sa.new_followers, sa.clips_created, sa.coins_earned
        FROM streams s
        LEFT JOIN stream_analytics sa ON sa.stream_id = s.id
        WHERE s.user_id = ? AND s.started_at >= ? AND s.duration_seconds > 0${listed}
        ORDER BY s.started_at DESC
    `, [userId, cutoff]);

    // Aggregate stats
    const agg = await get(`
        SELECT COUNT(*) as total_streams,
               SUM(s.duration_seconds)::float8 as total_duration,
               MAX(s.peak_viewers) as all_time_peak,
               AVG(sa.avg_viewers)::float8 as avg_viewers_per_stream,
               SUM(sa.total_messages)::float8 as total_messages,
               SUM(sa.unique_chatters)::float8 as total_unique_chatters,
               SUM(sa.total_watch_minutes)::float8 as total_watch_minutes,
               SUM(sa.new_followers)::float8 as total_new_followers,
               SUM(sa.clips_created)::float8 as total_clips
        FROM streams s
        LEFT JOIN stream_analytics sa ON sa.stream_id = s.id
        WHERE s.user_id = ? AND s.started_at >= ? AND s.duration_seconds > 0${listed}
    `, [userId, cutoff]);

    // All-time totals
    const allTime = await get(`
        SELECT COUNT(*) as total_streams,
               SUM(duration_seconds)::float8 as total_duration,
               MAX(peak_viewers) as peak_viewers
        FROM streams s WHERE s.user_id = ? AND s.duration_seconds > 0${listed}
    `, [userId]);

    const followerCount = (await get(
        'SELECT COUNT(*) as cnt FROM follows WHERE streamer_id = ?', [userId]
    ))?.cnt || 0;

    return {
        period_days: days,
        streams,
        summary: {
            total_streams: agg?.total_streams || 0,
            total_duration_seconds: agg?.total_duration || 0,
            peak_viewers: agg?.all_time_peak || 0,
            avg_viewers_per_stream: Math.round((agg?.avg_viewers_per_stream || 0) * 10) / 10,
            total_messages: agg?.total_messages || 0,
            total_unique_chatters: agg?.total_unique_chatters || 0,
            total_watch_minutes: agg?.total_watch_minutes || 0,
            total_new_followers: agg?.total_new_followers || 0,
            total_clips: agg?.total_clips || 0,
        },
        all_time: {
            total_streams: allTime?.total_streams || 0,
            total_duration_seconds: allTime?.total_duration || 0,
            peak_viewers: allTime?.peak_viewers || 0,
            follower_count: followerCount,
        },
    };
}

/* ── User Preferences (server-side settings sync) ─────────── */

async function getUserPreferences(userId) {
    const row = await get('SELECT chat_settings FROM user_preferences WHERE user_id = ?', [userId]);
    if (!row) return {};
    try { return JSON.parse(row.chat_settings); } catch { return {}; }
}

async function saveUserPreferences(userId, chatSettings) {
    const json = JSON.stringify(chatSettings);
    await run(
        `INSERT INTO user_preferences (user_id, chat_settings, updated_at)
         VALUES (?, ?, ov_now())
         ON CONFLICT(user_id) DO UPDATE SET chat_settings = excluded.chat_settings, updated_at = ov_now()`,
        [userId, json]
    );
}

/* ── API Tokens (Bot / Integration auth) ──────────────────── */

function _hashToken(rawToken) {
    return crypto.createHash('sha256').update(rawToken).digest('hex');
}

async function createApiToken(userId, label, scopes, expiresAt) {
    const rawToken = 'hbt_' + crypto.randomBytes(32).toString('hex');
    const hash = _hashToken(rawToken);
    await run(
        `INSERT INTO api_tokens (user_id, token_hash, label, scopes, expires_at)
         VALUES (?, ?, ?, ?, ?)`,
        [userId, hash, label || 'Bot Token', JSON.stringify(scopes || ['chat', 'read']), expiresAt || null]
    );
    const row = await get('SELECT id, created_at FROM api_tokens WHERE token_hash = ?', [hash]);
    return { id: row.id, token: rawToken, created_at: row.created_at };
}

async function listApiTokens(userId) {
    return await all(
        `SELECT id, label, scopes, created_at, last_used_at, expires_at, is_active
         FROM api_tokens WHERE user_id = ? ORDER BY created_at DESC`,
        [userId]
    );
}

async function revokeApiToken(tokenId, userId) {
    return await run('UPDATE api_tokens SET is_active = 0 WHERE id = ? AND user_id = ?', [tokenId, userId]);
}

async function _apiTokenRow(rawToken) {
    if (!rawToken || !rawToken.startsWith('hbt_')) return null;
    const hash = _hashToken(rawToken);
    const row = await get(
        `SELECT t.*, u.id as uid, u.username, u.display_name, u.role, u.profile_color, u.avatar_url, u.is_banned, u.ban_reason
         FROM api_tokens t JOIN users u ON t.user_id = u.id
         WHERE t.token_hash = ? AND t.is_active = 1`,
        [hash]
    );
    if (!row) return null;
    if (row.expires_at && new Date(row.expires_at) < new Date()) return null;
    return row;
}

function _apiTokenUser(row) {
    const scopes = (() => { try { return JSON.parse(row.scopes); } catch { return []; } })();
    return {
        id: row.uid, username: row.username, display_name: row.display_name,
        role: row.role, profile_color: row.profile_color, avatar_url: row.avatar_url,
        is_banned: row.is_banned ? 1 : 0, ban_reason: row.ban_reason || null,
        tokenId: row.id, scopes,
    };
}

async function validateApiToken(rawToken) {
    const row = await _apiTokenRow(rawToken);
    if (!row) return null;
    // Update last used
    await run('UPDATE api_tokens SET last_used_at = ov_now() WHERE id = ?', [row.id]);
    return _apiTokenUser(row);
}

/** Validate an API token without recording last_used_at (read-only ban/identity checks). */
async function validateApiTokenReadOnly(rawToken) {
    const row = await _apiTokenRow(rawToken);
    return row ? _apiTokenUser(row) : null;
}

// ── Donation goals ───────────────────────────────────────────
// Widget set: active goals + goals reached within the celebration window (default 1h),
// so a met goal celebrates then auto-clears from the viewer widget.
async function getDonationGoalsForWidget(userId, windowHours = 1) {
    return await all(`SELECT * FROM donation_goals
        WHERE user_id = ?
          AND (is_active = 1 OR (reached_at IS NOT NULL AND reached_at > datetime('now', ?)))
        ORDER BY sort_order ASC, created_at ASC`, [userId, `-${windowHours} hours`]);
}
// Management set: everything the streamer owns (active + completed) for the dashboard.
async function getAllDonationGoals(userId) {
    return await all('SELECT * FROM donation_goals WHERE user_id = ? ORDER BY is_active DESC, sort_order ASC, created_at ASC', [userId]);
}
async function getActiveDonationGoals(userId) {
    return await all('SELECT * FROM donation_goals WHERE user_id = ? AND is_active = 1 ORDER BY sort_order ASC, created_at ASC', [userId]);
}
async function getDonationGoalById(id) { return await get('SELECT * FROM donation_goals WHERE id = ?', [id]); }
async function createDonationGoal(userId, { title, target_amount, image_url = null, media_type = null }) {
    const r = await get('SELECT COALESCE(MAX(sort_order),-1)+1 AS n FROM donation_goals WHERE user_id = ?', [userId]);
    return await run('INSERT INTO donation_goals (user_id, title, target_amount, image_url, media_type, sort_order) VALUES (?, ?, ?, ?, ?, ?) RETURNING id',
        [userId, title, target_amount, image_url, media_type, r ? r.n : 0]);
}
async function updateDonationGoal(id, userId, fields) {
    const allow = ['title', 'target_amount', 'image_url', 'media_type', 'is_active', 'sort_order', 'current_amount', 'reached_at'];
    const sets = [], params = [];
    for (const k of allow) if (fields[k] !== undefined) { sets.push(`${k} = ?`); params.push(fields[k]); }
    if (!sets.length) return null;
    params.push(id, userId);
    return await run(`UPDATE donation_goals SET ${sets.join(', ')} WHERE id = ? AND user_id = ?`, params);
}
async function countDonationGoalsUsingImage(url) {
    const r = await get('SELECT COUNT(*) AS n FROM donation_goals WHERE image_url = ?', [url]);
    return Number(r ? r.n : 0);
}
async function deleteDonationGoal(id, userId) { return await run('DELETE FROM donation_goals WHERE id = ? AND user_id = ?', [id, userId]); }
// Apply an amount to a specific goal; flips it reached (with reached_at) when the
// target is hit. Returns { goal, reached }.
async function addToDonationGoal(id, amount) {
    const g = await getDonationGoalById(id);
    if (!g || !g.is_active) return { goal: g || null, reached: false };
    const newAmount = Math.min(Math.round((g.current_amount || 0) + amount), g.target_amount);
    const reached = newAmount >= g.target_amount;
    if (reached) await run("UPDATE donation_goals SET current_amount = ?, is_active = 0, reached_at = ov_now() WHERE id = ?", [newAmount, id]);
    else await run('UPDATE donation_goals SET current_amount = ? WHERE id = ?', [newAmount, id]);
    return { goal: await getDonationGoalById(id), reached };
}

module.exports = {
    aiTextFromJson: _aiTextFromJson,
    getDisplayNames,
    getPeopleByIds,
    // Startup repair that initDb() defers by a few seconds; exported so tests can run it directly.
    adoptOrphanedTimelineRows,
    publicStream,
    getConcurrencyBaseline,
    getHomeStatSeries, homeSeriesLocal, HOME_SERIES_KEYS, vibesStatsSince, _computeHomeStats,
    getVodAiState, getClipAiState, forgetMediaItem,
    scheduleClipNotifyState, bumpClipNotifyNowState, markClipNotifiedState, getDueClipNotifies, clipAiWindow, setClipAiWindow,
    getDb, initDb, bootstrapOwner, run, get, all, tx, close,
    getTimelineSpeechSince, getTimelineSpeechInWindow,
    getTimelineSpeechUpTo,
    getDonationGoalsForWidget, getAllDonationGoals, getActiveDonationGoals, getDonationGoalById,
    recordViewerSample, getViewerTrend, getReadingSeries, getHomePulse, getActiveGoalsForUsers,
    createDonationGoal, updateDonationGoal, deleteDonationGoal, countDonationGoalsUsingImage, addToDonationGoal,
    // Users
    getUserById, getChannelIdentity, getUserByUsername, getUserByStreamKey, createUser, getOrCreateAnonGameUser,
    // Managed Streams
    createManagedStream, getManagedStreamById, getManagedStreamsByUserId,
    getManagedStreamBySlug, getManagedStreamByStreamKey, getManagedStreamByIdOrSlug,
    updateManagedStream, deleteManagedStream, followAccountVisibility, getStreamPictureGate, picturePublic,
    setLiveStreamsContentLabels, inferStreamContentLabels,
    getManagedStreamBroadcastSettings, updateManagedStreamBroadcastSettings,
    getBroadcastDevice, setBroadcastDevice, setBroadcastDeviceIfActive, isActiveBroadcastPart, withBroadcastLifecycle, withActiveBroadcastPart, reuseRtmpStreamIfActive,
    getPipOverlayForManagedStream, getPipCandidateSlots, getPipsForManagedStream, setPipsForManagedStream, getPipSourceSlots, isLivePipOfSameOwner, MAX_PIPS,
    countManagedStreamsByUser, getManagedStreamLimit,
    isValidManagedStreamSlug, isManagedStreamSlugTaken,
    ensureStreamerRoleOnFeed,
    // Streams (sessions)
    getLiveStreams, getListedStreams, listedSql, hiddenSlotSql, agentHiddenSql, isSlotHidden, isStreamUnlisted, getChannelLiveStreams, unlistedSlotOpens, unlistedNamed, unlistedSlotName, UNLISTED_WAIT, getRecentStreams, getStreamById, setStreamAiCategory, effectiveCategory, getStreamByUserId, getLiveStreamsByUserId, getPublicLocalPlaybackStreamIds, getBroadcastLiveStates, getStreamsByUserId, getStreamHistoryByManagedStream,
    recordDestinationPeak, getDestinationPeaks,
    getStreamTagUsage,
    createStream, noteStreamMedia, confirmOpenrePublication, lockManagedStreamPublication, isOpenreReservation, endStream, resolveStreamBroadcastId, streamBroadcastProof, verifiedBroadcastTiming, previewBroadcastProof, broadcastMergeWindowRows, broadcastMergeRowsByIds, broadcastMergeRowsBetween, getCurrentBroadcastAnnounceStream, getCurrentPublishedBroadcast, lockCurrentPublishedBroadcast, getCurrentSceneStream, getCurrentPublishedStyleBroadcast, getCurrentViewerDirectorStream, getViewerMilestoneStream, claimBroadcastAnnounce, markBroadcastResumeSent, clearBroadcastResumePending, saveBroadcastResumeCard, deferBroadcastResumeCard, refuseBroadcastResumeCard, pendingBroadcastResumeIds, onStreamLifecycle, endOtherLiveStreamsForSlot, updateViewerCount, updateAiViewerCount,
    addStreamMemory, setStreamMemoryThumbnail, canReadStreamMemoryFrame, lockCurrentSceneStream, getStreamMemories, getLatestStreamMemory, getLatestLiveStreamMemory, updateStreamAiOverview,
    setVodAiOverview, setClipAiOverview, setVodTranscript, freezeVodGeneration, setVodTranscriptWithProof, setClipTranscript, getStreamMemoriesInRange,
    holdOverviewReview, getHeldReviewsWithoutFlag, getHeldReviews, getVodsNeedingOverview, getClipsNeedingOverview, getVodsNeedingTimeline, getVodsNeedingTranscript, getClipsNeedingTranscript, getMediaNeedingAiAnalysis,
    setVodTranscriptStatus, setClipTranscriptStatus, bumpVodTranscriptAttempt, bumpClipTranscriptAttempt,
    setClipGenerationProof, setClipTranscriptWithProof,
    bumpVodCaptionPublish, bumpClipCaptionPublish, clearVodCaptionPublish, clearClipCaptionPublish, getMediaCaptionPublishDue,
    cleanupMalformedAiText, publicMemoryText: _publicMemoryText, plainProse: _plainProse, recordAiUsage, holdAiUsage, settleAiUsageHold, getAiCostToday, getAiCostTodayForUser, getAiUsageSummary,
    getStreamMemoriesByUser, countStreamMemoriesByUser, getStreamTranscriptSegments,
    addTimelineEvents, getTimeline, getTimelineSince, getTimelineMaxId, getTimelineText, getTimelineCoverage, linkTimelineToVod, getTimelineByVod, getTimelineVodId,
    upsertStreamerOverview, markStreamerOverviewRefused, clearStreamerOverview, getStreamerOverview, shapeStoredStreamerOverviewShorts, getAllStreamerOverviews, getStreamersNeedingOverview,
    readStreamerAiTimelineCache, buildStreamerAiTimeline, assembleStreamerAiTimeline, setStreamAiTitle, getUntitledAiSessions, clearAiTimelineCache,
    // Homepage helpers
    getRecentlyOnlineStreamers, countRecentlyOnlineStreamers,
    getHomeStats,
    // Channels
    getChannelByUserId, getChannelsByUserIds, getPublicChannelByUserId, getChannelByUsername, isAiDerivationEnabled, isAiDerivationEnabledStrict, createChannel, updateChannel, ensureChannel, setUserBio,
    getChannelPointsConfig, setChannelPointsConfig,
    getChannelVodRecordingPolicyByUserId, resolveStreamRecordingMode, resolveStreamVodVisibility, resolveStreamClipVisibility, isStreamClipRecordingEnabled,
    // RobotStreamer integration
    getRobotStreamerIntegrationByUserId, upsertRobotStreamerIntegration,
    getRobotStreamerIntegrationBySlot, getRobotStreamerIntegrationForStream, listRobotStreamerSignInsByUserId,
    deleteRobotStreamerIntegrationForSlot, refreshRobotStreamerIntegrationIfCurrent,
    markRobotStreamerEnded, clearRobotStreamerEnded, listRobotStreamerEndedSince, robotStreamerRobotWanted,
    // Restream destinations
    getRestreamDestinationsByUserId, getRestreamDestinationById,
    markRestreamDestinationFailure, clearRestreamDestinationCooldown, restreamDestinationCooldownMs,
    createRestreamDestination, updateRestreamDestination, setRestreamDestinationPageError, deleteRestreamDestination,
    getPlatformConnection, getPlatformConnectionById, getPlatformConnectionsByUserId,
    upsertPlatformConnection, updatePlatformConnectionTokens, updatePlatformConnectionLiveStatus, updatePlatformConnectionLiveStatusIfChannel, deletePlatformConnection,
    // PowerChat
    getPowerchatConnection, getPowerchatConnectionByUsername, getPowerchatConnectionByPcUserId,
    upsertPowerchatConnection, updatePowerchatTokens, setPowerchatConnectionError,
    deletePowerchatConnection, powerchatDeliveryIsNew, cleanupPowerchatDeliveries,
    isActiveSubscriber,
    getRestreamDestinationsByManagedStream, getRestreamDestinationsForSlot,
    // Profiles
    getUserProfile, updateUserAvatar,
    getKickChannelCache, setKickChannelCache,
    getChannelPoints, addChannelPoints, deductChannelPoints, applyChannelPoints,
    // Follows
    getFollowerCount, isFollowing, getFollowerIds,
    // OpenCoins
    createCoinTransaction, getCoinTransactions,
    // Coin Rewards
    createCoinReward, getCoinRewardsByStreamer, getCoinRewardById, updateCoinReward, deleteCoinReward,
    // Coin Redemptions
    createCoinRedemption, getPendingRedemptions, resolveRedemption,
    // Watch Time
    upsertWatchTime, getWatchTime, getTotalWatchTime,
    // Media Requests
    getMediaRequestSettingsByUserId, upsertMediaRequestSettings,
    createMediaRequest, removeUnchargedMediaRequest, getMediaRequestById, getMediaRequestByStreamerAndId,
    getActiveMediaRequestByStreamer, getNextPendingMediaRequest,
    getPendingMediaRequestsByStreamer, getRecentMediaRequestsByStreamer,
    countPendingMediaRequestsForUser, getMediaRequestMaxQueuePosition,
    findActiveMediaRequestByCanonicalUrl, updateMediaRequest, endOpenMediaRequest, failOpenMediaRequest, finishPlayingMediaRequest,
    renormalizePendingMediaRequestPositions,
    claimNextMediaRequest,
    // Bans
    isUserBanned, isIpBanned, getIpBan, invalidateIpBanCache, forgiveBan,
    getAiChatbotConfig, upsertAiChatbotConfig,
    getChannelAiConfig, upsertChannelAiConfig, mergeChannelAiConfigSettings,
    createChannelAiBot, getChannelAiBot, getChannelAiBots, getChannelAiBotByUsername,
    updateChannelAiBot, touchChannelAiBot, deleteChannelAiBot,
    // Site Settings
    getSetting, getSettingRow, getAllSettings, setSetting, deleteSetting,
    saveVodTranscriptProgress, getVodTranscriptProgress,
    createAiViewerThread, getOpenAiViewerThreads, getAiViewerThread, getRecentClosedAiViewerThreads, touchAiViewerThread, closeAiViewerThread, closeStaleAiViewerThreads, closeAllAiViewerThreads,
    addAiViewerLog, getAiViewerLog, pruneAiViewerLog, getAiViewerLogStats,
    getState, setState, appendStateList, mergeState, deleteState,
    // Verification Keys
    createVerificationKey, getVerificationKeyByKey, getVerificationKeyByUsername,
    getAllVerificationKeys, redeemVerificationKey, revokeVerificationKey, isUsernameReserved,
    // Channel lookup
    getChannelById,
    getUserTotalGameLevel, getLegacyGameProfile,
    // Anon IP Mappings
    getOrCreateAnonNum, getAnonFirstSeen, loadAnonMappings,
    // Approved IPs (Anti-VPN)
    isIpApproved, approveIp, revokeIpApproval, getApprovedIps,
    // IP Tracking
    logIp, getIpsByUser, getUsersByIp, getLinkedAccounts, getLinkedAccountsByAnon,
    getLatestIpForUser, getLatestIpForAnon, getIpLog, banAllAccountsOnIp,
    // Stream Analytics
    insertViewerSnapshot, getViewerSnapshots, computeAndCacheStreamAnalytics,
    getStreamAnalytics, setStreamAnalyticsClipCount, setStreamAnalyticsChatTotals, refreshLiveChatTotals, getChannelAnalyticsSummary,
    // User Preferences
    getUserPreferences, saveUserPreferences,
    // API Tokens
    createApiToken, listApiTokens, revokeApiToken, validateApiToken, validateApiTokenReadOnly,
};
