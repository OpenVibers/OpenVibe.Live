'use strict';

// One bounded cache per Media client/service principal. Keep only ready public
// metadata, or a short service-scoped absence. Never store a viewer response,
// and never give a concurrent waiter an unproven/private first caller's answer.
const READY_MS = 5 * 60_000, MISSING_MS = 60_000, STALE_MS = 60 * 60_000;
const MAX_ENTRIES = 4096, MAX_PENDING = 512, MAX_ACTIVE = 4;
const objectOf = value => value && (value.object || value);
const aliasesOf = (id, value) => [...new Set([id, objectOf(value)?.id, objectOf(value)?.legacy_ref].filter(x => typeof x === 'string' && x))];
function isReadyPublic(id, value, appId) {
    const o = objectOf(value);
    return !!(o && (o.id === id || o.legacy_ref === id) && o.app_id === appId &&
        o.visibility === 'public' && o.lifecycle_status === 'ready' && o.sandbox !== true &&
        typeof o.public_url === 'string' && o.public_url.length > 0 && !/[?#]/.test(o.public_url));
}

function createObjectReadCache({ appId, error, now = () => Date.now(), maxEntries = MAX_ENTRIES }) {
    const cache = new Map(), flights = new Map(), pending = new Set(), queue = [];
    const bound = Math.max(1, Math.min(MAX_ENTRIES, Math.floor(Number(maxEntries) || MAX_ENTRIES)));
    let retryUntil = 0, active = 0;

    function clearEntries(ids = [], except = null, allMissing = true) {
        const aliases = new Set(ids.filter(x => typeof x === 'string' && x));
        for (const [key, entry] of cache) {
            // An absence has no returned canonical/legacy binding. Forget it on
            // any object change rather than leave a newly adopted alias missing.
            if (!aliases.size || (allMissing && entry.missing) || entry.aliases.some(a => aliases.has(a))) cache.delete(key);
        }
        for (const p of pending) {
            if (p === except) continue;
            if (!aliases.size || aliases.has(p.id)) p.invalidated = true;
            else if (allMissing) {
                // Only a delivered mutation can invalidate an as-yet unknown
                // alias. An unrelated private/missing read says nothing about it.
                for (const id of aliases) p.changes.add(id);
                if (p.changes.size > 128) p.invalidated = true; // bound unknown alias changes
            }
            if (p.invalidated && flights.get(p.flightKey) === p) flights.delete(p.flightKey);
        }
    }
    function forget(ids) { clearEntries(Array.isArray(ids) ? ids : []); }
    function reset() { forget(); retryUntil = 0; }
    function touch(key, entry) { cache.delete(key); cache.set(key, entry); }
    function remember(key, result, aliases, missing = false) {
        touch(key, { result, aliases, missing, at: now(), until: now() + (missing ? MISSING_MS : READY_MS) });
        while (cache.size > bound) cache.delete(cache.keys().next().value);
    }
    function reusable(key, fresh) {
        if (fresh) return null;
        const entry = cache.get(key);
        if (!entry) return null;
        const t = now();
        if (t < entry.at || (entry.missing ? t >= entry.until : t >= entry.at + STALE_MS)) { cache.delete(key); return null; }
        if (t >= entry.until) return null;
        touch(key, entry);
        return entry.result;
    }
    function lastReady(key, fresh) {
        const e = fresh ? null : cache.get(key);
        if (!e || e.missing || now() < e.at || now() >= e.at + STALE_MS) return null;
        touch(key, e);
        return e.result;
    }
    function rateError() { return error('Media rate limited; retry after the server interval', 429, null, Math.max(0, Math.ceil((retryUntil - now()) / 1000))); }
    function changedError() { return error('Media object changed during lookup; try again', 503); }
    function defer(err) {
        const s = err.retryAfterS;
        const delay = typeof s === 'number' && Number.isFinite(s) && s >= 0 ? s * 1000 : MISSING_MS;
        retryUntil = Math.max(retryUntil, Math.min(Number.MAX_SAFE_INTEGER, now() + delay));
    }
    function cloneError(err) { return error(err.message, err.status, err.body == null ? null : structuredClone(err.body), err.retryAfterS); }
    function deliver(out) {
        if (out.err) throw out.shared ? cloneError(out.err) : out.err;
        return out.shared && out.value != null ? structuredClone(out.value) : out.value;
    }
    async function withSlot(timeoutMs, fn) {
        const deadline = performance.now() + timeoutMs;
        if (active < MAX_ACTIVE) active++;
        else await new Promise((resolve, reject) => {
            const waiter = { admit: () => { clearTimeout(waiter.timer); resolve(); } };
            waiter.timer = setTimeout(() => {
                const n = queue.indexOf(waiter);
                if (n !== -1) queue.splice(n, 1);
                reject(error('Media object lookup timed out in queue', 0));
            }, timeoutMs);
            queue.push(waiter);
        });
        try {
            const left = deadline - performance.now();
            if (left <= 0) throw error('Media object lookup timed out in queue', 0);
            return await fn(Math.max(1, Math.ceil(left)));
        } finally {
            const next = queue.shift();
            if (next) next.admit(); else active--;
        }
    }
    function check(p, aliases) {
        if (p.invalidated || aliases.some(a => p.changes.has(a))) throw changedError();
    }
    function start({ key, id, timeoutMs, fresh, load }, flightKey = null) {
        if (pending.size >= MAX_PENDING) return { promise: Promise.resolve({ err: error('Media object lookup busy; try again', 503), shared: false }) };
        const p = { id, changes: new Set(), invalidated: false, flightKey };
        pending.add(p);
        if (flightKey != null) flights.set(flightKey, p);
        p.promise = withSlot(timeoutMs, async left => {
            check(p, [id]);
            if (now() < retryUntil) return lastReady(key, fresh) || { err: rateError(), shared: true };
            let value;
            try { value = await load(left); }
            catch (err) {
                if (err && err.status === 429) {
                    defer(err);
                    check(p, [id]);
                    return lastReady(key, fresh) || { err: error(err.message, 429, err.body, Math.max(0, Math.ceil((retryUntil - now()) / 1000))), shared: true };
                }
                check(p, [id]);
                if (err && [404, 410].includes(err.status)) {
                    const out = { err: cloneError(err), shared: true };
                    // A change to an unknown alias may have happened during this read.
                    clearEntries([id], p, false);
                    if (!p.changes.size) remember(key, out, [id], true);
                    return out;
                }
                if (err && [401, 403].includes(err.status)) clearEntries([id], p, false);
                return { err, shared: false };
            }
            const aliases = aliasesOf(id, value);
            check(p, aliases);
            if (isReadyPublic(id, value, appId)) {
                const out = { value: structuredClone(value), shared: true };
                remember(key, out, aliases);
                return out;
            }
            clearEntries(aliases, p, false); // unknown/private/unlisted/uploading is never retained
            return { value, shared: false };
        }).catch(err => ({ err, shared: false })).finally(() => {
            pending.delete(p);
            if (flightKey != null && flights.get(flightKey) === p) flights.delete(flightKey);
        });
        return p;
    }
    // A caller-specific representation is never shared or retained. It can
    // still honor the same service principal's already-known rate-limit window.
    async function unshared(load, respectLimit = true) {
        if (respectLimit && now() < retryUntil) throw rateError();
        try { return await load(); }
        catch (err) { if (respectLimit && err?.status === 429) defer(err); throw err; }
    }
    async function read(params) {
        const { key, timeoutMs, fresh } = params;
        const entry = reusable(key, fresh);
        if (entry) return deliver(entry);
        // Different caller timeout budgets and fresh authority decisions are not
        // made to wait for an older, differently scoped request.
        const flightKey = JSON.stringify([key, timeoutMs, !!fresh]);
        const existing = flights.get(flightKey);
        if (existing) {
            const result = await existing.promise;
            if (result.shared) return deliver(result);
            // The first answer was not proven public. This waiter must make its
            // own request, including when the service can read a private record.
            return deliver(await start(params).promise);
        }
        return deliver(await start(params, flightKey).promise);
    }

    return { read, unshared, forget, reset };
}
module.exports = { createObjectReadCache, isReadyPublic, READY_MS, MISSING_MS, STALE_MS, MAX_ENTRIES, MAX_PENDING };
