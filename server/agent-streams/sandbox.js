'use strict';
/**
 * The sandbox worker registry (Agent Streams S6, design 2026-11-06, §1).
 *
 * A chat plays request runs in a network-isolated worker: a container or namespace with no host network, no
 * credentials and no access to the owner's files, whose egress goes through a proxy that applies the guard.
 * That worker is not built yet. Until one is registered and healthy, Live refuses the chat plays mode: the
 * mode may not be switched on, Go may not be pressed, and the owner page says so in as many words.
 *
 * Who may register a worker: only OpenVibe's sandbox worker itself. It checks in with a Network service
 * token whose principal holds the capability live.agent_sandbox.register, and it names the person it works
 * for. The owner cannot register one, a desk ticket cannot, and nobody else can: an owner who could would
 * declare their own unisolated machine a sandbox, and the gate would mean nothing.
 *
 * Health comes only from the worker's own check-ins: a check-in within the last WORKER_STALE_MS (a minute)
 * that reports the isolation Live requires. The owner can read that state and cannot change it.
 *
 * Every check-in also appends an authorization record (agent_sandbox_worker_checkins, item 32): who
 * attested (the token's principal), for whom, with what isolation, and the exact asset digests it
 * reported (name -> sha256 of the bytes). The gate consumes that record: the registry row alone is not
 * enough — the latest record must be the very check-in that last touched the registry and still match
 * its isolation. When the reported assets change, the change is recorded (with the digests it replaced)
 * and shown to the owner in the state read; it is never a silent overwrite.
 *
 * Live never stores an endpoint and never calls the worker: the worker reports, it is not called.
 */
const crypto = require('crypto');
const db = require('../db/database');

const WORKER_STALE_MS = 60 * 1000;
const CHECKIN_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const REASON = 'Needs the sandbox worker; coming soon';

// The isolation a worker must report: no host network, no credentials, no profile, and every egress
// request through the proxy that applies the guard.
const REQUIRED_ISOLATION = {
    host_network: false,
    credentials: false,
    profile: false,
    egress_proxy: true,
    workspace: 'ephemeral',
};

const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
function ulid(now = Date.now()) {
    let time = '';
    for (let t = now, i = 0; i < 10; i++, t = Math.floor(t / 32)) time = ALPHABET[t % 32] + time;
    const bytes = crypto.randomBytes(16);
    let rand = '';
    for (let i = 0; i < 16; i++) rand += ALPHABET[bytes[i] % 32];
    return time + rand;
}

const ASSET_NAME_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const SHA256_RE = /^[0-9a-f]{64}$/;

/**
 * The asset digests a check-in reports: name -> sha256 hex of the exact bytes, 1 to 16 entries.
 * Returns the cleaned map, or null when the report carries no usable digests.
 */
function cleanAssets(report) {
    if (!report || typeof report !== 'object' || Array.isArray(report)) return null;
    const entries = Object.entries(report);
    if (!entries.length || entries.length > 16) return null;
    const out = {};
    for (const [name, digest] of entries) {
        // A digest is a string and nothing else: an array or object whose String() happens to read as
        // 64 hex characters is not a digest of anything.
        if (!ASSET_NAME_RE.test(name) || typeof digest !== 'string' || !SHA256_RE.test(digest)) return null;
        out[name] = digest;
    }
    return out;
}

function assetsEqual(a, b) {
    const x = a || {}, y = b || {};
    const kx = Object.keys(x), ky = Object.keys(y);
    if (kx.length !== ky.length) return false;
    return kx.every((k) => x[k] === y[k]);
}

/** Deep equality for reported JSON shapes (nested isolation objects/arrays): two JSON parses of the
 *  same report must compare equal even though every nested value is a fresh object. */
function deepEqual(a, b) {
    if (a === b) return true;
    if (a == null || b == null || typeof a !== 'object' || typeof b !== 'object') return false;
    if (Array.isArray(a) !== Array.isArray(b)) return false;
    const ka = Object.keys(a), kb = Object.keys(b);
    if (ka.length !== kb.length) return false;
    return ka.every((k) => Object.prototype.hasOwnProperty.call(b, k) && deepEqual(a[k], b[k]));
}

function parseJson(value) {
    if (value == null) return null;
    if (typeof value !== 'string') return value;
    try { return JSON.parse(value); } catch { return null; }
}

/**
 * The per-subject fence every writer of a person's sandbox rows takes inside its transaction: a
 * check-in, and the account erasure (server/auth/account-data.js). They serialize on it, so a
 * check-in either commits before the erasure (which then removes what it wrote) or runs after it
 * (and finds the subject gone): it can never write between the erasure's deletes.
 */
function subjectLockKey(subject) { return 'live.agent_sandbox:' + String(subject); }
async function lockSubject(subject) {
    await db.getDb().prepare('SELECT pg_advisory_xact_lock(hashtext(?))').get(subjectLockKey(subject));
}

/** The latest authorization record for a subject in commit order (seq), or null. */
async function latestCheckIn(subject) {
    try {
        return await db.getDb().prepare(
            'SELECT * FROM agent_sandbox_worker_checkins WHERE subject = ? ORDER BY seq DESC LIMIT 1').get(String(subject)) || null;
    } catch {
        return null;
    }
}

/** Does the report say the worker is isolated the way Live requires? */
function isolationOk(report) {
    if (!report || typeof report !== 'object') return false;
    for (const [key, want] of Object.entries(REQUIRED_ISOLATION)) {
        if (report[key] !== want) return false;
    }
    return true;
}

/**
 * The worker of a person. It answers { ok: true, worker } when one is there and healthy, and
 * { ok: false, code, reason } when it is not: the mode is refused either way.
 */
async function workerFor(subject, { now = Date.now() } = {}) {
    if (!subject) return { ok: false, code: 'sandbox_worker_missing', reason: REASON };
    let row = null;
    try {
        row = await db.getDb().prepare(
            "SELECT * FROM agent_sandbox_workers WHERE subject = ? AND status = 'ready' LIMIT 1").get(String(subject));
    } catch (err) {
        // No table yet (an older release): there is no worker.
        return { ok: false, code: 'sandbox_worker_missing', reason: REASON };
    }
    if (!row) return { ok: false, code: 'sandbox_worker_missing', reason: REASON };
    const seen = Number(row.last_seen_at) || 0;
    if (!seen || now - seen > WORKER_STALE_MS) {
        return { ok: false, code: 'sandbox_worker_stale', reason: REASON, worker: row };
    }
    // The worker must still report the isolation Live requires.
    const isolation = parseJson(row.isolation);
    if (!isolationOk(isolation)) {
        return { ok: false, code: 'sandbox_worker_not_isolated', reason: REASON, worker: row };
    }
    // The gate consumes the authorization record BOUND to the registry row (last_checkin_id): the
    // exact check-in that last touched it, selected by id — never by timestamp, which same-ms or
    // out-of-order commits can tie or invert. Its isolation must still match the registry's —
    // compared deeply, because the shipped worker's isolation carries nested egress/limits objects
    // that are never identical by reference across two JSON parses. Asset digests bind when the
    // worker reports them (assets_verified); a digest-less record is legacy-ready, a record whose
    // digests no longer parse is not a worker Live will run a stranger's request in, and neither is
    // a registry row with no bound record at all. Pre-binding rows (no last_checkin_id) fall back to
    // the latest record at the registry instant.
    let record = null;
    if (row.last_checkin_id) {
        try {
            record = await db.getDb().prepare('SELECT * FROM agent_sandbox_worker_checkins WHERE id = ? LIMIT 1').get(String(row.last_checkin_id)) || null;
        } catch { record = null; }
    }
    if (!record && !row.last_checkin_id) record = await latestCheckIn(subject);
    if (!record || String(record.subject) !== String(subject)) {
        return { ok: false, code: 'sandbox_worker_unrecorded', reason: REASON, worker: row };
    }
    if (!row.last_checkin_id && Number(record.checked_at) !== seen) {
        return { ok: false, code: 'sandbox_worker_unrecorded', reason: REASON, worker: row };
    }
    if (!deepEqual(parseJson(record.isolation) || {}, isolation)) {
        return { ok: false, code: 'sandbox_worker_unrecorded', reason: REASON, worker: row };
    }
    const recordedAssets = parseJson(record.assets);
    const assetsVerified = recordedAssets != null && cleanAssets(recordedAssets) != null;
    if (recordedAssets != null && !assetsVerified) {
        return { ok: false, code: 'sandbox_worker_unrecorded', reason: REASON, worker: row };
    }
    return {
        ok: true,
        worker: row,
        record,
        // Verified means the bound record carries usable asset digests; legacy-ready means the
        // shipped worker reported none. Both gate ready; the owner page tells them apart.
        assets_verified: assetsVerified,
        readiness: assetsVerified ? 'verified' : 'legacy',
    };
}

/**
 * The worker checks in: it is there, now, says how it is isolated, and binds the exact asset bytes it
 * reports (name -> sha256). The registry row is updated and one authorization record is appended; when
 * the digests differ from the previous check-in the record says so and keeps what it replaced.
 */
async function checkIn({ subject, service = 'unknown', principal = null, isolation = null, assets = null, now = Date.now() }) {
    if (!subject) return { ok: false, code: 'sandbox_worker_no_subject' };
    if (!isolationOk(isolation)) {
        // A worker that cannot say it is isolated is not one: it is not registered at all.
        return { ok: false, code: 'sandbox_worker_not_isolated' };
    }
    // Asset digests bind the exact bytes when the worker reports them. The shipped worker reports
    // none: refusing it outright would refuse the only real worker, so a digest-less check-in
    // registers with assets null (the owner page says so) — but a report that carries digests
    // malformed is refused, never silently dropped.
    const clean = assets == null ? null : cleanAssets(assets);
    if (assets != null && !clean) {
        return { ok: false, code: 'sandbox_worker_assets_invalid' };
    }
    const at = Number(now);
    // The registry update and its authorization record commit atomically: two concurrent first
    // heartbeats serialize here instead of racing into an orphan record (written against a worker
    // id the registry never kept) and a missed asset change (both read "no previous record"). The
    // registry binds to this exact record id inside the same transaction, so the gate never has to
    // guess which record a timestamp tie meant. History is bounded: records older than the
    // retention window are pruned in the same commit (never the bound one). A subject that no
    // longer exists (erased while a heartbeat was in flight) recreates nothing.
    return await db.tx(async () => {
        await lockSubject(subject);
        try {
            const alive = await db.getDb().prepare('SELECT 1 FROM subject_projection WHERE subject_id = ? LIMIT 1').get(String(subject));
            if (!alive) return { ok: false, code: 'sandbox_worker_subject_gone' };
        } catch { /* no projection table on this store: the route already bound the subject */ }
        // The previous check-in is the one the registry was bound to when this one took the fence:
        // commit order, never a clock order that same-millisecond or out-of-order heartbeats tie or
        // invert. A registry row from before the binding falls back to the last record committed.
        const bound = await db.getDb().prepare('SELECT last_checkin_id FROM agent_sandbox_workers WHERE subject = ? LIMIT 1').get(String(subject));
        let previous = null;
        if (bound && bound.last_checkin_id) {
            previous = await db.getDb().prepare('SELECT * FROM agent_sandbox_worker_checkins WHERE id = ? AND subject = ? LIMIT 1')
                .get(String(bound.last_checkin_id), String(subject)) || null;
        }
        if (!previous) previous = await latestCheckIn(subject);
        const freshId = 'sbw_' + ulid(at);
        const recordId = 'sbwc_' + ulid(at);
        const upserted = await db.getDb().prepare(
            `INSERT INTO agent_sandbox_workers (id, subject, service, isolation, status, last_seen_at, last_checkin_id, created_at)
             VALUES (?, ?, ?, ?, 'ready', ?, ?, ?)
             ON CONFLICT (subject) DO UPDATE SET status = 'ready', service = excluded.service,
                 isolation = excluded.isolation, last_seen_at = excluded.last_seen_at,
                 last_checkin_id = excluded.last_checkin_id
             RETURNING id`)
            .get(freshId, String(subject), String(service || 'unknown'), JSON.stringify(isolation), at, recordId, at);
        const id = (upserted && upserted.id) || freshId;
        const previousAssets = previous ? cleanAssets(parseJson(previous.assets)) : null;
        const changed = (previousAssets != null || clean != null)
            ? !assetsEqual(previousAssets || {}, clean || {}) : false;
        await db.getDb().prepare(
            `INSERT INTO agent_sandbox_worker_checkins
                 (id, worker_id, subject, service, principal, isolation, assets, assets_changed, previous_assets, checked_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
            .run(recordId, id, String(subject), String(service || 'unknown'), String(principal || service || 'unknown'),
                JSON.stringify(isolation), JSON.stringify(clean), changed, changed ? JSON.stringify(previousAssets) : null, at);
        await db.getDb().prepare(
            'DELETE FROM agent_sandbox_worker_checkins WHERE subject = ? AND checked_at < ? AND id <> ?')
            .run(String(subject), at - CHECKIN_RETENTION_MS, recordId);
        return { ok: true, id, subject: String(subject), last_seen_at: at, record_id: recordId, assets_changed: changed };
    });
}

/** The latest check-in that reported an asset change, or null. */
async function latestChange(subject) {
    try {
        return await db.getDb().prepare(
            'SELECT * FROM agent_sandbox_worker_checkins WHERE subject = ? AND assets_changed ORDER BY seq DESC LIMIT 1').get(String(subject)) || null;
    } catch {
        return null;
    }
}

/**
 * Expire inactive history on a clock, not on the next heartbeat (a worker that stopped checking in
 * would otherwise keep its records forever): every authorization record past the retention window
 * goes, and so does a registry row nobody has checked in on for that long (its records cascade).
 * A check-in racing this keeps its rows: it holds them locked, and their fresh stamps no longer match.
 */
async function pruneHistory({ now = Date.now() } = {}) {
    const cutoff = Number(now) - CHECKIN_RETENTION_MS;
    const d = db.getDb();
    const records = (await d.prepare('DELETE FROM agent_sandbox_worker_checkins WHERE checked_at < ?').run(cutoff)).changes || 0;
    const workers = (await d.prepare('DELETE FROM agent_sandbox_workers WHERE last_seen_at < ?').run(cutoff)).changes || 0;
    return { records, workers, cutoff };
}

/** What the owner page shows: is there a worker, and is it healthy — and exactly which bytes it runs. */
async function state(subject, { now = Date.now() } = {}) {
    const found = await workerFor(subject, { now });
    const record = found.record || await latestCheckIn(subject);
    // The last asset change stays visible to the owner even after later unchanged heartbeats: it is
    // read from the latest CHANGED record, not hidden by the newest quiet check-in.
    const change = await latestChange(subject);
    return {
        ready: found.ok === true,
        code: found.ok ? null : found.code,
        reason: found.ok ? null : REASON,
        last_seen_at: found.ok ? Number(found.worker.last_seen_at) : (found.worker ? Number(found.worker.last_seen_at) : null),
        stale_after_ms: WORKER_STALE_MS,
        service: record ? String(record.service) : null,
        principal: record ? String(record.principal) : null,
        assets: record ? cleanAssets(parseJson(record.assets)) : null,
        assets_verified: found.ok ? found.assets_verified === true : false,
        readiness: found.ok ? found.readiness : null,
        assets_changed: !!change,
        assets_changed_at: change ? Number(change.checked_at) : null,
        previous_assets: change ? cleanAssets(parseJson(change.previous_assets)) : null,
    };
}

module.exports = {
    WORKER_STALE_MS, CHECKIN_RETENTION_MS, REASON, REQUIRED_ISOLATION, isolationOk, cleanAssets, workerFor, checkIn, state,
    latestCheckIn, pruneHistory, subjectLockKey, lockSubject, ulid,
};
