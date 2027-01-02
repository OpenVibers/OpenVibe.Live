'use strict';
// Network owns handles. A name is never proof of account ownership, and a row in
// Live's local audit log is not proof of a current, unsuppressed reservation.
const db = require('../db/database');
const config = require('../config');

const NAME_RE = /^[A-Za-z0-9_]{3,24}$/;
const SUBJECT_RE = /^usr_[0-9A-HJKMNP-TV-Z]{26}$/;
const display = (canonical, preferred) => typeof preferred === 'string' && NAME_RE.test(preferred)
    && preferred.toLowerCase() === canonical.toLowerCase() ? preferred : canonical;

/** Evict every cached channel page and discovery file after an availability, name or ban change. */
function invalidateChannels() {
    require('../seo/pages').invalidateChannels();
    require('../seo/discovery').invalidateChannels();
}

/** One linked channel at a time; only an accepted, signed profile event calls this. */
async function syncUsername(userId, newName, displayName) {
    if (!userId || typeof newName !== 'string' || !NAME_RE.test(newName)) return false;
    const name = newName.toLowerCase();
    return db.tx(async (tx) => {
        const user = await db.get('SELECT id, username, display_name FROM users WHERE id = ? FOR UPDATE', [userId]);
        if (!user) return false;
        const rename = user.username.toLowerCase() !== name;
        const shown = display(name, displayName ?? user.display_name);
        if (!rename && user.username === name && user.display_name === shown) return false;
        if (rename) {
            if (await db.get('SELECT id FROM users WHERE lower(username) = ? AND id != ?', [name, userId])) return false;
            await db.run('INSERT INTO username_history (user_id, old_username, new_username) VALUES (?, ?, ?)', [user.id, user.username, name]);
        }
        await db.run('UPDATE users SET username = ?, display_name = ? WHERE id = ?', [name, shown, user.id]);
        if (rename) await db.run("UPDATE linked_accounts SET service_username = ? WHERE user_id = ? AND service = 'network'", [name, user.id]);
        tx.afterCommit(invalidateChannels);
        return true;
    });
}

// Coalesce only in-flight reads. Never cache a previous positive/negative:
// expiry, suppression or reassignment can happen without a process restart.
const pending = new Map();
async function networkRecord(name, { fetchImpl = globalThis.fetch, timeoutMs = 1500 } = {}) {
    if (typeof name !== 'string' || !NAME_RE.test(name)) return null;
    const key = name.toLowerCase();
    if (pending.has(key)) return pending.get(key);
    const read = (async () => {
        const base = String(config.openvibeToolsInternalUrl || 'http://127.0.0.1:4000').replace(/\/+$/, '');
        const res = await fetchImpl(`${base}/api/v1/users/names/${encodeURIComponent(key)}`,
            { signal: AbortSignal.timeout(timeoutMs), cache: 'no-store', redirect: 'error' });
        if (res.status === 404) return null;
        if (!res.ok) throw new Error('Network username resolution unavailable');
        const rec = await res.json();
        if (!rec || typeof rec.current !== 'string' || !NAME_RE.test(rec.current)
            || !Number.isSafeInteger(rec.network_id) || rec.network_id <= 0
            || (rec.subject_id != null && !SUBJECT_RE.test(String(rec.subject_id)))
            || rec.renamed !== (rec.current.toLowerCase() !== key)) throw new Error('Invalid Network username resolution');
        return rec;
    })();
    if (pending.size < 1024) pending.set(key, read);
    try { return await read; } finally { pending.delete(key); }
}

/** Resolve only to the exact linked person, never to a same-named legacy account.
 * The read path cannot overwrite a newer projection; a delayed event gets a retryable 503.
 */
async function channelTarget(name, opts) {
    const rec = await networkRecord(name, opts);
    if (!rec) return null;
    const row = await db.get(`SELECT u.id, u.username, l.subject_id FROM linked_accounts l
        JOIN users u ON u.id = l.user_id WHERE l.service = 'network' AND l.service_user_id = ?`,
    [String(rec.network_id)]);
    if (!row || (rec.subject_id && row.subject_id && rec.subject_id !== row.subject_id)) return null;
    if (process.env.LIVE_NETWORK_HANDLES === '1' && (!rec.subject_id || row.subject_id !== rec.subject_id)) return null;
    if (row.username.toLowerCase() !== rec.current.toLowerCase()) throw new Error('Channel identity update pending');
    return { username: rec.current.toLowerCase(), userId: row.id, subject: row.subject_id };
}

// A durable link is never translated through an unverified name. One Network
// subject, one Live account. Refuse ambiguous data until an operator reconciles it.
async function bySubject(subject, networkId) {
    if (typeof subject !== 'string' || !SUBJECT_RE.test(subject)) return null;
    const rows = await db.all(`SELECT u.id, u.username, l.service_user_id FROM linked_accounts l
        JOIN users u ON u.id = l.user_id WHERE l.service = 'network' AND l.subject_id = ?
        AND NOT EXISTS (SELECT 1 FROM linked_accounts other WHERE other.service = 'network'
            AND other.id != l.id AND (other.user_id = l.user_id OR other.subject_id = l.subject_id)) LIMIT 2`, [subject]);
    if (rows.length !== 1 || (networkId != null && rows[0].service_user_id !== String(networkId))) return null;
    return { id: rows[0].id, username: rows[0].username };
}

// Actions use the immutable ID observed on the page. N-1 clients may still name a
// CURRENT handle, but never an alias. A failed authority read is not permission.
async function activeUser(name, expectedSubject) {
    if (typeof name !== 'string' || !NAME_RE.test(name)) return null;
    if (expectedSubject != null && !SUBJECT_RE.test(String(expectedSubject))) return null;
    let user;
    if (process.env.LIVE_NETWORK_HANDLES === '1') {
        let target;
        try { target = await channelTarget(name); } catch { return null; }
        if (!target || target.username !== name.toLowerCase() || (expectedSubject && target.subject !== expectedSubject)) return null;
        user = await db.getUserById(target.userId);
    } else {
        user = await db.getUserByUsername(name);
    }
    if (!user || user.username.toLowerCase() !== name.toLowerCase()) return null;
    if (expectedSubject != null && (await bySubject(expectedSubject))?.id !== user.id) return null;
    return user;
}

// Keep the existing page available during the initial rolling upgrade. Strict
// must be pinned fleet-wide before reuse and retained through every rollback.
// The local page is never an identity for other callers.
const LOCAL_PAGE = Symbol('local profile before reuse');
const NETWORK_FAILURES = new Set(['ECONNREFUSED', 'ECONNRESET', 'ENETUNREACH', 'EHOSTUNREACH',
    'ENOTFOUND', 'EAI_AGAIN', 'ETIMEDOUT', 'UND_ERR_SOCKET', 'UND_ERR_CONNECT_TIMEOUT']);

function preReuseOnly() {
    const off = value => value === undefined || value === '0';
    return off(process.env.LIVE_LEGACY_PROFILE_STRICT)
        && off(process.env.LIVE_NETWORK_HANDLES) && off(process.env.NETWORK_USERNAME_ENABLED);
}

function resolverUnavailable(err) {
    // N-1 rejects this single selector with 400. OAuth and the service-grant
    // middleware can return 400/401/403 before a person is looked up. A target
    // denial is always 404 or an explicit negative, never an auth failure.
    return [400, 401, 403, 408, 429].includes(err.status) || (err.status >= 500 && err.status < 600)
        || err.code === 'LIVE_NETWORK_UNCONFIGURED' || err.name === 'TimeoutError' || err.name === 'AbortError'
        || (err instanceof TypeError && NETWORK_FAILURES.has(err.cause?.code));
}

async function localPage(key, { hint, localOnly = false } = {}) {
    // History can veto a link, never select its destination. Reject ambiguous
    // rows and known bans or stale projections even if the authority is down.
    const rows = await db.all(`SELECT u.is_banned, u.deleted_at, l.subject_id, l.service_user_id,
            p.banned, p.username AS projected, p.subject_id AS projected_id,
            EXISTS (SELECT 1 FROM username_history h WHERE h.user_id IS DISTINCT FROM u.id
                AND lower(u.username) IN (lower(h.old_username), lower(h.new_username))) AS other_owner,
            EXISTS (SELECT 1 FROM linked_accounts other WHERE other.service = 'network'
                AND other.user_id != u.id AND lower(other.service_username) = lower(u.username)) AS other_link,
            l.id IS NULL AND EXISTS (SELECT 1 FROM subject_projection s
                WHERE lower(s.username) = lower(u.username)) AS unlinked_projection
        FROM users u LEFT JOIN linked_accounts l ON l.user_id = u.id AND l.service = 'network'
        LEFT JOIN subject_projection p ON p.subject_id = l.subject_id OR CAST(p.network_user_id AS text) = l.service_user_id
        WHERE lower(u.username) = ? LIMIT 2`, [key]);
    const [row] = rows;
    if (rows.length !== 1 || row.deleted_at != null || row.is_banned || row.banned
        || row.other_owner || row.other_link || row.unlinked_projection) return null;
    if (localOnly && row.service_user_id != null) return null; // even a link awaiting subject backfill
    if (row.projected && row.projected.toLowerCase() !== key) return null;
    if (row.subject_id && row.projected_id && row.subject_id !== row.projected_id) return null;
    if (hint && (hint.renamed || (row.subject_id && row.subject_id !== hint.subject_id)
        || (row.service_user_id && row.service_user_id !== String(hint.network_id)))) return null;
    return LOCAL_PAGE;
}

// A pasted /@name could be an old wallet link. Only Network knows whether the
// name still identifies one owner. A current-name lookup is NOT a substitute.
// Never cache or coalesce this decision with the public discovery endpoint.
async function profileTarget({ subject, name, allowLocal }) {
    if (subject != null && !SUBJECT_RE.test(subject)) return null;
    const key = name?.toLowerCase();
    const query = subject != null ? { subject_id: subject } : { legacy_username: key };
    let rec;
    try {
        rec = await require('../net/network-json').client().json({ path: '/internal/identity/resolve', query, timeoutMs: 1500, expectedStatus: 200 });
    } catch (err) {
        // Network deliberately returns the same 404 for unknown and ambiguous.
        // Never override it for a Network account. A public, Live-only account
        // can still render its own page before reuse, without a Network identity.
        if (err.status === 404) return allowLocal ? localPage(key, { localOnly: true }) : null;
        if (allowLocal && resolverUnavailable(err)) return localPage(key);
        throw err;
    }
    if (rec?.deleted || rec?.banned || rec?.disabled) return null;
    const bound = subject != null;
    if (!bound && (rec?.suppressed || rec?.reused || rec?.expired || rec?.unsafe || rec?.legacy_link === false)) return null;
    const current = bound ? rec?.username : rec?.current;
    const networkId = bound ? rec?.network_user_id : rec?.network_id;
    const sid = bound ? rec?.subject?.id : rec?.subject_id;
    if (typeof current !== 'string' || !NAME_RE.test(current) || !Number.isSafeInteger(networkId) || networkId <= 0
        || typeof sid !== 'string' || !SUBJECT_RE.test(sid)
        || (bound ? rec.subject.type !== 'user' || sid !== subject
            : rec.renamed !== (current.toLowerCase() !== key))) {
        throw new Error('Invalid Network profile resolution');
    }
    if (!bound && rec.legacy_link !== true) {
        if (allowLocal && !Object.hasOwn(rec, 'legacy_link')) return localPage(key, { hint: rec });
        throw new Error('Missing Network legacy decision');
    }
    const row = await bySubject(sid, networkId);
    if (!row) return null;
    const username = current.toLowerCase();
    if (row.username.toLowerCase() !== username) throw new Error('Channel identity update pending');
    if (bound && key && key !== username) return null; // delayed or stale redirect
    return { username, userId: row.id, subject: sid };
}

// The guard's reads (Network's resolver, at most 1.5 s, then the linked account in the database) get GUARD_WAIT_MS in
// all; past it the page is the guard's 503 at once, not a request held while the database stalls (plan 79 OPS-06).
// A late answer is dropped: it sets no identity and sends no redirect.
const GUARD_WAIT_MS = 3000;
function guardWithin(read) {
    let timer;
    const late = new Promise((resolve, reject) => { timer = setTimeout(() => reject(new Error('Channel lookup timed out')), GUARD_WAIT_MS); });
    return Promise.race([read(), late]).finally(() => clearTimeout(timer));
}

/** Resolve before SEO or SPA caches. Saved profile URLs stay guarded on rollback;
 * only unrelated stream/agent subpaths retain the staged handle lookup.
 */
async function channelGuard(req, res, next) {
    if (!['GET', 'HEAD'].includes(req.method)) return next();
    const durable = /^\/u\/(usr_[0-9A-HJKMNP-TV-Z]{26})\/?$/.exec(req.path);
    // Some share sheets encode the leading @. Admit only the standalone raw
    // spelling: decoding the path would also change slots and path separators.
    const encoded = /^\/%40([A-Za-z0-9_]{3,24})\/?$/.exec(req.path);
    // The SPA trims repeated slashes and leading @ signs too.
    const m = encoded || /^\/+@+([A-Za-z0-9_]{3,24})(\/(?:[^/]+|agents\/ags_[0-9A-HJKMNP-TV-Z]{26}))?\/*$/.exec(req.path);
    if (!durable && !m) return next();
    const q = req.originalUrl.indexOf('?');
    const params = new URLSearchParams(q >= 0 ? req.originalUrl.slice(q + 1) : '');
    const pins = params.getAll('ov_subject');
    const subpath = m?.[2] && !pins.length;
    if (subpath && process.env.LIVE_NETWORK_HANDLES !== '1') return next();
    res.set('Cache-Control', 'no-store');
    const missing = () => res.status(404).type('text/plain').send('Channel not found');
    try {
        if (!durable && pins.length > 1) return missing();
        const allowLocal = !durable && !pins.length && !subpath && preReuseOnly();
        const target = await guardWithin(() => subpath ? channelTarget(m[1])
            : profileTarget({ subject: durable ? durable[1] : pins[0], name: m?.[1], allowLocal }));
        if (!target) return missing();
        if (target === LOCAL_PAGE) {
            if (encoded) return redirect(req, res, m[1]);
            req.liveLocalProfile = true; // normal SEO and SPA path; never set liveIdentity
            return next();
        }
        // Spelling only: retain the whole raw query. Renames and case
        // normalization keep the existing pinned redirect below.
        if (encoded && target.username === m[1]) return redirect(req, res, target.username);
        if (durable || target.username !== m[1]) {
            if (subpath) return redirect(req, res, target.username, m[2]);
            // Pin the second hop, including aliases and payment-return queries.
            // The /u/ path wins over any caller-supplied pins, even duplicates.
            params.set('ov_subject', target.subject);
            return res.redirect(302, '/@' + target.username + (m?.[2] || '') + '?' + params);
        }
        req.liveIdentity = target;
        return next();
    } catch {
        return res.status(503).set('Retry-After', '5').type('text/plain').send('Channel temporarily unavailable');
    }
}

function redirect(req, res, username, suffix = '') {
    const q = req.originalUrl.indexOf('?');
    res.set('Cache-Control', 'no-store');
    return res.redirect(302, `/@${username}${suffix}${q >= 0 ? req.originalUrl.slice(q) : ''}`);
}

module.exports = { display, bySubject, activeUser, syncUsername, channelTarget, channelGuard, networkRecord, redirect, invalidateChannels, NAME_RE };
