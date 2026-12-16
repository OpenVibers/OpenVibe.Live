'use strict';

/**
 * GET /api/v1/views/counts?refs=<JSON [{service,kind,id}]>&real=1 — a signed-in creator's own real view numbers,
 * read through Live's media proxy with the person's own Network token (Task 26, 12-16).
 *
 * Media's /api/v1/views/counts?real=1 answers `counts.real` only for refs whose creator is the token's person, so
 * other people's cards never carry real numbers. This proxy forwards the person's Authorization header (never a
 * cookie, never Live's service token), forwards at most 12 refs a call, and caches each person's answers for 60 s
 * separately so one person's real numbers are never served from another's cache. Responses are private, no-store.
 */
const crypto = require('crypto');
const express = require('express');

const REFS_MAX = 12;
const TTL_MS = 60_000;
const TIMEOUT_MS = 2500;
const BEARER_RE = /^Bearer [A-Za-z0-9._~+/=-]{10,4096}$/;
const SERVICE_RE = /^[a-z][a-z0-9-]{1,39}$/;
const KIND_RE = /^[a-z][a-z0-9_]{1,39}$/;

function refsOf(raw) {
    let list;
    try { list = typeof raw === 'string' ? JSON.parse(raw) : raw; } catch { return null; }
    if (!Array.isArray(list)) return null;
    const seen = new Set();
    const out = [];
    for (const r of list) {
        if (!r || typeof r !== 'object') continue;
        const service = String(r.service || '');
        const kind = String(r.kind || '');
        const id = r.id == null ? '' : String(r.id);
        if (!SERVICE_RE.test(service) || !KIND_RE.test(kind) || !id || id.length > 200) continue;
        const key = `${service}:${kind}:${id}`;
        if (seen.has(key)) continue;
        seen.add(key);
        out.push({ service, kind, id });
        if (out.length >= REFS_MAX) break;
    }
    return out;
}

function createViewCounts({ mediaUrl, fetchImpl = globalThis.fetch, now = () => Date.now(), ttlMs = TTL_MS, timeoutMs = TIMEOUT_MS } = {}) {
    const base = String(mediaUrl || process.env.MEDIA_URL || 'http://127.0.0.1:4100').replace(/\/+$/, '');
    const cache = new Map(); // personHash → Map "service:kind:id" → { at, count }

    async function fetchCounts(refs, authorization) {
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), timeoutMs);
        try {
            const url = `${base}/api/v1/views/counts?refs=${encodeURIComponent(JSON.stringify(refs))}&real=1`;
            const res = await fetchImpl(url, { headers: { Accept: 'application/json', Authorization: authorization }, signal: ctrl.signal });
            if (!res || !res.ok) return null;
            const body = await res.json().catch(() => null);
            if (!body || !body.counts || typeof body.counts !== 'object') return null;
            return body.counts;
        } catch {
            return null;
        } finally {
            clearTimeout(timer);
        }
    }

    function personCache(authorization) {
        const key = crypto.createHash('sha256').update(authorization).digest('hex');
        let bucket = cache.get(key);
        if (!bucket) {
            bucket = new Map();
            if (cache.size >= 1000) cache.delete(cache.keys().next().value);
            cache.set(key, bucket);
        }
        return bucket;
    }

    const router = express.Router();
    router.get('/counts', async (req, res) => {
        res.set('Cache-Control', 'private, no-store');
        res.set('Vary', 'Authorization');
        const authorization = String(req.get('authorization') || '');
        if (!BEARER_RE.test(authorization)) return res.status(401).json({ error: 'Sign in to read your watched counts' });
        const refs = refsOf(req.query.refs);
        if (!refs || !refs.length) return res.status(400).json({ error: 'refs must be a JSON array of 1–12 view refs' });
        const bucket = personCache(authorization);
        const at = now();
        const out = {};
        const missing = [];
        for (const ref of refs) {
            const key = `${ref.service}:${ref.kind}:${ref.id}`;
            const hit = bucket.get(key);
            if (hit && at - hit.at < ttlMs) out[key] = hit.count;
            else missing.push(ref);
        }
        if (missing.length) {
            const found = await fetchCounts(missing, authorization);
            if (!found) return res.status(502).json({ error: 'The view store did not answer' });
            for (const ref of missing) {
                const key = `${ref.service}:${ref.kind}:${ref.id}`;
                const count = found[key];
                if (!count || typeof count !== 'object') continue;
                bucket.set(key, { at, count });
                out[key] = count;
            }
            if (bucket.size > 500) bucket.delete(bucket.keys().next().value);
        }
        return res.json({ counts: out });
    });

    return router;
}

module.exports = { createViewCounts, refsOf, REFS_MAX, TTL_MS };
