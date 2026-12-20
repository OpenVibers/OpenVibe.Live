/**
 * AI viewers V4 — on-screen text (OCR) moments (plan-ai-viewers-1219, "on-screen text (OCR) moments").
 *
 * The owner, 12-19: "the entire AI viewer system needs to be completely recoded and made more realistic and not
 * less spammy and more reactiony, and also like use all the AI features and analysis and transcriptions and all
 * the other data together." On-screen text is one of those sources: a score, "YOU DIED", "GAME OVER".
 *
 * A captured live frame is read by OpenVibe.Vision's local OCR (POST /api/v1/ocr, Tesseract, cost 0, no AI call
 * and no image leaving the Vision host). The reader normalises and bounds the lines; the per-stream tracker
 * emits one moment event only when NEW readable text appears compared with the last frame for that stream.
 * Unchanged text, empty frames, low-confidence noise and OCR failures return null. The event carries source
 * 'vision', kind 'ocr', ocr: [new lines] and visualChange: true — the shape moments.js classifies as kind 'ocr'.
 * Wiring the tracker into the engine's moments loop waits on the open engine/moments changes.
 */
'use strict';

const OCR_TIMEOUT_MS = 8000;
const OCR_MAX_LINES = 8;
const OCR_MAX_CHARS = 240;
const OCR_MAX_STREAMS = 200;
const OCR_MAX_IMAGE_DATA = 8 * 1024 * 1024;   // data: URL string cap (the frame capture caps bytes far lower)
const OCR_MIN_CONFIDENCE = 25;               // Tesseract mean word confidence 0..100; below this it is noise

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

/** Vision OCR response → { text, lines, confidence, skipped }. `skipped` marks a low-confidence read to ignore. */
function parseOcrResponse(body, { minConfidence = OCR_MIN_CONFIDENCE } = {}) {
    if (!body || typeof body !== 'object') return null;
    const text = typeof body.text === 'string' ? body.text : '';
    const rawConf = body.confidence != null ? body.confidence : (body.answer && body.answer.confidence);
    const conf = rawConf == null || rawConf === '' ? null : Number(rawConf);
    const confidence = conf != null && Number.isFinite(conf) ? conf : null;
    const hasText = /\S/.test(text);
    if (hasText && confidence != null && confidence < minConfidence) {
        return { text: clip(text, OCR_MAX_CHARS), lines: [], confidence, skipped: true };
    }
    return { text: clip(text, OCR_MAX_CHARS), lines: normalizeLines(text), confidence, skipped: false };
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
 * reads, and asking without fallback keeps the image on Vision's host (no model call, no cost).
 */
function createOnscreenOcr({ visionUrl = null, fetchImpl = (...a) => fetch(...a), timeoutMs = OCR_TIMEOUT_MS, minConfidence = OCR_MIN_CONFIDENCE, log = console } = {}) {
    const base = visionBase(visionUrl);
    const enabled = () => Boolean(base);
    async function readFrame(image, { lang = null } = {}) {
        if (!base) return null;
        if (typeof image !== 'string' || image.length > OCR_MAX_IMAGE_DATA || !/^data:image\/(?:jpeg|png|webp);base64,[A-Za-z0-9+/=\s]+$/i.test(image)) return null;
        const body = { image };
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
        if (!res || !res.ok) return null;
        const json = await res.json().catch(() => null);
        return parseOcrResponse(json, { minConfidence });
    }
    return { enabled, readFrame, base };
}

/**
 * Per-stream on-screen text change tracker. `sample(stream)` captures the current frame (injected `captureFrame`,
 * default Live's stream-vision captureFrame), reads it with OCR and returns a moment event for new readable text
 * or null. State is bounded to `maxStreams` streams and one sample in flight per stream.
 */
function createOnscreenTracker({ ocr = null, visionUrl = null, fetchImpl, captureFrame = null, now = () => Date.now(), maxStreams = OCR_MAX_STREAMS, log = console, timeoutMs } = {}) {
    const reader = ocr || createOnscreenOcr({ visionUrl, fetchImpl, log, timeoutMs });
    const streams = new Map();    // String(streamId) → { key, lines, at }
    const inflight = new Map();   // String(streamId) → Promise (one OCR sample at a time per stream)
    const limit = Math.max(1, Math.min(1000, Number(maxStreams) || OCR_MAX_STREAMS));

    async function capture(stream) {
        try {
            if (captureFrame) return await captureFrame(stream);
            const cap = require('../stream-vision').captureFrame;
            return typeof cap === 'function' ? await cap(stream) : null;
        } catch { return null; }
    }

    function sample(stream) {
        if (!stream || stream.id == null) return Promise.resolve(null);
        const id = String(stream.id);
        if (inflight.has(id)) return Promise.resolve(null);
        const work = (async () => {
            try {
                const image = await capture(stream);
                if (!image) return null;
                let result = null;
                try { result = await reader.readFrame(image); } catch { result = null; }
                if (!result || result.skipped) return null;   // failure or low-confidence read: keep the last good text
                const at = now();
                const lines = Array.isArray(result.lines) ? result.lines : [];
                const key = lines.map(lineKey).filter(Boolean).join('\n');
                const prev = streams.get(id) || null;
                streams.delete(id);
                streams.set(id, { key, lines, at });
                while (streams.size > limit) streams.delete(streams.keys().next().value);
                if (prev && prev.key === key) return null;
                if (!key) return null;
                const prevKeys = new Set((prev ? prev.lines : []).map(lineKey).filter(Boolean));
                const added = lines.filter((line) => !prevKeys.has(lineKey(line))).slice(0, 5);
                if (!added.length) return null;   // only old lines disappeared
                const text = clip(added.join(' '), OCR_MAX_CHARS);
                if (!text) return null;
                return { source: 'vision', kind: 'ocr', streamId: stream.id, at, text, ocr: added.map((line) => clip(line, 80)), visualChange: true };
            } finally {
                inflight.delete(id);
            }
        })();
        inflight.set(id, work);
        return work;
    }

    return {
        enabled: () => (typeof reader.enabled === 'function' ? !!reader.enabled() : true),
        sample,
        forget(streamId) { streams.delete(String(streamId)); },
        clear() { streams.clear(); },
        size: () => streams.size,
        snapshot(streamId) { const s = streams.get(String(streamId)); return s ? { lines: [...s.lines], at: s.at } : null; },
    };
}

module.exports = {
    createOnscreenOcr, createOnscreenTracker, parseOcrResponse, normalizeLines, lineKey,
    OCR_TIMEOUT_MS, OCR_MAX_LINES, OCR_MAX_CHARS, OCR_MAX_STREAMS, OCR_MIN_CONFIDENCE,
};
