/**
 * AI viewers V4 — on-screen text (OCR) moments (plan-ai-viewers-1219, "on-screen text (OCR) moments").
 *
 * The owner, 12-19: "the entire AI viewer system needs to be completely recoded and made more realistic and not
 * less spammy and more reactiony, and also like use all the AI features and analysis and transcriptions and all
 * the other data together." On-screen text is one of those sources: a score, "YOU DIED", "GAME OVER".
 *
 * A captured live frame is read by OpenVibe.Vision's local OCR (POST /api/v1/ocr, Tesseract, cost 0, no AI call
 * and no image leaving the Vision host). Before a frame is captured or sent, the reader probes Vision's
 * GET /api/v1/ping and requires `{ ok: true, capabilities: { non_retaining_ocr: true } }` (strict boolean true);
 * old Vision without that capability is refused so no frame/OCR request reaches it. Verified support is cached
 * per base URL for a bounded TTL (60 s default, injectable clock/TTL; failures are never cached). The read asks
 * for `retain: false`: no vision_answers row (text, word boxes or image metadata) is stored, and no result event
 * is published. The reader normalises and bounds the lines; malformed 2xx replies, non-string text, invalid
 * confidence types and malformed flags are failures (null), never confirmed blank frames. The per-stream tracker
 * emits one moment event only when NEW readable text appears compared with the last frame for that stream.
 * Unchanged text, partial/missed-line reads (until the same removal persists across `sustainedMisses` consecutive
 * valid reads, default 2, at which point the removal is accepted and a later return is a new moment), confirmed
 * blank frames, low-confidence noise and OCR failures return null. The event carries source 'vision', kind
 * 'ocr', ocr: [new lines] and visualChange: true — the shape moments.js classifies as kind 'ocr'.
 *
 * `sample(stream)` expects an eligible stream snapshot: a non-null `id`; live state (`is_live === true` or
 * `Number(is_live) === 1`) with no `ended_at`; the channel's AI-viewer opt-in (`ai_viewers_enabled === true`, 1 or
 * '1', or `ai_viewers_opted_in === true`, or `channel_ai_enabled === true`); verified
 * public visibility; and the owner's fresh-capture permission (`vision_policy` 'when_addressed' or 'periodic';
 * 'off'/'thumbnail' refuse). Public visibility fails closed: `is_private` must be false/0/'0'/'false', `is_public`
 * true when present, any present `visibility`/`privacy`/`agent_visibility` must be exactly 'public', known
 * provenance `managed_kind: 'normal'` (ordinary streams have no visibility column in Live's schema) or
 * `managed_kind: 'agent'` with public visibility; unknown/missing provenance or visibility is refused. A raw
 * production snapshot without visibility/policy is resolved through the injectable `resolveStream`/`getSettings`
 * hooks (or the default DB/settings lookups) and every failure fails closed. Missing `vision_policy` loads owner
 * settings (legacy `vision_enabled` true maps to the fresh 'when_addressed' policy; old settings.js resolves it);
 * unknown/missing/errored policy refuses. The same current eligibility/policy/public state is revalidated after
 * capture and after OCR through `revalidate`/`isEligibleNow`, `resolveStream`, `getSettings`, or the default
 * loaders; if the owner turns Vision off/thumbnail, opts out, or the stream goes private/unlisted/unknown while a
 * request is pending, the result is discarded without state update or event (and the pending token is cleared).
 * An ineligible stream is refused before any capture or OCR call and before any non-retaining Vision frame is
 * sent. A confirmed blank read clears the stream's remembered lines and recent-seen memory so genuine text
 * returning later is a new moment; failures and low-confidence reads keep the prior state. A partial read keeps
 * the full previous lines snapshot while the miss is transient; sustained misses accept the removal, update the
 * snapshot and clear the removed line from recent-seen memory so a later genuine return emits once. A bounded
 * recent-seen line memory (5 min TTL, 50 keys) suppresses duplicate returns. `forget(streamId)` and `clear()`
 * invalidate pending samples: a pending promise resolves null, writes no state and emits no moment, while a new
 * sample after `forget` runs independently. Wiring the tracker into the engine's moments loop waits on the open
 * engine/moments changes.
 */
'use strict';

const OCR_TIMEOUT_MS = 8000;
const OCR_MAX_LINES = 8;
const OCR_MAX_CHARS = 240;
const OCR_MAX_STREAMS = 200;
const OCR_MAX_IMAGE_DATA = 8 * 1024 * 1024;   // data: URL string cap (the frame capture caps bytes far lower)
const OCR_MIN_CONFIDENCE = 25;               // Tesseract mean word confidence 0..100; below this it is noise
const OCR_RECENT_TTL_MS = 5 * 60 * 1000;      // recently seen line keys per stream expire after 5 minutes
const OCR_RECENT_MAX_LINES = 50;              // and the recent-seen map per stream stays bounded
const OCR_CAPABILITY_TTL_MS = 60 * 1000;      // a verified Vision non-retaining capability is cached for 60 s
const OCR_CAPABILITY_MAX_TTL_MS = 10 * 60 * 1000;
const OCR_SUSTAINED_MISSES = 2;              // consecutive valid reads missing a line before removal is accepted
const FRESH_CAPTURE_POLICIES = new Set(['when_addressed', 'periodic']);

function clip(str, n) {
    return String(str == null ? '' : str).replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, n);
}

function lineKey(line) {
    return String(line || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').replace(/\s+/g, ' ').trim();
}

/** Clean OCR text into a small list of readable lines: no symbols-only lines, duplicates or huge blobs. */
function normalizeLines(text, { maxLines = OCR_MAX_LINES, maxChars = OCR_MAX_CHARS } = {}) {
    const raw = String(text == null ? '' : text).replace(/\r\n?/g, '\n');
    const lines = [];
    const seen = new Set();
    const limitLines = Math.max(1, Math.min(OCR_MAX_LINES, Number(maxLines) || OCR_MAX_LINES));
    const limitChars = Math.max(1, Math.min(OCR_MAX_CHARS, Number(maxChars) || OCR_MAX_CHARS));
    let total = 0;
    for (const part of raw.split('\n')) {
        if (lines.length >= limitLines) break;
        const line = String(part).replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
        if (line.length < 2 || line.length > 120) continue;
        const letters = line.match(/[\p{L}\p{N}]/gu) || [];
        if (letters.length < 2) continue;
        const k = lineKey(line);
        if (!k || seen.has(k)) continue;
        const add = (lines.length ? 1 : 0) + line.length;
        if (total + add > limitChars) break;
        seen.add(k);
        lines.push(line);
        total += add;
    }
    return lines;
}

/**
 * Vision OCR response → { text, lines, confidence, skipped, blank }. `skipped` marks a low-confidence read to
 * ignore; `blank` marks a confirmed empty read (explicit blank/empty flag or a successful read with no text).
 * Malformed replies (non-object, array, missing/non-string text, invalid ok/blank/empty flags, invalid confidence
 * type or non-finite value) are failures and return null — never a confirmed blank.
 */
function parseOcrResponse(body, { minConfidence = OCR_MIN_CONFIDENCE } = {}) {
    if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
    if (body.ok !== undefined && body.ok !== true) return null;
    if (typeof body.text !== 'string') return null;
    if (body.blank !== undefined && typeof body.blank !== 'boolean') return null;
    if (body.empty !== undefined && typeof body.empty !== 'boolean') return null;
    if (body.answer !== undefined && body.answer !== null && (typeof body.answer !== 'object' || Array.isArray(body.answer))) return null;
    const rawConf = body.confidence != null ? body.confidence
        : (body.answer && typeof body.answer === 'object' && !Array.isArray(body.answer) ? body.answer.confidence : undefined);
    let confidence = null;
    if (!(rawConf == null || rawConf === '')) {
        const numericString = typeof rawConf === 'string' && rawConf.trim() !== '';
        if (typeof rawConf !== 'number' && !numericString) return null;
        const conf = Number(rawConf);
        if (!Number.isFinite(conf)) return null;
        confidence = conf;
    }
    const text = clip(body.text, OCR_MAX_CHARS);
    if (body.blank === true || body.empty === true) {
        return { text, lines: [], confidence, skipped: false, blank: true };
    }
    const hasText = /\S/.test(body.text);
    if (hasText && confidence != null && confidence < minConfidence) {
        return { text, lines: [], confidence, skipped: true, blank: false };
    }
    if (!hasText) {
        return { text, lines: [], confidence, skipped: false, blank: true };
    }
    return { text, lines: normalizeLines(body.text), confidence, skipped: false, blank: false };
}

function isFalseFlag(v) {
    return v === false || v === 0 || v === '0' || v === 'false';
}

/**
 * Public visibility is proven positively, never assumed. Returns 'public', 'nonpublic' or 'unknown':
 *  - explicit contradictions/non-public values (`is_private` truthy, `is_public` not true, any present
 *    `visibility`/`privacy`/`agent_visibility` not exactly 'public') are 'nonpublic';
 *  - ordinary streams (`managed_kind: 'normal'`) are public in Live's schema (only agent_streams carries
 *    visibility); agent streams need public visibility (`agent_visibility: 'public'` or explicit public flags);
 *  - any other present provenance (`managed_kind` unknown/empty) or missing proof is not affirmative.
 */
function classifyPublicVisibility(stream) {
    if (!stream || typeof stream !== 'object' || Array.isArray(stream)) return 'nonpublic';
    if (stream.is_private !== undefined && !isFalseFlag(stream.is_private)) return 'nonpublic';
    if (stream.is_public !== undefined && stream.is_public !== true) return 'nonpublic';
    for (const key of ['visibility', 'privacy', 'agent_visibility']) {
        if (stream[key] !== undefined && stream[key] !== 'public') return 'nonpublic';
    }
    const explicitPublic = stream.is_public === true || stream.visibility === 'public'
        || stream.privacy === 'public' || stream.agent_visibility === 'public';
    if (stream.managed_kind !== undefined) {
        if (stream.managed_kind === 'normal') return 'public';
        if (stream.managed_kind === 'agent') return explicitPublic ? 'public' : 'unknown';
        return 'nonpublic';
    }
    return explicitPublic ? 'public' : 'unknown';
}

function isPublicStream(stream) {
    return classifyPublicVisibility(stream) === 'public';
}

/**
 * Fresh screen capture requires the owner's `vision_policy` to be 'when_addressed' or 'periodic'. 'off' (no
 * screen), 'thumbnail' (cached thumbnail only), unknown/missing/empty/non-string policies and disabled legacy
 * `vision_enabled` refuse; legacy `vision_enabled: true/1/'1'/'true'` is the old fresh 'when_addressed' policy.
 */
function allowsFreshCapture(stream) {
    if (!stream || typeof stream !== 'object' || Array.isArray(stream)) return false;
    if (stream.vision_policy !== undefined) return FRESH_CAPTURE_POLICIES.has(stream.vision_policy);
    if (stream.vision_enabled !== undefined) {
        return stream.vision_enabled === true || stream.vision_enabled === 1
            || stream.vision_enabled === '1' || stream.vision_enabled === 'true';
    }
    return false;
}

/**
 * Only a live, public, opted-in stream whose owner permits fresh screen capture may be captured and read. The
 * expected stream snapshot fields are documented in the module comment above. Ineligible streams answer false
 * before any capture or OCR.
 */
function isEligibleStream(stream) {
    if (!stream || typeof stream !== 'object' || Array.isArray(stream)) return false;
    if (stream.id == null) return false;
    const live = stream.is_live === true || Number(stream.is_live) === 1;
    if (!live || stream.ended_at) return false;
    const optedIn = stream.ai_viewers_enabled === true || stream.ai_viewers_enabled === 1 || stream.ai_viewers_enabled === '1'
        || stream.ai_viewers_opted_in === true || stream.channel_ai_enabled === true;
    if (!optedIn) return false;
    if (!isPublicStream(stream)) return false;
    if (!allowsFreshCapture(stream)) return false;
    return true;
}

function visionBase(visionUrl) {
    const raw = String(visionUrl != null ? visionUrl : (process.env.VISION_URL || process.env.OV_VISION_URL || 'http://127.0.0.1:5130')).replace(/\/+$/, '');
    try {
        const u = new URL(raw);
        if (!/^https?:$/.test(u.protocol) || u.username || u.password) return '';
        return u.href.replace(/\/+$/, '');
    } catch { return ''; }
}

/**
 * OpenVibe.Vision local OCR reader. No Authorization or cookie is sent: /api/v1/ping and /api/v1/ocr allow
 * anonymous local calls, and asking without fallback keeps the image on Vision's host (no model call, no cost).
 * Before any OCR request (and before the tracker captures a frame) it probes GET /api/v1/ping and requires HTTP
 * ok + JSON object { ok: true, capabilities: { non_retaining_ocr: true } } with a strict boolean true; old Vision
 * without that capability gets no OCR request and no frame. Verified support is cached per base URL for a
 * bounded TTL; failures are never cached. The OCR request asks for a non-retaining read (`retain: false`) so
 * periodic sampling stores no OCR text, word boxes or frame metadata in Vision; a confirmed blank local read is
 * either a 201 blank/empty response or the legacy 502 `vision.ocr_failed` "no local OCR text was found", while
 * real failures and malformed 2xx replies answer null.
 */
function createOnscreenOcr({
    visionUrl = null, fetchImpl = (...a) => fetch(...a), timeoutMs = OCR_TIMEOUT_MS, minConfidence = OCR_MIN_CONFIDENCE,
    pingTtlMs = OCR_CAPABILITY_TTL_MS, pingTimeoutMs = null, now = () => Date.now(), log = console,
} = {}) {
    const base = visionBase(visionUrl);
    const enabled = () => Boolean(base);
    const rawTtl = Number(pingTtlMs);
    const capabilityTtl = Number.isFinite(rawTtl) ? Math.max(0, Math.min(OCR_CAPABILITY_MAX_TTL_MS, rawTtl)) : OCR_CAPABILITY_TTL_MS;
    const capabilityUntil = new Map();   // base URL → verified-until timestamp (ms)
    let pendingProbe = null;

    function boundedTimeout(ms) {
        return Math.max(250, Math.min(30000, Number(ms) || OCR_TIMEOUT_MS));
    }

    async function probe() {
        if (!base) return false;
        let at = Number(now());
        if (!Number.isFinite(at)) at = Date.now();
        const until = capabilityUntil.get(base);
        if (until != null && at < until) return true;
        capabilityUntil.delete(base);
        let res;
        try {
            res = await fetchImpl(`${base}/api/v1/ping`, {
                method: 'GET',
                headers: { Accept: 'application/json' },
                signal: AbortSignal.timeout(boundedTimeout(pingTimeoutMs != null ? pingTimeoutMs : timeoutMs)),
            });
        } catch {
            return false;
        }
        if (!res || !res.ok) return false;
        let body = null;
        try {
            if (typeof res.json === 'function') body = await res.json();
        } catch { body = null; }
        const supported = !!body && typeof body === 'object' && !Array.isArray(body)
            && body.ok === true
            && !!body.capabilities && typeof body.capabilities === 'object' && !Array.isArray(body.capabilities)
            && body.capabilities.non_retaining_ocr === true;
        if (!supported) return false;
        if (capabilityTtl > 0) capabilityUntil.set(base, at + capabilityTtl);
        return true;
    }

    function supportsNonRetaining() {
        if (!base) return Promise.resolve(false);
        if (pendingProbe) return pendingProbe;
        const p = probe().then((ok) => ok).finally(() => { if (pendingProbe === p) pendingProbe = null; });
        pendingProbe = p;
        return p;
    }

    async function readFrame(image, { lang = null } = {}) {
        if (!base) return null;
        if (typeof image !== 'string' || image.length > OCR_MAX_IMAGE_DATA || !/^data:image\/(?:jpeg|png|webp);base64,[A-Za-z0-9+/=\s]+$/i.test(image)) return null;
        if (!await supportsNonRetaining()) return null;
        const body = { image, retain: false };
        if (typeof lang === 'string' && /^[a-z]{3}(?:\+[a-z]{3}){0,3}$/i.test(lang)) body.lang = lang;
        let res;
        try {
            res = await fetchImpl(`${base}/api/v1/ocr`, {
                method: 'POST',
                headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
                body: JSON.stringify(body),
                signal: AbortSignal.timeout(boundedTimeout(timeoutMs)),
            });
        } catch (err) {
            if (log && typeof log.warn === 'function') log.warn(`[AI-Viewers] on-screen OCR failed: ${String(err && err.message || err).slice(0, 160)}`);
            return null;
        }
        if (!res) return null;
        if (!res.ok) {
            if (Number(res.status) === 502) {
                let errBody = null;
                try {
                    if (typeof res.json === 'function') errBody = await res.json();
                } catch { errBody = null; }
                if (errBody && typeof errBody === 'object' && errBody.code === 'vision.ocr_failed'
                    && /no local OCR text was found/i.test(String(errBody.detail || ''))) {
                    return { text: '', lines: [], confidence: null, skipped: false, blank: true };
                }
            }
            return null;
        }
        let json = null;
        try {
            if (typeof res.json === 'function') json = await res.json();
        } catch { json = null; }
        return parseOcrResponse(json, { minConfidence });
    }
    return { enabled, readFrame, base, supportsNonRetaining };
}

/**
 * Per-stream on-screen text change tracker. `sample(stream)` checks current eligibility (live/opt-in, verified
 * public visibility and the owner's fresh-capture policy via the injectable hooks/default lookups), ensures the
 * Vision reader supports non-retaining OCR before capturing, captures the current frame (injected `captureFrame`,
 * default Live's stream-vision captureFrame), revalidates eligibility before OCR and again after OCR, reads it
 * with OCR and returns a moment event for new readable text or null. State is bounded to `maxStreams` streams and
 * one sample in flight per stream; a per-stream token discards a pending sample after forget/clear or eligibility
 * loss. Missing lines are tracked per stream: a transient miss (fewer than `sustainedMisses` consecutive valid
 * reads) keeps the full previous lines snapshot, while a sustained removal updates the snapshot and clears the
 * line from recent-seen memory so a genuine return emits once.
 */
function createOnscreenTracker({
    ocr = null, visionUrl = null, fetchImpl, captureFrame = null, now = () => Date.now(), maxStreams = OCR_MAX_STREAMS,
    sustainedMisses = OCR_SUSTAINED_MISSES, log = console, timeoutMs, pingTtlMs, pingTimeoutMs,
    resolveStream = null, getStream = null, loadStream = null,
    getSettings = null, loadSettings = null,
    revalidate = null, isEligibleNow = null,
} = {}) {
    const reader = ocr || createOnscreenOcr({ visionUrl, fetchImpl, log, timeoutMs, pingTtlMs, pingTimeoutMs, now });
    const streams = new Map();    // String(streamId) → { key, lines, at, missing: Map(lineKey → consecutive misses) }
    const inflight = new Map();   // String(streamId) → token (one OCR sample at a time per stream)
    const recentSeen = new Map(); // String(streamId) → Map(lineKey → last seen at), TTL and size bounded
    const limit = Math.max(1, Math.min(1000, Number(maxStreams) || OCR_MAX_STREAMS));
    const rawMisses = Math.trunc(Number(sustainedMisses));
    const missThreshold = Number.isFinite(rawMisses) ? Math.max(1, Math.min(10, rawMisses)) : OCR_SUSTAINED_MISSES;
    const streamResolver = resolveStream || getStream || loadStream || null;
    const settingsLoader = getSettings || loadSettings || null;
    const eligibilityHook = revalidate || isEligibleNow || null;

    function streamUserId(stream) {
        const v = stream && (stream.user_id != null ? stream.user_id : (stream.owner_id != null ? stream.owner_id : stream.channel_user_id));
        if (typeof v === 'number' && Number.isFinite(v)) return v;
        if (typeof v === 'string' && v.trim()) return v;
        return null;
    }

    async function defaultStreamLoader(stream) {
        try {
            const db = require('../../db/database');
            const row = await db.get(`SELECT s.id, s.user_id, s.is_live, s.ended_at, s.managed_stream_id,
                    CASE WHEN s.managed_stream_id IS NULL THEN 'normal' ELSE ms.kind END AS managed_kind,
                    a.visibility AS agent_visibility
                FROM streams s
                LEFT JOIN managed_streams ms ON ms.id = s.managed_stream_id
                LEFT JOIN agent_streams a ON a.managed_stream_id = s.managed_stream_id
                WHERE s.id = ?`, [stream.id]);
            if (!row) return null;
            let cfg = null;
            try { cfg = await db.getChannelAiConfig(row.user_id); } catch { cfg = null; }
            const fresh = { ...row };
            if (fresh.agent_visibility == null) delete fresh.agent_visibility;
            if (cfg) fresh.ai_viewers_enabled = cfg.enabled === true || cfg.enabled === 1 || cfg.enabled === '1';
            return { ...stream, ...fresh };
        } catch { return null; }
    }

    async function resolveFreshStream(stream, phase) {
        if (streamResolver) {
            let fresh;
            try { fresh = await streamResolver(stream, { phase }); } catch { return null; }
            if (!fresh || typeof fresh !== 'object' || Array.isArray(fresh)) return null;
            return { ...stream, ...fresh };
        }
        if (classifyPublicVisibility(stream) === 'unknown') return await defaultStreamLoader(stream);
        return stream;
    }

    function applyPolicy(target, source) {
        if (!source || typeof source !== 'object' || Array.isArray(source)) return false;
        if (source.vision_policy !== undefined) {
            target.vision_policy = source.vision_policy;
            delete target.vision_enabled;
            return true;
        }
        if (source.vision_enabled !== undefined) {
            target.vision_enabled = source.vision_enabled;
            delete target.vision_policy;
            return true;
        }
        return false;
    }

    async function checkEligible(stream, phase) {
        if (!stream || typeof stream !== 'object' || Array.isArray(stream) || stream.id == null) return false;
        const live = stream.is_live === true || Number(stream.is_live) === 1;
        if (!live || stream.ended_at) return false;
        const optedIn = stream.ai_viewers_enabled === true || stream.ai_viewers_enabled === 1 || stream.ai_viewers_enabled === '1'
            || stream.ai_viewers_opted_in === true || stream.channel_ai_enabled === true;
        if (!optedIn) return false;
        if (classifyPublicVisibility(stream) === 'nonpublic') return false;
        let current = await resolveFreshStream(stream, phase);
        if (!current) return false;
        if (eligibilityHook) {
            let verdict;
            try { verdict = await eligibilityHook(current, { phase, stream }); } catch { return false; }
            if (!verdict) return false;
            if (typeof verdict === 'object' && !Array.isArray(verdict)) {
                if (verdict.eligible === false || verdict.allowed === false) return false;
                current = { ...current, ...verdict };
            }
        }
        if (settingsLoader) {
            let settings;
            try { settings = await settingsLoader(current, { phase }); } catch { return false; }
            if (!applyPolicy(current, settings)) return false;
        } else if (current.vision_policy === undefined && current.vision_enabled === undefined) {
            const uid = streamUserId(current);
            if (uid == null) return false;
            let settings;
            try {
                const mod = require('./settings');
                settings = await mod.getSettings(uid);
            } catch { return false; }
            if (!applyPolicy(current, settings)) return false;
        }
        return isEligibleStream(current);
    }

    async function ensureNonRetainingSupport() {
        if (!reader || typeof reader.supportsNonRetaining !== 'function') return true;
        try { return (await reader.supportsNonRetaining()) === true; } catch { return false; }
    }

    async function capture(stream) {
        try {
            if (captureFrame) return await captureFrame(stream);
            const cap = require('../stream-vision').captureFrame;
            return typeof cap === 'function' ? await cap(stream) : null;
        } catch { return null; }
    }

    function pruneRecent(map, at) {
        if (!map) return null;
        for (const [k, t] of map) if (at - t > OCR_RECENT_TTL_MS) map.delete(k);
        return map;
    }

    function rememberLines(id, lines, at, removedKeys = null) {
        let map = pruneRecent(recentSeen.get(id), at);
        if (removedKeys && removedKeys.size && map) for (const k of removedKeys) map.delete(k);
        const seen = new Set();
        const entries = [];
        for (const line of lines) {
            const k = lineKey(line);
            if (!k || seen.has(k)) continue;
            seen.add(k);
            entries.push([k, line]);
        }
        if (!map) {
            if (!entries.length) return;
            map = new Map();
            recentSeen.set(id, map);
        }
        for (const [k] of entries) map.delete(k);
        for (const [k] of entries) map.set(k, at);
        while (map.size > OCR_RECENT_MAX_LINES) map.delete(map.keys().next().value);
    }

    function clearStream(id) {
        streams.delete(id);
        recentSeen.delete(id);
    }

    function rememberStream(id, { key, lines, at, missing }) {
        streams.delete(id);
        streams.set(id, { key, lines, at, missing });
        while (streams.size > limit) {
            const oldest = streams.keys().next().value;
            streams.delete(oldest);
            recentSeen.delete(oldest);
        }
    }

    function collectLines(lines) {
        const keys = [];
        const byKey = new Map();
        for (const line of Array.isArray(lines) ? lines : []) {
            const k = lineKey(line);
            if (!k || byKey.has(k)) continue;
            byKey.set(k, line);
            keys.push(k);
        }
        return { keys, byKey };
    }

    function sample(stream) {
        if (!stream || typeof stream !== 'object' || Array.isArray(stream) || stream.id == null) return Promise.resolve(null);
        const id = String(stream.id);
        if (inflight.has(id)) return Promise.resolve(null);
        const token = {};
        inflight.set(id, token);
        const work = (async () => {
            try {
                if (!await checkEligible(stream, 'initial')) return null;
                if (inflight.get(id) !== token) return null;
                if (!await ensureNonRetainingSupport()) return null;
                if (inflight.get(id) !== token) return null;
                const image = await capture(stream);
                if (inflight.get(id) !== token) return null;
                if (!image) return null;
                if (!await checkEligible(stream, 'post-capture')) return null;
                if (inflight.get(id) !== token) return null;
                let result = null;
                try { result = await reader.readFrame(image); } catch { result = null; }
                if (inflight.get(id) !== token) return null;
                if (!await checkEligible(stream, 'post-ocr')) return null;
                if (inflight.get(id) !== token) return null;
                if (!result || result.skipped) return null;   // failure or low-confidence read: keep the last good state
                if (result.blank === true) {                    // confirmed empty read: reset for a genuine return of text
                    clearStream(id);
                    return null;
                }
                const lines = Array.isArray(result.lines) ? result.lines : [];
                const current = collectLines(lines);
                const currentSet = new Set(current.keys);
                const key = current.keys.join('\n');
                const prev = streams.get(id) || null;
                const prevLines = prev ? prev.lines : [];
                const prevKeyToLine = new Map();
                for (const line of prevLines) {
                    const k = lineKey(line);
                    if (k && !prevKeyToLine.has(k)) prevKeyToLine.set(k, line);
                }
                const prevMissing = prev && prev.missing instanceof Map ? prev.missing : new Map();
                const at = now();
                const seenMap = pruneRecent(recentSeen.get(id), at);
                const nextLines = [];
                const nextMissing = new Map();
                const removedKeys = new Set();
                for (const [k, prevLine] of prevKeyToLine) {
                    if (currentSet.has(k)) {
                        nextLines.push(current.byKey.has(k) ? current.byKey.get(k) : prevLine);
                    } else {
                        const count = (Number(prevMissing.get(k)) || 0) + 1;
                        if (count >= missThreshold) {
                            // Sustained removal: accept it and forget the line in recent-seen memory so a
                            // genuine return later emits as a new moment.
                            removedKeys.add(k);
                        } else {
                            nextLines.push(prevLine);
                            nextMissing.set(k, count);
                        }
                    }
                }
                for (const k of current.keys) {
                    if (!prevKeyToLine.has(k)) nextLines.push(current.byKey.get(k));
                }
                const added = [];
                const addedKeys = new Set();
                for (const line of lines) {
                    const k = lineKey(line);
                    if (!k || addedKeys.has(k)) continue;
                    if (prevKeyToLine.has(k)) continue;
                    if (seenMap && seenMap.has(k)) continue;
                    addedKeys.add(k);
                    added.push(line);
                    if (added.length >= 5) break;
                }
                if (!nextLines.length) {
                    clearStream(id);
                    return null;
                }
                rememberStream(id, { key: nextLines.map(lineKey).filter(Boolean).join('\n') || key, lines: nextLines, at, missing: nextMissing });
                rememberLines(id, lines, at, removedKeys);
                if (!added.length) return null;   // returning previously seen lines after a transient drop is quiet
                const text = clip(added.join(' '), OCR_MAX_CHARS);
                if (!text) return null;
                return { source: 'vision', kind: 'ocr', streamId: stream.id, at, text, ocr: added.map((line) => clip(line, 80)), visualChange: true };
            } finally {
                if (inflight.get(id) === token) inflight.delete(id);
            }
        })();
        return work;
    }

    return {
        enabled: () => (typeof reader.enabled === 'function' ? !!reader.enabled() : true),
        sample,
        forget(streamId) {
            const id = String(streamId);
            inflight.delete(id);
            clearStream(id);
        },
        clear() {
            inflight.clear();
            streams.clear();
            recentSeen.clear();
        },
        size: () => streams.size,
        snapshot(streamId) { const s = streams.get(String(streamId)); return s ? { lines: [...s.lines], at: s.at } : null; },
    };
}

module.exports = {
    createOnscreenOcr, createOnscreenTracker, parseOcrResponse, normalizeLines, lineKey, isEligibleStream,
    isPublicStream, allowsFreshCapture, classifyPublicVisibility,
    OCR_TIMEOUT_MS, OCR_MAX_LINES, OCR_MAX_CHARS, OCR_MAX_STREAMS, OCR_MIN_CONFIDENCE,
    OCR_CAPABILITY_TTL_MS, OCR_SUSTAINED_MISSES,
};
