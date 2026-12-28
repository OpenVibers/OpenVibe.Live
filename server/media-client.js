/**
 * OpenVibe.Live — OpenVibe.Media API v1 client
 *
 * Server-side client for the OpenVibe.Media service (see OpenVibers/CONTRACTS.md,
 * "Media API v1"). All VOD / clip / paste / file / thumbnail storage and processing
 * lives in Media now; Live talks to it via this module.
 *
 * Auth: `Authorization: Bearer <service token>`. Live authenticates to Media with its own
 * Network service principal (client credentials for audience openvibe.media; grants
 * media.object.read/list/upload/delete on namespace live), the same construction
 * server/openre/openre-client.js uses for OpenRestream. For a request made on behalf of a browser
 * user, add `actingUser` (their LIVE-LOCAL user id) — Media then applies that user's ACLs and
 * stores their id. See _authHeader for why the id is sent explicitly rather than left for
 * Media to read out of the caller's Network JWT.
 *
 * Env:
 *   MEDIA_URL               internal base URL     (default http://127.0.0.1:4100)
 *   MEDIA_PUBLIC_URL        public serving base   (default https://openvibe.media)
 *   MEDIA_APP_ID            tenant/app id         (default live)
 *   OV_NETWORK_INTERNAL_URL token endpoint base   (default http://127.0.0.1:4000)
 *   OV_OAUTH_CLIENT_ID      OAuth client id       (default live)
 *   OV_OAUTH_CLIENT_SECRET  OAuth client secret   (unset = no Authorization header)
 */
'use strict';

const { createServiceTokenClient } = require('openvibe-sdk/auth');
const { createObjectReadCache } = require('./media/object-read-cache');

const MEDIA_URL = (process.env.MEDIA_URL || 'http://127.0.0.1:4100').replace(/\/+$/, '');
const MEDIA_PUBLIC_URL = (process.env.MEDIA_PUBLIC_URL || 'https://openvibe.media').replace(/\/+$/, '');
const MEDIA_APP_ID = process.env.MEDIA_APP_ID || 'live';
const MEDIA_AUDIENCE = 'openvibe.media';
const TIMELINE_MAX_JSON_BYTES = 256 * 1024;
const UTC_TIMELINE_OBJECT_ID = /^med_[0-9A-HJKMNP-TV-Z]{26}$/;

const API_BASE = `${MEDIA_URL}/api/v1/${MEDIA_APP_ID}`;
const API_V2_BASE = `${MEDIA_URL}/api/v2/${MEDIA_APP_ID}`;   // media jobs (GET /jobs/:id)

class MediaApiError extends Error {
    constructor(message, status, body, retryAfterS = null) {
        super(message);
        this.name = 'MediaApiError';
        this.status = status || 0;
        this.body = body || null;
        // Media's own Retry-After (seconds) on a refusal, when it sent one.
        this.retryAfterS = retryAfterS;
    }
}

/**
 * A refusal that says nothing about the item: Media rate-limited Live, was down, slow or unreachable. The caller should
 * answer "try again" (503 + Retry-After), never "not found" (2026-12: a private proxy's spent budget showed as 404s).
 */
function isTemporaryRefusal(err) {
    if (!err || err.name !== 'MediaApiError') return false;
    return err.status === 0 || err.status === 429 || err.status === 502 || err.status === 503 || err.status === 504;
}

/** Seconds to tell the browser to wait after a temporary refusal: Media's own hint, kept within 1–60, else 5. */
function retryAfterSeconds(err) {
    const s = Number(err && err.retryAfterS);
    return Number.isFinite(s) && s > 0 ? Math.min(60, Math.max(1, Math.ceil(s))) : 5;
}

/**
 * Authenticate to Media as this app, optionally acting as one of our users.
 *
 * We used to forward the caller's Network JWT instead, and let Media read the identity
 * out of it. That was wrong: the JWT's `sub` is the NETWORK's id for the account, while
 * every user_id Media stores for us is a LIVE-LOCAL id. The two spaces overlap by
 * coincidence, so a comment posted by Maticus (local 80, network 57) was filed under
 * user 57 and rendered as fakefitz — and the same mismatch decided who could open a
 * private paste or VOD. Sending the local id explicitly keeps one id space end to end.
 *
 * The credential is Live's own Network service token (audience openvibe.media), fetched lazily
 * and cached; when no client secret is configured there is none, and no Authorization is sent.
 */
async function _authHeader(opts = {}) {
    const h = {};
    const client = serviceTokens();
    if (client) h.Authorization = `Bearer ${await client.getToken()}`;
    if (opts.actingUser != null) h['X-OV-User-Id'] = String(opts.actingUser);
    return h;
}

/**
 * The Network service principal for audience openvibe.media, built once and shared (the SDK caches
 * one token per audience, refreshed 60 s before expiry). Null when unconfigured, and under
 * LIVE_DRILL — a restore drill fetches nothing. Nothing is fetched at module load: this is lazy.
 */
let tokens = null;
function serviceTokens() {
    if (tokens) return tokens;
    const clientSecret = process.env.OV_OAUTH_CLIENT_SECRET || '';
    if (!clientSecret || require('./drill').enabled) return null;
    const networkInternalUrl = String(process.env.OV_NETWORK_INTERNAL_URL || 'http://127.0.0.1:4000').replace(/\/+$/, '');
    tokens = createServiceTokenClient({
        tokenUrl: `${networkInternalUrl}/oauth/token`,
        clientId: process.env.OV_OAUTH_CLIENT_ID || 'live',
        clientSecret,
        audience: MEDIA_AUDIENCE,
    });
    return tokens;
}

/** Drop the cached service-token client (tests flip the OAuth env): the next call rebuilds it. */
function _reset() { tokens = null; sharedReads.clear(); objectReads.reset(); signedUrls.clear(); botViewsSeen.clear(); }

/** Resolve a Live broadcast's existing Media recording, then read that canonical object's timeline. */
async function getUtcTimeline(id, { actingUser = null, timeoutMs = 1500 } = {}) {
    if (MEDIA_APP_ID !== 'live' || !Number.isSafeInteger(id) || id <= 0 ||
        (actingUser !== null && (!Number.isSafeInteger(actingUser) || actingUser <= 0))) {
        throw new MediaApiError('Invalid Live timeline target', 404);
    }
    const controller = new AbortController();
    let timer;
    const deadline = new Promise((_, reject) => {
        timer = setTimeout(() => {
            controller.abort();
            reject(new MediaApiError('Media timeline timed out', 503));
        }, timeoutMs);
    });
    const run = async () => {
        const auth = await _authHeader({ actingUser });
        if (controller.signal.aborted || !auth.Authorization) throw new MediaApiError('Media timeline unavailable', 503);
        async function get(path) {
            const res = await fetch(`${MEDIA_URL}${path}`, {
                headers: { Accept: 'application/json', ...auth }, signal: controller.signal, redirect: 'error',
            });
            if (!res.ok) {
                if (res.body) await res.body.cancel().catch(() => {});
                throw new MediaApiError('Media timeline unavailable', res.status);
            }
            if (!/^application\/json(?:\s*;|$)/i.test(res.headers.get('content-type') || '') || !res.body ||
                Number(res.headers.get('content-length')) > TIMELINE_MAX_JSON_BYTES) {
                if (res.body) await res.body.cancel().catch(() => {});
                throw new MediaApiError('Invalid Media timeline response', 503);
            }
            let bytes = 0;
            const chunks = [];
            for await (const chunk of res.body) {
                bytes += chunk.byteLength;
                if (bytes > TIMELINE_MAX_JSON_BYTES) throw new MediaApiError('Media timeline is too large', 503);
                chunks.push(Buffer.from(chunk));
            }
            return JSON.parse(Buffer.concat(chunks, bytes).toString('utf8'));
        }

        // The legacy grouping endpoint already maps the Media tenant's own key to a
        // recording object. Its DTO (parts/signed URLs) is never returned to the viewer.
        const key = `stream:${id}`;
        const recording = await get(`/api/v1/live/recordings/${encodeURIComponent(key)}`);
        if (recording?.key !== key || typeof recording.id !== 'string' || !UTC_TIMELINE_OBJECT_ID.test(recording.id)) {
            throw new MediaApiError('Invalid Media recording binding', 503);
        }
        const objectId = recording.id;
        // Media authorizes this specific object and contributing recordings against the
        // same viewer on every request; do not fall back to a stream-id or part-VOD lookup.
        return { objectId, snapshot: await get(`/v1/timelines/${objectId}`) };
    };
    try { return await Promise.race([deadline, run()]); }
    finally { clearTimeout(timer); }
}

function _qs(query) {
    if (!query) return '';
    const params = new URLSearchParams();
    for (const [k, v] of Object.entries(query)) {
        if (v === undefined || v === null || v === '') continue;
        params.set(k, String(v));
    }
    const s = params.toString();
    return s ? `?${s}` : '';
}

/**
 * The one view store's numbers for a batch of refs ({ service, kind, id }), from Media's
 * GET /api/v1/views/counts. The public answer needs no token; with `real: true` Live's service token (audience
 * openvibe.media) asks Media for counts.real as well — only after Live has checked the caller owns the items
 * (Task 14, 12-16). An unreachable Media answers {} (a card without a view count), never an error.
 * → { "media:vod:12": { views, peak_concurrent, real? }, … }
 */
async function viewCounts(refs, { timeoutMs = 4000, real = false } = {}) {
    const list = (Array.isArray(refs) ? refs : [refs]).filter((r) => r && r.service && r.kind && r.id != null).slice(0, 50);
    if (!list.length) return {};
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
        const url = `${MEDIA_URL}/api/v1/views/counts?refs=${encodeURIComponent(JSON.stringify(list))}${real ? '&real=1' : ''}`;
        const headers = { Accept: 'application/json', ...(real ? await _authHeader() : {}) };
        const res = await fetch(url, { headers, signal: ctrl.signal });
        if (!res.ok) return {};
        const body = await res.json();
        return body && body.counts && typeof body.counts === 'object' ? body.counts : {};
    } catch { return {}; } finally { clearTimeout(timer); }
}

/**
 * Watching now (12-16, the owner: people watching live right now across every site): Media's aggregate
 * totals.live_now — distinct people with a live heartbeat in the last 90 seconds — plus live_busiest, the item
 * with most of them (counts only, never a person). The bare site total is public open stats, so no token is
 * sent. Media down, or an older Media without the read, answers null (a card without a count), never an error.
 * → { count, busiest: { service, kind, item_id, live_now } | null } | null
 */
async function viewLiveNow({ timeoutMs = 4000 } = {}) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
        const res = await fetch(`${MEDIA_URL}/api/v1/views/aggregate?scope=site&days=1&now=1`, {
            headers: { Accept: 'application/json' }, signal: ctrl.signal,
        });
        if (!res.ok) return null;
        const body = await res.json().catch(() => null);
        const count = Number(body && body.totals && body.totals.live_now);
        if (!body || !Number.isFinite(count)) return null;
        const b = body.live_busiest;
        const busiest = b && b.service && b.kind && b.item_id != null
            ? { service: String(b.service), kind: String(b.kind), item_id: String(b.item_id), live_now: Number(b.live_now) || 0 } : null;
        return { count, busiest };
    } catch { return null; } finally { clearTimeout(timer); }
}

/**
 * New vs returning people, network-wide (12-16, the owner: returning viewers): Media's aggregate people=1 at
 * scope=creator without an id, which only a service or an admin may read, asked with Live's service token.
 * `offsetDays` moves the window back (the period before). Under Media's privacy floor (fewer than 5 people) or
 * on any failure there is no split to show, so this answers null, never a partial or zero dressed as a count; a
 * new or returning count Media left out is null.
 * → { total, new, returning } | null
 */
async function viewNetworkPeople({ days = 7, offsetDays = 0, timeoutMs = 4000 } = {}) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
        const auth = await _authHeader();
        const res = await fetch(`${MEDIA_URL}/api/v1/views/aggregate?scope=creator&days=${days}&offset_days=${offsetDays}&real=1&people=1`, {
            headers: { Accept: 'application/json', ...auth }, signal: ctrl.signal,
        });
        if (!res.ok) return null;
        const body = await res.json().catch(() => null);
        const people = body && body.people;
        // Number(null) is 0: each count is Media's only when it is a non-negative number, else null (no answer), never a
        // zero (W3-USAGE-02 review: a missing returning count the week before read as "none last week").
        const count = (v) => (v == null || v === '' || typeof v === 'boolean' || !Number.isFinite(Number(v)) || Number(v) < 0 ? null : Number(v));
        if (!people || people.hidden || count(people.total) == null) return null;
        return { total: count(people.total), new: count(people.new), returning: count(people.returning) };
    } catch { return null; } finally { clearTimeout(timer); }
}

// Crawler page views (Task 11, 12-16): at most one per agent, item and hour in memory (Media dedupes one per bot and
// item an hour too).
const botViewsSeen = new Map();
const BOT_VIEW_GAP_MS = 60 * 60 * 1000;

/**
 * One crawler fetch of a recording or clip page → one Media bot event, posted with Live's service token (audience
 * openvibe.media): { ref: { service: 'media', kind: 'vod'|'clip', id }, how: 'bot', agent, seconds: 0 }. Media adds it
 * to the public views only (never the real count). Never throws; a person's browser never calls this. → true when a
 * request was sent (or at least tried), false when skipped or Media did not answer.
 */
async function recordBotView(kind, id, agent, { fetchImpl = globalThis.fetch, now = Date.now, timeoutMs = 2000, authorization } = {}) {
    try {
        if (kind !== 'vod' && kind !== 'clip') return false;
        const itemId = String(id == null ? '' : id);
        if (!/^\d{1,15}$/.test(itemId)) return false;
        const name = String(agent || '').slice(0, 40);
        if (!/^[A-Za-z0-9 ._-]{1,40}$/.test(name)) return false;
        const at = typeof now === 'function' ? now() : Date.now();
        const key = `${name}|${kind}|${itemId}`;
        const seenAt = botViewsSeen.get(key);
        if (seenAt != null && at - seenAt < BOT_VIEW_GAP_MS) return false;
        botViewsSeen.set(key, at);
        if (botViewsSeen.size > 5000) for (const [k, t] of botViewsSeen) if (at - t >= BOT_VIEW_GAP_MS) botViewsSeen.delete(k);
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), timeoutMs);
        try {
            const auth = authorization !== undefined ? (authorization ? { Authorization: `Bearer ${authorization}` } : {}) : await _authHeader();
            const res = await fetchImpl(`${MEDIA_URL}/api/v1/views`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', Accept: 'application/json', ...auth },
                body: JSON.stringify({ events: [{ ref: { service: 'media', kind, id: itemId }, how: 'bot', agent: name, seconds: 0 }] }),
                signal: ctrl.signal,
            });
            return !!(res && res.ok);
        } finally { clearTimeout(timer); }
    } catch { return false; }
}

/**
 * Reads every caller shares — the VOD and clip lists and one VOD or clip, asked with Live's own token (no acting person,
 * no headers of a caller's own) — are kept a few seconds and shared while in flight (2026-11-19: Live asked Media for
 * VOD lists 37 times a minute, mostly the same ones, for the home, channel pages, cards and search). Each caller gets
 * its own copy. Any write through this client forgets them all; a recording Media finishes on its own shows up within
 * SHARED_READ_MS. Ingest status is never kept; signed URLs are kept apart, within their expiry (signedLookup below).
 */
const SHARED_READ = /^\/(vods|clips)(\/[A-Za-z0-9_-]+)?$/;
const SHARED_READ_MS = 10_000;
const sharedReads = new Map();   // base + path + query → { at, promise }
const objectReads = createObjectReadCache({ appId: MEDIA_APP_ID, error: (...args) => new MediaApiError(...args) });
function _forgetObjectReads(ids) { objectReads.forget(ids); sharedReads.clear(); }
function _forgetSharedReads() { sharedReads.clear(); objectReads.forget(); }

// Only exact object metadata in this client's namespace with its own service
// scope belongs in the public cache. Viewer, custom-header and caller-deadline
// reads retain their existing fresh per-caller request path.
function objectRead(method, apiPath, opts) {
    const { query, actingUser, headers, signal, base = API_BASE, fresh = false, timeoutMs = 30000 } = opts;
    const match = /^\/objects\/([^/?]+)$/.exec(apiPath);
    if (!match || (base !== API_BASE && base !== API_V2_BASE)) return null;
    const ownHeaders = !!(headers && Object.keys(headers).length);
    if (_qs(query) || actingUser != null || signal || ownHeaders || !Number.isFinite(timeoutMs) || timeoutMs <= 0)
        return objectReads.unshared(() => requestNow(method, apiPath, opts), !ownHeaders);
    let id; try { id = decodeURIComponent(match[1]); } catch { return null; }
    return objectReads.read({ key: base + apiPath, id, timeoutMs, fresh,
        load: remaining => requestNow(method, apiPath, { ...opts, timeoutMs: remaining }) });
}

async function request(method, apiPath, opts = {}) {
    const { query, actingUser, headers, signal, base = API_BASE } = opts;
    if (method !== 'GET') {
        _forgetSharedReads(); _forgetSigned(apiPath);
        try { return await requestNow(method, apiPath, opts); }
        finally { _forgetSharedReads(); _forgetSigned(apiPath); } // reads during a write cannot survive its completion
    }
    const object = objectRead(method, apiPath, opts);
    if (object) return object;
    // A caller with its own authority deadline must never reuse or populate a shared read.
    if (signal || actingUser || (headers && Object.keys(headers).length) || !SHARED_READ.test(apiPath)) return requestNow(method, apiPath, opts);
    const key = `${base}${apiPath}${_qs(query)}`;
    const hit = sharedReads.get(key);
    let promise = hit && Date.now() - hit.at < SHARED_READ_MS ? hit.promise : null;
    if (!promise) {
        promise = requestNow(method, apiPath, opts);
        sharedReads.set(key, { at: Date.now(), promise });
        promise.catch(() => { if (sharedReads.get(key) && sharedReads.get(key).promise === promise) sharedReads.delete(key); });
        if (sharedReads.size > 500) sharedReads.delete(sharedReads.keys().next().value);
    }
    const json = await promise;
    return json == null ? json : structuredClone(json);
}

/**
 * Core request helper. `body` may be a plain object (JSON) or FormData (multipart).
 * Returns parsed JSON (or null for empty responses). Throws MediaApiError on !ok.
 */
async function requestNow(method, apiPath, { body, query, actingUser, headers = {}, timeoutMs = 30000, signal, base = API_BASE } = {}) {
    const canceled = () => new MediaApiError(`Media request canceled (${method} ${apiPath})`, 0, null);
    if (signal?.aborted) throw canceled();
    let cancelAuth;
    let auth;
    try {
        // Token refresh may be shared with unrelated requests. Stop waiting at this caller's deadline without
        // canceling the shared refresh, and never start a Media fetch after that deadline.
        const authorization = _authHeader({ actingUser });
        auth = signal ? await Promise.race([authorization, new Promise((_, reject) => {
            cancelAuth = () => reject(canceled());
            signal.addEventListener('abort', cancelAuth, { once: true });
            if (signal.aborted) cancelAuth();
        })]) : await authorization;
    } finally {
        if (cancelAuth) signal.removeEventListener('abort', cancelAuth);
    }
    if (signal?.aborted) throw canceled();
    const url = `${base}${apiPath}${_qs(query)}`;
    const opts = {
        method,
        headers: { Accept: 'application/json', ...auth, ...headers },
    };
    if (body !== undefined && body !== null) {
        if (typeof FormData !== 'undefined' && body instanceof FormData) {
            opts.body = body; // fetch sets the multipart boundary header
        } else {
            opts.headers['Content-Type'] = 'application/json';
            opts.body = JSON.stringify(body);
        }
    }
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    opts.signal = signal ? AbortSignal.any([signal, ctrl.signal]) : ctrl.signal;
    let res;
    let text = '';
    try {
        res = await fetch(url, opts);
        // The deadline has to cover reading the body, not just receiving the headers.
        //
        // clearTimeout used to sit in a `finally` attached to the fetch() await, so the timer was
        // cancelled and the abort signal disarmed the moment headers arrived. Reading the body
        // then had no deadline at all: an upstream that responds and then stalls mid-body pinned
        // this handler — and whatever request was waiting on it — indefinitely. Consuming the body
        // inside the same guarded region means one deadline covers the whole exchange.
        text = await res.text().catch(() => '');
        if (opts.signal.aborted) throw canceled();
    } catch (err) {
        const aborted = err && (err.name === 'AbortError' || opts.signal.aborted);
        throw new MediaApiError(
            aborted
                ? `Media timed out after ${timeoutMs}ms (${method} ${apiPath})`
                : `Media unreachable (${method} ${apiPath}): ${err.message}`,
            0, null);
    } finally {
        clearTimeout(timer);
    }
    let json = null;
    if (text) { try { json = JSON.parse(text); } catch { json = null; } }
    if (!res.ok) {
        const msg = (json && (json.error || json.message || json.detail)) || `Media API ${res.status} on ${method} ${apiPath}`;
        const header = res.headers.get('retry-after');
        const seconds = header != null && /^\d+(?:\.\d+)?$/.test(String(header).trim()) ? Number(header) : NaN;
        const date = header != null && /[a-z]{3}/i.test(header) ? Date.parse(header) : NaN;
        const retryAfter = Number.isFinite(seconds) ? seconds : Number.isFinite(date) ? Math.max(0, (date - Date.now()) / 1000) : null;
        throw new MediaApiError(msg, res.status, json, retryAfter);
    }
    return json;
}

/** Build a FormData with a file part + extra fields. `file` = Buffer | {buffer, filename, contentType}. */
function _formData(fields = {}, file = null, fileField = 'file') {
    const fd = new FormData();
    for (const [k, v] of Object.entries(fields)) {
        if (v === undefined || v === null) continue;
        fd.append(k, typeof v === 'object' ? JSON.stringify(v) : String(v));
    }
    if (file) {
        const buf = Buffer.isBuffer(file) ? file : file.buffer;
        const filename = (!Buffer.isBuffer(file) && file.filename) || 'upload.bin';
        const type = (!Buffer.isBuffer(file) && file.contentType) || 'application/octet-stream';
        fd.append(fileField, new Blob([buf], { type }), filename);
    }
    return fd;
}

// ── VODs ─────────────────────────────────────────────────────────────────────

/** POST /vods → { id } */
async function createVod({ title, stream_id, stream_key, managed_stream_id, user_id, meta, visibility, clips_only } = {}, opts = {}) {
    return await request('POST', '/vods', { body: { title, stream_id, stream_key, managed_stream_id, user_id, meta, visibility, clips_only }, ...opts });
}

/** POST /vods/:id/ingest/rtmp { rtmp_url } → 202 (Media pulls the RTMP URL with ffmpeg) */
async function ingestRtmp(vodId, rtmpUrl, opts = {}) {
    return await request('POST', `/vods/${vodId}/ingest/rtmp`, { body: { rtmp_url: rtmpUrl }, ...opts });
}

/**
 * POST /vods/:id/ingest/mpegts { url, audio_url? } → 202 (Media pulls the JSMPEG relay's MPEG-TS over plain HTTP from
 * 127.0.0.1 and encodes it to H.264/AAC). The URLs hold the stream key: never log them.
 */
async function ingestMpegts(vodId, { url, audioUrl } = {}, opts = {}) {
    return await request('POST', `/vods/${vodId}/ingest/mpegts`, { body: { url, ...(audioUrl ? { audio_url: audioUrl } : {}) }, ...opts });
}

/**
 * POST /vods/:id/ingest/rtp/start { video:{payloadType,codec,clockRate}, audio:{...} }
 * → { videoPort, audioPort } (UDP 12000-12199 on 127.0.0.1 — point PlainRtpTransports there)
 */
async function ingestRtpStart(vodId, { video, audio } = {}, opts = {}) {
    return await request('POST', `/vods/${vodId}/ingest/rtp/start`, { body: { video, audio }, ...opts });
}

/** POST /vods/:id/ingest/rtp/stop → finalizes the recording */
async function ingestRtpStop(vodId, opts = {}) {
    return await request('POST', `/vods/${vodId}/ingest/rtp/stop`, opts);
}

/** POST /vods/:id/chunks (multipart) — browser MediaRecorder chunk upload path */
async function uploadVodChunk(vodId, chunk, fields = {}, opts = {}) {
    const fd = _formData(fields, chunk, 'chunk');
    return await request('POST', `/vods/${vodId}/chunks`, { body: fd, timeoutMs: 120000, ...opts });
}

/** POST /vods/:id/finalize → close recording, kick off thumbnail + probe */
/**
 * GET /vods/:id/ingest → { recording, row_recording, kind, since, bytes, file_age_ms }: whether Media is recording the VOD
 * right now. After a Media restart the row still says recording while nothing is (OpenVibe.Media #511).
 */
async function ingestStatus(vodId, opts = {}) {
    return await request('GET', `/vods/${vodId}/ingest`, { timeoutMs: 5000, ...opts });
}

async function finalizeVod(vodId, opts = {}) {
    return await request('POST', `/vods/${vodId}/finalize`, opts);
}

/** GET /vods/:id → { id, title, status, duration, playback_url, thumbnail_url, storage_provider, ... } */
/**
 * POST /api/v1/objects/access → the current Media object-access decision for exact physical objects, asked as the
 * forwarded viewer (Authorization) or anonymously. It is Media's generic verified object-access contract, mounted
 * independently of the transcript API switch; side-effect free: no view count, no thread, no transcript fetch.
 * Each input is { legacy_ref } or { object_id }; results align with inputs as
 * { allowed: true, object_id, app_id, kind, legacy_ref } or { allowed: false }.
 */
async function transcriptAccess(objects, { authorization = null, viewer = null, timeoutMs = 5000 } = {}) {
    const list = Array.isArray(objects) ? objects : [];
    if (!list.length) return [];
    const auth = typeof authorization === 'string' && authorization.trim() ? authorization.trim() : '';
    const delegated = typeof viewer === 'string' && /^(user:)?[a-z]{3}_[0-9A-HJKMNP-TV-Z]{26}$/.test(viewer.trim()) ? viewer.trim() : null;
    const headers = { Accept: 'application/json', 'Content-Type': 'application/json',
        ...(auth ? { Authorization: auth } : {}), ...(delegated ? { 'X-OV-Viewer-Subject': delegated } : {}) };
    let res;
    try {
        res = await fetch(`${MEDIA_URL}/api/v1/objects/access`, { method: 'POST', headers, body: JSON.stringify({ objects: list }), signal: AbortSignal.timeout(timeoutMs) });
    } catch (err) {
        const timeout = err && (err.name === 'TimeoutError' || err.name === 'AbortError');
        throw new MediaApiError(timeout ? `Media timed out after ${timeoutMs}ms (object access)` : `Media unreachable (object access): ${err && err.message}`, timeout ? 503 : 0, null);
    }
    let body = null;
    const text = await res.text().catch(() => '');
    if (text) { try { body = JSON.parse(text); } catch { body = null; } }
    if (!res.ok) throw new MediaApiError('Media object access failed', res.status, body);
    if (!body || !Array.isArray(body.results) || body.results.length !== list.length) throw new MediaApiError('Media object access gave an invalid answer', 503, body);
    return body.results;
}

// A deliberately side-effect-free Media authority read, separate from getVod's
// legacy duration/watch-ID repair path. No fallback and no app key or user token.
async function rundownSourceAuthority(streamId, vodId, { signal = AbortSignal.timeout(3500) } = {}) {
    if (MEDIA_APP_ID !== 'live' || ![streamId, vodId].every((id) => Number.isSafeInteger(id) && id > 0)) return null;
    const client = serviceTokens();
    if (!client || signal.aborted) return null;
    let abortAuth;
    try {
        const token = await Promise.race([
            client.getToken({ scope: 'media.object.read' }),
            new Promise((resolve) => {
                abortAuth = () => resolve(null);
                signal.addEventListener('abort', abortAuth, { once: true });
                if (signal.aborted) abortAuth();
            }),
        ]);
        if (!token || signal.aborted) return null;
        const res = await fetch(API_BASE + '/vods/' + vodId + '/rundown-authority?stream_id=' + streamId, {
            headers: { Accept: 'application/json', Authorization: 'Bearer ' + token },
            cache: 'no-store', redirect: 'error', signal,
        });
        if (res.status !== 200 || res.headers.get('x-ov-fresh-read') !== '1'
            || !/(^|,)\s*no-store\s*(,|$)/i.test(res.headers.get('cache-control') || '')
            || !/^application\/json(?:\s*;|$)/i.test(res.headers.get('content-type') || '')) {
            if (res.body) await res.body.cancel().catch(() => {});
            return null;
        }
        const proof = await res.json();
        return signal.aborted ? null : proof;
    } catch {
        return null;
    } finally {
        if (abortAuth) signal.removeEventListener('abort', abortAuth);
    }
}

async function getVod(vodId, opts = {}) {
    return await request('GET', `/vods/${vodId}`, opts);
}

/**
 * Signed URLs Live asks for with its own token (no acting person, no caller headers or deadline) are kept for the first
 * SIGNED_REUSE_MAX_S of their life (at most half of it), and identical lookups in flight are one call (2026-12: a
 * private proxy spent Media's per-service request budget re-signing the same items after a restart). So a caller
 * always gets nearly the life it asked for: an AI transcript pass asks six hours and needs them, and was handed one
 * with three left when a URL was kept until half its life. The kept URL is handed out only behind the route's own
 * access check, exactly as a fresh one is, and never past its own expiry; a failed lookup is never kept, and a write
 * to the item through this client forgets it. Each caller gets its own copy.
 */
const SIGNED_KEEP_MAX = 500;
const SIGNED_REUSE_MAX_S = 300;
const signedUrls = new Map();   // `${kind}:${id}:${ttl}` → { promise, until (ms; null while in flight) }
function _forgetSigned(apiPath) {
    const m = /^\/(vods|clips|objects)\/([^/?]+)/.exec(String(apiPath || ''));
    if (!m) return;
    const prefix = `${m[1] === 'vods' ? 'vod' : m[1] === 'clips' ? 'clip' : 'object'}:${decodeURIComponent(m[2])}:`;
    for (const key of signedUrls.keys()) if (key.startsWith(prefix)) signedUrls.delete(key);
}
async function signedLookup(key, ttlS, opts, load) {
    if (opts.signal || opts.actingUser || (opts.headers && Object.keys(opts.headers).length)) return load();
    const hit = signedUrls.get(key);
    if (hit && (hit.until === null || Date.now() < hit.until)) {
        const kept = await hit.promise;
        return kept && { ...kept };
    }
    const askedAt = Date.now();
    const entry = { promise: load(), until: null };
    signedUrls.set(key, entry);
    if (signedUrls.size > SIGNED_KEEP_MAX) signedUrls.delete(signedUrls.keys().next().value);
    let out;
    try { out = await entry.promise; }
    catch (err) { if (signedUrls.get(key) === entry) signedUrls.delete(key); throw err; }
    if (signedUrls.get(key) === entry) {
        // Reused only while the URL still has its asked life less the reuse window: a shorter life than asked
        // (Media's own cap) is never kept, and the window counts from before the call, whatever the clocks say.
        const ttl = Number(ttlS);
        const reuseS = Math.min(SIGNED_REUSE_MAX_S, ttl / 2);
        const until = Math.min(askedAt + reuseS * 1000, Date.parse(out && out.expires_at) - (ttl - reuseS) * 1000);
        if (out && out.url && ttl > 0 && Number.isFinite(until) && until > Date.now()) entry.until = until;
        else signedUrls.delete(key);
    }
    return out && { ...out };
}

/**
 * GET /vods/:id/signed-url or /clips/:id/signed-url → { url, expires_at }: a short-lived URL of the recording's bytes
 * that works whatever its visibility, for a reader with no key (OpenVibe.AI transcribing it). ttl in seconds (≤ 6 h).
 */
async function signedMediaUrl(kind, id, ttlS = 3600, opts = {}) {
    const k = kind === 'clip' ? 'clip' : 'vod';
    return await signedLookup(`${k}:${id}:${ttlS}`, ttlS, opts,
        () => request('GET', `/${k}s/${id}/signed-url`, { query: { ttl: ttlS }, ...opts }));
}

/** GET /objects/:id/download → { url, expires_at, public }: the object's own signed
 * (or public) address -- bound to the immutable object id, never to a mutable
 * clip/vod id. For byte sources whose identity must pin (generation proofs). */
async function signedObjectUrl(objectId, ttlS = 3600, opts = {}) {
    // format=json keeps Media from 302-redirecting (its JSON client cannot use a
    // redirect), and a PRIVATE object's answer carries the signed /o/:id URL.
    // A PUBLIC object's answer names the mutable legacy /c/:id URL -- never a
    // byte-pinned source -- so it is replaced with the unsigned public OBJECT
    // address, which names the immutable object id either way.
    const out = await signedLookup(`object:${objectId}:${ttlS}`, ttlS, opts,
        () => request('GET', `/objects/${encodeURIComponent(objectId)}/download`, { query: { ttl: ttlS, format: 'json' }, ...opts, base: API_V2_BASE }));
    if (out && out.public === false && out.url) return out;
    return { url: publicUrl(`/o/${encodeURIComponent(objectId)}`), expires_at: null, public: true };
}

/**
 * GET /vods?limit&offset (+ pass-through filters like username/user_id/stream_id). Media lists a stream recorded in parts
 * once, by its first part, which names the recording; `whole: true` (lists people see) gives that card the whole
 * video's length (`part_duration_seconds` keeps the part's). Jobs that work inside a part's file leave it off.
 */
async function listVods(query = {}, opts = {}) {
    const { whole = false, ...rest } = opts;
    const out = await request('GET', '/vods', { query, ...rest });
    if (whole && out && Array.isArray(out.vods)) out.vods.forEach(wholeVideo);
    return out;
}

/** A listed first part of a recording, made to read as the whole video (its length). */
function wholeVideo(v) {
    const r = v && v.recording;
    if (r && Number(r.parts) > 1 && Number(r.duration_ms) > 0 && Number(r.first_vod_id) === Number(v.id)) {
        v.part_duration_seconds = v.duration_seconds;
        v.duration_seconds = Math.round(Number(r.duration_ms) / 1000);
        v.duration = v.duration_seconds;
    }
    return v;
}

/** PUT /vods/:id { title?, is_public?, visibility?, ... } — metadata update (inherited shape). */
// TODO(contract): the contract only spells out create/get/list/delete for VODs; the
// metadata update verb is assumed to be PUT /vods/:id like the inherited routes.
async function updateVod(vodId, fields, opts = {}) {
    return await request('PUT', `/vods/${vodId}`, { body: fields, ...opts });
}

/**
 * GET /vods/:id/deletion-preview: what deleting it would do, before anyone does it (Media reads only). Its owner and UTC
 * creation time, irreversible, a retention hold that blocks it, a recording it would stop, and each clip's fate.
 */
async function vodDeletionPreview(vodId, opts = {}) {
    return await request('GET', `/vods/${encodeURIComponent(vodId)}/deletion-preview`, { query: { clips_limit: 1 }, ...opts });
}

/** DELETE /vods/:id */
async function deleteVod(vodId, opts = {}) {
    return await request('DELETE', `/vods/${vodId}`, opts);
}

// ── Recordings (OpenVibe.Media docs/recordings.md) ──────────────────────────
// A stream recorded in parts is one video: Media joins the parts' timelines, lists the first part for the whole and
// lets a clip cross a join. Live names the parts (server/streaming/recordings.js).

/** PUT /recordings/:key { parts: [{ vod_id, gap_before_ms, stream_offset_ms }], title?, state? } → the recording, or { recording: null } */
async function putRecording(key, body, opts = {}) {
    return await request('PUT', `/recordings/${encodeURIComponent(key)}`, { body, ...opts });
}

/** GET /recordings/:key → { id, key, state, duration_ms, vod_id, parts[], hls_url? } (404 when none) */
async function getRecording(key, opts = {}) {
    return await request('GET', `/recordings/${encodeURIComponent(key)}`, opts);
}

/** POST /recordings/:key/close: the stream ended, no more parts. */
async function closeRecording(key, opts = {}) {
    return await request('POST', `/recordings/${encodeURIComponent(key)}/close`, opts);
}

// ── Clips ────────────────────────────────────────────────────────────────────

/** POST /clips { vod_id, start_s, end_s, title?, user_id? } → { id, status } */
/** A media job of this app (e.g. a clip's clip.cut, whose id createClip/recutClip answer) → { job } */
async function getJob(jobId, opts = {}) {
    return await request('GET', `/jobs/${encodeURIComponent(jobId)}`, { ...opts, base: API_V2_BASE });
}

/**
 * Queue a media job of this app (Media's POST /api/v2/:app/jobs) → { job }. The Idempotency-Key makes asking again
 * answer the same job, so a caller can poll by asking (Live's Rundown art asks for its frames this way).
 */
async function createJob({ type, object_id, params } = {}, { idempotencyKey = null, ...opts } = {}) {
    const headers = idempotencyKey ? { 'Idempotency-Key': String(idempotencyKey) } : {};
    return await request('POST', '/jobs', { body: { type, object_id, params }, headers, ...opts, base: API_V2_BASE });
}

/** An object's metadata through the v2 objects API (a med_… id or legacy:<app>:<kind>:<id>) → { object } */
async function getObjectV2(id, opts = {}) {
    return await request('GET', `/objects/${encodeURIComponent(id)}`, { ...opts, base: API_V2_BASE });
}

/**
 * An object's bytes (GET /api/v2/:app/objects/:id/download follows to its public or signed location) → Buffer.
 * For small pictures only: more than maxBytes is refused without keeping it.
 */
async function objectBytes(id, { timeoutMs = 30000, maxBytes = 25 * 1024 * 1024 } = {}) {
    const auth = await _authHeader({});
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
        let res = await fetch(`${API_V2_BASE}/objects/${encodeURIComponent(id)}/download`, { headers: { ...auth }, signal: ctrl.signal, redirect: 'follow' });
        if (!res.ok) throw new MediaApiError(`Media answered ${res.status} for the object's bytes`, res.status, null);
        // A private object's download answers { url } (a signed, short-lived address) rather than redirecting: fetch it, over
        // Media's internal address (12-13: the Rundown covers read that JSON as a picture and found no frames).
        if (/json/i.test(String(res.headers.get('content-type') || ''))) {
            const where = await res.json().catch(() => null);
            const href = where && (where.url || where.download_url);
            if (!href) throw new MediaApiError('Media gave no address for the bytes', 502, null);
            const u = new URL(href, MEDIA_PUBLIC_URL);
            res = await fetch(`${MEDIA_URL}${u.pathname}${u.search}`, { signal: ctrl.signal, redirect: 'follow' });
            if (!res.ok) throw new MediaApiError(`Media answered ${res.status} for the object's bytes`, res.status, null);
        }
        const len = Number(res.headers.get('content-length'));
        if (len && len > maxBytes) throw new MediaApiError('The object is larger than asked for', 413, null);
        const buf = Buffer.from(await res.arrayBuffer());
        if (buf.length > maxBytes) throw new MediaApiError('The object is larger than asked for', 413, null);
        return buf;
    } catch (err) {
        if (err instanceof MediaApiError) throw err;
        throw new MediaApiError(ctrl.signal.aborted ? `Media timed out after ${timeoutMs}ms (object bytes)` : `Media unreachable (object bytes): ${err.message}`, 0, null);
    } finally { clearTimeout(timer); }
}

async function createClip({ vod_id, start_s, end_s, title, user_id, ...extra } = {}, opts = {}) {
    return await request('POST', '/clips', { body: { vod_id, start_s, end_s, title, user_id, ...extra }, ...opts });
}

async function getClip(clipId, opts = {}) {
    return await request('GET', `/clips/${clipId}`, opts);
}

async function listClips(query = {}, opts = {}) {
    return await request('GET', '/clips', { query, ...opts });
}

// TODO(contract): clip metadata updates (title/visibility) assumed at PUT /clips/:id.
async function updateClip(clipId, fields, opts = {}) {
    return await request('PUT', `/clips/${clipId}`, { body: fields, ...opts });
}

async function deleteClip(clipId, opts = {}) {
    return await request('DELETE', `/clips/${clipId}`, opts);
}

/** Ask Media to re-cut a clip whose cut failed. */
async function recutClip(clipId, opts = {}) {
    return await request('POST', `/clips/${clipId}/recut`, opts);
}

/** Narrow a ready clip in place to { start_s, end_s }, seconds into it → 202 { id, status, job_id } (cut again from its
 *  source), or the clip (a virtual clip, at once; `unchanged: true` for the whole clip). */
async function trimClip(clipId, { start_s, end_s }, opts = {}) {
    return await request('POST', `/clips/${clipId}/trim`, { body: { start_s, end_s }, ...opts });
}

// ── Files ────────────────────────────────────────────────────────────────────

/** POST /files (multipart) → { key, url, size, mime } */
async function uploadFile(file, fields = {}, opts = {}) {
    const fd = _formData(fields, file, 'file');
    return await request('POST', '/files', { body: fd, timeoutMs: 120000, ...opts });
}

async function getObject(id, opts = {}) { return await request('GET', `/objects/${encodeURIComponent(id)}`, opts); }
async function listObjects(query = {}, opts = {}) { return await request('GET', '/objects', { query, ...opts }); }


async function getFileMeta(key, opts = {}) {
    return await request('GET', `/files/${encodeURIComponent(key)}`, opts);
}

async function deleteFile(key, opts = {}) {
    return await request('DELETE', `/files/${encodeURIComponent(key)}`, opts);
}

// ── Thumbnails ───────────────────────────────────────────────────────────────

/** POST /thumbnails/:kind/:id with an image buffer (upload) → { url } */
async function uploadThumbnail(kind, id, image, opts = {}) {
    const fd = _formData({}, image, 'thumbnail');
    return await request('POST', `/thumbnails/${kind}/${id}`, { body: fd, timeoutMs: 60000, ...opts });
}

/** POST /thumbnails/:kind/:id with no body (generate server-side) → { url } */
async function generateThumbnail(kind, id, opts = {}) {
    return await request('POST', `/thumbnails/${kind}/${id}`, opts);
}

/**
 * Upload an image as a VOD/clip's thumbnail (Media's POST /thumbnails/:kind/:id with a multipart `thumbnail`).
 * Live uses it for the one picture Media cannot take: the last frame of the live stream a recording came from
 * (server/media-proxy/live-picture-fallback.js), still on disk when the recording finalizes.
 */
async function uploadThumbnail(kind, id, buffer, { contentType = 'image/jpeg' } = {}) {
    const form = new FormData();
    form.append('thumbnail', new Blob([buffer], { type: contentType }), 'thumbnail.jpg');
    return await request('POST', `/thumbnails/${kind}/${id}`, { body: form, timeoutMs: 30000 });
}

/**
 * Hand a finished recording part's seek-bar sheets to Media as that VOD's `sprite`
 * (server/streaming/stills-to-media.js): POST /vods/:id/sprite, multipart, a `layout`
 * JSON field ({ version, tile_w, tile_h, duration_ms, sheets: [{ cols, rows, tiles:
 * [{ index, at_ms }] }] }, the frames index's own shape) and one `sheet` image per entry
 * of layout.sheets, in the same order. As Live's own app, with its service credentials.
 */
async function uploadVodSprite(vodId, { layout, sheets }, opts = {}) {
    const form = new FormData();
    form.append('layout', JSON.stringify(layout));
    sheets.forEach((bytes, i) => form.append('sheet', new Blob([bytes], { type: 'image/jpeg' }), `sheet-${i}.jpg`));
    return await request('POST', `/vods/${encodeURIComponent(vodId)}/sprite`, { body: form, timeoutMs: 30000, ...opts });
}

// ── Public URL builders (MEDIA_PUBLIC_URL) ───────────────────────────────────

function vodPlaybackUrl(id) { return `${MEDIA_PUBLIC_URL}/v/${id}`; }
/** An MP4 recording's DVR while it is written: Media's EVENT playlist over the file itself (no seekable copy). */
function vodDvrPlaylistUrl(id) { return `${MEDIA_PUBLIC_URL}/v/${id}/dvr.m3u8`; }
/** The frames index for hover previews (M24; frames-json-format-1217), keyed by Media object id. */
function vodTimelineUrl(objectId) { return `${MEDIA_PUBLIC_URL}/v1/timelines/${objectId}`; }
function clipUrl(id) { return `${MEDIA_PUBLIC_URL}/c/${id}`; }
function pasteScreenshotUrl(slug) { return `${MEDIA_PUBLIC_URL}/p/${encodeURIComponent(slug)}/screenshot`; }
function thumbUrl(id) { return `${MEDIA_PUBLIC_URL}/t/${id}`; }
function fileUrl(key) { return `${MEDIA_PUBLIC_URL}/f/${key}`; }

/** Absolute-ize a Media-relative URL (e.g. thumbnail_url from an API response). */
function publicUrl(u) {
    if (!u) return null;
    if (/^https?:\/\//i.test(u)) return u;
    return `${MEDIA_PUBLIC_URL}${u.startsWith('/') ? '' : '/'}${u}`;
}

/**
 * The playback fields of a Media VOD or clip row, set in place and absolutized: file_url is the byte route (/v/:id,
 * /c/:id — always a real file, for downloads, ffmpeg and anything else that needs one), hls_url is Media's timeline
 * playlist (absent until the object has one), and playback_url is that playlist when there is one, else the file.
 * A private object's hls_url is signed with a TTL (Media's MEDIA_HLS_PLAYLIST_TTL_S): it is computed per response
 * from Media's answer and never stored.
 */
function setPlaybackUrls(row, kind) {
    if (!row) return row;
    const file = kind === 'clip' ? clipUrl(row.id) : vodPlaybackUrl(row.id);
    row.file_url = row.file_url || publicUrl(row.playback_url) || file;
    if (row.hls_url) row.hls_url = publicUrl(row.hls_url);
    // The hover preview (preview.make): Media-relative /p/<name> on the same public origin as the thumbnails.
    if (row.preview_url) row.preview_url = publicUrl(row.preview_url);
    if (row.preview_webm_url) row.preview_webm_url = publicUrl(row.preview_webm_url);
    row.playback_url = row.hls_url || row.file_url;
    return row;
}

// ── Express proxy helper ─────────────────────────────────────────────────────

/**
 * Stream a request through to Media and pipe the response back. Preserves method,
 * query string, JSON body and content-type. Used by the thin /api/* proxy routers.
 * Pass `actingUser` (a Live-local user id) to have Media apply that user's ACLs;
 * omit it for an anonymous call.
 */
async function proxy(req, res, apiPath, { actingUser, method, query, body } = {}) {
    const m = method || req.method;
    const url = `${API_BASE}${apiPath}${_qs({ ...(req.query || {}), ...(query || {}) })}`;
    const headers = { Accept: 'application/json', ...(await _authHeader({ actingUser })) };
    // Media applies per-IP comment cooldowns and stores the address for moderation, and
    // it trusts X-Forwarded-For. Without this every browser request arrived as 127.0.0.1
    // — one shared cooldown bucket for the whole site, and an address column that
    // recorded this proxy instead of the commenter.
    if (req.ip) headers['X-Forwarded-For'] = req.ip;
    const opts = { method: m, headers };
    if (!['GET', 'HEAD'].includes(m)) {
        const ct = req.headers['content-type'] || '';
        if (body !== undefined) {
            headers['Content-Type'] = 'application/json';
            opts.body = JSON.stringify(body);
        } else if (ct.includes('application/json')) {
            headers['Content-Type'] = 'application/json';
            opts.body = JSON.stringify(req.body || {});
        } else if (req.rawBody) {
            headers['Content-Type'] = ct || 'application/octet-stream';
            opts.body = req.rawBody;
        }
    }
    // proxy() had no deadline at all — an unresponsive upstream held the connection, the handler
    // and its socket open indefinitely. This backs pastes, likes, comments and the admin storage
    // routes, so a stalled Media could accumulate stuck handlers until the process ran out.
    // Uploads legitimately take longer than reads, hence the two budgets.
    const isUpload = !['GET', 'HEAD'].includes(m);
    if (isUpload) { _forgetSharedReads(); _forgetSigned(apiPath); }
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), isUpload ? 120000 : 20000);
    opts.signal = ctrl.signal;
    // If the client goes away mid-proxy, stop waiting on the upstream too.
    const onClientGone = () => { try { ctrl.abort(); } catch { /* */ } };
    req.on('aborted', onClientGone);
    res.on('close', onClientGone);
    const cleanup = () => {
        clearTimeout(timer);
        req.off?.('aborted', onClientGone);
        res.off?.('close', onClientGone);
    };

    let upstream;
    try {
        upstream = await fetch(url, opts);
    } catch (err) {
        if (isUpload) { _forgetSharedReads(); _forgetSigned(apiPath); }
        cleanup();
        const aborted = err && (err.name === 'AbortError' || ctrl.signal.aborted);
        console.warn(`[MediaClient] proxy ${aborted ? 'timed out' : 'failed'} (${m} ${apiPath}):`, err.message);
        if (res.headersSent) return;
        return res.status(504).json({ error: aborted ? 'Media service timed out' : 'Media service unavailable' });
    }
    if (isUpload) { _forgetSharedReads(); _forgetSigned(apiPath); }
    cleanup();
    res.status(upstream.status);
    const passHeaders = ['content-type', 'cache-control', 'content-disposition', 'etag', 'x-robots-tag', 'retry-after'];
    for (const h of passHeaders) {
        const v = upstream.headers.get(h);
        if (v) res.set(h, v);
    }
    if (!upstream.body) return res.end();
    const { Readable, pipeline } = require('stream');
    // pipeline: a viewer who leaves cancels Media's body too (.pipe() kept downloading it into a closed response).
    pipeline(Readable.fromWeb(upstream.body), res, () => {});
}

/**
 * The Live-local user id to act as for this request, or null for an anonymous call.
 *
 * Requires the route to have run requireAuth/optionalAuth first — that is what turns a
 * Network JWT or an hbt_ API token into a local account. Both kinds of caller land in
 * the same id space here, which the raw-token forwarding this replaced could not do.
 */
function actingUserFrom(req) {
    const id = req?.user?.id;
    return Number.isInteger(id) && id > 0 ? id : null;
}

module.exports = {
    signedMediaUrl, signedObjectUrl,
    MEDIA_URL, MEDIA_PUBLIC_URL, MEDIA_APP_ID,
    MediaApiError, isTemporaryRefusal, retryAfterSeconds,
    request, proxy, actingUserFrom, _formData, _authHeader, _reset, _forgetSharedReads, _forgetObjectReads, MEDIA_AUDIENCE, viewCounts, viewLiveNow, viewNetworkPeople, recordBotView, BOT_VIEW_GAP_MS,
    getUtcTimeline, UTC_TIMELINE_OBJECT_ID,
    // vods
    createVod, ingestRtmp, ingestMpegts, ingestRtpStart, ingestRtpStop, ingestStatus,
    uploadVodChunk, finalizeVod,
    transcriptAccess, rundownSourceAuthority, getVod, listVods, wholeVideo, updateVod, deleteVod, vodDeletionPreview,
    // recordings
    putRecording, getRecording, closeRecording,
    // clips
    createClip, getClip, listClips, updateClip, deleteClip, recutClip, trimClip, getJob, createJob, getObjectV2, objectBytes,
    // files + thumbnails
    uploadFile, getFileMeta, deleteFile, getObject, listObjects,
    uploadThumbnail, generateThumbnail, uploadVodSprite,
    // URL builders
    vodPlaybackUrl, vodDvrPlaylistUrl, vodTimelineUrl, clipUrl, pasteScreenshotUrl, thumbUrl, fileUrl, publicUrl, setPlaybackUrls,
};
