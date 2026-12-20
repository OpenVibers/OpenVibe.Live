'use strict';
/**
 * Link registry terms in Live's prose (plan-link-graph-1218 piece 5 consumer: channel descriptions).
 * The registry is Network's public GET /api/v1/terms; the matcher is shared ov-terms, compiled once per
 * registry version and cached for five minutes. A failed refresh keeps the last good matcher; a failed first
 * read leaves the text plain and waits a short cooldown before asking again. Never throws into a page render.
 *
 *   const linker = createTermsLinker({ fetchImpl, baseUrl, now });
 *   const { html, mentions } = await linker.linkHtml(escapedHtml, { self });
 *   const jsonLd = linker.jsonLd(mentions);   // DefinedTerm entries for schema.org mentions
 */
const OVTerms = require('openvibe-shared/ov-terms');

const TTL_MS = 5 * 60_000;
const RETRY_MS = 30_000;
const TIMEOUT_MS = 5000;

function defaultBaseUrl() {
    // Tests that do not point at a stub must not reach the network: only ask when a URL is configured.
    if (process.env.NODE_ENV === 'test' && !process.env.OV_NETWORK_INTERNAL_URL) return null;
    return String(process.env.OV_NETWORK_INTERNAL_URL || 'http://127.0.0.1:4000').replace(/\/+$/, '');
}

function createTermsLinker({ fetchImpl = (url, opts) => globalThis.fetch(url, opts), baseUrl, ttlMs = TTL_MS, retryMs = RETRY_MS, timeoutMs = TIMEOUT_MS, now = Date.now } = {}) {
    const networkBase = () => {
        const explicit = typeof baseUrl === 'function' ? baseUrl() : baseUrl;
        return explicit ? String(explicit).replace(/\/+$/, '') : defaultBaseUrl();
    };
    let cached = null;      // { matcher, version, at }
    let failedAt = -Infinity;
    let pending = null;

    async function loadMatcher() {
        const base = networkBase();
        if (!base) return null;
        if (cached && now() - cached.at < ttlMs) return cached.matcher;
        if (now() - failedAt < retryMs) return cached ? cached.matcher : null;
        if (pending) return pending;
        pending = (async () => {
            try {
                const r = await fetchImpl(`${base}/api/v1/terms`, {
                    headers: { Accept: 'application/json', 'User-Agent': 'OpenVibe.Live terms linker' },
                    redirect: 'manual',
                    signal: AbortSignal.timeout(timeoutMs),
                });
                if (r.status !== 200) throw new Error(`terms registry answered ${r.status}`);
                const doc = await r.json();
                if (!doc || !Array.isArray(doc.terms)) throw new Error('terms registry answered without terms');
                const version = typeof doc.version === 'string' ? doc.version : null;
                const matcher = OVTerms.compile(doc.terms, { version });
                cached = { matcher, version, at: now() };
                failedAt = -Infinity;
                return matcher;
            } catch {
                failedAt = now();
                return cached ? cached.matcher : null;
            } finally { pending = null; }
        })();
        return pending;
    }

    /** Link a safe HTML fragment with the current registry; on any failure the original HTML is returned plain. */
    async function linkHtml(html, options = {}) {
        const src = String(html == null ? '' : html);
        const matcher = await loadMatcher();
        if (!matcher || !matcher.size) return { html: src, mentions: [] };
        return OVTerms.linkHtml(src, { ...options, matcher });
    }

    /** schema.org DefinedTerm entries for a linked fragment's mentions (empty array when none). */
    function jsonLd(mentions) {
        return OVTerms.jsonLd(Array.isArray(mentions) ? mentions : []);
    }

    /** Clear the cache (tests and the rare manual refresh). */
    function clear() { cached = null; failedAt = -Infinity; pending = null; }

    return { linkHtml, jsonLd, matcher: loadMatcher, clear, state: () => ({ cached: !!cached, failedAt }) };
}

const shared = createTermsLinker();

module.exports = { createTermsLinker, shared, TTL_MS, RETRY_MS, TIMEOUT_MS };
