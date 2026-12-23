'use strict';
/**
 * OpenVibe.Live's glossary (plan-link-graph-1218 piece 7): a per-site, indexable glossary built from the network's
 * term registry (OpenVibe.Network GET /api/v1/terms, every term the shared linker knows). Terms are selected for
 * this site — those whose target is an openvibe.live page — so the page and its DefinedTerm structured data carry
 * the same facts the registry serves to every site, with a local cache and a small fallback when Network is briefly
 * unavailable. Never clones the network's registry; never invents a term.
 */
const config = require('../config');
const DEFAULT_URL = () => `${String(config.openvibeToolsUrl || process.env.OV_NETWORK_URL || 'https://openvibe.network').replace(/\/+$/, '')}/api/v1/terms`;
const TTL_MS = 5 * 60 * 1000;
const STALE_MS = 24 * 60 * 60 * 1000;
const TIMEOUT_MS = 4000;
// Bounds on the registry reply, read before parsing and sorting (the same limits as openvibe-shared's terms linker):
// a larger body or a longer list is refused, so the last good answer or the curated terms stay up.
const MAX_BODY_BYTES = 2 * 1024 * 1024;
const MAX_TERMS = 10000;
// The most Live terms one glossary page lists; the registry order decides which are kept.
const MAX_LIVE_TERMS = 500;
const DEFAULT_SUMMARY = 'Official page on the OpenVibe network.';
const SUMMARY_FIXES = {
    'vods-clips': 'Recordings and clips of recorded streams (browser, WHIP and RTMP; JSMPEG streams are not recorded).',
};

// The Live terms the registry curates; shown only if Network cannot be reached and nothing is cached yet.
const FALLBACK_TERMS = [
    { id: 'site:live', label: 'OpenVibe.Live', url: 'https://openvibe.live/', summary: 'Open-source live streaming: go live from a browser, OBS, a robot or the command line.', site: 'live', kind: 'site' },
    { id: 'whip', label: 'WHIP ingest', url: 'https://openvibe.live/docs/whip', summary: 'Publish a stream to OpenVibe.Live with WHIP.', site: 'live', kind: 'page' },
    { id: 'go-live-browser', label: 'go live from your browser', url: 'https://openvibe.live/docs/go-live-in-your-browser', summary: 'Go live with no OBS, no downloads and no follower minimum.', site: 'live', kind: 'page' },
    { id: 'agent-streams', label: 'agent streams', url: 'https://openvibe.live/docs/agent-streams', summary: 'Live streams an AI agent runs for a person.', site: 'live', kind: 'page' },
    { id: 'rundown', label: 'The Rundown', url: 'https://openvibe.live/docs/rundown', summary: 'What streamers talked about, written up from their speech.', site: 'live', kind: 'page' },
    { id: 'restreaming', label: 'restreaming', url: 'https://openvibe.live/docs/restreaming', summary: 'Go live once and stream everywhere.', site: 'live', kind: 'page' },
    { id: 'vods-clips', label: 'VODs and clips', url: 'https://openvibe.live/docs/vods-and-clips', summary: SUMMARY_FIXES['vods-clips'], site: 'live', kind: 'page' },
    { id: 'api-tokens', label: 'API tokens', url: 'https://openvibe.live/docs/api-tokens', summary: 'Tokens for bots and integrations.', site: 'live', kind: 'page' },
];

const cleanText = (v, n) => String(v == null ? '' : v).replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, n);

/** Whether a registry term belongs on Live's glossary: its target is an openvibe.live page (only our pages). */
function isLiveTerm(t) {
    if (!t || typeof t !== 'object') return false;
    let url;
    try { url = new URL(String(t.url || '')); } catch { return false; }
    if (url.protocol !== 'https:' || (url.port && url.port !== '443') || url.username || url.password) return false;
    const host = url.hostname.toLowerCase();
    return host === 'openvibe.live' || host === 'www.openvibe.live';
}

/** Keep only safe, well-formed Live terms, in a stable order: at most MAX_TERMS are looked at, MAX_LIVE_TERMS kept. */
function cleanTerms(payload) {
    const list = payload && Array.isArray(payload.terms) ? payload.terms.slice(0, MAX_TERMS) : [];
    const seen = new Set();
    const out = [];
    for (const t of list) {
        if (out.length >= MAX_LIVE_TERMS) break;
        if (!isLiveTerm(t)) continue;
        let url;
        try { url = new URL(String(t.url)).href; } catch { continue; }
        const id = cleanText(t.id, 120);
        const label = cleanText(t.label, 120);
        if (!id || !label || url.length > 500 || seen.has(id) || seen.has(url)) continue;
        seen.add(id); seen.add(url);
        const summary = SUMMARY_FIXES[id] || cleanText(t.summary, 240) || DEFAULT_SUMMARY;
        const item = { id, label, url, summary, site: cleanText(t.site, 40), kind: cleanText(t.kind, 40) };
        if (typeof t.sameAs === 'string') {
            try {
                const same = new URL(t.sameAs);
                if (same.protocol === 'https:' && !same.username && !same.password && same.href.length <= 500) item.sameAs = same.href;
            } catch { /* optional */ }
        }
        out.push(item);
    }
    out.sort((a, b) => a.label.localeCompare(b.label) || a.id.localeCompare(b.id));
    return out;
}

const tooLarge = (max) => new Error(`terms registry answered more than ${max} bytes`);

async function cancelBody(res) {
    try { if (res && res.body && typeof res.body.cancel === 'function') await res.body.cancel(); } catch { /* already closed */ }
}

/**
 * The registry reply's text, refusing more than maxBytes: a declared Content-Length over the limit is refused unread,
 * a stream is read chunk by chunk and cancelled at the limit, and text() is a fallback for bodies without a stream.
 */
async function readBounded(res, maxBytes) {
    const headers = res && res.headers;
    const declared = Number(headers && typeof headers.get === 'function' ? headers.get('content-length') : NaN);
    if (Number.isFinite(declared) && declared > maxBytes) { await cancelBody(res); throw tooLarge(maxBytes); }
    if (res && res.body && typeof res.body.getReader === 'function') {
        const reader = res.body.getReader();
        const chunks = [];
        let total = 0;
        for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            const chunk = Buffer.from(value);
            total += chunk.length;
            if (total > maxBytes) {
                try { await reader.cancel(); } catch { /* already closed */ }
                throw tooLarge(maxBytes);
            }
            chunks.push(chunk);
        }
        return Buffer.concat(chunks, total).toString('utf8');
    }
    if (res && typeof res.text === 'function') {
        const text = String(await res.text());
        if (Buffer.byteLength(text, 'utf8') > maxBytes) throw tooLarge(maxBytes);
        return text;
    }
    throw new Error('terms registry reply has no readable body');
}

function createGlossary({ fetchImpl, termsUrl, timeoutMs = TIMEOUT_MS, ttlMs = TTL_MS, staleMs = STALE_MS, maxBytes = MAX_BODY_BYTES, now = () => Date.now() } = {}) {
    const fetcher = fetchImpl || ((...args) => globalThis.fetch(...args));
    const url = termsUrl || process.env.LIVE_TERMS_URL || DEFAULT_URL();
    let cached = null;
    let pending = null;

    async function load() {
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), timeoutMs);
        try {
            const res = await fetcher(url, { headers: { Accept: 'application/json' }, signal: ctrl.signal });
            if (!res || !res.ok) { await cancelBody(res); throw new Error(`terms registry ${res && res.status}`); }
            const text = await readBounded(res, maxBytes);
            let body;
            try { body = JSON.parse(text); } catch { throw new Error('terms registry malformed'); }
            if (!body || typeof body !== 'object' || !Array.isArray(body.terms)) throw new Error('terms registry malformed');
            if (body.terms.length > MAX_TERMS) throw new Error(`terms registry lists more than ${MAX_TERMS} terms`);
            const terms = cleanTerms(body);
            return { version: cleanText(body.version, 80) || null, terms, at: now(), fallback: false };
        } finally {
            clearTimeout(timer);
        }
    }

    const fallbackAnswer = (at = now()) => ({ version: null, terms: FALLBACK_TERMS.slice(), at, fallback: true });
    const registryExpiresAt = (g) => g && !g.fallback ? g.at + staleMs : Infinity;

    const fresh = () => {
        if (!cached) return false;
        const age = now() - cached.at;
        if (cached.fallback) return age < ttlMs || (cached.retryAt && now() < cached.retryAt);
        // A failed retry may back off for the TTL, but stale registry terms never outlive the 24h stale limit.
        return age < staleMs && (age < ttlMs || (cached.retryAt && now() < cached.retryAt));
    };

    async function refresh() {
        if (pending) return pending;
        pending = Promise.resolve().then(load).then(
            (v) => { cached = v; return v; },
            () => {
                const at = now();
                if (cached && (at - cached.at < staleMs || cached.fallback)) {
                    // Keep serving the last good registry answer (or the curated terms) and retry after the TTL.
                    cached = { ...cached, retryAt: at + ttlMs };
                    return cached;
                }
                // Network unavailable and no cache: keep the page useful and honest with the curated Live terms.
                cached = fallbackAnswer(at);
                return cached;
            },
        ).finally(() => { pending = null; });
        return pending;
    }

    async function get() {
        if (fresh()) return cached;
        return await refresh();
    }

    /** How long this answer may be cached without crossing the registry stale limit (or the fallback retry). */
    function cacheTtlMs(g, t = now()) {
        if (!g) return 0;
        if (g.fallback) {
            const until = g.retryAt ? g.retryAt : g.at + ttlMs;
            return Math.max(0, Math.min(ttlMs, until - t));
        }
        return Math.max(0, registryExpiresAt(g) - t);
    }

    const encode = ({ version, terms }) => JSON.stringify({
        version,
        terms: terms.map(({ id, label, summary, url, site, kind, sameAs }) => ({ id, label, summary, url, site, kind, ...(sameAs ? { sameAs } : {}) })),
    });

    function register(app) {
        app.get('/api/glossary', async (req, res) => {
            const g = await get();
            const body = encode(g);
            // A shared refresh may resolve just before the stale cutoff.
            // Check after serialization, for each response, not just when the cache was read.
            const at = now();
            if (at >= registryExpiresAt(g)) {
                return res.set('Cache-Control', 'no-store').type('json').send(encode(fallbackAnswer(at)));
            }
            const ttl = cacheTtlMs(g, at);
            if (!g.terms.length || ttl <= 0) res.set('Cache-Control', 'no-store');
            else res.set('Cache-Control', `public, max-age=${Math.floor(Math.min(300000, ttl) / 1000)}`);
            return res.type('json').send(body);
        });
    }

    return { get, refresh, register, url, cacheTtlMs, registryExpiresAt, fallbackAnswer };
}

const singleton = createGlossary();
module.exports = {
    createGlossary, cleanTerms, isLiveTerm, readBounded, FALLBACK_TERMS, DEFAULT_SUMMARY, SUMMARY_FIXES,
    MAX_BODY_BYTES, MAX_TERMS, MAX_LIVE_TERMS,
    get: () => singleton.get(), refresh: () => singleton.refresh(), register: (app) => singleton.register(app),
    cacheTtlMs: singleton.cacheTtlMs, registryExpiresAt: singleton.registryExpiresAt, fallbackAnswer: singleton.fallbackAnswer,
    _url: DEFAULT_URL,
};
