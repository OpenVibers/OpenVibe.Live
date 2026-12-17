'use strict';
// Network owns handles. A name is never proof of account ownership, and a row in
// Live's local audit log is not proof of a current, unsuppressed reservation.
const db = require('../db/database');
const config = require('../config');

const NAME_RE = /^[A-Za-z0-9_]{3,24}$/;
const SUBJECT_RE = /^usr_[0-9A-HJKMNP-TV-Z]{26}$/;
const display = (canonical, preferred) => typeof preferred === 'string' && NAME_RE.test(preferred)
    && preferred.toLowerCase() === canonical.toLowerCase() ? preferred : canonical;

function invalidate() {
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
        tx.afterCommit(invalidate);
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
async function bySubject(subject) {
    if (typeof subject !== 'string' || !SUBJECT_RE.test(subject)) return null;
    const rows = await db.all(`SELECT u.id, u.username FROM linked_accounts l
        JOIN users u ON u.id = l.user_id WHERE l.service = 'network' AND l.subject_id = ?
        AND NOT EXISTS (SELECT 1 FROM linked_accounts other WHERE other.service = 'network'
            AND other.id != l.id AND (other.user_id = l.user_id OR other.subject_id = l.subject_id)) LIMIT 2`, [subject]);
    return rows.length === 1 ? rows[0] : null;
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

/** Resolve before SEO or SPA HTML caches. This is staged so the registry and the
 * legacy link preflight can ship first. The old 301/history shortcut is gone in both modes.
 */
async function channelGuard(req, res, next) {
    if (!['GET', 'HEAD'].includes(req.method)) return next();
    const durable = /^\/u\/(usr_[0-9A-HJKMNP-TV-Z]{26})\/?$/.exec(req.path);
    if (durable) {
        res.set('Cache-Control', 'no-store');
        try {
            const current = await bySubject(durable[1]);
            if (!current || !NAME_RE.test(current.username)) return res.status(404).type('text/plain').send('Channel not found');
            const target = await channelTarget(current.username);
            if (target?.userId === current.id && target.subject === durable[1]) return redirect(req, res, target.username);
            return res.status(404).type('text/plain').send('Channel not found');
        } catch {
            return res.status(503).set('Retry-After', '5').type('text/plain').send('Channel temporarily unavailable');
        }
    }
    if (process.env.LIVE_NETWORK_HANDLES !== '1') return next();
    const m = /^\/@([A-Za-z0-9_]{3,24})(\/(?:[^/]+|agents\/ags_[0-9A-HJKMNP-TV-Z]{26}))?\/?$/.exec(req.path);
    if (!m) return next();
    res.set('Cache-Control', 'no-store');
    try {
        const target = await channelTarget(m[1]);
        if (!target) return res.status(404).type('text/plain').send('Channel not found');
        if (target.username !== m[1]) return redirect(req, res, target.username, m[2]);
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

module.exports = { display, bySubject, activeUser, syncUsername, channelTarget, channelGuard, networkRecord, redirect, NAME_RE };
