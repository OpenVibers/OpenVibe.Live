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
        if (!ASSET_NAME_RE.test(name) || !SHA256_RE.test(String(digest))) return null;
        out[name] = String(digest);
    }
    return out;
}

function assetsEqual(a, b) {
    const x = a || {}, y = b || {};
    const kx = Object.keys(x), ky = Object.keys(y);
    if (kx.length !== ky.length) return false;
    return kx.every((k) => x[k] === y[k]);
}

function parseJson(value) {
    if (value == null) return null;
    if (typeof value !== 'string') return value;
    try { return JSON.parse(value); } catch { return null; }
}

/** The latest authorization record for a subject, or null (no table yet, or none recorded). */
async function latestCheckIn(subject) {
    try {
        return await db.getDb().prepare(
            'SELECT * FROM agent_sandbox_worker_checkins WHERE subject = ? ORDER BY checked_at DESC, id DESC LIMIT 1').get(String(subject)) || null;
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
    // The gate consumes the authorization record: the latest check-in must be the very check-in that last
    // touched the registry (same instant), still match its isolation, and carry usable asset digests. A
    // registry row with no matching record — written before records existed, or edited by hand — is not
    // a worker Live will run a stranger's request in.
    const record = await latestCheckIn(subject);
    if (!record || Number(record.checked_at) !== seen
        || !assetsEqual(parseJson(record.isolation), isolation)
        || !cleanAssets(parseJson(record.assets))) {
        return { ok: false, code: 'sandbox_worker_unrecorded', reason: REASON, worker: row };
    }
    return { ok: true, worker: row, record };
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
    const clean = cleanAssets(assets);
    if (!clean) {
        // No verifiable asset binding, no registration: the gate must be able to name the exact bytes.
        return { ok: false, code: assets ? 'sandbox_worker_assets_invalid' : 'sandbox_worker_assets_missing' };
    }
    const at = Number(now);
    const existing = await db.getDb().prepare('SELECT id FROM agent_sandbox_workers WHERE subject = ? LIMIT 1').get(String(subject));
    const id = (existing && existing.id) || ('sbw_' + ulid(at));
    await db.getDb().prepare(
        `INSERT INTO agent_sandbox_workers (id, subject, service, isolation, status, last_seen_at, created_at)
         VALUES (?, ?, ?, ?, 'ready', ?, ?)
         ON CONFLICT (subject) DO UPDATE SET status = 'ready', service = excluded.service,
             isolation = excluded.isolation, last_seen_at = excluded.last_seen_at`)
        .run(id, String(subject), String(service || 'unknown'), JSON.stringify(isolation), at, at);
    const previous = await latestCheckIn(subject);
    const previousAssets = previous ? cleanAssets(parseJson(previous.assets)) : null;
    const changed = previousAssets ? !assetsEqual(previousAssets, clean) : false;
    const recordId = 'sbwc_' + ulid(at);
    await db.getDb().prepare(
        `INSERT INTO agent_sandbox_worker_checkins
             (id, worker_id, subject, service, principal, isolation, assets, assets_changed, previous_assets, checked_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(recordId, id, String(subject), String(service || 'unknown'), String(principal || service || 'unknown'),
            JSON.stringify(isolation), JSON.stringify(clean), changed, changed ? JSON.stringify(previousAssets) : null, at);
    return { ok: true, id, subject: String(subject), last_seen_at: at, record_id: recordId, assets_changed: changed };
}

/** What the owner page shows: is there a worker, and is it healthy — and exactly which bytes it runs. */
async function state(subject, { now = Date.now() } = {}) {
    const found = await workerFor(subject, { now });
    const record = found.record || await latestCheckIn(subject);
    return {
        ready: found.ok === true,
        code: found.ok ? null : found.code,
        reason: found.ok ? null : REASON,
        last_seen_at: found.ok ? Number(found.worker.last_seen_at) : (found.worker ? Number(found.worker.last_seen_at) : null),
        stale_after_ms: WORKER_STALE_MS,
        service: record ? String(record.service) : null,
        principal: record ? String(record.principal) : null,
        assets: record ? cleanAssets(parseJson(record.assets)) : null,
        assets_changed: record ? !!Number(record.assets_changed) : false,
        assets_changed_at: record && Number(record.assets_changed) ? Number(record.checked_at) : null,
        previous_assets: record && Number(record.assets_changed) ? cleanAssets(parseJson(record.previous_assets)) : null,
    };
}

module.exports = { WORKER_STALE_MS, REASON, REQUIRED_ISOLATION, isolationOk, cleanAssets, workerFor, checkIn, state, latestCheckIn, ulid };
