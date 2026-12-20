/**
 * AI viewers V4 — on-screen text (OCR) moments (plan-ai-viewers-1219, "on-screen text (OCR) moments").
 *
 * The owner, 12-19: "the entire AI viewer system needs to be completely recoded and made more realistic and not
 * less spammy and more reactiony, and also like use all the AI features and analysis and transcriptions and all
 * the other data together." On-screen text is one of those sources: a score, "YOU DIED", "GAME OVER".
 *
 * A captured live frame is read by OpenVibe.Vision's local OCR (POST /api/v1/ocr, Tesseract, cost 0, no AI call
 * and no image leaving the Vision host). The reader asks for a non-retaining read (`retain: false`): no
 * vision_answers row (text, word boxes or image metadata) is stored, and no result event is published. The reader
 * normalises and bounds the lines; the per-stream tracker emits one moment event only when NEW readable text
 * appears compared with the last frame for that stream. Unchanged text, partial/missed-line reads, confirmed
 * blank frames, low-confidence noise and OCR failures return null. The event carries source 'vision', kind 'ocr',
 * ocr: [new lines] and visualChange: true — the shape moments.js classifies as kind 'ocr'.
 *
 * `sample(stream)` expects a stream snapshot object with: a non-null `id`; live state (`is_live === true` or
 * `Number(is_live) === 1`) with no `ended_at`; the channel's AI-viewer opt-in (`ai_viewers_enabled === true`, 1 or
 * '1', or `ai_viewers_opted_in === true`, or `channel_ai_enabled === true`); and public visibility (reject
 * `is_private === true/1`, `is_public === false/0`, or a present `visibility`/`privacy` that is not 'public';
 * absent visibility/privacy defaults to public for ordinary streams). An ineligible stream is refused before any
 * capture or OCR call. A confirmed blank read clears the stream's remembered lines and recent-seen memory so
 * genuine text returning later is a new moment; failures and low-confidence reads keep the prior state. A valid
 * read that is only a subset of the previous full screen keeps the full lines state (a single missed line does not
 * shrink it or later duplicate), and a bounded recent-seen line memory suppresses a line that returns after a
 * partial drop. `forget(streamId)` and `clear()` invalidate pending samples: a pending promise resolves null,
 * writes no state and emits no moment, while a new sample after `forget` runs independently.
 * Wiring the tracker into the engine's moments loop waits on the open engine/moments changes.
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
 */
function parseOcrResponse(body, { minConfidence = OCR_MIN_CONFIDENCE } = {}) {
    if (!body || typeof body !== 'object') return null;
    const text = typeof body.text === 'string' ? body.text : '';
    const rawConf = body.confidence != null ? body.confidence : (body.answer && body.answer.confidence);
    const conf = rawConf == null || rawConf === '' ? null : Number(rawConf);
    const confidence = conf != null && Number.isFinite(conf) ? conf : null;
    if (body.blank === true || body.empty === true) {
        return { text: clip(text, OCR_MAX_CHARS), lines: [], confidence, skipped: false, blank: true };
    }
    const hasText = /\S/.test(text);
    if (hasText && confidence != null && confidence < minConfidence) {
        return { text: clip(text, OCR_MAX_CHARS), lines: [], confidence, skipped: true, blank: false };
    }
    if (!hasText) {
        return { text: clip(text, OCR_MAX_CHARS), lines: [], confidence, skipped: false, blank: true };
    }
    return { text: clip(text, OCR_MAX_CHARS), lines: normalizeLines(text), confidence, skipped: false, blank: false };
}

/**
 * Only a live, public, opted-in stream may be captured and read. The expected stream snapshot fields are
 * documented in the module comment above. Ineligible streams answer false before any capture or OCR.
 */
function isEligibleStream(stream) {
    if (!stream || typeof stream !== 'object' || Array.isArray(stream)) return false;
    if (stream.id == null) return false;
    const live = stream.is_live === true || Number(stream.is_live) === 1;
    if (!live || stream.ended_at) return false;
    const optedIn = stream.ai_viewers_enabled === true || stream.ai_viewers_enabled === 1 || stream.ai_viewers_enabled === '1'
        || stream.ai_viewers_opted_in === true || stream.channel_ai_enabled === true;
    if (!optedIn) return false;
    if (stream.is_private === true || stream.is_private === 1 || stream.is_private === '1' || stream.is_private === 'true') return false;
    if (stream.is_public === false || stream.is_public === 0 || stream.is_public === '0' || stream.is_public === 'false') return false;
    if (stream.visibility != null && stream.visibility !== 'public') return false;
    if (stream.privacy != null && stream.privacy !== 'public') return false;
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
 * OpenVibe.Vision local OCR reader. No Authorization or cookie is sent: /api/v1/ocr allows anonymous local
 * reads, and asking without fallback keeps the image on Vision's host (no model call, no cost). The request asks
 * for a non-retaining read (`retain: false`) so periodic sampling stores no OCR text, word boxes or frame
 * metadata in Vision; a confirmed blank local read is either a 201 blank/empty response or the legacy 502
 * `vision.ocr_failed` "no local OCR text was found", while real failures answer null.
 */
function createOnscreenOcr({ visionUrl = null, fetchImpl = (...a) => fetch(...a), timeoutMs = OCR_TIMEOUT_MS, minConfidence = OCR_MIN_CONFIDENCE, log = console } = {}) {
    const base = visionBase(visionUrl);
    const enabled = () => Boolean(base);
    async function readFrame(image, { lang = null } = {}) {
        if (!base) return null;
        if (typeof image !== 'string' || image.length > OCR_MAX_IMAGE_DATA || !/^data:image\/(?:jpeg|png|webp);base64,[A-Za-z0-9+/=\s]+$/i.test(image)) return null;
        const body = { image, retain: false };
        if (typeof lang === 'string' && /^[a-z]{3}(?:\+[a-z]{3}){0,3}$/i.test(lang)) body.lang = lang;
        let res;
        try {
            res = await fetchImpl(`${base}/api/v1/ocr`, {
                method: 'POST',
                headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
                body: JSON.stringify(body),
                signal: AbortSignal.timeout(Math.max(250, Math.min(30000, Number(timeoutMs) || OCR_TIMEOUT_MS))),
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
    return { enabled, readFrame, base };
}

/**
 * Per-stream on-screen text change tracker. `sample(stream)` checks `isEligibleStream(stream)` before any capture,
 * captures the current frame (injected `captureFrame`, default Live's stream-vision captureFrame), reads it with
 * OCR and returns a moment event for new readable text or null. State is bounded to `maxStreams` streams and one
 * sample in flight per stream; a per-stream token discards a pending sample after forget/clear.
 */
function createOnscreenTracker({ ocr = null, visionUrl = null, fetchImpl, captureFrame = null, now = () => Date.now(), maxStreams = OCR_MAX_STREAMS, log = console, timeoutMs } = {}) {
    const reader = ocr || createOnscreenOcr({ visionUrl, fetchImpl, log, timeoutMs });
    const streams = new Map();    // String(streamId) → { key, lines, at }
    const inflight = new Map();   // String(streamId) → token (one OCR sample at a time per stream)
    const recentSeen = new Map(); // String(streamId) → Map(lineKey → last seen at), TTL and size bounded
    const limit = Math.max(1, Math.min(1000, Number(maxStreams) || OCR_MAX_STREAMS));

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

    function rememberLines(id, lines, at) {
        let map = pruneRecent(recentSeen.get(id), at);
        if (!map) { map = new Map(); recentSeen.set(id, map); }
        for (const line of lines) {
            const k = lineKey(line);
            if (!k) continue;
            map.delete(k);
            map.set(k, at);
        }
        while (map.size > OCR_RECENT_MAX_LINES) map.delete(map.keys().next().value);
    }

    function clearStream(id) {
        streams.delete(id);
        recentSeen.delete(id);
    }

    function rememberStream(id, lines, key, at) {
        streams.delete(id);
        streams.set(id, { key, lines, at });
        while (streams.size > limit) {
            const oldest = streams.keys().next().value;
            streams.delete(oldest);
            recentSeen.delete(oldest);
        }
    }

    function sample(stream) {
        if (!isEligibleStream(stream)) return Promise.resolve(null);
        const id = String(stream.id);
        if (inflight.has(id)) return Promise.resolve(null);
        const token = {};
        inflight.set(id, token);
        const work = (async () => {
            try {
                const image = await capture(stream);
                if (inflight.get(id) !== token) return null;
                if (!image) return null;
                let result = null;
                try { result = await reader.readFrame(image); } catch { result = null; }
                if (inflight.get(id) !== token) return null;
                if (!result || result.skipped) return null;   // failure or low-confidence read: keep the last good state
                if (result.blank === true) {                    // confirmed empty read: reset for a genuine return of text
                    clearStream(id);
                    return null;
                }
                const lines = Array.isArray(result.lines) ? result.lines : [];
                const keys = [];
                const keySet = new Set();
                for (const line of lines) {
                    const k = lineKey(line);
                    if (!k || keySet.has(k)) continue;
                    keySet.add(k);
                    keys.push(k);
                }
                const key = keys.join('\n');
                const prev = streams.get(id) || null;
                const prevKeys = new Set((prev ? prev.lines : []).map(lineKey).filter(Boolean));
                // A valid read that repeats only a subset of the last full screen missed a line (partial read):
                // keep the full lines state and emit nothing so returning text is not duplicated.
                if (prev && keys.every((k) => prevKeys.has(k))) return null;
                if (!key) return null;
                const at = now();
                const seenMap = pruneRecent(recentSeen.get(id), at);
                const added = [];
                const addedKeys = new Set();
                for (const line of lines) {
                    const k = lineKey(line);
                    if (!k || addedKeys.has(k)) continue;
                    if (prevKeys.has(k)) continue;
                    if (seenMap && seenMap.has(k)) continue;
                    addedKeys.add(k);
                    added.push(line);
                    if (added.length >= 5) break;
                }
                rememberStream(id, lines, key, at);
                rememberLines(id, lines, at);
                if (!added.length) return null;   // returning previously seen lines after a partial drop is quiet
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
    OCR_TIMEOUT_MS, OCR_MAX_LINES, OCR_MAX_CHARS, OCR_MAX_STREAMS, OCR_MIN_CONFIDENCE,
};
